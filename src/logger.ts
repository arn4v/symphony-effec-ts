import { Context, Effect, Layer } from "effect"

export interface LogContext {
  readonly [key: string]: string | number | boolean | null | undefined
}

export interface LoggerService {
  readonly debug: (message: string, context?: LogContext) => Effect.Effect<void>
  readonly info: (message: string, context?: LogContext) => Effect.Effect<void>
  readonly warn: (message: string, context?: LogContext) => Effect.Effect<void>
  readonly error: (message: string, context?: LogContext) => Effect.Effect<void>
}

export class SymphonyLogger extends Context.Tag("Symphony/Logger")<SymphonyLogger, LoggerService>() {}

const formatValue = (value: string | number | boolean | null | undefined): string => {
  if (value === undefined) {
    return "undefined"
  }

  if (value === null) {
    return "null"
  }

  if (typeof value === "number" || typeof value === "boolean") {
    return String(value)
  }

  return JSON.stringify(value)
}

const renderLine = (level: string, message: string, context: LogContext | undefined): string => {
  const head = [
    `ts=${new Date().toISOString()}`,
    `level=${level}`,
    `msg=${formatValue(message)}`
  ]

  const tail =
    context === undefined
      ? []
      : Object.entries(context)
          .filter((entry) => entry[1] !== undefined)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, value]) => `${key}=${formatValue(value)}`)

  return [...head, ...tail].join(" ")
}

const write = (level: string, message: string, context?: LogContext): Effect.Effect<void> =>
  Effect.sync(() => {
    process.stderr.write(`${renderLine(level, message, context)}\n`)
  })

export const LoggerLive = Layer.succeed(SymphonyLogger, {
  debug: (message, context) => write("debug", message, context),
  info: (message, context) => write("info", message, context),
  warn: (message, context) => write("warn", message, context),
  error: (message, context) => write("error", message, context)
})

export const logDebug = (message: string, context?: LogContext): Effect.Effect<void, never, SymphonyLogger> =>
  Effect.flatMap(SymphonyLogger, (logger) => logger.debug(message, context))

export const logInfo = (message: string, context?: LogContext): Effect.Effect<void, never, SymphonyLogger> =>
  Effect.flatMap(SymphonyLogger, (logger) => logger.info(message, context))

export const logWarn = (message: string, context?: LogContext): Effect.Effect<void, never, SymphonyLogger> =>
  Effect.flatMap(SymphonyLogger, (logger) => logger.warn(message, context))

export const logError = (message: string, context?: LogContext): Effect.Effect<void, never, SymphonyLogger> =>
  Effect.flatMap(SymphonyLogger, (logger) => logger.error(message, context))
