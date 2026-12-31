# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/), and the project adheres to
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [3.10.0] - 2026-12-31

### Added

- A file renamed by Codex CLI 0.181.0 or later is listed in `filesReportedByEditTools` under its new
  name too.

### Changed

- `fast: false`, the default, runs a new thread at standard speed even when `config.toml` sets the
  fast tier. A custom provider keeps its config's.
- Every run turns off the `notify` program in the Codex config, as it does hooks.
- Progress shows the command Codex runs without the shell in front of it.
- The warning for a reasoning level the model does not advertise names the level Codex can run
  instead.
- `doctor` says what to do when the default model or level is missing or retiring.

### Removed

- The Cursor plugin and its README section: Cursor is now Grok Build.
- The refusal of nested delegation, with `recursionGuard` in `doctor`. Codex does not pass
  `CODEX_DELEGATE_DEPTH` on to the MCP servers it starts, so a nested run went through anyway.

### Fixed

- `filesReportedByEditTools` leaves out edits that failed, were refused or did not finish. A warning
  names those files.
- A resume returns the directory the thread ran in as `workspace`, lists edited files relative to it,
  and returns `worktree` when the thread has one.
- A `plan` whose final message is not a valid plan returns that message in `result` instead of
  dropping it, and a plan inside a code fence is read.
- A run that completes without a final message returns a warning.
- An event holding U+2028 or U+2029 is read whole instead of being dropped.
- `execution` leaves out the `exec` call Codex CLI 0.180.0 wraps around each command and edit.
- With a custom provider, a level is no longer checked against OpenAI's catalog.
- Two `doctor deep` runs at once no longer fail each other's sandbox test.
- The README and server instructions say `agent` also writes to the system temp folder, and the
  README that `ask`, `plan` and `review` keep Codex's shell and edits offline.

## [3.9.0] - 2026-12-25

### Added

- Progress names what an MCP server reports of a call it runs as a task, which Codex CLI 0.180.0 and
  later prints: `mcp: server/tool: message`, up to 400 characters.
- `doctor deep` checks that the help of Codex CLI 0.180.0 and later lists the flags delegation passes
  for effort, web search, service tier and reviewer.

### Changed

- Codex CLI 0.180.0 and later gets `--effort`, `--web-search`, `--service-tier` and
  `--approvals-reviewer`, where it prints a deprecation warning for the same settings as `-c`. Earlier
  CLIs, and one whose version cannot be read, still get `-c`.
- `fast: true` on a resume returns a warning and sends nothing: Codex keeps a resumed thread on the
  speed it started with (measured on 0.177.4, 0.179.0 and 0.180.0).
- `review` sends no web search setting; Codex turns web search off there itself.
- `doctor deep` says the API may refuse a default model missing from the catalog, not that it will.

### Fixed

- A resume that names only `model` or only `reasoningEffort` keeps the thread's other one. Codex ran
  the one in `config.toml`. A warning says when the thread's could not be kept.

## [3.8.0] - 2026-12-22

### Security

- On Windows, `codex`, `git`, `where` and `taskkill` could run from the workspace or the server's
  own directory when a program of that name was there. `codex` and `git` now come from `PATH`'s
  absolute directories, and `taskkill` from `System32`.

### Changed

- `PATH` is searched for Codex only when no standalone install answers, without `where` or `which`.
  On Windows with a standalone install, finding Codex takes about 65 ms instead of 140 (measured).
- On Windows a standalone Codex that fails `--version` gives way to the one on `PATH`, as on Linux
  and macOS.
- MCP SDK 2.6.0.

### Fixed

- Running out of file handles fails the run that could not start instead of the whole server.
- A standalone Codex installed under `CODEX_HOME` is found, and so is a Codex on `PATH` on a system
  without `which`.
- `cancel` with both ids stops a run only when both name it.
- `model_provider` is read past multi-line strings, arrays and quoted keys in `config.toml`.
- A git that times out no longer blocks a review, and a repository git refuses to open is reported
  in git's words.
- `doctor deep` reports an unusable sandbox probe directory instead of failing.
- PRIVACY.md names the release check `doctor` makes, and TERMS.md which runs may change files.

## [3.7.0] - 2026-12-20

Custom models: Codex Delegate runs any model the provider in your Codex config serves, a local
server such as LM Studio or a cloud provider that serves the Responses API. Set the provider up in
`~/.codex/config.toml` as Codex documents; the agent's calls stay the same.

### Added

- Custom model providers. When the top-level `model_provider` in `$CODEX_HOME/config.toml` names a
  provider other than `openai`, a new thread sends no model or reasoning level, so Codex runs the
  config's, and a `model` the agent names is forwarded without the catalog check. The `model` and
  `reasoningEffort` fields name the provider, and `model` names the model the config runs.
- `images` attaches image files with `--image` on a new thread or a resume, resolved against
  `workspace`. Not in `review`.
- `doctor deep` adds `network`, Codex's own network checks (`codex doctor --network-only`), and
  `sandbox`, a write test under the workspace-write and read-only sandboxes with no model call.
- Progress notifications name web searches and the pages Codex opens, Codex's notes between tool
  calls (up to 400 characters), subagent starts and ends, and the current todo step.

### Changed

- `doctor` names a custom provider in `auth.provider`. With one, a logged-out `codex login status`
  is not a warning, and `deep` reports `models` as `{ ran: false, reason: "custom provider" }`.
- The delegate skill no longer asks the agent to request no edits in `ask`, which runs read-only.

## [3.6.0] - 2026-12-20

### Added

- `worktree: true` runs a new thread in a Codex-managed git worktree (`codex exec --worktree`). The
  result's `worktree` names the checkout, and `workspace` and edited files point inside it.
- `CODEX_DELEGATE_FULL_ACCESS=1` runs every mode with `--dangerously-bypass-approvals-and-sandbox`,
  as every run did before this release.
- `doctor deep` checks that `codex exec --help` lists the permission flags delegation passes.

### Changed

- `ask`, `plan` and `review` run in Codex's read-only sandbox with `approval_policy="never"`: their
  shell cannot write or reach the network. `agent` runs in the workspace-write sandbox with network
  on, and Codex's auto-reviewer approves or refuses writes outside the workspace and commands Codex's
  rules hold for review. A `default_permissions` profile in `config.toml` does not loosen either.
- Every run loads `~/.codex/config.toml`, so its plugins, MCP servers and model provider apply.
  `--ignore-user-config` and `--strict-config` are no longer passed.
- A resume that names no `model` or `reasoningEffort` sends neither, so Codex CLI 0.178.0 and later
  keep the thread's.
- `usage` sums the goal turns Codex CLI 0.178.0 runs in one exec.

### Fixed

- Results, hook prompts and subagent activity Codex CLI 0.178 reports as items no longer count as
  tool calls in `execution`.
- A run that broke reports tool calls Codex interrupted beside failed and declined ones.
- `doctor` names a workload identity login as one, without its account ids.

## [3.5.0] - 2026-12-20

### Added

- `doctor` reports `agent.latestVersion`, the newest release on the channel `codex update`
  installs from, with a warning when it is newer than the installed CLI.

### Changed

- The Antigravity plugin runs `codex-delegate-mcp@latest`, so its server takes each release at
  startup. Antigravity does not update Git installs: reinstall once to pick this up.
- The `reasoningEffort` description names a level only some models list beside those models,
  instead of as the top the rest fall short of. Codex CLI 0.177.3 lists `persistent` on
  gpt-6.3-astra alone.

## [3.4.0] - 2026-12-10

### Added

- The delegate result carries `execution` when Codex called a tool: a count per item type, and
  the last commands with their exit codes, after up to 5 older ones that failed or did not complete.
- `doctor` reads the installed package version at call time, so it is right after a plugin reload.

### Changed

- Resolving the Codex CLI no longer blocks the server, and a cancel during it ends the delegation.
- The server instructions and the skill name `git status` beside the diff. The server
  instructions, tool descriptions and skill state each fact once.
- The skill says a resumed turn runs in the directory its thread started in, as Codex CLI 0.172.0
  and later do.
