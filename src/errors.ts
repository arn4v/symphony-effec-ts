import { Data } from "effect"

export class MissingWorkflowFileError extends Data.TaggedError("missing_workflow_file")<{
  readonly path: string
}> {}

export class WorkflowParseError extends Data.TaggedError("workflow_parse_error")<{
  readonly path: string
  readonly message: string
}> {}

export class WorkflowFrontMatterNotAMapError extends Data.TaggedError("workflow_front_matter_not_a_map")<{
  readonly path: string
}> {}

export class TemplateParseError extends Data.TaggedError("template_parse_error")<{
  readonly message: string
}> {}

export class TemplateRenderError extends Data.TaggedError("template_render_error")<{
  readonly message: string
}> {}

export class ConfigValidationError extends Data.TaggedError("config_validation_error")<{
  readonly message: string
}> {}

export class UnsupportedTrackerKindError extends Data.TaggedError("unsupported_tracker_kind")<{
  readonly kind: string | null
}> {}

export class MissingTrackerApiKeyError extends Data.TaggedError("missing_tracker_api_key")<{}> {}

export class MissingTrackerProjectSlugError extends Data.TaggedError("missing_tracker_project_slug")<{}> {}

export class LinearApiRequestError extends Data.TaggedError("linear_api_request")<{
  readonly message: string
}> {}

export class LinearApiStatusError extends Data.TaggedError("linear_api_status")<{
  readonly status: number
  readonly body: string
}> {}

export class LinearGraphqlErrorsError extends Data.TaggedError("linear_graphql_errors")<{
  readonly message: string
}> {}

export class LinearUnknownPayloadError extends Data.TaggedError("linear_unknown_payload")<{
  readonly message: string
}> {}

export class LinearMissingEndCursorError extends Data.TaggedError("linear_missing_end_cursor")<{}> {}

export class WorkspacePreparationError extends Data.TaggedError("workspace_preparation_error")<{
  readonly message: string
}> {}

export class InvalidWorkspacePathError extends Data.TaggedError("invalid_workspace_path")<{
  readonly root: string
  readonly path: string
}> {}

export class HookExecutionError extends Data.TaggedError("hook_execution_error")<{
  readonly hook: string
  readonly message: string
}> {}

export type CodexClientErrorCode =
  | "codex_not_found"
  | "invalid_workspace_cwd"
  | "response_timeout"
  | "turn_timeout"
  | "port_exit"
  | "response_error"
  | "turn_failed"
  | "turn_cancelled"
  | "turn_input_required"

export class CodexClientError extends Data.TaggedError("codex_client_error")<{
  readonly code: CodexClientErrorCode
  readonly message: string
}> {}
