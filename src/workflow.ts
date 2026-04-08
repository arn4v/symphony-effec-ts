import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { Context, Effect, Layer, Ref, Runtime, Scope } from "effect"
import { parseDocument } from "yaml"

import {
  AgentConfig,
  CodexConfig,
  LoadedWorkflow,
  ServiceConfig,
  TrackerConfig,
  WorkflowDefinition,
  fallbackPrompt,
  normalizeState
} from "./domain.js"
import {
  ConfigValidationError,
  MissingTrackerApiKeyError,
  MissingTrackerProjectSlugError,
  MissingWorkflowFileError,
  UnsupportedTrackerKindError,
  WorkflowFrontMatterNotAMapError,
  WorkflowParseError
} from "./errors.js"
import { SymphonyLogger } from "./logger.js"

interface WorkflowStoreService {
  readonly path: string
  readonly getCurrent: Effect.Effect<LoadedWorkflow>
  readonly reload: Effect.Effect<
    LoadedWorkflow,
    MissingWorkflowFileError | WorkflowParseError | WorkflowFrontMatterNotAMapError
  >
  readonly watch: (emitReload: (workflow: LoadedWorkflow) => Effect.Effect<void>) => Effect.Effect<void, never, Scope.Scope>
}

export class WorkflowStore extends Context.Tag("Symphony/WorkflowStore")<WorkflowStore, WorkflowStoreService>() {}

const defaultTrackerEndpoint = "https://api.linear.app/graphql"
const defaultWorkspaceRoot = path.join(os.tmpdir(), "symphony_workspaces")

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const asRecord = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {})

const readString = (value: unknown): string | null => {
  if (typeof value !== "string") {
    return null
  }

  return value
}

const readScript = (value: unknown): string | null => {
  const text = readString(value)
  if (text === null || text.trim().length === 0) {
    return null
  }

  return text
}

const readInteger = (value: unknown): number | null => {
  if (typeof value === "number" && Number.isInteger(value)) {
    return value
  }

  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    return Number.parseInt(value, 10)
  }

  return null
}

const withPositiveFallback = (value: unknown, fallback: number): number => {
  const parsed = readInteger(value)
  if (parsed === null || parsed <= 0) {
    return fallback
  }

  return parsed
}

const readStringArray = (value: unknown, fallback: ReadonlyArray<string>): ReadonlyArray<string> => {
  if (!Array.isArray(value)) {
    return fallback
  }

  const entries = value.flatMap((entry) => (typeof entry === "string" ? [entry] : []))
  return entries.length === 0 ? fallback : entries
}

const resolveEnvToken = (value: string, env: NodeJS.ProcessEnv): string | null => {
  if (!value.startsWith("$")) {
    return value
  }

  const name = value.slice(1)
  if (name.length === 0) {
    return null
  }

  const resolved = env[name]
  if (resolved === undefined || resolved.trim().length === 0) {
    return null
  }

  return resolved
}

const hasPathSeparator = (value: string): boolean => value.includes("/") || value.includes("\\")

const expandPath = (value: string, env: NodeJS.ProcessEnv, cwd: string): string | null => {
  const envResolved = resolveEnvToken(value, env)
  if (envResolved === null) {
    return null
  }

  const homeExpanded = envResolved.startsWith("~")
    ? path.join(os.homedir(), envResolved.slice(1))
    : envResolved

  if (!hasPathSeparator(homeExpanded) && !envResolved.startsWith("~")) {
    return homeExpanded
  }

  return path.resolve(cwd, homeExpanded)
}

const splitFrontMatter = (source: string): { readonly frontMatter: string | null; readonly body: string } => {
  const lines = source.split(/\r?\n/)
  if (lines[0] !== "---") {
    return {
      frontMatter: null,
      body: source
    }
  }

  const endIndex = lines.findIndex((line, index) => index > 0 && line === "---")
  if (endIndex === -1) {
    return {
      frontMatter: "__invalid__",
      body: ""
    }
  }

  return {
    frontMatter: lines.slice(1, endIndex).join("\n"),
    body: lines.slice(endIndex + 1).join("\n")
  }
}