- `CONFIGURATION.md` is folded into `TECHNICAL.md` and no longer ships in the npm package.
- The release workflow pins and checksums `mcp-publisher`, pins npm, and passes dispatch tags
  through the environment.

### Fixed

- A `CODEX_DELEGATE_COMMAND` that fails `--version` is an error (`override_probe_failed`) instead
  of falling back to another install.
- `doctor deep`'s limit warning names the full windows and the latest reset, and says depleted
  workspace credits wait on credits, not a reset.
- `doctor` words a CLI that fails `--version` as a failed probe, not as not found, and no longer
  repeats "Codex CLI not found".
- Codex CLI 0.175.0's untrusted project-local config notice stays out of the stderr warning.
- Timeout knobs above 2^31-1 ms are clamped to Node's timer limit instead of firing at once.
- A workspace file whose name starts with `..` is reported relative to the workspace.
- SECURITY.md no longer says a run records the repository as trusted. The docs and issue
  templates correct stale facts.

## [3.3.0] - 2026-11-25

### Added

- `doctor deep` reports the account's plan and its 5-hour and weekly usage (used percent and
  reset time), read from `codex app-server` without a model call, and warns at 80% of a window
  or once a limit is reached.

### Changed

- `doctor` output follows the shape shared with `cursor-delegate-mcp` and `agy-delegate-mcp`:
  `codex` is now `agent`, `login` is now `auth` (`status` is `ok`, `logged-out` or `unknown`,
  with `method` and, under `deep`, `plan`), and `deep` results move to top-level `models`
  (`default`, `defaultAvailable`, `available` ids, `efforts` common to most models,
  `effortsByModel` for the models that differ, `retiring` dates) and `usage`.
  A logged-out CLI, a missing CLI and a failed help surface are reported in `warnings`.
- `doctor` leaves out what rarely changes a diagnosis: the client's capabilities, the runtime
  section, an inactive recursion guard, unset environment knobs, and the resolver's notes once
  the CLI resolved.
- The package, plugin and server descriptions present the plugin as bringing OpenAI Codex into a
  council: second opinions first, then handoff.

## [3.2.0] - 2026-11-25

### Added

- Server info carries a title, a description and the repository URL, and each tool has a title.
  The server advertises `tools.listChanged: false`.

### Changed

- The delegate skill covers second opinions and model comparisons as well as handoff, and is
  shorter. It no longer scales delegation by task size. `reference.md`
  keeps result fields, failure reasons, and resume, review and model rules; input fields are
  described in the tool schema.
- The `delegate` description and the server instructions open with asking Codex as well as
  delegating to it: `mode: "ask"` gives a second opinion, and parallel calls with the same brief
  compare views.
- The plugin, marketplace, npm and MCP Registry descriptions name both uses.
- The MCP SDK is pinned to 2.4.0.

### Fixed

- The skill no longer links to files outside its folder, which an installed plugin may not carry.

## [3.1.0] - 2026-11-24

### Changed

- A stop kills Codex's process tree once and waits up to 5 s for Codex to exit; on Windows
  `taskkill` first gets up to 5 s of its own. A stop that cannot confirm the exit still ends the
  run, and the result warns `the bridge stopped Codex (pid <pid>) but could not confirm that Codex
  and its processes exited; they may still be running.` This replaces the warning that Codex did
  not exit within 10000ms of being killed.
- On Linux and macOS a stop lists Codex's processes once, then kills Codex's process group, each
  listed process and its group, and Codex. It no longer stops each process as the listing finds it
  and lists again, so a session that a command starts during the listing can outlive the stop. The
  listing runs with the server's environment, `PS_PERSONALITY`, `CMD_ENV` and
  `I_WANT_A_BROKEN_PS` included; when it fails, the group kill still runs.
- Shutdown cancels every delegation, waits for the stops, and exits with the code of whatever
  triggered it first. A later signal waits for the same stop, where a second signal exited at once.
  Every stop is bounded, and the 15 s exit timer on a worker thread is removed.
- A cancel during a review's git preflight ends the delegation once the preflight returns, and a
  cancel during the model check once that check returns. Each git probe is bounded at 5 s and the
  model check at 1 s. A cancel aborted them.
- A stopped task's status message carries a note only when a resume started a new thread. A stop
  that cannot confirm Codex exited is reported in the delegate result's `warnings`.
- A timeout knob set to `0`, a negative number or a malformed value falls back to its default, as
  in the ACP bridges, where `0` turned the guard off. Any other positive number is used as given.

### Removed

- `CODEX_DELEGATE_HEARTBEAT_MS`. The progress heartbeat while Codex is quiet stays at 30 s.
- doctor's warning when a `codex exec` surface gains or loses `--cd`, and the `hasCd` field of
  each `deep.surfaces` entry. A lost flag fails every run with an argument error.

### Fixed

- On Windows a `taskkill` that fails or runs past 5 s is followed by a kill of Codex by its
  handle, and the result warns that Codex's processes may still be running. A failed `taskkill`
  went unreported.
- A cancel or timeout builds its result after `taskkill` finishes, so one that ends Codex and
  fails on a process Codex started still warns.

### Internal

- `src/proc.js` and `src/shutdown.js` are the same in codex-delegate-mcp, cursor-delegate-mcp and
  agy-delegate-mcp.
- `npm test` runs without a deadline and takes the arguments ending in `.test.js` as the files to
  run.
- A plan reply is checked against a zod schema, which also yields the JSON Schema Codex is given.
  Coded errors come from one `src/errors.js`, and the delegate result shape the tests check is in
  `test/output-shapes.js`.
- Reasoning levels are listed in the order first seen across the catalog's models.
- Tests of limits and options the code no longer has are removed.

## [3.0.0] - 2026-11-24

`delegate` no longer holds your agent while Codex works. In an interactive Claude Code CLI session
it runs as an MCP task: your agent stays free to plan, review or start the next delegation, and
Codex's result arrives when its turn ends. Codex and other hosts keep the blocking call. One thing
changes on upgrade in Claude Code: the `delegate` call returns before Codex has finished, and its
result comes back as a task notification.

### Added

- The server serves the MCP Tasks extension (`io.modelcontextprotocol/tasks`, 2026-07-28) to a
  request that lists it: `tasks/get`, `tasks/update` and `tasks/cancel`. A finished task's result
  is kept for an hour.
- `cancel` takes a `delegate` task's id as `delegationId`, and `delegate` takes one in
  `resumeThreadId` for as long as the server runs, even after the task itself is dropped.

### Changed

- **Breaking: in an interactive Claude Code CLI session, `delegate` runs as an MCP task.** The call
  returns once Codex starts its thread, and the same result arrives as a task notification when
  the turn ends. Progress shows as the task's status message in `/tasks`, and stopping the task
  cancels the run and stops Codex. A stopped task's status message names the thread to resume
  (`cancelled; resume with resumeThreadId <id>`), with a note when a resume started a new thread
  or when Codex may still be running. A stop that arrives after Codex exited leaves the result and
  stops what Codex left running in its process group, as `cancel` does. A delegation that fails
  before Codex starts a thread, such as one naming an unknown model, still fails the call. A
  request that does not list the extension, as Codex's does not and Claude Code's does not from a
  subagent, is answered with the result, as before.

### Fixed

- The server shuts down, stopping its delegations, when its stdio transport closes. When the
  server's stdout broke, as it does when the host dies, the transport paused stdin, no stdin EOF
  arrived, and the server and Codex kept running until the hard cap.
- On Linux and macOS a review brief longer than 28,000 characters runs. It was refused with
  `argv_too_long`, a limit set for Windows' `CreateProcess` and applied everywhere.
- On Linux and macOS, a cancel also stops a session that a command running in a session of its
  own starts while the bridge lists Codex's processes. Each process is stopped as the listing
  finds it, and the listing repeats until it finds none it missed.
- A cancel during a review's git check ends the delegation there, where the aborted check read as
  a missing branch and the remotes were probed next.
- The descendant walk lists processes with `I_WANT_A_BROKEN_PS` set, which switches procps to BSD
  parsing as `PS_PERSONALITY=bsd` does.

