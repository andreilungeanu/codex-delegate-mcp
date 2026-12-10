# Technical reference

This package is an MCP stdio server that delegates coding work to `codex exec`. The MCP host supplies a validated tool request; the server constructs and runs one Codex CLI invocation, reduces its JSONL stream to progress and result metadata, and returns the completed result to the host. A 2026-07-28 host that lists the MCP Tasks extension (`io.modelcontextprotocol/tasks`) on a `delegate` call gets a task once Codex starts its thread, and the result through `tasks/get`. Every command Codex runs is auto-approved, in every mode, so any mode can write anywhere the user account can reach. Configuration-specific behavior, including environment variables, networking, timeouts and Codex resolution, is documented in [CONFIGURATION.md](CONFIGURATION.md).

## Architecture

| Module | Ownership |
|---|---|
| `src/server.js` | Starts the stdio MCP server, registers `delegate`, `cancel`, and `doctor`, defines their input schemas, sends progress notifications, and serializes each tool response as compact JSON text. |
| `src/delegate.js` | Validates a delegation, acquires and releases an operation lease, performs review and model preflight checks, creates temporary result/schema files, runs Codex, normalizes the result, and parses plan-mode output. |
| `src/command.js` | Defines modes and defaults, validates delegate input, and builds the `codex exec` argument vector and stdin prompt for initial, resumed, and review runs. |
| `src/run-codex.js` | Spawns Codex, consumes its JSONL output, reports progress, collects thread, usage, and edit-tool metadata, reads the final-message file, and classifies the completed process result. |
| `src/proc.js` | Tests child-process liveness and stops a process tree within a bounded wait. |
| `src/shutdown.js` | Cancels every delegation, then exits, when the host goes away. |
| `src/tasks.js` | Keeps the MCP tasks a `delegate` call is answered with, answers `tasks/get`, `tasks/update` and `tasks/cancel`, and keeps a finished task for an hour. |
| `src/ops.js` | Tracks active delegations, assigns delegation IDs, associates running delegations with Codex thread IDs, and implements cancellation. |
| `src/resolve-codex.js` | Resolves and probes the Codex CLI on every delegation and diagnostic call. See [CONFIGURATION.md](CONFIGURATION.md) for resolution behavior. |
| `src/doctor.js` | Produces setup diagnostics for the plugin, MCP client, Codex CLI, login, workspace, recursion guard and set environment knobs, collecting what needs action in `warnings`; `deep` adds the model catalog, the account's usage, and CLI help-surface checks. |
| `src/account.js` | Reads the account's plan and usage windows from `codex app-server` (`account/rateLimits/read`) for `doctor deep`, and warns at 80% of a window or a reached limit. |
| `src/model-catalog.js` | Reads the Codex model catalog (`codex debug models`) for the model field's description at startup, the model preflight, and the doctor drift checks. |
| `src/git-preflight.js` | Checks that a review workspace is a Git repository and validates applicable review targets before Codex is spawned. |
| `src/errors.js` | Builds the errors a caller tells apart by `code`. |
| `src/edit-tool-files.js` | Extracts paths from native Codex `file_change` events and normalizes them relative to the workspace. |
| `src/version.js` | Defines the package version reported by the server and doctor. |

## Tool contract

All three tools use strict input schemas. Unknown input fields are rejected.

No tool declares an MCP `outputSchema`, and no tool returns `structuredContent`. Every tool returns exactly one compact JSON text block; a `delegate` answered with an MCP task returns it as the task's result. Declaring an `outputSchema` obliges the server to also send `structuredContent`; a host that reads both it and the text block, including Codex, places the payload in the model context twice.

`test/output-shapes.js` holds `delegateOutputShape`, the contract for a successful delegate result. `test/server.test.js` parses results against a strict copy of it, so a field added in `src/delegate.js` must also be added to the contract.

Input fields are described in the tool schemas. Result fields, failure reasons, and resume, review and model rules live in [skills/delegate/reference.md](skills/delegate/reference.md). Environment knobs, timeouts, and Codex resolution live in [CONFIGURATION.md](CONFIGURATION.md).

`doctor` reports diagnostics without a model turn. Sections with nothing to report (an inactive recursion guard, unset environment knobs) are left out. `deep` adds `models` (listed ids, the level list most models share with the models that differ named, the default model check, retirement dates), `usage` (each window's span, used percent and reset time, plus `limitReached`, `credits` and `resetCredits` when Codex reports them, or `{ ran: false, reason: "unreadable" }`; the plan goes to `auth.plan`) and help-surface checks, which report only through `warnings`. Its payload is the tool result itself.

## Local development

The project uses Node's built-in test runner. The `test/` directory mirrors the main modules with focused unit tests, plus package-manifest and version-sync coverage.

Run the normal test suite with:

```sh
npm test
```

Run the TypeScript check for the JavaScript sources with:

```sh
npm run typecheck
```

Run the package smoke test with:

```sh
npm run test:pack
```

`test:pack` creates a tarball, installs it into a temporary project, verifies the package contents, starts the installed MCP server through a symlinked package location, and confirms that it lists `delegate`, `cancel`, and `doctor`.

CI is [`.github/workflows/test.yml`](.github/workflows/test.yml): matrix `npm test` / `test:pack`, plus Ubuntu Node 22 typecheck, coverage floors, and audit.

Tag releases call that same workflow before publishing to npm. GitHub release creation waits
for npm publication to succeed. Manual release-note backfills remain available without publishing.
