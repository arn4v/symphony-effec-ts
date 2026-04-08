import path from "node:path"

import { Cause, Effect, Exit, Fiber, Option, Queue, Ref } from "effect"

import { runAgentAttempt, WorkerResult } from "./agent-runner.js"
import { CodexEvent } from "./domain.js"
import {
  AgentConfig,
  Issue,
  LoadedWorkflow,
  ServiceConfig,
  continuationRetryDelayMs,
  emptyUsage,
  failureRetryDelayMs,
  isActiveState,
  isTerminalState,
  passesTodoBlockerRule,
  perStateLimit,
  sanitizeWorkspaceKey,
  sortIssuesForDispatch
} from "./domain.js"
import { fetchCandidateIssues, fetchIssueStatesByIds, fetchIssuesByStates } from "./tracker.js"
import { logError, logInfo, logWarn } from "./logger.js"
import { currentWorkflow, validateDispatchConfig, WorkflowStore } from "./workflow.js"
import { removeWorkspace } from "./workspace.js"
import { CodexClient } from "./codex.js"
import { TrackerClient } from "./tracker.js"
import { WorkspaceManager } from "./workspace.js"
import { SymphonyLogger } from "./logger.js"
import {
  ConfigValidationError,
  MissingTrackerApiKeyError,
  MissingTrackerProjectSlugError,
  UnsupportedTrackerKindError
} from "./errors.js"

type StopReason = "terminal" | "inactive" | "stall" | "shutdown"

type SymphonyEnv = WorkflowStore | TrackerClient | WorkspaceManager | CodexClient | SymphonyLogger

interface LiveSession {
  readonly sessionId: string | null
  readonly threadId: string | null
  readonly turnId: string | null
  readonly codexAppServerPid: string | null
  readonly lastCodexEvent: string | null
  readonly lastCodexTimestamp: Date | null
  readonly lastCodexMessage: string | null
  readonly codexInputTokens: number
  readonly codexOutputTokens: number
  readonly codexTotalTokens: number
  readonly lastReportedInputTokens: number
  readonly lastReportedOutputTokens: number
  readonly lastReportedTotalTokens: number
  readonly turnCount: number
}

interface RunningEntry {
  readonly issue: Issue
  readonly identifier: string
  readonly attempt: number | null
  readonly workspacePath: string
  readonly startedAt: Date
  readonly workerFiber: Fiber.RuntimeFiber<WorkerResult, never>
  readonly stopReasonRef: Ref.Ref<StopReason | null>
  readonly session: LiveSession
}

interface RetryEntry {
  readonly issueId: string
  readonly identifier: string
  readonly attempt: number
  readonly dueAtMs: number
  readonly error: string | null
  readonly timerFiber: Fiber.RuntimeFiber<void, never>
}

interface CodexTotals {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly totalTokens: number
  readonly secondsRunning: number
}

interface RuntimeState {
  readonly pollIntervalMs: number
  readonly maxConcurrentAgents: number
  readonly running: ReadonlyMap<string, RunningEntry>
  readonly claimed: ReadonlySet<string>
  readonly retryAttempts: ReadonlyMap<string, RetryEntry>
  readonly completed: ReadonlySet<string>
  readonly codexTotals: CodexTotals
  readonly codexRateLimits: Readonly<Record<string, unknown>> | null
}

type OrchestratorEvent =
  | {
      readonly _tag: "Tick"
    }
  | {
      readonly _tag: "WorkflowReloaded"
      readonly workflow: LoadedWorkflow
    }
  | {
      readonly _tag: "WorkerUpdate"
      readonly issueId: string
      readonly event: CodexEvent
    }
  | {
      readonly _tag: "WorkerFinished"
      readonly issueId: string
      readonly outcome: WorkerResult | null
      readonly stopReason: StopReason | null
    }
  | {
      readonly _tag: "RetryTimerFired"
      readonly issueId: string
    }

const emptySession: LiveSession = {
  sessionId: null,
  threadId: null,
  turnId: null,
  codexAppServerPid: null,
  lastCodexEvent: null,
  lastCodexTimestamp: null,
  lastCodexMessage: null,
  codexInputTokens: emptyUsage.inputTokens,
  codexOutputTokens: emptyUsage.outputTokens,
  codexTotalTokens: emptyUsage.totalTokens,
  lastReportedInputTokens: 0,
  lastReportedOutputTokens: 0,
  lastReportedTotalTokens: 0,
  turnCount: 0
}