### Internal

- `npm test` takes only `.js` arguments as test files, so a flag's separate value
  (`--test-name-pattern foo`) no longer runs the whole suite and the fixtures.

## [2.9.0] - 2026-11-24

### Added

- `doctor` reports `client.protocolVersion`: `2026-07-28`, or the 2025-era revision the host
  negotiated.

### Changed

- MCP SDK v2 (`@modelcontextprotocol/server` 2.4.0): the server takes 2025-era and 2026-07-28
  hosts. The runtime dependencies are this package and `zod`.
- The Antigravity plugin runs `delegate` in the background (`tools.delegate.background: "always"`):
  Antigravity hands the call back to the model at once and wakes it with the result. The plugin is
  named Delegate to Codex (`delegate-to-codex`).
- The Codex CLI is resolved on every call, so a Codex update is picked up without a server restart.
- A delegation's id is announced, and `cancel` reaches it, before the review and model preflight. A
  cancel there ends the delegation with `status: "interrupted"`, `reason: "cancelled"` and no
  further Codex probe.
- A shutdown signal that arrives after stdin closed sets the exit code and waits for the
  delegations to be stopped, where it exited at once. Only a second signal skips that wait.
- llms-install sets Cline's tool-call timeout.

### Fixed

- On Linux and macOS, a cancel, a hard cap or a shutdown stops the commands Codex runs. Codex
  starts each shell command in a session of its own, outside the process group the bridge killed,
  so a test run or `sleep` kept running. Codex's group is stopped, its descendants are listed with
  `ps`, and each is killed.
- On SIGHUP (a closed terminal) the server stops its delegations before exiting, where Codex was
  left running.
- `cancel` refuses a blank `delegationId` or `threadId`, which cancelled every running delegation.
  Surrounding whitespace is trimmed.
- A delegation that arrives once shutdown began fails with `shutting_down` instead of starting
  Codex.
- On Windows an npm or pnpm `codex.cmd` runs its own target with node: on `PATH`, where it was
  refused, and as `CODEX_DELEGATE_COMMAND`, where resolution fell back to another install.
- A shutdown during a delegation removes the delegation's temp folder before the server exits.
- The SessionStart hook sends npm's output to stderr, keeping the install summary out of the
  session context, and raises no DEP0190 warning on Node 24.
- The Claude plugin manifest names its image `icon`, the field Anthropic's plugin directory reads.

### Removed

- The Zed config from the README: Zed caps a tool call at 600 s.

### Internal

- `npm test` runs `test/*.test.js` through `scripts/run-tests.mjs`. CI adds a Windows Node 24 leg,
  names an unreadable coverage file when the coverage floor fails, and retries `npm audit` while
  the registry is unavailable.

## [2.8.0] - 2026-11-08

### Changed

- Dependencies: MCP SDK 1.32.2 and development Node types 26.6.6.

### Internal

- CI and the release workflow run `actions/setup-node` 7.1.0, as cursor-delegate-mcp's do.

## [2.7.0] - 2026-11-08

### Added

- Antigravity plugin: `agy plugin install https://github.com/andreilungeanu/codex-delegate-mcp`. It sets `timeoutSeconds`
  to 21660, a minute past the hard cap; Antigravity otherwise ends a tool call after 180s.

### Changed

- The default hard cap on a single delegation (`CODEX_DELEGATE_HARD_CAP_MS`) is 6h, up from 1h, so long research and
  refactor runs fit in one call. Longer work continues in another run with `resumeThreadId`.
- Copilot CLI installs from the plugin marketplace: `copilot plugin marketplace add andreilungeanu/codex-delegate-mcp`,
  then `copilot plugin install codex-delegate@codex-delegate-mcp`. Copilot deprecates direct repository installs.
  Copilot's manifest moved from the repository root to `.github/plugin/plugin.json`.

### Fixed

- The Copilot plugin's server starts. Copilot runs it inside the plugin folder, a copy of this repository, where
  `npx -y codex-delegate-mcp@X.Y.Z` matched the pin to the folder's own `package.json` and failed with
  `'codex-delegate-mcp' is not recognized`. The Copilot, Cursor and Antigravity configs pin
  `npm:codex-delegate-mcp@X.Y.Z`, which npx always fetches. Existing installs pick it up with
  `copilot plugin update codex-delegate`.

### Security

- Lockfile bumps of `zod` to 4.6.7, `body-parser` to 2.4.0, `content-type` to 2.1.0, `fast-uri` to 3.1.9, `ip-address`
  to 10.7.6, `qs` to 6.17.1 and `@hono/node-server` to 2.1.6, clearing the high advisories GHSA-mrhx-c7xc-m3w5 and
  GHSA-27r3-jxmh-p828, the moderate GHSA-rmxm-3fg6-px4f, GHSA-w74x-v6f9-j3xg, GHSA-wjr9-j795-jxcr, GHSA-rxp7-6hxx-x8q5
  and GHSA-6pq8-jhm2-2vcw, and the low GHSA-333x-w4r6-6crp and GHSA-xhq7-xmqj-769h.

## [2.6.0] - 2026-10-22

### Changed

- The `delegate` description names the fields a caller sets: `spec`, `workspace` and `mode`, plus
  `resumeThreadId` to resume and `reviewTarget` in review. Every other field stays at its default unless the user
  asks. It used to name only `model`, `reasoningEffort` and `fast`, and fresh callers set the fields it left out,
  such as `webSearch` and `timeoutMs`, on a one-line task.
- The hard-cap timeout warning and the skill reference leave a higher `timeoutMs` to the user.

### Fixed

- `/codex-delegate:delegate` loads the delegate skill. Claude Code loaded a slash command of the same name
  instead, and that command only pointed back to the skill, so the workflow never reached the caller. The command
  is removed, and the Cursor manifest no longer lists `commands/`; the skill takes the task as its argument.

### Security

- Lockfile bumps of the MCP SDK to 1.32.1, `hono` to 4.13.13 and `proxy-addr` to 2.0.8, clearing the
  critical advisory GHSA-jqcg-44mw-7w3h, the high advisories GHSA-22jm-h49p-29qw and GHSA-46jr-4wx8-v453,
  and the moderate GHSA-6prh-2h8m-c8cw, GHSA-rvq5-wwqv-78pq and GHSA-5r4p-p66f-jhc7.

### Internal

- The release workflow retries the MCP Registry publish while npm has not yet served the new version, and on
  registry 5xx responses, as cursor-delegate-mcp's does.

## [2.5.0] - 2026-10-05

### Changed

- The default model is `gpt-6-luna`. Codex 0.160's catalog names it as the upgrade for `gpt-5.6-luna`, the
  previous default, which stays available by name.
- `reasoningEffort` forwards any non-empty value instead of validating against a fixed list. The field describes
  advertised levels from the same catalog read as `model`, preserving their order across partial model lists.
  An unadvertised value is forwarded with a warning; Codex may normalize or reject it. Malformed lists are
  treated as unknown. On CLI 0.156.1, `none` was accepted by luna and sol and refused by `gpt-6-astra`;
  `ultra` on luna lowers to `max`.
- `doctor deep` warns when the default model's catalog entry stops listing the default level, `xhigh`, in place
  of the warning about catalog levels a fixed list could not request.
- Dependencies: MCP SDK 1.31.0, Zod 4.6.5, and development Node types 26.6.3. The minimum
  supported SDK is 1.23.0, which supports Zod 4 schemas.

### Fixed

- Refresh the SDK's locked `fast-uri` and `ip-address` dependencies to patched versions, clearing the
  dependency audit findings.
- README install steps follow the clients' current docs: Cursor's **Customize → MCPs** menu and a one-click
  install link, Windsurf's rename to Devin Desktop and its new config path, Visual Studio 2026, Kiro's config
  paths, the Copilot CLI marketplace and `copilot mcp add` alternatives, `chat.plugins.enabled` for VS Code's
  plugin install, JetBrains' JSON dialog, Zed's ACP forwarding, OpenCode v1/v2 config compatibility, and the
  MCP Registry badge on the frozen `v0.1` API.

