import path from "node:path"
import { spawn } from "node:child_process"

import { Context, Effect, Layer, Scope } from "effect"

import { CodexConfig, CodexEvent, CodexUsage, emptyUsage } from "./domain.js"
import { CodexClientError, CodexClientErrorCode } from "./errors.js"
import { SymphonyLogger } from "./logger.js"

interface TurnCompletion {
  readonly threadId: string
  readonly turnId: string
  readonly status: "completed" | "failed" | "interrupted"
  readonly message: string | null
}

interface CodexSession {
  readonly threadId: string
  readonly pid: string | null
  readonly startTurn: (input: string, title: string) => Effect.Effect<TurnCompletion, CodexClientError>
}

interface CodexClientService {
  readonly startSession: (
    config: CodexConfig,
    workspacePath: string,
    onEvent: (event: CodexEvent) => Effect.Effect<void>
  ) => Effect.Effect<CodexSession, CodexClientError, Scope.Scope>
}

export class CodexClient extends Context.Tag("Symphony/CodexClient")<CodexClient, CodexClientService>() {}

interface PendingRequest {
  readonly resolve: (value: unknown) => void
  readonly reject: (error: CodexClientError) => void
  readonly timer: NodeJS.Timeout
}

interface PendingTurn {
  readonly promise: Promise<TurnCompletion>
  readonly resolve: (value: TurnCompletion) => void
  readonly reject: (error: CodexClientError) => void
  turnId: string | null
  settled: boolean
}

const maxLineBytes = 10 * 1024 * 1024

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const readString = (value: unknown): string | null => (typeof value === "string" ? value : null)

const readNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null

const toMessage = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause))

const makeError = (code: CodexClientErrorCode, message: string): CodexClientError =>
  new CodexClientError({
    code,
    message
  })

const usageFromBreakdown = (value: unknown): CodexUsage | null => {
  if (!isRecord(value)) {
    return null
  }

  const inputTokens = readNumber(value.inputTokens)
  const outputTokens = readNumber(value.outputTokens)
  const totalTokens = readNumber(value.totalTokens)
  if (inputTokens === null || outputTokens === null || totalTokens === null) {
    return null
  }

  return {
    inputTokens,
    outputTokens,
    totalTokens
  }
}

const extractUsage = (value: unknown): CodexUsage | null => {
  if (!isRecord(value)) {
    return null
  }

  if (isRecord(value.tokenUsage)) {
    const fromTotal = usageFromBreakdown(value.tokenUsage.total)
    if (fromTotal !== null) {
      return fromTotal
    }
  }

  return (
    usageFromBreakdown(value.total_token_usage) ??
    usageFromBreakdown(value.totalTokenUsage) ??
    usageFromBreakdown(value.usage)
  )
}

const extractRateLimits = (value: unknown): Readonly<Record<string, unknown>> | null =>
  isRecord(value) && isRecord(value.rateLimits) ? value.rateLimits : null

const extractNestedTurn = (value: unknown): Record<string, unknown> | null =>
  isRecord(value) && isRecord(value.turn) ? value.turn : null

const extractThreadId = (value: unknown): string | null => {
  if (!isRecord(value)) {
    return null
  }

  return readString(value.threadId) ?? (isRecord(value.thread) ? readString(value.thread.id) : null)
}

const extractTurnId = (value: unknown): string | null => {
  if (!isRecord(value)) {
    return null
  }

  return readString(value.turnId) ?? (extractNestedTurn(value) === null ? null : readString(extractNestedTurn(value)?.id))
}

const extractMessage = (value: unknown): string | null => {
  if (!isRecord(value)) {
    return null
  }

  const direct =
    readString(value.message) ??
    readString(value.delta) ??
    readString(value.text) ??
    readString(value.title) ??
    readString(value.description)
  if (direct !== null) {
    return direct
  }

  const turn = extractNestedTurn(value)
  if (turn !== null) {
    const nested = readString(turn.message)
    if (nested !== null) {
      return nested
    }
  }

  return null
}

const extractTurnStatus = (value: unknown): TurnCompletion["status"] | null => {
  if (!isRecord(value)) {
    return null
  }

  const turn = extractNestedTurn(value)
  const status = turn === null ? readString(value.status) : readString(turn.status)
  if (status === "completed" || status === "failed" || status === "interrupted") {
    return status
  }

  return null
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms)
  })

