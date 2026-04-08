# symphony-effect

TypeScript + Effect implementation of the Symphony draft spec.

## Scope

Implemented:

- `WORKFLOW.md` loader with YAML front matter
- typed config defaults and `$VAR` resolution
- workflow file watch + reload
- Linear tracker reads
- per-issue workspace management + hooks
- Codex app-server session client over stdio
- single-authority orchestrator with polling, reconciliation, retries
- structured logs

Not implemented:

- optional HTTP server
- optional SSH workers
- optional `linear_graphql` dynamic tool

## Safety Posture

This runtime is automation-first.

- default `codex.approval_policy`: `never`
- default `codex.thread_sandbox`: `workspace-write`
- default `codex.turn_sandbox_policy`: `{ type: "workspaceWrite", networkAccess: false }`
- unsupported dynamic tool calls are rejected
- user-input-required turns fail the attempt
- workspace paths are sanitized and must stay under `workspace.root`

Hooks in `WORKFLOW.md` are fully trusted shell scripts.

## Run

```bash
bun run dev
```

Optional workflow path:

```bash
bun run dev /path/to/WORKFLOW.md
```

## Verify

```bash
bun run typecheck
bun run test
bun run build
```