## [2.4.0] - 2026-10-04

### Changed

- The `model` field lists the models the installed Codex CLI offers, read from `codex debug models` before the server
  answers the host (5s deadline), instead of a list fixed at release. With no catalog to read, it points at `doctor deep`.
- `doctor deep` warns about the default model only: missing from the catalog, or dated for retirement. Every other model
  follows the catalog into the `model` field.

## [2.3.0] - 2026-09-24

### Added

- `warnings` carries Codex's own notices — a rerouted model, a deprecated setting — on every status.
- Progress announces an MCP call by server and tool, and a failed call names both with its error.
- `doctor deep` warns when a published model has a scheduled retirement date and names the catalog's replacement.

### Changed

- The published model list adds `gpt-6-luna`, `gpt-6-sol` and `gpt-6-astra` and drops `gpt-5.4` and
  `gpt-5.4-mini`, retired from Codex on 2026-08-31. The default stays `gpt-5.6-luna`.
- The reasoning-level notes follow the GPT-6 catalog: `none` is rejected by `gpt-6-astra`, `ultra` lowers to
  `max` on a luna model, and subagent work under `ultra` is absent from `usage` and `filesReportedByEditTools`.

### Fixed

- A turn's own failure reason is reported over the retry notices before it, and a turn that completed after
  a reconnect no longer carries `Codex error: Reconnecting…`.
- SECURITY.md states that a run into a git repository records the repository root as a trusted project in
  `~/.codex/config.toml`.
- The lockfile resolves `hono` 4.13.9, past the advisory that reaches us through the MCP SDK.
- Tag publication requires the full CI workflow, and GitHub releases wait for successful npm publication.
- Plan results with extra properties are rejected according to the output schema.
- Environment timer values above Node's maximum delay fall back to their defaults instead of firing after 1 ms.
- Token usage is explicitly labeled `scope: "thread"`; resumed totals include earlier turns and are no longer described as per-turn counts.
- Resume thread IDs cannot be CLI options, and the argument builder places the ID after the option separator.

## [2.2.1] - 2026-09-04

### Changed

- Field semantics live once, in the skill reference. SKILL.md keeps the workflow.
- Unhappy-path cases live in the module suites, not a grab-bag file.

### Removed

- Unused SVG logos.
- The Codex plugin manifest (`.codex-plugin/plugin.json`). Use the stdio MCP server installation described in README.md for MCP clients.

## [2.2.0] - 2026-09-03

### Fixed

- The reasoning claims live probes disproved: `minimal` is rejected by every published
  model, `none` is accepted though the catalog omits it, `max` needs any `gpt-5.6-*`
  model and `ultra` needs sol or terra. The tool description, config table, skill
  reference, and doctor notes say so now.
- Luna lists at roughly two-fifths of terra's per-token price (about a fifth of sol's),
  not a tenth.
- The limits section notes the Codex side still bills its own usage.

## [2.1.1] - 2026-09-03

### Fixed

- The lockfile resolves `fast-uri` 3.1.7 and `qs` 6.16.0, past the advisories that reach us
  through the MCP SDK. Neither is reachable from a stdio server.

## [2.1.0] - 2026-09-03

### Added

- A Cursor plugin manifest, `.cursor-plugin/plugin.json`. Cursor reads it ahead of the other
  manifests in the repository: it puts the project logo on the marketplace listing and starts the
  server through the pinned `npx` package, which carries its own dependencies.

### Fixed

- An unreadable `codex --version` no longer puts `cliVersion: null` on a finished result. The
  documented shape is a string or an omitted field; a client validating it threw away the thread
  id and the files. The field is omitted when the version cannot be parsed.
- A standalone `releases` path that exists but cannot be listed — a file, a broken symlink, a
  permission change — no longer throws `ENOTDIR` out of resolve. The lookup treats that path as
  missing, so the override and PATH still get a turn.
- A failed Codex resolution keeps the resolver's notes (the Windows `.cmd` shim diagnosis among
  them) on the error and on `doctor`, so "not found" is not the only line a caller has to act on.
- Review mode's argv-length gate measures the command line the way Windows quotes it. An
  undercount used to pass a line the OS then refused with `ENAMETOOLONG`.

## [2.0.0] - 2026-08-20

The contract settles here: one `result` field with one meaning, no content caps, and a
workspace you name. Three things change on upgrade — pass `workspace` on every call, read
`result` only on `status: "completed"`, and name `model` and `reasoningEffort` if you want the
previous worker back.

### Changed

- **Breaking:** the default worker is `gpt-5.6-luna` at `xhigh` reasoning effort, replacing
  `gpt-5.6-terra` at `high`. Luna's list price is about a tenth of terra's per token, and
  `xhigh` spends some of that back on reasoning depth. Every model this bridge publishes
  accepts `xhigh`, so the default holds when a caller overrides the model. For the previous
  pair, pass `model: "gpt-5.6-terra"` and `reasoningEffort: "high"`.
- **Breaking:** `workspace` is required on every call — `agent`, `plan`, `ask`, `review`, and
  every resume. It names the directory Codex works in, and a resume runs where you point it, so
  pass the one the thread started in. Previously an omitted `workspace` meant the server's own
  directory, which under `npx` or a plugin install is a cache folder or your home directory.
- **Breaking:** `result` is the final Codex message when `status` is `"completed"`, and an
  empty string on every other status. Check `status` before reading it. `resultSource` is gone,
  and a missing final-message file is no longer backfilled from the stream.
- **Breaking:** plan mode fails on a plan it cannot parse. Text that is not a valid plan returns
  `failed` and `result-unavailable`, where it used to complete and carry the raw message beside
  a warning.
- **Breaking:** the result, the plan steps, the reported command, the error text, the thread id
  and the edited-path list come back at full length, along with the warnings that used to
  announce each cut and the `(truncated)` marker 1.20.0 added. A long thread id is kept, so the
  run it belongs to stays resumable. The rolling 64 KiB `stderr` tail stays, and its warning
  quotes the last 2000 characters of it.
- **Breaking:** an unrecognized `-c` config key fails the call. Codex runs with
  `--strict-config`, so a key a future CLI renames is reported on the first call instead of
  being ignored for the rest of the turn.
- **Breaking:** `cancel` answers `cancelled`, `nothing-active`, or `not-found`. The fourth
  status, `not-running`, is gone: a run that has already finished answers `not-found`, the same
  as an id that never existed.
- `exitCode` carries the code the process returned, and is omitted when there was none. A run
  that died on a signal no longer reports `1` as if the process had chosen it.

### Added

- `ultra` reasoning effort, the level `gpt-5.6-sol` and `gpt-5.6-terra` take.
- A wrong model name is refused before Codex spawns, and the message lists the models this CLI
  offers. The check reads the model catalog on a 1s deadline; an advertised slug skips it, and a
  catalog it cannot read objects to nothing.
- `doctor deep` reports where the Codex model catalog and this bridge's published list disagree,
  in both directions, and reports the `--cd` surface the workspace rules rest on for `exec`,
  `exec review` and `exec resume`.
- The server shuts down when the host closes stdin, cancelling in-flight work on the way out.

### Fixed

- `cancel` waits for every selected run to settle, so its answer describes processes that have
  actually exited.
- `SIGINT` and `SIGTERM` dispatch the kills and give them time to land before the server exits,
  so closing the host stops the work it started.
- The kill deadline is disarmed the moment the exit arrives.
- On Windows the kill runs only while the child is alive, so a reused pid stays untouched.
- Only a parsed JSONL line disarms the startup deadline; launcher output no longer does.
- A thread id is deindexed when Codex replaces it, so `cancel` by thread reaches the run.
- A progress sink that throws releases its operation lease, instead of leaving a record whose
  cancel waits forever.
- `filesReportedByEditTools` lists each path once.
- The delegate reference names the reasoning levels the models take: `none`, `low`, `medium`,
  `high` and `xhigh` run on every model listed, `max` and `ultra` need a `gpt-5.6-*` model, and
  `ultra` sends `max` with the CLI's own task delegation on top.
