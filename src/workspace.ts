import fs from "node:fs"
import path from "node:path"
import { spawn } from "node:child_process"

import { Context, Effect, Layer } from "effect"

import { ServiceConfig, Workspace, sanitizeWorkspaceKey } from "./domain.js"
import { HookExecutionError, InvalidWorkspacePathError, WorkspacePreparationError } from "./errors.js"
import { SymphonyLogger } from "./logger.js"

interface WorkspaceManagerService {
  readonly workspacePathFor: (config: ServiceConfig, issueIdentifier: string) => string
  readonly ensureWorkspace: (
    config: ServiceConfig,
    issueIdentifier: string
  ) => Effect.Effect<Workspace, InvalidWorkspacePathError | WorkspacePreparationError | HookExecutionError>
  readonly prepareForAttempt: (
    config: ServiceConfig,
    workspacePath: string
  ) => Effect.Effect<void, InvalidWorkspacePathError | WorkspacePreparationError | HookExecutionError>
  readonly finalizeAttempt: (config: ServiceConfig, workspacePath: string) => Effect.Effect<void>
  readonly removeWorkspace: (config: ServiceConfig, issueIdentifier: string) => Effect.Effect<void>
}

export class WorkspaceManager extends Context.Tag("Symphony/WorkspaceManager")<
  WorkspaceManager,
  WorkspaceManagerService
>() {}

const tempArtifacts = ["tmp", ".elixir_ls"]

const resolveWorkspaceRoot = (config: ServiceConfig): string => path.resolve(config.workspace.root)

const ensureContainedPath = (
  root: string,
  target: string
): Effect.Effect<string, InvalidWorkspacePathError> => {
  const resolvedRoot = path.resolve(root)
  const resolvedTarget = path.resolve(target)
  const relative = path.relative(resolvedRoot, resolvedTarget)
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
    return Effect.fail(
      new InvalidWorkspacePathError({
        root: resolvedRoot,
        path: resolvedTarget
      })
    )
  }

  return Effect.succeed(resolvedTarget)
}

const toErrorMessage = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause))

const truncate = (value: string): string => (value.length <= 2000 ? value : `${value.slice(0, 2000)}...`)

const runHook = (
  hook: string,
  script: string | null,
  cwd: string,
  timeoutMs: number
): Effect.Effect<void, HookExecutionError> =>
  script === null
    ? Effect.void
    : Effect.tryPromise({
        try: () =>
          new Promise<void>((resolve, reject) => {
            const child = spawn("sh", ["-lc", script], {
              cwd,
              stdio: ["ignore", "pipe", "pipe"]
            })

            let stdout = ""
            let stderr = ""
            let finished = false

            const timer = setTimeout(() => {
              if (finished) {
                return
              }

              finished = true
              child.kill("SIGTERM")
              reject(
                new HookExecutionError({
                  hook,
                  message: `${hook} timed out after ${timeoutMs}ms`
                })
              )
            }, timeoutMs)

            child.stdout.on("data", (chunk) => {
              stdout = truncate(`${stdout}${chunk.toString()}`)
            })

            child.stderr.on("data", (chunk) => {
              stderr = truncate(`${stderr}${chunk.toString()}`)
            })

            child.on("error", (error) => {
              if (finished) {
                return
              }

              finished = true
              clearTimeout(timer)
              reject(
                new HookExecutionError({
                  hook,
                  message: error.message
                })
              )
            })

            child.on("exit", (code, signal) => {
              if (finished) {
                return
              }

              finished = true
              clearTimeout(timer)
              if (code === 0) {
                resolve()
                return
              }

              reject(
                new HookExecutionError({
                  hook,
                  message: `exit=${code ?? "null"} signal=${signal ?? "null"} stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)}`
                })
              )
            })
          }),
        catch: (cause) =>
          cause instanceof HookExecutionError
            ? cause
            : new HookExecutionError({
                hook,
                message: toErrorMessage(cause)
              })
      })

