# Technical reference

## Architecture

This package is an MCP stdio server that delegates coding work to `codex exec`. The MCP host supplies a validated tool request; the server constructs and runs one Codex CLI invocation, reduces its JSONL stream to progress and result metadata, and returns the completed result to the host. A 2026-07-28 host that lists the MCP Tasks extension (`io.modelcontextprotocol/tasks`) on a `delegate` call gets a task once Codex starts its thread, and the result through `tasks/get`. `ask`, `plan` and `review` run in Codex's read-only sandbox and `agent` in its workspace-write sandbox with network on and Codex's auto-reviewer, unless `CODEX_DELEGATE_FULL_ACCESS` auto-approves every command; [SECURITY.md](SECURITY.md) has the detail.

## `delegate` tool

Input fields are described in the tool schemas. Result fields, failure reasons, and resume, review and model rules live in [skills/delegate/reference.md](skills/delegate/reference.md).

### Defaults

All optional.

| Setting | Default | Notes |
|---|---|---|
| `model` | `gpt-6-luna`; a resume keeps the thread's; a custom provider runs its config's | Per call. Override only when asked for. A custom provider is a top-level `model_provider` other than `openai` in `$CODEX_HOME/config.toml`; its model ids and levels are forwarded without the catalog check. `--profile` and `--oss` are not passed. |
| `reasoningEffort` | `xhigh`; a resume keeps the thread's; a custom provider runs its config's | Per call. The field lists the levels the installed CLI's catalog advertises; `doctor deep` lists each model's. An unadvertised value is forwarded with a warning; Codex may run the model's default level instead, or reject it. |
| `webSearch` | `true` | Web search. Does not affect the worker's shell network. See below. |
| `worktree` | `false` | Runs a new thread in a Codex-managed git worktree; the result's `worktree` names it. |
| `images` | none | Image files passed with `--image`, resolved against `workspace`. Not in `review`. |
| `fast` | `false` | Codex Fast mode (`service_tier=fast`); higher credit use. `false` sends the `default` tier, which overrides `config.toml`'s; a custom provider keeps its config's. New threads only: a resumed thread keeps the speed it started with, and `fast: true` there returns a warning. |
| `timeoutMs` | `21600000` | Hard cap for the whole run. |

### Result envelope

All three tools use strict input schemas. Unknown input fields are rejected.

No tool declares an MCP `outputSchema`, and no tool returns `structuredContent`. Every tool returns exactly one compact JSON text block; a `delegate` answered with an MCP task returns it as the task's result. Declaring an `outputSchema` obliges the server to also send `structuredContent`; a host that reads both it and the text block, including Codex, places the payload in the model context twice.

`test/output-shapes.js` holds `delegateOutputShape`, the contract for a successful delegate result. `test/server.test.js` parses results against a strict copy of it, so a field added in `src/delegate.js` must also be added to the contract.

### Running several at once