- The Claude Code plugin checks every dependency before it skips the bootstrap install.

## [1.21.1] - 2026-08-14

### Added

- `codex-delegate-mcp --version` (and `-v`) prints the version and exits rather than starting the
  stdio server and waiting on stdin forever, so an install can be confirmed before it is wired
  into a host and before `doctor` can run.

### Fixed

- A progress notification the host rejects no longer exits the server. `sendNotification` returns a
  promise, and its rejection settled outside the surrounding `try`, taking every concurrent
  delegation down with the process; the heartbeat drove that path for the length of every turn.
  The child's stdout and stderr, and the readline interface reading them, now carry the error
  listener stdin already had.
- A cancel arriving after Codex has exited no longer discards the answer it already wrote. The
  outcome is read on the exit that decides it rather than after the pipes drain, so a cancel landing
  in that window cannot turn a finished run into an interrupted one and drop the final-message file
  with it. The run timers are disarmed on the same boundary: a hard cap firing during the drain used
  to leave a completed run warning that it had timed out.
- Cancelling reaches the tree Codex started even once Codex itself has exited. The kill was skipped
  whenever the direct child was gone — exactly the case where a shell, watcher or test run it
  spawned is still going. On POSIX the process group outlives its leader and is the only handle
  left on those processes. The single-pid fallback stays conditional, because that pid can have
  been reaped and reused.
- `SIGINT` and `SIGTERM` cancel in-flight delegations before the server exits. A detached worker
  does not receive a signal aimed at this process, so a host reload or Ctrl-C left an auto-approved
  agent writing the workspace with nothing left to stop it.
- The Claude Code plugin installs its dependencies on Windows. `npm.cmd` is a batch file, which Node
  refuses to spawn without a shell, so the first session after a plugin install failed with
  `spawnSync npm.cmd EINVAL` — before `doctor` existed to report it. The dependency check now looks
  for the SDK rather than a bare `node_modules`, which a half-finished install leaves behind.
- Probe timeouts kill with a signal the child cannot decline. `codex --version`, `codex login
  status`, the `--help` smoke and the git preflight probes all bounded themselves with the default
  `SIGTERM`, which a wedged process can catch and ignore; `codex --version` runs synchronously, so
  that hang froze the whole server. Git probes also run with `GIT_TERMINAL_PROMPT=0`, so a
  credential prompt cannot wait on a terminal that is not there.

## [1.21.0] - 2026-08-12

### Changed

- **Breaking**: the plugin-bundled MCP server key is renamed `codex-delegate-mcp` →
  `codex-delegate`, removing the duplicated `codex-delegate-mcp:codex-delegate-mcp` label.
  Update permission rules from `mcp__plugin_codex-delegate-mcp_codex-delegate-mcp__*` to
  `mcp__plugin_codex-delegate_codex-delegate__*` and restart your host.
- The plugin is renamed `codex-delegate-mcp` → `codex-delegate`, so the selector reads
  `codex-delegate@codex-delegate-mcp` instead of repeating itself, and the skill namespace
  is `/codex-delegate:delegate`. Claude Code v2.1.193+ migrates existing installs through
  the marketplace's new `renames` map; elsewhere, reinstall once.

Marketplace and npm package names are unchanged. Standalone installs (`claude mcp add`, project
`.mcp.json`) choose their own server key; the documented examples now use `codex-delegate`.

## [1.20.0] - 2026-08-12

### Changed

- **Breaking:** A turn's failed or declined tool calls are reported only when the run itself
  did not complete. Working around a failed command is the agent doing its job, and it reports
  the ones it cannot work around; naming every discarded attempt fired on most healthy runs and
  taught callers to skim the array that also carries capacity errors and truncated results.
- A reported command keeps 200 characters rather than 120, is collapsed onto one line, and says
  `(truncated)` when it was cut. An interpreter path can eat most of the budget, so the flag that
  explains a rejection was landing past the cut; a cut mid-token read as a syntax error. Reported
  commands are still exactly what Codex sent, with no structure inferred from them.

### Fixed

- The 1.19.1 note below misstated why deletes were blocked, and is corrected there.

## [1.19.1] - 2026-08-11

### Fixed

- Delegated runs no longer route approvals through a channel that denies them.
  `--dangerously-bypass-approvals-and-sandbox` replaces `approval_policy="never"` and opens both
  gates. *(Corrected 1.20.0: this was released as a delete fix. Codex's exec policy refuses
  `rm -f` style commands, including any `Remove-Item -Force`, above both the sandbox and the
  approval policy — so deletes carrying `-Force` are declined on every version, and the same
  delete succeeds without the flag.)*

### Removed

- `--sandbox danger-full-access` and `sandbox_mode`, redundant under the new flag.

## [1.19.0] - 2026-08-11

### Changed

- **Breaking:** Codex runs with no sandbox (`--sandbox danger-full-access`) in every mode.
  `plan`, `ask` and `review` were read-only and are now write-capable. Any mode can write
  anywhere your account can reach, and nothing prompts. Review the git diff after every run.
- **Breaking:** The delegate input `network` is renamed to `webSearch`, and controls Codex's web
  search only. `network` is now rejected, not ignored.

### Removed

- **Breaking:** `CODEX_DELEGATE_WINDOWS_SANDBOX`.
- **Breaking:** `doctor` no longer returns a `sandbox` field.

## [1.18.2] - 2026-08-11

### Removed

- The shell-wrapper unwrap added in 1.18.1 is gone. Stripping `pwsh -Command`, `bash -lc`, `sh -c`
  and `cmd /c` off a reported command meant pattern-matching someone else's argv with three
  regexes, guessing where an interpreter ends and a command begins — a guess that is wrong for any
  shell not on the list, and silently rewrites the one string a reader relies on to identify what
  Codex actually ran. The problem it addressed is real: the interpreter path can eat most of the
  120 character budget, so long commands truncate where they differ. It wants a fix that does not
  involve inferring structure from a string the producer never promised, and 1.18.1 was not it.
  Warnings again name the command exactly as Codex reported it.

### Changed

- `runCodexProcess` is assembled from named units rather than one 430-line closure. The JSONL
  event reduction, the rolling stderr tail, the outcome classification and the warning assembly
  each moved into their own function in the same file; what remains is the child's lifecycle —
  spawn, stdin, timers, kill deadline, drain — which stays whole because those parts genuinely
  interlock. Every explanatory comment moved with the code it explains. No behaviour changes: the
  exports, the result shape and the progress messages are identical.

## [1.18.1] - 2026-08-10

### Fixed

- Tool-call warnings name the command instead of the interpreter. Codex reports the whole
  invocation, so on Windows the first 50 characters of every entry were the same `pwsh.exe` path
  — against a 120 character budget that left 70 for the command itself. Long commands truncated
  exactly where they differ, and an agent retrying `vitest` with different pool flags rendered as
  one line repeated. Of seven commands captured from real runs, five truncated; the two that fit
  still carried the boilerplate. A recognised shell wrapper (`pwsh -Command`, `bash -lc`, `sh -c`,
  `cmd /c`) is now stripped before truncating. Display only: nothing reads the result, and no
  cause is inferred from it. The leading token must name a shell — matching any executable would
  turn `git -c core.pager=cat log` into `core.pager=cat log`.

## [1.18.0] - 2026-08-10

### Fixed

- A failing test suite no longer reads as a fabricated reply. Codex marks a `command_execution`
  `failed` on any non-zero exit, so delegating against a project with red tests ended almost every
  run with "The reply may describe work that did not happen" — an accusation the event does not
  support. The warning now reports the status Codex reported and asks for verification of the
  claims that depend on those calls, without inferring a cause.
- Exit codes could not carry that inference on Windows anyway. The code in the event is the
  shell's, not the program's: `pwsh -Command` collapses a sandbox denial, a red suite, a missing
  binary and a clean `process.exit(3)` all to exit 1 — verified against a live CLI, where a command
  that ran perfectly and exited 3 is reported as exit 1. Nothing keys off the value; it is shown,
  not read.