const makeWorkspaceManager = Effect.gen(function* () {
  const logger = yield* SymphonyLogger

  const workspacePathFor = (config: ServiceConfig, issueIdentifier: string): string =>
    path.resolve(resolveWorkspaceRoot(config), sanitizeWorkspaceKey(issueIdentifier))

  const ensureWorkspace = (
    config: ServiceConfig,
    issueIdentifier: string
  ): Effect.Effect<Workspace, InvalidWorkspacePathError | WorkspacePreparationError | HookExecutionError> =>
    Effect.gen(function* () {
      const workspaceKey = sanitizeWorkspaceKey(issueIdentifier)
      const root = resolveWorkspaceRoot(config)
      const workspacePath = yield* ensureContainedPath(root, path.join(root, workspaceKey))

      yield* Effect.tryPromise({
        try: () => fs.promises.mkdir(root, { recursive: true }),
        catch: (cause) =>
          new WorkspacePreparationError({
            message: toErrorMessage(cause)
          })
      })

      const existing = yield* Effect.tryPromise({
        try: async () => fs.promises.stat(workspacePath).catch(() => null),
        catch: (cause) =>
          new WorkspacePreparationError({
            message: toErrorMessage(cause)
          })
      })

      if (existing !== null && !existing.isDirectory()) {
        return yield* new WorkspacePreparationError({
          message: `workspace path exists and is not a directory: ${workspacePath}`
        })
      }

      const createdNow = existing === null
      if (createdNow) {
        yield* Effect.tryPromise({
          try: () => fs.promises.mkdir(workspacePath, { recursive: false }),
          catch: (cause) =>
            new WorkspacePreparationError({
              message: toErrorMessage(cause)
            })
        })
      }

      if (createdNow) {
        const afterCreateResult = yield* Effect.exit(
          runHook("after_create", config.hooks.afterCreate, workspacePath, config.hooks.timeoutMs)
        )

        if (afterCreateResult._tag === "Failure") {
          yield* Effect.ignore(
            Effect.tryPromise({
              try: () => fs.promises.rm(workspacePath, { recursive: true, force: true }),
              catch: () => new WorkspacePreparationError({ message: "ignored" })
            })
          )

          return yield* Effect.failCause(afterCreateResult.cause)
        }
      }

      yield* logger.info("workspace ready", {
        issue_identifier: issueIdentifier,
        created_now: createdNow,
        workspace_path: workspacePath
      })

      return {
        path: workspacePath,
        workspaceKey,
        createdNow
      }
    })

  const prepareForAttempt = (
    config: ServiceConfig,
    workspacePath: string
  ): Effect.Effect<void, InvalidWorkspacePathError | WorkspacePreparationError | HookExecutionError> =>
    Effect.gen(function* () {
      yield* ensureContainedPath(resolveWorkspaceRoot(config), workspacePath)

      for (const artifact of tempArtifacts) {
        yield* Effect.tryPromise({
          try: () => fs.promises.rm(path.join(workspacePath, artifact), { recursive: true, force: true }),
          catch: (cause) =>
            new WorkspacePreparationError({
              message: toErrorMessage(cause)
            })
        })
      }

      yield* runHook("before_run", config.hooks.beforeRun, workspacePath, config.hooks.timeoutMs)
    })

  const finalizeAttempt = (config: ServiceConfig, workspacePath: string): Effect.Effect<void> =>
    runHook("after_run", config.hooks.afterRun, workspacePath, config.hooks.timeoutMs).pipe(
      Effect.catchAll((error) =>
        logger.warn("after_run hook failed", {
          error: error.message,
          workspace_path: workspacePath
        })
      )
    )

  const removeWorkspace = (config: ServiceConfig, issueIdentifier: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      const workspacePath = workspacePathFor(config, issueIdentifier)
      const exists = yield* Effect.sync(() => fs.existsSync(workspacePath))

      if (!exists) {
        return
      }

      yield* runHook("before_remove", config.hooks.beforeRemove, workspacePath, config.hooks.timeoutMs).pipe(
        Effect.catchAll((error) =>
          logger.warn("before_remove hook failed", {
            error: error.message,
            workspace_path: workspacePath
          })
        )
      )

      yield* Effect.tryPromise({
        try: () => fs.promises.rm(workspacePath, { recursive: true, force: true }),
        catch: (cause) =>
          new WorkspacePreparationError({
            message: toErrorMessage(cause)
          })
      }).pipe(
        Effect.catchAll((error) =>
          logger.warn("workspace remove failed", {
            error: error.message,
            issue_identifier: issueIdentifier,
            workspace_path: workspacePath
          })
        )
      )
    })

  return {
    workspacePathFor,
    ensureWorkspace,
    prepareForAttempt,
    finalizeAttempt,
    removeWorkspace
  }
})

export const WorkspaceManagerLive = Layer.effect(WorkspaceManager, makeWorkspaceManager)

export const ensureWorkspace = (config: ServiceConfig, issueIdentifier: string) =>
  Effect.flatMap(WorkspaceManager, (workspaceManager) => workspaceManager.ensureWorkspace(config, issueIdentifier))

export const prepareWorkspaceAttempt = (config: ServiceConfig, workspacePath: string) =>
  Effect.flatMap(WorkspaceManager, (workspaceManager) => workspaceManager.prepareForAttempt(config, workspacePath))

export const finalizeWorkspaceAttempt = (config: ServiceConfig, workspacePath: string) =>
  Effect.flatMap(WorkspaceManager, (workspaceManager) => workspaceManager.finalizeAttempt(config, workspacePath))

export const removeWorkspace = (config: ServiceConfig, issueIdentifier: string) =>
  Effect.flatMap(WorkspaceManager, (workspaceManager) => workspaceManager.removeWorkspace(config, issueIdentifier))