const makePendingTurn = (): PendingTurn => {
  let resolve!: (value: TurnCompletion) => void
  let reject!: (error: CodexClientError) => void
  const promise = new Promise<TurnCompletion>((res, rej) => {
    resolve = res
    reject = rej
  })

  return {
    promise,
    resolve,
    reject,
    turnId: null,
    settled: false
  }
}

const makeCodexClient = Effect.gen(function* () {
  const logger = yield* SymphonyLogger

  const startSession = (
    config: CodexConfig,
    workspacePath: string,
    onEvent: (event: CodexEvent) => Effect.Effect<void>
  ): Effect.Effect<CodexSession, CodexClientError, Scope.Scope> =>
    Effect.acquireRelease(
      Effect.gen(function* () {
        if (!path.isAbsolute(workspacePath)) {
          return yield* makeError("invalid_workspace_cwd", `workspace path must be absolute: ${workspacePath}`)
        }

        const child = yield* Effect.try({
          try: () =>
            spawn("bash", ["-lc", config.command], {
              cwd: workspacePath,
              stdio: ["pipe", "pipe", "pipe"]
            }),
          catch: (cause) => {
            if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") {
              return makeError("codex_not_found", cause.message)
            }

            return makeError("response_error", toMessage(cause))
          }
        })

        if (child.stdin === null || child.stdout === null || child.stderr === null) {
          return yield* makeError("response_error", "codex process missing stdio pipes")
        }

        const pid = child.pid === undefined ? null : String(child.pid)
        const pendingRequests = new Map<string, PendingRequest>()
        let currentTurn: PendingTurn | null = null
        let closed = false
        let stdoutBuffer = ""
        const exitPromise = new Promise<void>((resolve) => {
          child.once("exit", () => {
            resolve()
          })
        })

        const emit = (event: CodexEvent): void => {
          Effect.runFork(onEvent(event))
        }

        const baseEvent = (
          event: string,
          overrides: Partial<CodexEvent> = {}
        ): CodexEvent => ({
          event,
          timestamp: new Date(),
          codexAppServerPid: pid,
          threadId: overrides.threadId ?? null,
          turnId: overrides.turnId ?? null,
          sessionId: overrides.sessionId ?? null,
          message: overrides.message ?? null,
          usage: overrides.usage ?? null,
          rateLimits: overrides.rateLimits ?? null
        })

        const rejectAll = (error: CodexClientError): void => {
          for (const pending of pendingRequests.values()) {
            clearTimeout(pending.timer)
            pending.reject(error)
          }

          pendingRequests.clear()

          if (currentTurn !== null && !currentTurn.settled) {
            currentTurn.settled = true
            currentTurn.reject(error)
          }
        }

        const close = async (): Promise<void> => {
          if (closed) {
            return
          }

          closed = true
          rejectAll(makeError("port_exit", "codex app-server stopped"))

          if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGTERM")
            await Promise.race([exitPromise, sleep(300)])
          }

          if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGKILL")
            await Promise.race([exitPromise, sleep(300)])
          }
        }

        const send = (payload: Record<string, unknown>): void => {
          child.stdin.write(`${JSON.stringify(payload)}\n`)
        }

        const request = (method: string, params: Record<string, unknown> | undefined, timeoutMs: number): Promise<unknown> =>
          new Promise((resolve, reject) => {
            const id = String(pendingRequests.size + Date.now() + Math.random())
            const timer = setTimeout(() => {
              pendingRequests.delete(id)
              reject(makeError("response_timeout", `${method} timed out after ${timeoutMs}ms`))
            }, timeoutMs)

            pendingRequests.set(id, {
              resolve: (value) => {
                clearTimeout(timer)
                resolve(value)
              },
              reject: (error) => {
                clearTimeout(timer)
                reject(error)
              },
              timer
            })

            send(
              params === undefined
                ? {
                    id,
                    method
                  }
                : {
                    id,
                    method,
                    params
                  }
            )
          })

        const respond = (id: string, result: Record<string, unknown>): void => {
          send({
            id,
            result
          })
        }

        const handleTurnCompleted = (params: unknown): void => {
          const threadId = extractThreadId(params)
          const turnId = extractTurnId(params)
          const status = extractTurnStatus(params)
          const message = extractMessage(params)
          const usage = extractUsage(params)

          emit(
            baseEvent(status === "completed" ? "turn_completed" : "turn_failed", {
              threadId,
              turnId,
              sessionId: threadId !== null && turnId !== null ? `${threadId}-${turnId}` : null,
              message,
              usage
            })
          )

          if (currentTurn === null || currentTurn.settled || threadId === null || turnId === null || status === null) {
            return
          }

          currentTurn.turnId = turnId
          currentTurn.settled = true
          currentTurn.resolve({
            threadId,
            turnId,
            status,
            message
          })
        }

        const handleNotification = (method: string, params: unknown): void => {
          if (method === "turn/completed") {
            handleTurnCompleted(params)
            return
          }

          if (method === "thread/tokenUsage/updated") {
            emit(
              baseEvent("token_usage_updated", {
                threadId: extractThreadId(params),
                turnId: extractTurnId(params),
                sessionId:
                  extractThreadId(params) !== null && extractTurnId(params) !== null
                    ? `${extractThreadId(params)}-${extractTurnId(params)}`
                    : null,
                usage: extractUsage(params)
              })
            )
            return
          }

          if (method === "account/rateLimits/updated") {
            emit(
              baseEvent("rate_limits_updated", {
                rateLimits: extractRateLimits(params)
              })
            )
            return
          }

          if (method === "turn/started") {
            const threadId = extractThreadId(params)
            const turnId = extractTurnId(params)
            if (currentTurn !== null && !currentTurn.settled && turnId !== null) {
              currentTurn.turnId = turnId
            }

            emit(
              baseEvent("turn_started", {
                threadId,
                turnId,
                sessionId: threadId !== null && turnId !== null ? `${threadId}-${turnId}` : null
              })
            )
            return
          }

          emit(
            baseEvent("notification", {
              threadId: extractThreadId(params),
              turnId: extractTurnId(params),
              sessionId:
                extractThreadId(params) !== null && extractTurnId(params) !== null
                  ? `${extractThreadId(params)}-${extractTurnId(params)}`
                  : null,
              message: extractMessage(params) ?? method,
              usage: extractUsage(params),
              rateLimits: extractRateLimits(params)
            })
          )
        }

        const handleServerRequest = async (id: string, method: string, params: unknown): Promise<void> => {
          if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
            respond(id, {
              decision: "acceptForSession"
            })
            emit(
              baseEvent("approval_auto_approved", {
                threadId: extractThreadId(params),
                turnId: extractTurnId(params),
                message: method
              })
            )
            return
          }

          if (method === "item/tool/call") {
            respond(id, {
              success: false,
              contentItems: [
                {
                  type: "inputText",
                  text: "unsupported_tool_call"
                }
              ]
            })
            emit(
              baseEvent("unsupported_tool_call", {
                threadId: extractThreadId(params),
                turnId: extractTurnId(params),
                message: isRecord(params) ? readString(params.tool) ?? method : method
              })
            )
            return
          }

          if (method === "item/tool/requestUserInput") {
            respond(id, {
              answers: {}
            })
            emit(
              baseEvent("turn_input_required", {
                threadId: extractThreadId(params),
                turnId: extractTurnId(params),
                message: method
              })
            )

            if (currentTurn !== null && !currentTurn.settled) {
              currentTurn.settled = true
              currentTurn.reject(makeError("turn_input_required", "turn requested user input"))
            }

            return
          }

          if (method === "item/permissions/requestApproval") {
            respond(id, {
              permissions: {},
              scope: "turn"
            })
            return
          }

          if (method === "mcpServer/elicitation/request") {
            respond(id, {
              action: "cancel"
            })
            return
          }
        }

        const handleLine = (line: string): void => {
          if (line.trim().length === 0) {
            return
          }

          let payload: unknown
          try {
            payload = JSON.parse(line)
          } catch (error) {
            emit(
              baseEvent("malformed", {
                message: line.slice(0, 200)
              })
            )
            return
          }

          if (!isRecord(payload)) {
            return
          }

          const id = readString(payload.id)
          const method = readString(payload.method)

          if (id !== null && method !== null) {
            void handleServerRequest(id, method, payload.params)
            return
          }

          if (id !== null) {
            const pending = pendingRequests.get(id)
            if (pending === undefined) {
              return
            }

            pendingRequests.delete(id)
            if ("error" in payload && payload.error !== undefined) {
              pending.reject(makeError("response_error", JSON.stringify(payload.error)))
              return
            }

            pending.resolve(payload.result)
            return
          }

          if (method !== null) {
            handleNotification(method, payload.params)
          }
        }

        child.stdout.on("data", (chunk) => {
          stdoutBuffer = `${stdoutBuffer}${chunk.toString()}`
          if (Buffer.byteLength(stdoutBuffer) > maxLineBytes) {
            emit(
              baseEvent("malformed", {
                message: "stdout line exceeded maximum size"
              })
            )
            stdoutBuffer = ""
            return
          }

          while (true) {
            const newlineIndex = stdoutBuffer.indexOf("\n")
            if (newlineIndex === -1) {
              return
            }

            const line = stdoutBuffer.slice(0, newlineIndex).replace(/\r$/, "")
            stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1)
            handleLine(line)
          }
        })

        child.stderr.on("data", (chunk) => {
          void Effect.runFork(
            logger.debug("codex stderr", {
              codex_app_server_pid: pid,
              message: chunk.toString().trim()
            })
          )
        })

        child.on("error", (error) => {
          rejectAll(makeError("port_exit", error.message))
        })

        child.on("exit", (code, signal) => {
          rejectAll(makeError("port_exit", `codex exited code=${code ?? "null"} signal=${signal ?? "null"}`))
        })

        const initializeResult = yield* Effect.tryPromise({
          try: () =>
            request("initialize", {
              clientInfo: {
                name: "symphony-effect",
                version: "0.1.0"
              },
              capabilities: {}
            }, config.readTimeoutMs),
          catch: (cause) => (cause instanceof CodexClientError ? cause : makeError("response_error", toMessage(cause)))
        })

        void initializeResult
        send({
          method: "initialized",
          params: {}
        })

        const threadStartResponse = yield* Effect.tryPromise({
          try: () =>
            request(
              "thread/start",
              {
                approvalPolicy: config.approvalPolicy,
                sandbox: config.threadSandbox,
                cwd: workspacePath,
                serviceName: "symphony-effect",
                personality: "pragmatic"
              },
              config.readTimeoutMs
            ),
          catch: (cause) => (cause instanceof CodexClientError ? cause : makeError("response_error", toMessage(cause)))
        })

        const threadId = extractThreadId(threadStartResponse)
        if (threadId === null) {
          return yield* makeError("response_error", "thread/start response missing thread id")
        }

        emit(
          baseEvent("session_started", {
            threadId
          })
        )

        return {
          close,
          session: {
            threadId,
            pid,
            startTurn: (input: string, title: string) =>
              Effect.tryPromise({
                try: async () => {
                  if (currentTurn !== null && !currentTurn.settled) {
                    throw makeError("response_error", "turn already in progress")
                  }

                  currentTurn = makePendingTurn()
                  const turnStartResponse = await request(
                    "turn/start",
                    {
                      threadId,
                      input: [
                        {
                          type: "text",
                          text: input
                        }
                      ],
                      cwd: workspacePath,
                      title,
                      approvalPolicy: config.approvalPolicy,
                      sandboxPolicy: config.turnSandboxPolicy
                    },
                    config.readTimeoutMs
                  )

                  const responseTurnId = extractTurnId(turnStartResponse)
                  if (responseTurnId !== null && currentTurn !== null) {
                    currentTurn.turnId = responseTurnId
                  }

                  emit(
                    baseEvent("turn_started", {
                      threadId,
                      turnId: responseTurnId,
                      sessionId: responseTurnId === null ? null : `${threadId}-${responseTurnId}`
                    })
                  )

                  const completion = await Promise.race([
                    currentTurn.promise,
                    sleep(config.turnTimeoutMs).then(() => {
                      throw makeError("turn_timeout", `turn timed out after ${config.turnTimeoutMs}ms`)
                    })
                  ])

                  return completion
                },
                catch: (cause) =>
                  cause instanceof CodexClientError ? cause : makeError("response_error", toMessage(cause))
              })
          }
        }
      }),
      ({ close }) =>
        Effect.ignore(
          Effect.tryPromise({
            try: () => close(),
            catch: () => undefined
          })
        )
    ).pipe(Effect.map(({ session }) => session))

  return {
    startSession
  }
})

export const CodexClientLive = Layer.effect(CodexClient, makeCodexClient)

export const startCodexSession = (
  config: CodexConfig,
  workspacePath: string,
  onEvent: (event: CodexEvent) => Effect.Effect<void>
) => Effect.flatMap(CodexClient, (client) => client.startSession(config, workspacePath, onEvent))

export const sessionUsageOrZero = (event: CodexEvent): CodexUsage => event.usage ?? emptyUsage