### Added

- Tool calls Codex reports as `declined` are surfaced instead of dropped. Only `failed` was
  collected, so a command blocked by policy left no trace in `warnings` at all — the shape a
  Windows sandbox-helper failure takes, per `docs/phase0/findings.md`. `declined` is reported as
  itself: it can be a benign refusal, and is never presented as a failure or a denial.

### Changed

- `describeFailedItem` is now `describeNonSuccessfulItem` and includes the item's status beside its
  exit code, so a reader can tell `failed exit 1` from `declined` at a glance. The old name would
  have been false once declined items were included.
- The delegate skill and its field reference no longer tell orchestrators to read a
  failed-tool-call warning as evidence of fabrication.

## [1.17.0] - 2026-08-10

### Changed

- `workspace` guidance has a floor. The schema description, the delegate skill and `SECURITY.md`
  now say the smallest directory *holding the task's files*, with the project root as the floor
  and never one created for the call — callers were inventing narrower directories, which does
  not scope a run, it just moves it somewhere Codex cannot do the work.
- The CI coverage floor rises to 95% lines, 87% branches and 90% functions, just under measured
  coverage, so a regression trips it instead of spending headroom nobody noticed.

### Added

- A Codex plugin manifest (`.codex-plugin/plugin.json`), held to the listing rules by tests: a
  short description, support URL, brand colour, and assets the repo actually ships.
- `TECHNICAL.md` — architecture, the tool contract, and local development.
- `llms-install.md`, setup instructions written for an agent rather than a human.
- `CONTRIBUTING.md` and issue templates for installation problems, host compatibility, and
  delegation reports.
- `glama.json`, claiming the Glama registry listing.

### Documentation

- The delegate skill is split into a workflow (`SKILL.md`) and a field reference
  (`reference.md`), so the always-loaded half is the part you act on.

## [1.16.0] - 2026-08-10

### Changed

- `delegate`, `cancel` and `doctor` return their result once, as a single compact JSON text
  block. No tool declares an `outputSchema` any more: declaring one obliges the server to also
  send `structuredContent`, and a host that reads both — Codex does — put the whole payload in
  the model's context twice. Hosts that read the text block are unaffected; a host that read
  only `structuredContent` must now parse the text block. The field list is unchanged, and a
  strict test copy fails if a new field ever ships undocumented.

### Added

- Tag pushes publish to npm from the release workflow via OIDC trusted publishing, with
  provenance, and then publish `server.json` to the MCP Registry. Requires one-time trusted
  publishing setup on npmjs.com before the first run.
- Dependabot keeps the npm dependencies and the workflow action pins current.

### Security

- Workflow actions are pinned to commit SHAs rather than moving tags, and `permissions` is
  scoped per job instead of workflow-wide.
- `.codexignore` keeps local scratch, logs and build artifacts out of plugin packaging.

## [1.15.0] - 2026-08-10

### Added

- `reasoningEffort` accepts `max`, the top tier the gpt-5.6 models take. The enum stopped at
  `xhigh`, so the level was unreachable through this bridge even though the API accepted it — the
  same lag OpenAI's own Codex config reference still has, which lists `minimal` through `xhigh` and
  no `max`. `minimal` stays for the older models that take it; as before, the enum is an allowlist
  and not a promise, and a level the model refuses comes back as the model's own error.

### Documentation

- `CONFIGURATION.md` records that on Windows a `network: true` run can have working web search and
  a sandboxed shell that still fails HTTPS at the TLS handshake. The child process is not getting
  the credential store, which is upstream of this bridge. A sealed run fails at a different layer,
  so the two are told apart by the error rather than by whether one appears.
- The delegate skill says to check `status` before trusting `result`. A run that spawns and then
  fails returns a normal result rather than raising, so a caller that only catches errors reads a
  failure as an empty success.
- The result fields are described once in the skill instead of in both the workflow steps and the
  table.

## [1.14.1] - 2026-08-04

### Fixed

- Two tests passed only on Windows and only from a short checkout path: one asserted a
  Windows-only sandbox warning, the other capped the plan-mode result at a byte budget the
  workspace path counted against. `executeDelegate` now takes the platform as an option, like the
  rest of the code already did, and the plan test counts occurrences instead of bytes. No behaviour
  change.

### Documentation

- `SECURITY.md` covers concurrent delegations (safe only across disjoint workspaces) and the brief
  now travelling on stdin, with `review` still the exception.

## [1.14.0] - 2026-08-04

One delegation at a time became several, and the brief stopped travelling on the command line.
Both were long-standing limits the code had reasons for; the reasons no longer held.

### Added

- Delegations run **concurrently**, as many as you start. Each gets a `delegationId`, announced in
  its progress stream *before* it spawns and returned with the result — the only cancel handle that
  exists while a run is still starting up, since Codex publishes no thread id until the child is up.
- `cancel` addresses one run by `delegationId`, or every run on a thread by `threadId` (a resume and
  the turn it resumes share one), or all of them when given neither.
- Starting a delegation in a workspace that overlaps a running one warns. Two agents writing one
  tree overwrite each other and the diff cannot say which did what. It is a warning, not a refusal:
  several read-only runs over one tree are fine.
- A `typecheck` script and CI gate (`tsc --noEmit` over `src`), which found a union that was never
  narrowed and a version tuple typed as a plain array.

### Changed

- **Breaking**: `cancel` statuses are now `cancelled`, `nothing-active`, `not-running` and
  `not-found`. `not-owned` is gone — with several runs live, an id either names one or it does not.
  A thread whose turn has ended reports `not-running` (still resumable), not `not-found`.
- **Breaking**: `CODEX_DELEGATE_WINDOWS_SANDBOX="off"` is removed. It omitted the flag, which
  degrades `workspace-write` to read-only, so every write was denied on a turn that still reported
  `completed`. Any value the bridge does not recognize is now passed to Codex as given, with a
  warning: the knob exists to survive a Codex change we have not shipped support for, and a list of
  modes we already knew about cannot do that.
- The Codex version is reported, never gated on. The old `0.144.0` floor was the version installed
  when the CLI was first investigated, not a measured minimum, and refusing an install on that basis
  breaks setups that work to guard against ones nobody tried. `doctor` drops `versionGate`.
- Node 20 is the declared floor, matching what CI has always tested.
- `MAX_ARGV_CHARS` is now `MAX_REVIEW_ARGV_CHARS` and applies to `review` alone.

### Fixed

- The brief travels on **stdin**, so it no longer appears in the child's command line, which any
  local process can read (`/proc/*/cmdline`, or WMI on Windows) — and briefs are told to quote the
  user's exact values. It also removes the 28,000-character limit on the brief outright — nothing
  in the bridge measures it any more. `review` is unchanged, since its target flags rule out a
  positional prompt.
- `SECURITY.md` named a result field the bridge does not ship (`filesReportedByAgent`).
- Lockfile refreshed past two high-severity advisories reaching us through the MCP SDK
  (`ip-address` SSRF, `fast-uri` host confusion). Neither is reachable from a stdio server.

## [1.13.0] - 2026-08-04

A live audit against Codex 0.145.0 found the default Windows configuration broken: every shell
command failed, in every mode, and the run still reported `status: "completed"`.

### Fixed

- The Windows sandbox defaults to `unelevated`. `elevated` needs an elevated session — on a normal
  one Codex cannot spawn its sandbox helper (`CreateProcessAsUserW failed: 5`) and every command
  fails. The flag is in `commonFlags`, so this hit `ask`, `plan` and `review` too.
- `CODEX_DELEGATE_WINDOWS_SANDBOX="off"` now warns in `agent` mode: it degrades `workspace-write`
  to read-only, so writes are denied on a turn that still completes. `CONFIGURATION.md` documents
  all three modes instead of recommending this one.
- An unknown sandbox mode falls back to the default with a warning, rather than reaching Codex and
  failing the run at config load.
- `doctor` files resolver notes under `codex.notes`, so `warnings` is empty when nothing is wrong.
  It also reports the effective Windows sandbox mode and checks the `workspace` it is given.