const emptyTotals: CodexTotals = {
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
  secondsRunning: 0
}

const makeInitialState = (workflow: LoadedWorkflow): RuntimeState => ({
  pollIntervalMs: workflow.config.polling.intervalMs,
  maxConcurrentAgents: workflow.config.agent.maxConcurrentAgents,
  running: new Map(),
  claimed: new Set(),
  retryAttempts: new Map(),
  completed: new Set(),
  codexTotals: emptyTotals,
  codexRateLimits: null
})

const nextAttemptFrom = (attempt: number | null): number => (attempt ?? 0) + 1

const failedWorkerOutcome = (issue: Issue, message: string): WorkerResult => ({
  status: "failed",
  issue,
  message
})

const workspacePathFor = (config: ServiceConfig, issueIdentifier: string): string =>
  path.resolve(config.workspace.root, sanitizeWorkspaceKey(issueIdentifier))

const withStateConfig = (state: RuntimeState, workflow: LoadedWorkflow): RuntimeState => ({
  ...state,
  pollIntervalMs: workflow.config.polling.intervalMs,
  maxConcurrentAgents: workflow.config.agent.maxConcurrentAgents
})

const availableGlobalSlots = (state: RuntimeState, agent: AgentConfig): number =>
  Math.max(agent.maxConcurrentAgents - state.running.size, 0)

const runningCountsByState = (state: RuntimeState): ReadonlyMap<string, number> => {
  const counts = new Map<string, number>()
  for (const entry of state.running.values()) {
    const key = entry.issue.state.trim().toLowerCase()
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }

  return counts
}

const hasStateSlot = (state: RuntimeState, config: ServiceConfig, issue: Issue): boolean => {
  const counts = runningCountsByState(state)
  const stateKey = issue.state.trim().toLowerCase()
  const current = counts.get(stateKey) ?? 0
  const limit = perStateLimit(config.agent, issue.state) ?? config.agent.maxConcurrentAgents
  return current < limit
}

const canDispatchIssue = (
  state: RuntimeState,
  config: ServiceConfig,
  issue: Issue,
  ignoreClaimForIssueId: string | null = null
): boolean => {
  if (!isActiveState(config.tracker, issue.state) || isTerminalState(config.tracker, issue.state)) {
    return false
  }

  if (state.running.has(issue.id)) {
    return false
  }

  if (state.claimed.has(issue.id) && ignoreClaimForIssueId !== issue.id) {
    return false
  }

  if (availableGlobalSlots(state, config.agent) <= 0) {
    return false
  }

  if (!hasStateSlot(state, config, issue)) {
    return false
  }

  return passesTodoBlockerRule(issue, config.tracker)
}

const requestStop = (entry: RunningEntry, reason: StopReason): Effect.Effect<void> =>
  Effect.gen(function* () {
    const existing = yield* Ref.get(entry.stopReasonRef)
    if (existing !== null) {
      return
    }

    yield* Ref.set(entry.stopReasonRef, reason)
    yield* Effect.forkDaemon(Fiber.interrupt(entry.workerFiber))
  })

const addRuntimeSeconds = (state: RuntimeState, entry: RunningEntry): RuntimeState => {
  const elapsedSeconds = Math.max((Date.now() - entry.startedAt.getTime()) / 1000, 0)
  return {
    ...state,
    codexTotals: {
      ...state.codexTotals,
      secondsRunning: state.codexTotals.secondsRunning + elapsedSeconds
    }
  }
}

const releaseIssue = (state: RuntimeState, issueId: string): RuntimeState => {
  const retryAttempts = new Map(state.retryAttempts)
  const claimed = new Set(state.claimed)
  const running = new Map(state.running)

  retryAttempts.delete(issueId)
  claimed.delete(issueId)
  running.delete(issueId)

  return {
    ...state,
    running,
    claimed,
    retryAttempts
  }
}

const withUpdatedEntry = (state: RuntimeState, issueId: string, update: (entry: RunningEntry) => RunningEntry): RuntimeState => {
  const entry = state.running.get(issueId)
  if (entry === undefined) {
    return state
  }

  const running = new Map(state.running)
  running.set(issueId, update(entry))
  return {
    ...state,
    running
  }
}