export const loadWorkflowDefinition = (
  workflowPath: string
): Effect.Effect<WorkflowDefinition, MissingWorkflowFileError | WorkflowParseError | WorkflowFrontMatterNotAMapError> =>
  Effect.gen(function* () {
    const source = yield* Effect.tryPromise({
      try: () => fs.promises.readFile(workflowPath, "utf8"),
      catch: (cause) => {
        if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") {
          return new MissingWorkflowFileError({
            path: workflowPath
          })
        }

        return new WorkflowParseError({
          path: workflowPath,
          message: cause instanceof Error ? cause.message : String(cause)
        })
      }
    })

    const split = splitFrontMatter(source)
    if (split.frontMatter === "__invalid__") {
      return yield* new WorkflowParseError({
        path: workflowPath,
        message: "Unterminated YAML front matter"
      })
    }

    if (split.frontMatter === null) {
      return {
        path: workflowPath,
        config: {},
        promptTemplate: source.trim().length === 0 ? fallbackPrompt : source.trim()
      }
    }

    const parsed = parseDocument(split.frontMatter, {
      prettyErrors: false
    })
    if (parsed.errors.length > 0) {
      return yield* new WorkflowParseError({
        path: workflowPath,
        message: parsed.errors.map((error) => error.message).join("; ")
      })
    }

    const config = parsed.toJSON()
    if (!isRecord(config)) {
      return yield* new WorkflowFrontMatterNotAMapError({
        path: workflowPath
      })
    }

    return {
      path: workflowPath,
      config,
      promptTemplate: split.body.trim()
    }
  })

const buildTrackerConfig = (
  root: Record<string, unknown>,
  env: NodeJS.ProcessEnv
): TrackerConfig => {
  const tracker = asRecord(root.tracker)
  const kind = readString(tracker.kind)
  const apiKeyValue = readString(tracker.api_key)
  const activeStates = readStringArray(tracker.active_states, ["Todo", "In Progress"])
  const terminalStates = readStringArray(tracker.terminal_states, [
    "Closed",
    "Cancelled",
    "Canceled",
    "Duplicate",
    "Done"
  ])

  return {
    kind,
    endpoint: readString(tracker.endpoint) ?? defaultTrackerEndpoint,
    apiKey: apiKeyValue === null ? env.LINEAR_API_KEY?.trim() ?? null : resolveEnvToken(apiKeyValue, env),
    projectSlug: readString(tracker.project_slug),
    activeStates,
    terminalStates,
    normalizedActiveStates: new Set(activeStates.map(normalizeState)),
    normalizedTerminalStates: new Set(terminalStates.map(normalizeState))
  }
}

const buildAgentConfig = (root: Record<string, unknown>): AgentConfig => {
  const agent = asRecord(root.agent)
  const stateLimits = asRecord(agent.max_concurrent_agents_by_state)
  const pairs = Object.entries(stateLimits).flatMap(([state, value]) => {
    const parsed = readInteger(value)
    if (parsed === null || parsed <= 0) {
      return []
    }

    return [[normalizeState(state), parsed] as const]
  })

  return {
    maxConcurrentAgents: withPositiveFallback(agent.max_concurrent_agents, 10),
    maxConcurrentAgentsByState: new Map(pairs),
    maxRetryBackoffMs: withPositiveFallback(agent.max_retry_backoff_ms, 300_000),
    maxTurns: withPositiveFallback(agent.max_turns, 20)
  }
}

const buildCodexConfig = (root: Record<string, unknown>): CodexConfig => {
  const codex = asRecord(root.codex)
  const turnSandboxPolicy = codex.turn_sandbox_policy

  return {
    command: readString(codex.command)?.trim() || "codex app-server",
    approvalPolicy: codex.approval_policy ?? "never",
    threadSandbox: codex.thread_sandbox ?? "workspace-write",
    turnSandboxPolicy:
      isRecord(turnSandboxPolicy)
        ? turnSandboxPolicy
        : {
            type: "workspaceWrite",
            networkAccess: false
          },
    turnTimeoutMs: withPositiveFallback(codex.turn_timeout_ms, 3_600_000),
    readTimeoutMs: withPositiveFallback(codex.read_timeout_ms, 5_000),
    stallTimeoutMs: readInteger(codex.stall_timeout_ms) ?? 300_000
  }
}

