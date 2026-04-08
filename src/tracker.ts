import { Context, Effect, Layer } from "effect"

import { Issue, TrackerConfig } from "./domain.js"
import {
  LinearApiRequestError,
  LinearApiStatusError,
  LinearGraphqlErrorsError,
  LinearMissingEndCursorError,
  LinearUnknownPayloadError,
  MissingTrackerApiKeyError,
  MissingTrackerProjectSlugError,
  UnsupportedTrackerKindError
} from "./errors.js"

interface PageInfo {
  readonly hasNextPage: boolean
  readonly endCursor: string | null
}

interface TrackerClientService {
  readonly fetchCandidateIssues: (
    config: TrackerConfig
  ) => Effect.Effect<
    ReadonlyArray<Issue>,
    | UnsupportedTrackerKindError
    | MissingTrackerApiKeyError
    | MissingTrackerProjectSlugError
    | LinearApiRequestError
    | LinearApiStatusError
    | LinearGraphqlErrorsError
    | LinearUnknownPayloadError
    | LinearMissingEndCursorError
  >
  readonly fetchIssuesByStates: (
    config: TrackerConfig,
    states: ReadonlyArray<string>
  ) => Effect.Effect<
    ReadonlyArray<Issue>,
    | UnsupportedTrackerKindError
    | MissingTrackerApiKeyError
    | MissingTrackerProjectSlugError
    | LinearApiRequestError
    | LinearApiStatusError
    | LinearGraphqlErrorsError
    | LinearUnknownPayloadError
    | LinearMissingEndCursorError
  >
  readonly fetchIssueStatesByIds: (
    config: TrackerConfig,
    issueIds: ReadonlyArray<string>
  ) => Effect.Effect<
    ReadonlyArray<Issue>,
    | UnsupportedTrackerKindError
    | MissingTrackerApiKeyError
    | MissingTrackerProjectSlugError
    | LinearApiRequestError
    | LinearApiStatusError
    | LinearGraphqlErrorsError
    | LinearUnknownPayloadError
  >
}

export class TrackerClient extends Context.Tag("Symphony/TrackerClient")<TrackerClient, TrackerClientService>() {}

export const candidateIssuesQuery = `
  query CandidateIssues($projectSlug: String!, $stateNames: [String!], $first: Int!, $after: String) {
    issues(
      filter: {
        project: { slugId: { eq: $projectSlug } }
        state: { name: { in: $stateNames } }
      }
      first: $first
      after: $after
      orderBy: createdAt
    ) {
      nodes {
        ...IssueFields
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }

  fragment IssueFields on Issue {
    id
    identifier
    title
    description
    priority
    branchName
    url
    createdAt
    updatedAt
    state {
      name
    }
    labels {
      nodes {
        name
      }
    }
    inverseRelations {
      nodes {
        type
        issue {
          id
          identifier
          state {
            name
          }
        }
        relatedIssue {
          id
          identifier
          state {
            name
          }
        }
      }
    }
  }
`

export const issuesByStatesQuery = `
  query IssuesByStates($projectSlug: String!, $stateNames: [String!], $first: Int!, $after: String) {
    issues(
      filter: {
        project: { slugId: { eq: $projectSlug } }
        state: { name: { in: $stateNames } }
      }
      first: $first
      after: $after
      orderBy: createdAt
    ) {
      nodes {
        ...IssueFields
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }

  fragment IssueFields on Issue {
    id
    identifier
    title
    description
    priority
    branchName
    url
    createdAt
    updatedAt
    state {
      name
    }
    labels {
      nodes {
        name
      }
    }
  }
`

export const issueStatesByIdsQuery = `
  query IssueStatesByIds($issueIds: [ID!]) {
    issues(filter: { id: { in: $issueIds } }) {
      nodes {
        id
        identifier
        title
        description
        priority
        branchName
        url
        createdAt
        updatedAt
        state {
          name
        }
        labels {
          nodes {
            name
          }
        }
      }
    }
  }
`

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const readString = (value: unknown): string | null => (typeof value === "string" ? value : null)

