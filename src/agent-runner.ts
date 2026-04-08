import { Effect, Either } from "effect"

import { startCodexSession } from "./codex.js"
import { CodexEvent, Issue, LoadedWorkflow, isActiveState } from "./domain.js"
import { renderIssuePrompt, continuationPrompt } from "./prompt.js"
import { CodexClient } from "./codex.js"
import { fetchIssueStatesByIds } from "./tracker.js"
import { TrackerClient } from "./tracker.js"
import { ensureWorkspace, finalizeWorkspaceAttempt, prepareWorkspaceAttempt } from "./workspace.js"
import { WorkspaceManager } from "./workspace.js"

export type WorkerResult =
  | {
      readonly status: "succeeded"
      readonly issue: Issue
    }
  | {
      readonly status: "failed" | "timedOut"
      readonly issue: Issue
      readonly message: string
    }

const workerSucceeded = (issue: Issue): WorkerResult => ({
  status: "succeeded",
  issue
})

const workerFailed = (issue: Issue, message: string): WorkerResult => ({
  status: "failed",
  issue,
  message
})

const workerTimedOut = (issue: Issue, message: string): WorkerResult => ({
  status: "timedOut",
  issue,
  message
})

export const runAgentAttempt = (
  workflow: LoadedWorkflow,
  issue: Issue,
  attempt: number | null,
  onEvent: (event: CodexEvent) => Effect.Effect<void>
): Effect.Effect<WorkerResult, never, CodexClient | TrackerClient | WorkspaceManager> =>
  Effect.gen(function* () {
    const workspace = yield* ensureWorkspace(workflow.config, issue.identifier)

    return yield* Effect.acquireUseRelease(
      Effect.succeed(workspace.path),
      (workspacePath) =>
        Effect.gen(function* () {
          yield* prepareWorkspaceAttempt(workflow.config, workspacePath)

          return yield* Effect.scoped(
            Effect.gen(function* () {
              const session = yield* startCodexSession(workflow.config.codex, workspacePath, onEvent)
              let currentIssue = issue

              for (let turnNumber = 1; turnNumber <= workflow.config.agent.maxTurns; turnNumber += 1) {
                const prompt =
                  turnNumber === 1
                    ? yield* renderIssuePrompt(workflow.definition.promptTemplate, currentIssue, attempt)
                    : continuationPrompt(currentIssue, turnNumber, workflow.config.agent.maxTurns)

                const turnResult = yield* Effect.either(session.startTurn(prompt, `${currentIssue.identifier}: ${currentIssue.title}`))
                if (Either.isLeft(turnResult)) {
                  return turnResult.left.code === "turn_timeout"
                    ? workerTimedOut(currentIssue, turnResult.left.message)
                    : workerFailed(currentIssue, turnResult.left.message)
                }

                if (turnResult.right.status !== "completed") {
                  return workerFailed(currentIssue, turnResult.right.message ?? turnResult.right.status)
                }

                const refreshed = yield* Effect.either(fetchIssueStatesByIds(workflow.config.tracker, [currentIssue.id]))
                if (Either.isLeft(refreshed)) {
                  return workerFailed(
                    currentIssue,
                    "_tag" in refreshed.left ? refreshed.left._tag : "issue state refresh error"
                  )
                }

                currentIssue = refreshed.right[0] ?? currentIssue
                if (!isActiveState(workflow.config.tracker, currentIssue.state)) {
                  break
                }
              }

              return workerSucceeded(currentIssue)
            })
          )
        }),
      (workspacePath) => finalizeWorkspaceAttempt(workflow.config, workspacePath)
    )
  }).pipe(
    Effect.catchAll((error) =>
      Effect.succeed(workerFailed(issue, "_tag" in error ? error._tag : "worker attempt failed"))
    )
  )