export const buildServiceConfig = (
  definition: WorkflowDefinition,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd()
): ServiceConfig => {
  const root = asRecord(definition.config)
  const polling = asRecord(root.polling)
  const workspace = asRecord(root.workspace)
  const hooks = asRecord(root.hooks)

  return {
    workflowPath: definition.path,
    tracker: buildTrackerConfig(root, env),
    polling: {
      intervalMs: withPositiveFallback(polling.interval_ms, 30_000)
    },
    workspace: {
      root: expandPath(readString(workspace.root) ?? defaultWorkspaceRoot, env, cwd) ?? defaultWorkspaceRoot
    },
    hooks: {
      afterCreate: readScript(hooks.after_create),
      beforeRun: readScript(hooks.before_run),
      afterRun: readScript(hooks.after_run),
      beforeRemove: readScript(hooks.before_remove),
      timeoutMs: withPositiveFallback(hooks.timeout_ms, 60_000)
    },
    agent: buildAgentConfig(root),
    codex: buildCodexConfig(root)
  }
}

export const loadWorkflow = (
  workflowPath: string,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd()
): Effect.Effect<LoadedWorkflow, MissingWorkflowFileError | WorkflowParseError | WorkflowFrontMatterNotAMapError> =>
  Effect.map(loadWorkflowDefinition(workflowPath), (definition) => ({
    definition,
    config: buildServiceConfig(definition, env, cwd)
  }))

export const validateDispatchConfig = (
  config: ServiceConfig
): Effect.Effect<void, ConfigValidationError | UnsupportedTrackerKindError | MissingTrackerApiKeyError | MissingTrackerProjectSlugError> =>
  Effect.gen(function* () {
    if (config.tracker.kind === null || config.tracker.kind !== "linear") {
      return yield* new UnsupportedTrackerKindError({
        kind: config.tracker.kind
      })
    }

    if (config.tracker.apiKey === null || config.tracker.apiKey.trim().length === 0) {
      return yield* new MissingTrackerApiKeyError()
    }

    if (config.tracker.projectSlug === null || config.tracker.projectSlug.trim().length === 0) {
      return yield* new MissingTrackerProjectSlugError()
    }

    if (config.codex.command.trim().length === 0) {
      return yield* new ConfigValidationError({
        message: "codex.command must be non-empty"
      })
    }
  })

const makeWorkflowStore = (
  workflowPath: string,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd()
): Effect.Effect<
  WorkflowStoreService,
  MissingWorkflowFileError | WorkflowParseError | WorkflowFrontMatterNotAMapError,
  SymphonyLogger
> =>
  Effect.gen(function* () {
    const logger = yield* SymphonyLogger
    const initial = yield* loadWorkflow(workflowPath, env, cwd)
    const current = yield* Ref.make(initial)

    const reload = loadWorkflow(workflowPath, env, cwd).pipe(
      Effect.tap((workflow) =>
        Ref.set(current, workflow).pipe(
          Effect.zipRight(
            logger.info("workflow reloaded", {
              workflow_path: workflowPath
            })
          )
        )
      )
    )

    return {
      path: workflowPath,
      getCurrent: Ref.get(current),
      reload,
      watch: (emitReload) =>
        Effect.gen(function* () {
          const runtime = yield* Effect.runtime<never>()
          const directory = path.dirname(workflowPath)
          const fileName = path.basename(workflowPath)
          yield* Effect.acquireRelease(
            Effect.sync(() =>
              fs.watch(directory, { persistent: false }, (eventType, changedFile) => {
                if (changedFile !== null && changedFile !== fileName) {
                  return
                }

                Runtime.runFork(runtime)(
                  reload.pipe(
                    Effect.flatMap(emitReload),
                    Effect.catchAll((error) =>
                      logger.error("workflow reload failed", {
                        event_type: eventType,
                        workflow_path: workflowPath,
                        error: JSON.stringify(error)
                      })
                    )
                  )
                )
              })
            ),
            (watcher) =>
              Effect.sync(() => {
                watcher.close()
              })
          )
        })
    }
  })

export const WorkflowStoreLive = (workflowPath: string): Layer.Layer<
  WorkflowStore,
  MissingWorkflowFileError | WorkflowParseError | WorkflowFrontMatterNotAMapError,
  SymphonyLogger
> => Layer.effect(WorkflowStore, makeWorkflowStore(workflowPath))

export const currentWorkflow = Effect.flatMap(WorkflowStore, (store) => store.getCurrent)