const readDate = (value: unknown): Date | null => {
  const text = readString(value)
  if (text === null) {
    return null
  }

  const parsed = new Date(text)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

const readPriority = (value: unknown): number | null =>
  typeof value === "number" && Number.isInteger(value) ? value : null

const extractPageInfo = (value: unknown): PageInfo => {
  if (!isRecord(value)) {
    return {
      hasNextPage: false,
      endCursor: null
    }
  }

  return {
    hasNextPage: value.hasNextPage === true,
    endCursor: readString(value.endCursor)
  }
}

const extractBlockers = (issueId: string, value: unknown): ReadonlyArray<Issue["blockedBy"][number]> => {
  if (!isRecord(value) || !Array.isArray(value.nodes)) {
    return []
  }

  return value.nodes.flatMap((entry) => {
    if (!isRecord(entry) || readString(entry.type)?.toLowerCase() !== "blocks") {
      return []
    }

    const candidate = isRecord(entry.issue)
      ? entry.issue
      : isRecord(entry.relatedIssue)
        ? entry.relatedIssue
        : null

    if (candidate === null) {
      return []
    }

    const id = readString(candidate.id)
    if (id === issueId) {
      return []
    }

    return [
      {
        id,
        identifier: readString(candidate.identifier),
        state: isRecord(candidate.state) ? readString(candidate.state.name) : null
      }
    ]
  })
}

const extractLabels = (value: unknown): ReadonlyArray<string> => {
  if (!isRecord(value) || !Array.isArray(value.nodes)) {
    return []
  }

  return value.nodes.flatMap((entry) => {
    if (!isRecord(entry)) {
      return []
    }

    const name = readString(entry.name)
    return name === null ? [] : [name.toLowerCase()]
  })
}

const normalizeIssue = (value: unknown): Issue | null => {
  if (!isRecord(value)) {
    return null
  }

  const id = readString(value.id)
  const identifier = readString(value.identifier)
  const title = readString(value.title)
  const state = isRecord(value.state) ? readString(value.state.name) : null
  if (id === null || identifier === null || title === null || state === null) {
    return null
  }

  return {
    id,
    identifier,
    title,
    description: readString(value.description),
    priority: readPriority(value.priority),
    state,
    branchName: readString(value.branchName),
    url: readString(value.url),
    labels: extractLabels(value.labels),
    blockedBy: extractBlockers(id, value.inverseRelations),
    createdAt: readDate(value.createdAt),
    updatedAt: readDate(value.updatedAt)
  }
}

const validateTrackerConfig = (
  config: TrackerConfig
): Effect.Effect<void, UnsupportedTrackerKindError | MissingTrackerApiKeyError | MissingTrackerProjectSlugError> =>
  Effect.gen(function* () {
    if (config.kind !== "linear") {
      return yield* new UnsupportedTrackerKindError({
        kind: config.kind
      })
    }

    if (config.apiKey === null || config.apiKey.trim().length === 0) {
      return yield* new MissingTrackerApiKeyError()
    }

    if (config.projectSlug === null || config.projectSlug.trim().length === 0) {
      return yield* new MissingTrackerProjectSlugError()
    }
  })

const requestLinear = (
  config: TrackerConfig,
  query: string,
  variables: Record<string, unknown>
): Effect.Effect<
  unknown,
  | UnsupportedTrackerKindError
  | MissingTrackerApiKeyError
  | MissingTrackerProjectSlugError
  | LinearApiRequestError
  | LinearApiStatusError
  | LinearGraphqlErrorsError
  | LinearUnknownPayloadError
> =>
  Effect.gen(function* () {
    yield* validateTrackerConfig(config)

    const response = yield* Effect.tryPromise({
      try: () =>
        fetch(config.endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${config.apiKey}`
          },
          body: JSON.stringify({
            query,
            variables
          }),
          signal: AbortSignal.timeout(30_000)
        }),
      catch: (cause) =>
        new LinearApiRequestError({
          message: cause instanceof Error ? cause.message : String(cause)
        })
    })

    if (!response.ok) {
      const body = yield* Effect.orElseSucceed(
        Effect.tryPromise({
          try: () => response.text(),
          catch: (cause) =>
            new LinearApiRequestError({
              message: cause instanceof Error ? cause.message : String(cause)
            })
        }),
        () => ""
      )

      return yield* new LinearApiStatusError({
        status: response.status,
        body
      })
    }

    const payload = yield* Effect.tryPromise({
      try: () => response.json(),
      catch: (cause) =>
        new LinearUnknownPayloadError({
          message: cause instanceof Error ? cause.message : String(cause)
        })
    })

    if (!isRecord(payload)) {
      return yield* new LinearUnknownPayloadError({
        message: "Expected object GraphQL payload"
      })
    }

    if (Array.isArray(payload.errors) && payload.errors.length > 0) {
      return yield* new LinearGraphqlErrorsError({
        message: JSON.stringify(payload.errors)
      })
    }

    if (!("data" in payload)) {
      return yield* new LinearUnknownPayloadError({
        message: "GraphQL payload missing data"
      })
    }

    return payload.data
  })

const extractIssueNodes = (data: unknown): ReadonlyArray<Issue> => {
  if (!isRecord(data) || !isRecord(data.issues) || !Array.isArray(data.issues.nodes)) {
    return []
  }

  return data.issues.nodes.flatMap((entry) => {
    const normalized = normalizeIssue(entry)
    return normalized === null ? [] : [normalized]
  })
}

const extractConnectionPageInfo = (data: unknown): PageInfo => {
  if (!isRecord(data) || !isRecord(data.issues)) {
    return {
      hasNextPage: false,
      endCursor: null
    }
  }

  return extractPageInfo(data.issues.pageInfo)
}

const fetchPagedIssues = (
  config: TrackerConfig,
  query: string,
  states: ReadonlyArray<string>
): Effect.Effect<
  ReadonlyArray<Issue>,
  | UnsupportedTrackerKindError
  | MissingTrackerApiKeyError
  | MissingTrackerProjectSlugError
  | LinearApiRequestError
  | LinearApiStatusError
  | LinearGraphqlErrorsError
  | LinearUnknownPayloadError
  | LinearMissingEndCursorError
> =>
  Effect.gen(function* () {
    if (states.length === 0) {
      return []
    }

    const issues: Array<Issue> = []
    let after: string | null = null

    while (true) {
      const data = yield* requestLinear(config, query, {
        projectSlug: config.projectSlug,
        stateNames: states,
        first: 50,
        after
      })

      issues.push(...extractIssueNodes(data))

      const pageInfo = extractConnectionPageInfo(data)
      if (!pageInfo.hasNextPage) {
        return issues
      }

      if (pageInfo.endCursor === null) {
        return yield* new LinearMissingEndCursorError()
      }

      after = pageInfo.endCursor
    }
  })

const makeTrackerClient: TrackerClientService = {
  fetchCandidateIssues: (config) => fetchPagedIssues(config, candidateIssuesQuery, config.activeStates),
  fetchIssuesByStates: (config, states) => fetchPagedIssues(config, issuesByStatesQuery, states),
  fetchIssueStatesByIds: (config, issueIds) =>
    Effect.gen(function* () {
      if (issueIds.length === 0) {
        return []
      }

      const data = yield* requestLinear(config, issueStatesByIdsQuery, {
        issueIds
      })

      return extractIssueNodes(data)
    })
}

export const TrackerClientLive = Layer.succeed(TrackerClient, makeTrackerClient)

export const fetchCandidateIssues = (config: TrackerConfig) =>
  Effect.flatMap(TrackerClient, (tracker) => tracker.fetchCandidateIssues(config))

export const fetchIssuesByStates = (config: TrackerConfig, states: ReadonlyArray<string>) =>
  Effect.flatMap(TrackerClient, (tracker) => tracker.fetchIssuesByStates(config, states))

export const fetchIssueStatesByIds = (config: TrackerConfig, issueIds: ReadonlyArray<string>) =>
  Effect.flatMap(TrackerClient, (tracker) => tracker.fetchIssueStatesByIds(config, issueIds))
