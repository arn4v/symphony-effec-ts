import { Effect } from "effect"
import { describe, expect, it, vi } from "vitest"

import { TrackerClientLive, candidateIssuesQuery, fetchIssuesByStates, issueStatesByIdsQuery } from "../src/tracker.js"
import { TrackerConfig } from "../src/domain.js"

const trackerConfig: TrackerConfig = {
  kind: "linear",
  endpoint: "https://api.linear.app/graphql",
  apiKey: "token",
  projectSlug: "demo",
  activeStates: ["Todo", "In Progress"],
  terminalStates: ["Done"],
  normalizedActiveStates: new Set(["todo", "in progress"]),
  normalizedTerminalStates: new Set(["done"])
}

describe("tracker", () => {
  it("uses the spec query fields", () => {
    expect(candidateIssuesQuery).toContain("slugId")
    expect(issueStatesByIdsQuery).toContain("[ID!]")
  })

  it("skips API calls for empty state fetches", async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal("fetch", fetchSpy)

    const result = await Effect.runPromise(
      fetchIssuesByStates(trackerConfig, []).pipe(Effect.provide(TrackerClientLive))
    )

    expect(result).toEqual([])
    expect(fetchSpy).not.toHaveBeenCalled()

    vi.unstubAllGlobals()
  })
})