Delegations run concurrently, as many as you start. Give them disjoint workspaces; see
[SECURITY.md](SECURITY.md#running-several-at-once).

Every run announces a `delegationId` in its progress stream before it spawns, and returns it
with the result. That is the handle `cancel` takes, and it is the only one that exists while a
run is still starting up — Codex does not publish a thread id until the child is up, so a run
that wedges during launch has nothing else to name it. `cancel` also accepts a `threadId`, which
cancels every delegation on that thread (a resume and the turn it resumes share one). With both,
it cancels a run only when both name it. With neither, it cancels everything active.

### Codex as the host

Codex CLI 0.180.0 and later speaks MCP Tasks as a host: `codex exec` was measured taking a `delegate`
call as a task, reporting the run's progress on the call as it changed, and returning the result
when the task completed. Earlier CLIs wait on the call.

## `doctor` tool

`doctor` reports diagnostics without a model turn. `agent.latestVersion` is the newest release on the channel `codex update` installs from, with a warning when it is newer than the installed CLI; it is left out when the channel cannot be read. `env` lists the environment knobs that are set, and is left out when none is. `auth.provider` names a custom provider; with one, a logged-out `codex login status` is not a warning and `deep` reports `models` as `{ ran: false, reason: "custom provider" }`. `deep` adds `models` (listed ids, the level list most models share with the models that differ named, the default model check, retirement dates), `usage` (each window's span, used percent and reset time, plus `limitReached`, `credits` and `resetCredits` when Codex reports them, or `{ ran: false, reason: "unreadable" }`; the plan goes to `auth.plan`), help-surface checks, which report only through `warnings`, `network` (`codex doctor --network-only`: the overall status and each check that is not `ok`, each also a warning with Codex's remediation; `{ ran: false }` on a CLI without it) and `sandbox` (a directory created under `codex sandbox -P :workspace` and `-P :read-only`, with no model call: `workspace-write` should read `wrote` and `read-only` `refused`; anything else is a warning; skipped under `CODEX_DELEGATE_FULL_ACCESS`; `{ ran: false }` with the reason when its temp directory cannot be used). Its payload is the tool result itself.

## Codex settings and CLI versions

Codex CLI 0.180.0 and later gets `--effort`, `--web-search`, `--service-tier` and
`--approvals-reviewer`. Earlier CLIs refuse those flags, so they, and a CLI whose version cannot be
read, get the same settings as `-c` config keys. The approval policy, the sandbox's network access,
the Fast mode feature gate, the empty `notify` and the review brief go through `-c` on every version. `doctor deep`
checks the CLI's help for the flags its version is passed.

## Web search

Codex runs connected. `webSearch: true` is the default, which sets `web_search="live"` in `agent`,
`plan` and `ask`. Codex turns web search off in every `review`, so the bridge sends no setting there.

`webSearch: false` sets `web_search="disabled"` and nothing else; the shell's network follows the
mode, as [SECURITY.md](SECURITY.md) describes.

## Timeouts

Codex emits nothing while a shell command runs or the model reasons, so **a quiet run is not a
stuck run** and mid-turn silence is never timed out. Only two guards bound a run:

- a **60s deadline from spawn to Codex's first JSONL event** — stderr and non-JSON stdout do not
  clear it, and missing it means a wedged launcher;
- a **6h hard cap** on the whole run.

If a task legitimately runs longer, raise `timeoutMs` on the call.

## Codex resolution

A set `CODEX_DELEGATE_COMMAND` is the only candidate. Otherwise resolution tries the newest
standalone install under `$CODEX_HOME/packages/standalone/releases/`, or under `~/.codex` when that
holds none. `PATH` is searched when there is no standalone install or its `--version` fails.

On Windows a `codex.exe` on `PATH` comes before an npm or pnpm `codex.cmd`, which cannot be spawned
without a shell: the bridge runs the shim's own target instead, `node` with
`@openai/codex/bin/codex.js`. If resolution looks wrong, run the `doctor` tool — it re-resolves from
scratch and reports what it found.

The bridge reads `PATH` itself and skips its relative entries. On Windows it finds `git` the same way
and runs `taskkill` from `System32`, so a program of that name in the workspace or the server's own
directory is not run.

## Environment variables

All optional.

| Variable | Default | Purpose |
|---|---|---|
| `CODEX_DELEGATE_COMMAND` | auto | Absolute path to a Codex binary, or on Windows an npm or pnpm `.cmd` shim. Used as given: a path that is missing or fails `--version` is an error. |
| `CODEX_DELEGATE_STARTUP_MS` | `60000` | Spawn to first JSONL event. |
| `CODEX_DELEGATE_HARD_CAP_MS` | `21600000` | Whole run; a per-call `timeoutMs` overrides it. |
| `CODEX_DELEGATE_FULL_ACCESS` | unset | `1` or `true` runs every mode with `--dangerously-bypass-approvals-and-sandbox` instead of its sandbox and reviewer. |

A non-positive or malformed `_MS` value falls back to the default.

## Source layout

| Module | Ownership |
|---|---|
| `src/server.js` | Starts the stdio MCP server, registers `delegate`, `cancel`, and `doctor`, defines their input schemas, sends progress notifications, and serializes each tool response as compact JSON text. |
| `src/delegate.js` | Validates a delegation, acquires and releases an operation lease, performs review and model preflight checks, creates temporary result/schema files, runs Codex, normalizes the result, and parses plan-mode output. |
| `src/command.js` | Defines modes, validates delegate input, and builds the `codex exec` argument vector and stdin prompt for initial, resumed, and review runs. |
| `src/run-codex.js` | Spawns Codex, splits its output into JSONL lines, bounds the run, reads the final-message file, and classifies the completed process result. |
| `src/turn-state.js` | Reads the JSONL events into the run's thread, usage, tool calls, edits, notices and errors, and reports progress. |
| `src/execution.js` | Counts a run's tool calls by type and lists the commands worth showing: the newest, and older ones that failed. |
| `src/proc.js` | Tests child-process liveness and stops a process tree within a bounded wait. |
| `src/programs.js` | Finds programs on `PATH` or in `System32`, never in the current directory, and runs short ones for their output within a timeout. |
| `src/shutdown.js` | Cancels every delegation, then exits, when the host goes away. |
| `src/tasks.js` | Keeps the MCP tasks a `delegate` call is answered with, answers `tasks/get`, `tasks/update` and `tasks/cancel`, and keeps a finished task for an hour. |
| `src/ops.js` | Tracks active delegations, assigns delegation IDs, associates running delegations with Codex thread IDs, and implements cancellation. |
| `src/resolve-codex.js` | Resolves and probes the Codex CLI on every delegation and diagnostic call. See [Codex resolution](#codex-resolution). |
| `src/doctor.js` | Produces setup diagnostics for the plugin, MCP client, Codex CLI and its latest release, login, workspace and set environment knobs, collecting what needs action in `warnings`; `deep` adds the model catalog, the account's usage, CLI help-surface checks, Codex's network checks and a sandbox write test. |
| `src/app-server.js` | Sends one request to `codex app-server` and returns its answer, or null. |
| `src/account.js` | Reads the account's plan and usage windows from `codex app-server` (`account/rateLimits/read`) for `doctor deep`, and warns at 80% of a window or a reached limit. |
| `src/codex-config.js` | Locates `CODEX_HOME` and reads the provider and model the user's `config.toml` selects. |
| `src/model-options.js` | Holds the default model and level, reads the Codex model catalog (`codex debug models`) for the field descriptions at startup and the doctor drift checks, and checks a call's model and level against it. |
| `src/git-preflight.js` | Checks that a review workspace is a Git repository and validates applicable review targets before Codex is spawned. |
| `src/worktree.js` | Finds the checkout `codex exec --worktree` made for a thread, from the owner record Codex keeps in the repository's worktree metadata. |
| `src/errors.js` | Builds the errors a caller tells apart by `code`. |
| `src/agent-reported-files.js` | Extracts paths from native Codex `file_change` events and normalizes them relative to the workspace. |
| `src/version.js` | Defines the package version reported by the server and doctor. |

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

## Publishing (maintainers)

Tag releases call `test.yml` before publishing to npm. GitHub release creation waits
for npm publication to succeed. Manual release-note backfills remain available without publishing.
