import { describe, expect, it } from "vitest"

import { Issue, failureRetryDelayMs, passesTodoBlockerRule, sortIssuesForDispatch } from "../src/domain.js"

const issue = (overrides: Partial<Issue>): Issue => ({
  id: "1",
  identifier: "ABC-1",
  title: "Issue",
  description: null,
  priority: null,
  state: "Todo",
  branchName: null,
  url: null,
  labels: [],
  blockedBy: [],
  createdAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: null,
  ...overrides
})

describe("domain", () => {
  it("sorts by priority then created_at then identifier", () => {
    const sorted = sortIssuesForDispatch([
      issue({ id: "3", identifier: "ABC-3", priority: null }),
      issue({ id: "2", identifier: "ABC-2", priority: 2, createdAt: new Date("2026-01-02T00:00:00Z") }),
      issue({ id: "1", identifier: "ABC-1", priority: 2, createdAt: new Date("2026-01-01T00:00:00Z") }),
      issue({ id: "4", identifier: "ABC-0", priority: 1 })
    ])

    expect(sorted.map((entry) => entry.identifier)).toEqual(["ABC-0", "ABC-1", "ABC-2", "ABC-3"])
  })

  it("blocks todo issues with non-terminal blockers", () => {
    expect(
      passesTodoBlockerRule(
        issue({
          blockedBy: [{ id: "b1", identifier: "ABC-9", state: "In Progress" }]
        }),
        {
          kind: "linear",
          endpoint: "",
          apiKey: "",
          projectSlug: "",
          activeStates: ["Todo"],
          terminalStates: ["Done"],
          normalizedActiveStates: new Set(["todo"]),
          normalizedTerminalStates: new Set(["done"])
        }
      )
    ).toBe(false)
  })

  it("caps exponential backoff", () => {
    expect(failureRetryDelayMs(1, 300000)).toBe(10000)
    expect(failureRetryDelayMs(10, 300000)).toBe(300000)
  })
})
