import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { Effect, Layer } from "effect"
import { describe, expect, it } from "vitest"

import { LoggerLive } from "../src/logger.js"
import { ServiceConfig } from "../src/domain.js"
import { WorkspaceManagerLive, ensureWorkspace, prepareWorkspaceAttempt } from "../src/workspace.js"

const makeConfig = (root: string): ServiceConfig => ({
  workflowPath: path.join(root, "WORKFLOW.md"),
  tracker: {
    kind: "linear",
    endpoint: "https://api.linear.app/graphql",
    apiKey: "token",
    projectSlug: "demo",
    activeStates: ["Todo", "In Progress"],
    terminalStates: ["Done"],
    normalizedActiveStates: new Set(["todo", "in progress"]),
    normalizedTerminalStates: new Set(["done"])
  },
  polling: {
    intervalMs: 30000
  },
  workspace: {
    root
  },
  hooks: {
    afterCreate: "echo created >> after-create.txt",
    beforeRun: null,
    afterRun: null,
    beforeRemove: null,
    timeoutMs: 60000
  },
  agent: {
    maxConcurrentAgents: 10,
    maxConcurrentAgentsByState: new Map(),
    maxRetryBackoffMs: 300000,
    maxTurns: 20
  },
  codex: {
    command: "codex app-server",
    approvalPolicy: "never",
    threadSandbox: "workspace-write",
    turnSandboxPolicy: {
      type: "workspaceWrite",
      networkAccess: false
    },
    turnTimeoutMs: 3600000,
    readTimeoutMs: 5000,
    stallTimeoutMs: 300000
  }
})

const workspaceLayer = Layer.mergeAll(LoggerLive, WorkspaceManagerLive.pipe(Layer.provide(LoggerLive)))

describe("workspace", () => {
  it("runs after_create only once and removes temp artifacts during prep", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "symphony-workspace-"))
    const config = makeConfig(root)

    const first = await Effect.runPromise(
      ensureWorkspace(config, "ABC-1").pipe(Effect.provide(workspaceLayer))
    )
    const second = await Effect.runPromise(
      ensureWorkspace(config, "ABC-1").pipe(Effect.provide(workspaceLayer))
    )

    expect(first.createdNow).toBe(true)
    expect(second.createdNow).toBe(false)

    const hookFile = path.join(first.path, "after-create.txt")
    const hookContent = await fs.readFile(hookFile, "utf8")
    expect(hookContent.trim().split("\n")).toHaveLength(1)

    await fs.mkdir(path.join(first.path, "tmp"), { recursive: true })
    await fs.mkdir(path.join(first.path, ".elixir_ls"), { recursive: true })

    await Effect.runPromise(
      prepareWorkspaceAttempt(config, first.path).pipe(Effect.provide(workspaceLayer))
    )

    await expect(fs.stat(path.join(first.path, "tmp"))).rejects.toThrow()
    await expect(fs.stat(path.join(first.path, ".elixir_ls"))).rejects.toThrow()
  })
})
