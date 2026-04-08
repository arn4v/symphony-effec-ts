import { Effect } from "effect"
import { Liquid } from "liquidjs"

import { fallbackPrompt, Issue, issueToTemplate } from "./domain.js"
import { TemplateParseError, TemplateRenderError } from "./errors.js"

const engine = new Liquid({
  strictFilters: true,
  strictVariables: true
})

const toMessage = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause))

export const renderIssuePrompt = (
  template: string,
  issue: Issue,
  attempt: number | null
): Effect.Effect<string, TemplateParseError | TemplateRenderError> =>
  Effect.gen(function* () {
    if (template.trim().length === 0) {
      return fallbackPrompt
    }

    const parsed = yield* Effect.try({
      try: () => engine.parse(template),
      catch: (cause) =>
        new TemplateParseError({
          message: toMessage(cause)
        })
    })

    return yield* Effect.tryPromise({
      try: () =>
        engine.render(parsed, {
          issue: issueToTemplate(issue),
          attempt
        }),
      catch: (cause) =>
        new TemplateRenderError({
          message: toMessage(cause)
        })
    })
  })

export const continuationPrompt = (issue: Issue, turnNumber: number, maxTurns: number): string =>
  [
    `Continue working on ${issue.identifier}: ${issue.title}.`,
    "Use the existing thread context, do not restate the original task prompt.",
    `This is continuation turn ${turnNumber} of ${maxTurns}.`,
    "Prefer finishing the next concrete step, then stop."
  ].join("\n")
