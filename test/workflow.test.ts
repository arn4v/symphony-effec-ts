import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { Effect, Exit } from "effect"
import { describe, expect, it } from "vitest"

import { loadWorkflow, validateDispatchConfig } from "../src/workflow.js"

describe("workflow", () => {
  it("loads front matter, env indirection, and path normalization", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "symphony-workflow-"))
    const workflowPath = path.join(root, "WORKFLOW.md")

    await fs.writeFile(
      workflowPath,
      `---
tracker:
  kind: linear
  api_key: $LINEAR_API_KEY
  project_slug: demo
polling:
  interval_ms: "1500"
workspace:
  root: ./workspaces
hooks:
  timeout_ms: -5
agent:
  max_concurrent_agents_by_state:
    In Progress: 2
    Broken: 0
---
Fix {{ issue.identifier }}
`,
      "utf8"
    )

    const workflow = await Effect.runPromise(
      loadWorkflow(workflowPath, {
        LINEAR_API_KEY: "token"
      }, root)
    )

    expect(workflow.config.tracker.apiKey).toBe("token")
    expect(workflow.config.polling.intervalMs).toBe(1500)
    expect(workflow.config.workspace.root).toBe(path.resolve(root, "workspaces"))
    expect(workflow.config.hooks.timeoutMs).toBe(60000)
    expect(workflow.config.agent.maxConcurrentAgentsByState.get("in progress")).toBe(2)
    expect(workflow.config.agent.maxConcurrentAgentsByState.has("broken")).toBe(false)

    await expect(Effect.runPromise(validateDispatchConfig(workflow.config))).resolves.toBeUndefined()
  })

  it("fails when front matter root is not a map", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "symphony-workflow-"))
    const workflowPath = path.join(root, "WORKFLOW.md")

    await fs.writeFile(
      workflowPath,
      `---
- nope
---
body
`,
      "utf8"
    )

    const exit = await Effect.runPromiseExit(loadWorkflow(workflowPath))
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      expect(exit.cause._tag).toBe("Fail")
    }
  })
})