const applyCodexEvent = (state: RuntimeState, issueId: string, event: CodexEvent): RuntimeState => {
  const entry = state.running.get(issueId)
  if (entry === undefined) {
    return state
  }

  const previousSession = entry.session
  const nextInputTokens = event.usage?.inputTokens ?? previousSession.codexInputTokens
  const nextOutputTokens = event.usage?.outputTokens ?? previousSession.codexOutputTokens
  const nextTotalTokens = event.usage?.totalTokens ?? previousSession.codexTotalTokens
  const inputDelta = Math.max(nextInputTokens - previousSession.lastReportedInputTokens, 0)
  const outputDelta = Math.max(nextOutputTokens - previousSession.lastReportedOutputTokens, 0)
  const totalDelta = Math.max(nextTotalTokens - previousSession.lastReportedTotalTokens, 0)
  const nextTurnCount =
    event.event === "turn_started" && event.turnId !== null && event.turnId !== previousSession.turnId
      ? previousSession.turnCount + 1
      : previousSession.turnCount

  const session: LiveSession = {
    sessionId:
      event.sessionId ??
      (event.threadId !== null && event.turnId !== null ? `${event.threadId}-${event.turnId}` : previousSession.sessionId),
    threadId: event.threadId ?? previousSession.threadId,
    turnId: event.turnId ?? previousSession.turnId,
    codexAppServerPid: event.codexAppServerPid ?? previousSession.codexAppServerPid,
    lastCodexEvent: event.event,
    lastCodexTimestamp: event.timestamp,
    lastCodexMessage: event.message ?? previousSession.lastCodexMessage,
    codexInputTokens: nextInputTokens,
    codexOutputTokens: nextOutputTokens,
    codexTotalTokens: nextTotalTokens,
    lastReportedInputTokens: event.usage === null ? previousSession.lastReportedInputTokens : nextInputTokens,
    lastReportedOutputTokens: event.usage === null ? previousSession.lastReportedOutputTokens : nextOutputTokens,
    lastReportedTotalTokens: event.usage === null ? previousSession.lastReportedTotalTokens : nextTotalTokens,
    turnCount: nextTurnCount
  }

  const running = new Map(state.running)
  running.set(issueId, {
    ...entry,
    session
  })

  return {
    ...state,
    running,
    codexTotals: {
      inputTokens: state.codexTotals.inputTokens + inputDelta,
      outputTokens: state.codexTotals.outputTokens + outputDelta,
      totalTokens: state.codexTotals.totalTokens + totalDelta,
      secondsRunning: state.codexTotals.secondsRunning
    },
    codexRateLimits: event.rateLimits ?? state.codexRateLimits
  }
}

export const startOrchestrator = (): Effect.Effect<
  void,
  ConfigValidationError | UnsupportedTrackerKindError | MissingTrackerApiKeyError | MissingTrackerProjectSlugError,
  SymphonyEnv
