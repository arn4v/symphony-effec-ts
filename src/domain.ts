export interface BlockerRef {
  readonly id: string | null
  readonly identifier: string | null
  readonly state: string | null
}

export interface Issue {
  readonly id: string
  readonly identifier: string
  readonly title: string
  readonly description: string | null
  readonly priority: number | null
  readonly state: string
  readonly branchName: string | null
  readonly url: string | null
  readonly labels: ReadonlyArray<string>
  readonly blockedBy: ReadonlyArray<BlockerRef>
  readonly createdAt: Date | null
  readonly updatedAt: Date | null
}

export interface WorkflowDefinition {
  readonly path: string
  readonly config: Readonly<Record<string, unknown>>
  readonly promptTemplate: string
}

export interface TrackerConfig {
  readonly kind: string | null
  readonly endpoint: string
  readonly apiKey: string | null
  readonly projectSlug: string | null
  readonly activeStates: ReadonlyArray<string>
  readonly terminalStates: ReadonlyArray<string>
  readonly normalizedActiveStates: ReadonlySet<string>
  readonly normalizedTerminalStates: ReadonlySet<string>
}

export interface PollingConfig {
  readonly intervalMs: number
}

export interface WorkspaceConfig {
  readonly root: string
}

export interface HooksConfig {
  readonly afterCreate: string | null
  readonly beforeRun: string | null
  readonly afterRun: string | null
  readonly beforeRemove: string | null
  readonly timeoutMs: number
}

export interface AgentConfig {
  readonly maxConcurrentAgents: number
  readonly maxConcurrentAgentsByState: ReadonlyMap<string, number>
  readonly maxRetryBackoffMs: number
  readonly maxTurns: number
}

export interface CodexConfig {
  readonly command: string
  readonly approvalPolicy: unknown | null
  readonly threadSandbox: unknown | null
  readonly turnSandboxPolicy: Readonly<Record<string, unknown>> | null
  readonly turnTimeoutMs: number
  readonly readTimeoutMs: number
  readonly stallTimeoutMs: number
}

export interface ServiceConfig {
  readonly workflowPath: string
  readonly tracker: TrackerConfig
  readonly polling: PollingConfig
  readonly workspace: WorkspaceConfig
  readonly hooks: HooksConfig
  readonly agent: AgentConfig
  readonly codex: CodexConfig
}

export interface LoadedWorkflow {
  readonly definition: WorkflowDefinition
  readonly config: ServiceConfig
}

export interface Workspace {
  readonly path: string
  readonly workspaceKey: string
  readonly createdNow: boolean
}

export interface CodexUsage {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly totalTokens: number
}

export interface CodexEvent {
  readonly event: string
  readonly timestamp: Date
  readonly codexAppServerPid: string | null
  readonly threadId: string | null
  readonly turnId: string | null
  readonly sessionId: string | null
  readonly message: string | null
  readonly usage: CodexUsage | null
  readonly rateLimits: Readonly<Record<string, unknown>> | null
}

export interface TemplateIssue {
  readonly id: string
  readonly identifier: string
  readonly title: string
  readonly description: string | null
  readonly priority: number | null
  readonly state: string
  readonly branch_name: string | null
  readonly url: string | null
  readonly labels: ReadonlyArray<string>
  readonly blocked_by: ReadonlyArray<BlockerRef>
  readonly created_at: string | null
  readonly updated_at: string | null
}

export const fallbackPrompt = "You are working on an issue from Linear."

export const emptyUsage: CodexUsage = {
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0
}

export const normalizeState = (state: string): string => state.trim().toLowerCase()

export const sanitizeWorkspaceKey = (identifier: string): string =>
  identifier.replaceAll(/[^A-Za-z0-9._-]/g, "_")

export const issueToTemplate = (issue: Issue): TemplateIssue => ({
  id: issue.id,
  identifier: issue.identifier,
  title: issue.title,
  description: issue.description,
  priority: issue.priority,
  state: issue.state,
  branch_name: issue.branchName,
  url: issue.url,
  labels: issue.labels,
  blocked_by: issue.blockedBy,
  created_at: issue.createdAt?.toISOString() ?? null,
  updated_at: issue.updatedAt?.toISOString() ?? null
})

const sortablePriority = (priority: number | null): number =>
  priority === null || priority < 1 ? Number.MAX_SAFE_INTEGER : priority

const sortableCreatedAt = (createdAt: Date | null): number =>
  createdAt?.getTime() ?? Number.MAX_SAFE_INTEGER

export const sortIssuesForDispatch = (issues: ReadonlyArray<Issue>): ReadonlyArray<Issue> =>
  [...issues].sort((left, right) => {
    const priorityDiff = sortablePriority(left.priority) - sortablePriority(right.priority)
    if (priorityDiff !== 0) {
      return priorityDiff
    }

    const createdDiff = sortableCreatedAt(left.createdAt) - sortableCreatedAt(right.createdAt)
    if (createdDiff !== 0) {
      return createdDiff
    }

    return left.identifier.localeCompare(right.identifier)
  })

export const isActiveState = (config: TrackerConfig, state: string): boolean =>
  config.normalizedActiveStates.has(normalizeState(state))

export const isTerminalState = (config: TrackerConfig, state: string): boolean =>
  config.normalizedTerminalStates.has(normalizeState(state))

export const hasNonTerminalBlocker = (issue: Issue, config: TrackerConfig): boolean =>
  issue.blockedBy.some((blocker) => {
    if (blocker.state === null) {
      return true
    }

    return !config.normalizedTerminalStates.has(normalizeState(blocker.state))
  })

export const passesTodoBlockerRule = (issue: Issue, config: TrackerConfig): boolean => {
  if (normalizeState(issue.state) !== "todo") {
    return true
  }

  return !hasNonTerminalBlocker(issue, config)
}

export const perStateLimit = (agent: AgentConfig, state: string): number | null =>
  agent.maxConcurrentAgentsByState.get(normalizeState(state)) ?? null

export const continuationRetryDelayMs = 1000

export const failureRetryDelayMs = (attempt: number, maxRetryBackoffMs: number): number =>
  Math.min(10_000 * Math.pow(2, Math.max(attempt - 1, 0)), maxRetryBackoffMs)