### Changed

- **Breaking**: `review` rejects a non-repository workspace or an unresolvable base/commit before
  spawning (`invalid_workspace` / `invalid_review_target`). The base check consults remotes as well
  as local refs, since Codex resolves `main` to `origin/main`; a git that cannot run blocks nothing.
- **Breaking**: `usage` is omitted when every count is 0 — `codex exec review` always reports zeros.
- Each Codex item is announced once, on `item.started`. Both events used to emit, so every command
  and edit notified twice and completion was announced as "running".
- The docs no longer claim an empty `warnings` means a clean run: the bridge sees failures Codex
  reports as failed tool calls, not ones it narrates in prose.

## [1.12.0] - 2026-08-03

A stress test drove the bridge end to end — real MCP client, real `spawn`, a scripted Codex — and
found four defects, every one of them on a path a run only takes once something has already gone
wrong. A successful run is unchanged.

### Fixed

- **A killed-but-unreaped run lost its entire result.** When the kill deadline fired on a process
  tree that refused to die, `exitCode` settled as `null`, and `null` is not a number: output
  validation rejected the payload *after* the handler had succeeded. The caller got
  `MCP error -32602` in place of the thread id (so the work could not be resumed), the list of
  files already edited — after a write-capable run — and both warnings. The exit code is now
  coerced where it is assigned, and a field that cannot be vouched for is dropped rather than
  allowed to take the result down with it. One consequence of the old behaviour: the
  "a process may still be running" warning was unreachable by construction, because the only
  condition that produced it was the one that destroyed the payload carrying it.
- **A background process holding stdout wedged the whole server for that process's lifetime.**
  The run awaited `'close'`, which fires only once every stdio pipe is closed, not when Codex
  exits. Anything Codex started that inherited stdout — a dev server, a watcher — kept the
  delegation open for as long as it ran: 30 235 ms for a 30 s orphan, against a Codex that had
  exited and written its answer in about 200 ms. The single-slot registry stayed held for the
  duration, so every later `delegate` was rejected with `operation_in_progress` and `cancel` was
  blocked behind the same wait — for up to the one-hour hard cap. The exit code now comes from
  `'exit'`, and the pipe drain is a bounded race measured from the exit; the same case returns in
  about 2.4 s with a warning naming the cause. The existing `DRAIN_MS` bound described exactly
  this scenario but was applied to the readline close and unref'd, so it never bound anything.
- **The result cap did not cover the stream-fallback path.** `maxResultBytes` guarded the
  final-message file, but the `agent_message` substituted when that file is missing was passed
  through at whatever size the CLI streamed it: a 64 MB message came back verbatim, 128 MB on the
  wire, reported as `status: "completed"`. A run whose authoritative file is missing is the more
  likely one to be pathological, not the less. Both paths are capped now.
- **`stderrTail` kept the wrong end of stderr.** Capture stopped at the first 64 KB and the tail
  was then taken of that prefix, so the diagnosis — which a dying process writes last — was
  precisely the part discarded. With 1 MB of noise ahead of `fatal: …`, the caller received 2 008
  characters of padding and never saw the reason. stderr is now kept as a rolling tail.

### Changed

- An over-cap result is truncated, with a warning saying so, instead of being discarded. The old
  behaviour answered a too-long result with an empty one.
- The thread id, the edited-file list and the plan step list are bounded — 200 characters, 500
  entries, 200 steps — each with a warning when the bound bites. All three are chosen by the child
  process and were echoed back verbatim; a 50 000-character thread id was stored in the operation
  registry and returned to the caller. An over-long thread id is refused rather than truncated: a
  truncated id resumes nothing and matches no cancel, while looking like it should do both.
- The text copy of a delegate result is no longer pretty-printed. It duplicates
  `structuredContent` for hosts that do not read structured output, and indenting the larger of
  the two copies cost about 15% of every result.

## [1.11.0] - 2026-07-25

A subtraction release. A review of every commit since 1.7.0 asked which fixes were load-bearing
and which were belt-and-suspenders; this removes the ones that guarded against nothing, plus a
field name that promised more than it delivered.

### Changed

- **Breaking**: `filesReportedByAgent` is now `filesReportedByEditTools`. Codex emits
  `file_change` for its own edit tool and nothing else, so files written by a shell command it
  ran — a formatter, a codegen script, `sed` — never appeared in the list. The old name read as
  "everything the agent touched" and quietly wasn't. The narrower list is still worth having:
  it says what Codex edited *itself*, which a diff against a dirty tree cannot.
- **Breaking**: `finalMessageAvailable` is gone from the result. `status`, `reason` and
  `resultSource` already said whether the answer was authoritative.
- **Breaking**: `idle-timeout` is gone from the `reason` enum, along with the
  `CODEX_DELEGATE_IDLE_MS` knob. 1.7.0 established that a mid-turn idle guard cannot tell a
  quiet run from a wedged one and defaulted it off; keeping it as dead-by-default configuration
  was the wrong half of that fix. A run is bounded by the startup deadline and the hard cap.
- Warnings that restated a field were dropped: the resume mismatch (`resumed: false` says it),
  the stream-fallback caveat (`resultSource` says it), and "final result unavailable"
  (`status` plus `reason` say it). Tool and server descriptions no longer restate defaults the
  schema already encodes.

### Removed

- The result-file `stat` before the read. The cap is 10MB; reading that and then rejecting it
  was never the OOM the guard was written for, and it cost a syscall and a TOCTOU gap on every
  successful run. The size check now runs on what was read.
- The executable path in the argv length estimate. `MAX_ARGV_CHARS` reserves 4,767 characters
  under the Windows limit and a Codex binary path is about 100, so the guard could not fire.

## [1.10.0] - 2026-07-25

Three findings from an independent audit of the delegate surface: an input that vanished, an
answer sent twice, and a cancel that answered before it was true.

### Changed

- **Breaking**: unknown tool inputs are rejected instead of silently dropped. The schemas were
  permissive, so zod stripped anything it did not recognise — a mistyped `resumeThredId` meant
  no resume, no error, and a thread's context quietly lost. The error names the offending key.
- **Breaking**: in `plan` mode `result` is the plan's `overview`, not the plan JSON repeated.
  The final message *is* the plan, so returning it verbatim shipped the same payload twice —
  most of a plan envelope was duplicate. `plan.overview` and `plan.steps` are unchanged, and a
  final message that does not parse as a plan still comes back in `result` untouched.
- `cancel` resolves once the process has actually ended rather than once the kill was
  requested. It previously returned `cancelled` off an un-awaited abort, so the caller could be
  told a delegation was over while Codex was still running. The kill deadline bounds the wait,
  so a process tree that refuses to die cannot hang the cancel either.

## [1.9.0] - 2026-07-25

A result-contract pass. 1.8.0 made failure legible; this makes the envelope worth reading —
a live `ask` returning one word carried roughly 400 characters of metadata, most of it the
same on every call.

### Changed

- **Breaking**: `status`, `exitCode`, `timedOut` and `cancelled` were four fields encoding one
  outcome. They collapse to `status` plus `reason` — `cancelled`, `startup-timeout`,
  `idle-timeout`, `hard-cap`, `agent-error`, `died-mid-turn`, `exit-nonzero` — which says which
  of the several ways to not finish actually happened. `reason` is omitted on a completed run,
  and `exitCode` is kept only when the run did not complete.
- **Breaking**: `mode` is gone from the result. It echoed the caller's own input.
- **Breaking**: `warnings`, `filesReportedByAgent` and `resumed` are omitted when they carry no
  signal — empty arrays, and `resumed` when no resume was requested. A field present on every
  call teaches the caller to stop reading it, and `warnings` is where real defects appear.
  Absence of `warnings` now means a clean run.

### Fixed

- The argv length limit counts the executable path. It measured only the arguments, so a spec
  just under the ceiling could still overflow `CreateProcess` behind a long binary path.
- A cached Codex resolution is revalidated before use. Reinstalling or moving the binary left
  the bridge spawning a path that no longer existed, failing every delegation until a restart.

### Internal