> =>
  Effect.scoped(
    Effect.gen(function* () {
    const workflowStore = yield* WorkflowStore
    const queue = yield* Queue.unbounded<OrchestratorEvent>()
    const current = yield* currentWorkflow
    yield* validateDispatchConfig(current.config).pipe(
      Effect.tapError((error) =>
        logError("startup validation failed", {
          error: "_tag" in error ? error._tag : "validation_error"
        })
      )
    )

    const stateRef = yield* Ref.make(makeInitialState(current))
    const tickFiberRef = yield* Ref.make<Option.Option<Fiber.RuntimeFiber<void, never>>>(Option.none())

    const scheduleTick = (delayMs: number): Effect.Effect<void, never, SymphonyEnv> =>
      Effect.gen(function* () {
        const previous = yield* Ref.get(tickFiberRef)
        if (Option.isSome(previous)) {
          yield* Fiber.interrupt(previous.value)
        }

        const fiber = yield* Effect.forkDaemon(
          Effect.sleep(`${delayMs} millis`).pipe(
            Effect.zipRight(
              Queue.offer(queue, {
                _tag: "Tick"
              })
            ),
            Effect.asVoid
          )
        )

        yield* Ref.set(tickFiberRef, Option.some(fiber))
      })

    const scheduleRetry = (
      state: RuntimeState,
      issueId: string,
      identifier: string,
      attempt: number,
      delayMs: number,
      error: string | null
    ): Effect.Effect<RuntimeState, never, SymphonyEnv> =>
      Effect.gen(function* () {
        const retryAttempts = new Map(state.retryAttempts)
        const existing = retryAttempts.get(issueId)
        if (existing !== undefined) {
          yield* Fiber.interrupt(existing.timerFiber)
        }

        const timerFiber = yield* Effect.forkDaemon(
          Effect.sleep(`${delayMs} millis`).pipe(
            Effect.zipRight(
              Queue.offer(queue, {
                _tag: "RetryTimerFired",
                issueId
              })
            ),
            Effect.asVoid
          )
        )

        retryAttempts.set(issueId, {
          issueId,
          identifier,
          attempt,
          dueAtMs: Date.now() + delayMs,
          error,
          timerFiber
        })

        const claimed = new Set(state.claimed)
        claimed.add(issueId)

        yield* logInfo("issue retry scheduled", {
          attempt,
          delay_ms: delayMs,
          error,
          issue_id: issueId,
          issue_identifier: identifier
        })

        return {
          ...state,
          claimed,
          retryAttempts
        }
      })

    const dispatchIssue = (
      state: RuntimeState,
      workflow: LoadedWorkflow,
      issue: Issue,
      attempt: number | null
    ): Effect.Effect<RuntimeState, never, SymphonyEnv> =>
      Effect.gen(function* () {
        const stopReasonRef = yield* Ref.make<StopReason | null>(null)
        const workerFiber = yield* Effect.forkDaemon(
          runAgentAttempt(workflow, issue, attempt, (event) =>
            Queue.offer(queue, {
              _tag: "WorkerUpdate",
              issueId: issue.id,
              event
            })
          )
        )

        yield* Effect.forkDaemon(
          Fiber.await(workerFiber).pipe(
            Effect.flatMap((exit) =>
              Ref.get(stopReasonRef).pipe(
                Effect.flatMap((stopReason) => {
                  const outcome = Exit.match(exit, {
                    onFailure: (cause) =>
                      Cause.isInterruptedOnly(cause)
                        ? null
                        : failedWorkerOutcome(issue, Cause.pretty(cause)),
                    onSuccess: (value) => value
                  })

                  return Queue.offer(queue, {
                    _tag: "WorkerFinished",
                    issueId: issue.id,
                    outcome,
                    stopReason
                  })
                })
              )
            )
          )
        )

        const running = new Map(state.running)
        const claimed = new Set(state.claimed)
        const retryAttempts = new Map(state.retryAttempts)
        const existingRetry = retryAttempts.get(issue.id)
        if (existingRetry !== undefined) {
          yield* Fiber.interrupt(existingRetry.timerFiber)
          retryAttempts.delete(issue.id)
        }

        running.set(issue.id, {
          issue,
          identifier: issue.identifier,
          attempt,
          workspacePath: workspacePathFor(workflow.config, issue.identifier),
          startedAt: new Date(),
          workerFiber,
          stopReasonRef,
          session: emptySession
        })
        claimed.add(issue.id)

        yield* logInfo("issue dispatched", {
          attempt,
          issue_id: issue.id,
          issue_identifier: issue.identifier
        })

        return {
          ...state,
          running,
          claimed,
          retryAttempts
        }
      })

    const reconcileRunning = (state: RuntimeState, workflow: LoadedWorkflow): Effect.Effect<RuntimeState, never, SymphonyEnv> =>
      Effect.gen(function* () {
        let nextState = state

        if (workflow.config.codex.stallTimeoutMs > 0) {
          for (const entry of nextState.running.values()) {
            const lastActivity = entry.session.lastCodexTimestamp ?? entry.startedAt
            const elapsedMs = Date.now() - lastActivity.getTime()
            if (elapsedMs > workflow.config.codex.stallTimeoutMs) {
              yield* logWarn("issue stalled", {
                elapsed_ms: elapsedMs,
                issue_id: entry.issue.id,
                issue_identifier: entry.identifier
              })
              yield* requestStop(entry, "stall")
            }
          }
        }

        const runningIds = [...nextState.running.keys()]
        if (runningIds.length === 0) {
          return nextState
        }

        const refreshed = yield* Effect.either(fetchIssueStatesByIds(workflow.config.tracker, runningIds))
        if (Exit.isExit(refreshed)) {
          return nextState
        }
        if (refreshed._tag === "Left") {
          yield* logWarn("running issue refresh failed", {
            error: "_tag" in refreshed.left ? refreshed.left._tag : "refresh_failed"
          })
          return nextState
        }

        const refreshedById = new Map(refreshed.right.map((issue) => [issue.id, issue]))

        for (const entry of nextState.running.values()) {
          const latest = refreshedById.get(entry.issue.id)
          if (latest === undefined) {
            continue
          }

          if (isTerminalState(workflow.config.tracker, latest.state)) {
            yield* requestStop(entry, "terminal")
            continue
          }

          if (!isActiveState(workflow.config.tracker, latest.state)) {
            yield* requestStop(entry, "inactive")
            continue
          }

          nextState = withUpdatedEntry(nextState, latest.id, (runningEntry) => ({
            ...runningEntry,
            issue: latest
          }))
        }

        return nextState
      })

    const handleTick = (state: RuntimeState): Effect.Effect<RuntimeState, never, SymphonyEnv> =>
      Effect.gen(function* () {
        const workflow = yield* currentWorkflow
        let nextState = withStateConfig(state, workflow)
        nextState = yield* reconcileRunning(nextState, workflow)

        const validation = yield* Effect.either(validateDispatchConfig(workflow.config))
        if (validation._tag === "Left") {
          yield* logError("dispatch validation failed", {
            error: "_tag" in validation.left ? validation.left._tag : "validation_failed"
          })
          yield* scheduleTick(workflow.config.polling.intervalMs)
          return nextState
        }

        const candidates = yield* Effect.either(fetchCandidateIssues(workflow.config.tracker))
        if (candidates._tag === "Left") {
          yield* logWarn("candidate issue fetch failed", {
            error: "_tag" in candidates.left ? candidates.left._tag : "candidate_fetch_failed"
          })
          yield* scheduleTick(workflow.config.polling.intervalMs)
          return nextState
        }

        for (const issue of sortIssuesForDispatch(candidates.right)) {
          if (availableGlobalSlots(nextState, workflow.config.agent) <= 0) {
            break
          }

          if (!canDispatchIssue(nextState, workflow.config, issue)) {
            continue
          }

          nextState = yield* dispatchIssue(nextState, workflow, issue, null)
        }

        yield* scheduleTick(workflow.config.polling.intervalMs)
        return nextState
      })

    const handleRetryTimer = (state: RuntimeState, issueId: string): Effect.Effect<RuntimeState, never, SymphonyEnv> =>
      Effect.gen(function* () {
        const retryEntry = state.retryAttempts.get(issueId)
        if (retryEntry === undefined) {
          return state
        }

        const retryAttempts = new Map(state.retryAttempts)
        retryAttempts.delete(issueId)
        let nextState: RuntimeState = {
          ...state,
          retryAttempts
        }

        const workflow = yield* currentWorkflow
        const candidates = yield* Effect.either(fetchCandidateIssues(workflow.config.tracker))
        if (candidates._tag === "Left") {
          return yield* scheduleRetry(
            nextState,
            issueId,
            retryEntry.identifier,
            retryEntry.attempt + 1,
            failureRetryDelayMs(retryEntry.attempt + 1, workflow.config.agent.maxRetryBackoffMs),
            "retry poll failed"
          )
        }

        const issue = candidates.right.find((candidate) => candidate.id === issueId)
        if (issue === undefined) {
          return releaseIssue(nextState, issueId)
        }

        if (!canDispatchIssue(nextState, workflow.config, issue, issueId)) {
          if (!isActiveState(workflow.config.tracker, issue.state)) {
            return releaseIssue(nextState, issueId)
          }

          return yield* scheduleRetry(
            nextState,
            issueId,
            issue.identifier,
            retryEntry.attempt + 1,
            failureRetryDelayMs(retryEntry.attempt + 1, workflow.config.agent.maxRetryBackoffMs),
            "no available orchestrator slots"
          )
        }

        return yield* dispatchIssue(nextState, workflow, issue, retryEntry.attempt)
      })

    const handleWorkerFinished = (
      state: RuntimeState,
      issueId: string,
      outcome: WorkerResult | null,
      stopReason: StopReason | null
    ): Effect.Effect<RuntimeState, never, SymphonyEnv> =>
      Effect.gen(function* () {
        const entry = state.running.get(issueId)
        if (entry === undefined) {
          return state
        }

        let nextState = addRuntimeSeconds(state, entry)
        const running = new Map(nextState.running)
        running.delete(issueId)
        nextState = {
          ...nextState,
          running
        }

        if (stopReason === "terminal") {
          yield* removeWorkspace((yield* currentWorkflow).config, entry.identifier)
          return releaseIssue(nextState, issueId)
        }

        if (stopReason === "inactive" || stopReason === "shutdown") {
          return releaseIssue(nextState, issueId)
        }

        if (stopReason === "stall") {
          return yield* scheduleRetry(
            nextState,
            issueId,
            entry.identifier,
            nextAttemptFrom(entry.attempt),
            failureRetryDelayMs(nextAttemptFrom(entry.attempt), (yield* currentWorkflow).config.agent.maxRetryBackoffMs),
            "worker stalled"
          )
        }

        if (outcome !== null && outcome.status === "succeeded") {
          const completed = new Set(nextState.completed)
          completed.add(issueId)
          nextState = {
            ...nextState,
            completed
          }

          return yield* scheduleRetry(
            nextState,
            issueId,
            entry.identifier,
            1,
            continuationRetryDelayMs,
            null
          )
        }

        const message = outcome === null ? "worker interrupted" : outcome.message
        return yield* scheduleRetry(
          nextState,
          issueId,
          entry.identifier,
          nextAttemptFrom(entry.attempt),
          failureRetryDelayMs(nextAttemptFrom(entry.attempt), (yield* currentWorkflow).config.agent.maxRetryBackoffMs),
          message
        )
      })

    const handleEvent = (state: RuntimeState, event: OrchestratorEvent): Effect.Effect<RuntimeState, never, SymphonyEnv> =>
      Effect.gen(function* () {
        switch (event._tag) {
          case "Tick":
            return yield* handleTick(state)
          case "WorkflowReloaded":
            yield* scheduleTick(0)
            return withStateConfig(state, event.workflow)
          case "WorkerUpdate":
            return applyCodexEvent(state, event.issueId, event.event)
          case "RetryTimerFired":
            return yield* handleRetryTimer(state, event.issueId)
          case "WorkerFinished":
            return yield* handleWorkerFinished(state, event.issueId, event.outcome, event.stopReason)
        }
      })

    const startupCleanup = Effect.gen(function* () {
      const workflow = yield* currentWorkflow
      const terminalIssues = yield* Effect.either(fetchIssuesByStates(workflow.config.tracker, workflow.config.tracker.terminalStates))
      if (terminalIssues._tag === "Left") {
        yield* logWarn("startup terminal cleanup skipped", {
          error: "_tag" in terminalIssues.left ? terminalIssues.left._tag : "cleanup_failed"
        })
        return
      }

      for (const issue of terminalIssues.right) {
        yield* removeWorkspace(workflow.config, issue.identifier)
      }
    })

    yield* workflowStore.watch((workflow) =>
      Queue.offer(queue, {
        _tag: "WorkflowReloaded",
        workflow
      })
    )
    yield* startupCleanup
    yield* scheduleTick(0)

    yield* Effect.acquireRelease(
      Effect.void,
      () =>
        Effect.gen(function* () {
          const tickFiber = yield* Ref.get(tickFiberRef)
          if (Option.isSome(tickFiber)) {
            yield* Fiber.interrupt(tickFiber.value)
          }

          const state = yield* Ref.get(stateRef)
          for (const retry of state.retryAttempts.values()) {
            yield* Fiber.interrupt(retry.timerFiber)
          }

          for (const entry of state.running.values()) {
            yield* Ref.set(entry.stopReasonRef, "shutdown")
            yield* Fiber.interrupt(entry.workerFiber)
          }
        })
    )

    while (true) {
      const event = yield* Queue.take(queue)
      const state = yield* Ref.get(stateRef)
      const nextState = yield* handleEvent(state, event)
      yield* Ref.set(stateRef, nextState)
    }
    })
  )
