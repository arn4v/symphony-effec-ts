import path from "node:path"

import { Cause, Effect, Exit, Fiber, Layer } from "effect"

import { CodexClientLive } from "./codex.js"
import { LoggerLive } from "./logger.js"
import { startOrchestrator } from "./orchestrator.js"
import { TrackerClientLive } from "./tracker.js"
import { WorkflowStoreLive } from "./workflow.js"
import { WorkspaceManagerLive } from "./workspace.js"

const parseArgs = (args: ReadonlyArray<string>): string => {
  const positional = args.filter((arg) => !arg.startsWith("-"))
  return positional[0] ?? path.join(process.cwd(), "WORKFLOW.md")
}

const waitForShutdownSignal: Effect.Effect<void> = Effect.async<void>((resume) => {
  const onSignal = (): void => {
    resume(Effect.void)
  }

  process.once("SIGINT", onSignal)
  process.once("SIGTERM", onSignal)

  return Effect.sync(() => {
    process.off("SIGINT", onSignal)
    process.off("SIGTERM", onSignal)
  })
})

const workflowPath = parseArgs(process.argv.slice(2))

const loggerLayer = LoggerLive

const live = Layer.mergeAll(
  loggerLayer,
  WorkflowStoreLive(workflowPath).pipe(Layer.provide(loggerLayer)),
  TrackerClientLive,
  WorkspaceManagerLive.pipe(Layer.provide(loggerLayer)),
  CodexClientLive.pipe(Layer.provide(loggerLayer))
)

const program = Effect.scoped(
  Effect.gen(function* () {
    const orchestratorFiber = yield* Effect.fork(startOrchestrator())
    yield* Effect.raceFirst(
      Fiber.join(orchestratorFiber),
      waitForShutdownSignal.pipe(
        Effect.zipRight(Fiber.interrupt(orchestratorFiber))
      )
    )
  })
)

const exit = await Effect.runPromiseExit(program.pipe(Effect.provide(live)))

if (Exit.isFailure(exit)) {
  process.stderr.write(`${Cause.pretty(exit.cause)}\n`)
  process.exitCode = 1
}