- `doctor` has tests: it was the least-covered module in the repo at 10% of lines, now 97%. Its
  subprocess calls are injectable so the login probe and the deep surface probe can be exercised
  without a real CLI.
- CI runs the matrix on Node 20 as well as 22 and 24, and the coverage floor rises to 93/85/87.
  Node 18 is still declared in `engines` but not exercised.

## [1.8.0] - 2026-07-25

A correctness pass driven by live probing against Codex CLI 0.145.0. The theme is that the
result envelope used to look the same whether a run worked or not; now failure is legible.

### Fixed

- A failed turn reports the reason Codex gave. `turn.failed` carries the diagnosis in
  `error.message` and an `error` event repeats it; neither was read, so a rejected argument
  came back as `result: ""` with no explanation. The one stderr line that was promoted,
  `Reading additional input from stdin...`, is boilerplate Codex prints on every non-TTY run —
  it is now filtered rather than presented as the fault.
- A turn whose tool calls all failed no longer reads as a clean success. Codex marks the item
  `status: "failed"`; only `item.type` was read, so a run where every command was denied
  returned `status: "completed"` with a reply describing work that never happened.
- The 90s idle timer no longer kills healthy runs. Codex emits nothing for the body of a shell
  command or a long reasoning pass — a captured session showed three frames followed by 120s of
  silence — so any command outrunning the timer was tree-killed just before finishing. `idleMs`
  was also unreachable: nothing passed it and no env var set it.
- A kill that fails to reap the process tree can no longer wedge the server. `taskkill` can
  report success and leave the tree up; the awaited `close` then never arrived, the lease was
  never released, and every later delegation failed with `operation_in_progress`.
- The temp directory is removed on every exit path. It was created before `buildCodexArgs` and
  `acquire`, so an oversized spec or a concurrent call leaked one per attempt.
- A cancel landing after a clean finish is no longer reported as `cancelled: true`.
- The result file is size-checked before it is read, instead of being loaded and then rejected.
- The `where`/`which` probe is time-boxed. It is synchronous, so a wedged probe froze the whole
  server: no progress, no `cancel`, no stdio.
- A `close` that arrives with lines still queued no longer drops them; a late `turn.failed`
  could otherwise read as success.

### Added

- `usage` — per-turn token counts (`inputTokens`, `cachedInputTokens`, `cacheWriteInputTokens`,
  `outputTokens`, `reasoningOutputTokens`). Codex has always sent these on `turn.completed`.
- `resultSource: "stream-fallback"` — when a run is interrupted before the authoritative
  `--output-last-message` file is written, the last streamed message is returned with a warning
  saying it is not the final answer. A completed run never falls back to narration.
- `CODEX_DELEGATE_STARTUP_MS` (60s spawn-to-first-output deadline), `CODEX_DELEGATE_IDLE_MS`
  (opt-in mid-turn idle, off by default), `CODEX_DELEGATE_HARD_CAP_MS`,
  `CODEX_DELEGATE_HEARTBEAT_MS`. A malformed or negative value falls back to its default.
- `CODEX_DELEGATE_WINDOWS_SANDBOX` overrides the hardcoded `windows.sandbox="elevated"`; `off`
  omits the flag. `elevated` needs an elevated session — on a normal one Codex cannot spawn its
  sandbox helper (`CreateProcessAsUserW failed: 5`) and every shell command fails.
- A `still working` progress heartbeat naming elapsed time, silence age, and the running
  command, and the thread id in the first progress notification.
- `reasoningEffort` accepts `none`, which the gpt-5.6 models take. They reject `minimal`, which
  older models take; a rejected value now returns the model's own list of what it accepts.
- CI gates on a coverage floor and a high-severity `npm audit`; the lockfile moved off the
  `fast-uri` advisory.

### Changed

- **Breaking**: `workspace` must exist and be a directory. A typo used to reach Codex and be
  created by its first write, so it looked like success at every layer.
- **Breaking**: `workspace` is required when `resumeThreadId` is set. `codex exec resume` has
  no `--cd`, so an omitted workspace silently ran the thread in the server's own directory
  while carrying the original workspace's context — a cross-repository write with no signal.
- **Breaking**: resolver setup notes no longer appear in a delegate result's `warnings`. They
  described the setup, not the run, and fired on every call; `doctor` reports them. `warnings`
  is now empty on a clean run, so anything in it is real.

## [1.7.0] - 2026-07-17

### Changed

- README positions Claude Code, Cursor, and Copilot as orchestrator hosts; dropped unused Codex-as-host plugin packaging
- Doctor resolves the Codex CLI fresh on every run and probes login/help surfaces asynchronously
- Delegate input/output schemas, tool descriptions, and server instructions derive from shared command constants (no more hardcoded default drift)
- stderr capture is capped by bytes (not UTF-16 chars) and decoded once after exit

### Fixed

- Process cleanup (timers, abort listener, readline) now runs even when spawn fails
- Already-cancelled requests no longer spawn Codex just to kill it
- Windows PATH resolution skips unspawnable `.cmd` shims with a clear warning instead of failing later with EINVAL
- Cancel tool returns a structured error instead of crashing if cancellation fails

## [1.6.0] - 2026-07-17

### Changed

- Replaced git porcelain `touchedFiles` with native JSONL `filesReportedByAgent`
- Timeout model is now 90s idle (activity-reset) + 1h hard cap (`timeoutMs`)
- Resume argv includes `--skip-git-repo-check`
- Failures include a stderr tail in warnings
- Empty/whitespace `model` is rejected instead of silently defaulting
- README, plugin packaging, marketplace manifests, and slash command

### Fixed

- Doctor deep-check no longer matches bare `-o` in help text
- Oversized specs are rejected before hitting the Windows argv limit

## [1.5.0] - 2026-07-16

### Changed

- Codex Fast mode defaults to Standard (`fast=false`, leave unset). Enable only when the user asks (`fast=true` → `service_tier="fast"` + `features.fast_mode=true`).

## [1.4.0] - 2026-07-16

### Fixed

- Explicitly force Codex Fast mode off on every run (`service_tier="default"`, `features.fast_mode=false`). Leaving it unset is not enough under catalog-driven Fast tiers.

## [1.3.0] - 2026-07-16

### Changed

- Default worker model is `gpt-5.6-terra` with `reasoningEffort=high` (needed because `--ignore-user-config` skips `~/.codex/config.toml`)
- Fast mode stays always off / not exposed; orchestrator overrides model or effort only when the user asks

## [1.2.0] - 2026-07-16

### Fixed

- Timeout no longer sets `cancelled=true` (only `timedOut`)
- Cancel with a caller `threadId` requires an exact match — stale ids cannot cancel a turn that has not published its thread id yet
- Whitespace-only `model` / `reasoningEffort` no longer become empty CLI flags
- Ask mode rejects `--output-schema` (plan-only)
- Exit 0 while turn is still `in_progress` is failed, not completed (no partial final)
- Plan mode validates plan JSON shape before exposing `plan`

### Tests

- Added sneaky unhappy-path suite for races, ownership, argv edge cases, and fail-closed finals

## [1.1.0] - 2026-07-16

### Fixed

- Prefer `turn.failed` over exit-code ambiguity when classifying run status
- Make process kill and PATH lookup injectable so cancel/resolver tests do not hang on Windows

### Tests

- Expanded unhappy-path coverage: empty spec, network/mode conflicts, resume+review, timeouts, plan schema requirements, fail-closed finals, cancel ownership, invalid model/live probes
- Live smoke verified ask/plan/agent/review/resume/cancel against Codex CLI 0.144.4

## [1.0.0] - 2026-07-16

### Added

- Lean MCP worker bridge for OpenAI Codex CLI (`codex exec --json`)
- Tools: `delegate`, `cancel`, `doctor`
- Modes: `agent`, `plan`, `ask`, and native `review`
- Fail-closed final answers via `--output-last-message`
- Concurrent cancel with single-flight operation registry
- Git-based `touchedFiles` when the workspace is a repo
- Claude / Codex / Copilot-oriented install docs and delegate skill
