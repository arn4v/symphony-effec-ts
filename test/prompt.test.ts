import { Effect, Exit } from "effect"
import { describe, expect, it } from "vitest"

import { Issue } from "../src/domain.js"
import { renderIssuePrompt } from "../src/prompt.js"

const issue: Issue = {
  id: "1",
  identifier: "ABC-1",
  title: "Fix bug",
  description: null,
  priority: 1,
  state: "Todo",
  branchName: null,
  url: null,
  labels: ["backend"],
  blockedBy: [],
  createdAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: new Date("2026-01-02T00:00:00Z")
}

describe("prompt", () => {
  it("renders strict known variables", async () => {
    const rendered = await Effect.runPromise(
      renderIssuePrompt("Work {{ issue.identifier }} attempt={{ attempt }}", issue, 2)
    )

    expect(rendered).toBe("Work ABC-1 attempt=2")
  })

  it("fails on unknown variables", async () => {
    const exit = await Effect.runPromiseExit(renderIssuePrompt("{{ issue.missing }}", issue, null))
    expect(Exit.isFailure(exit)).toBe(true)
  })
})
