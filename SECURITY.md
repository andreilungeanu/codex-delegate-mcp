# Security

## What this plugin does

`codex-delegate-mcp` spawns the **OpenAI Codex CLI** (`codex exec`) in your workspace. What a run
may do depends on its mode:

- `ask`, `plan` and `review` run in Codex's **read-only sandbox** (`--sandbox read-only` with
  `approval_policy="never"`): the shell reads files, cannot write them or reach the network, and
  a request to step outside the sandbox is refused.
- `agent` runs in Codex's **workspace-write sandbox with network on and its auto-reviewer**
  (`--sandbox workspace-write`, `sandbox_workspace_write.network_access=true`,
  `approval_policy="on-request"`, and `--approvals-reviewer auto-review`, or
  `approvals_reviewer="auto_review"` before Codex CLI 0.180.0): it writes inside `workspace`
  and the system temp folder and reaches the network without review, and the auto-reviewer approves
  or refuses each write elsewhere and each command Codex's rules hold for review. The reviewer is a model and can approve
  an action it should refuse. Windows' elevated sandbox fails HTTPS from curl, `Invoke-WebRequest`
  and git; Codex may retry such a call through the reviewer, and `windows.sandbox = "mxc"` in
  `config.toml` runs them inside the sandbox.

`CODEX_DELEGATE_FULL_ACCESS=1` runs every mode with `--dangerously-bypass-approvals-and-sandbox`
instead: **every command is auto-approved**, and a delegated task can create, modify, or delete
files anywhere your user account can reach, and reach the network. It is for a machine or provider
where Codex's sandbox or reviewer cannot run, such as Windows' unelevated sandbox.

The sandbox covers the commands and edits Codex makes. MCP servers from `~/.codex/config.toml` run
outside it, and `webSearch` controls Codex's web search tool only.

Every run loads `~/.codex/config.toml`, so its plugins, MCP servers, model provider and project
trust apply; the mode's sandbox and approval flags, and the `model`, `reasoningEffort`, `webSearch`
and `fast` a call sends, override it. A `default_permissions` profile there does not loosen a
mode's sandbox.
Every run turns off the hooks and the `notify` program in that config (`--disable hooks`,
`notify=[]`), and passes neither `--trust` nor `--ignore-rules`. On Codex CLI 0.175.0
and later a run into a git repository leaves `~/.codex/config.toml` unchanged, and Codex loads the
repository's `.codex/config.toml` only when that config trusts the project.

Treat every `delegate` call like handing an engineer a shell on your machine.
Your MCP host (Claude Code, etc.) is the orchestrator: it should scope the brief, then review
`filesReportedByEditTools` and the git diff. That field lists only what Codex's edit tool
reported touching — files written by a shell command it ran are not in it, and the git diff
misses anything outside the repository, so neither is a complete record.

## Running several at once

Delegations run concurrently. Give them **disjoint workspaces** — necessary, though not
sufficient, since an `agent` run writes outside its workspace once the reviewer approves, and any
run can with full access.
Two agents writing one tree overwrite each other, and the git diff cannot say which did what, so
the time to separate them is when you write the briefs.

## The brief

The brief goes down Codex's stdin rather than its command line, so it does not show up in
`/proc/*/cmdline` on Linux or Process Explorer on Windows. That is not the same as private:
Codex writes the whole thread to `~/.codex/sessions`, which anything running as you can read.
The delegate skill tells the orchestrator to quote the user's exact values, so keep credentials
out of a brief.

`review` is the exception: its target flags rule out a positional prompt, so its brief still
travels in the command line. Keep secrets out of a review brief.

## Recommendations

- Point `workspace` at the smallest directory that holds the task's files — never `$HOME`, a
  filesystem root, or a directory created for the call. With no such directory, use the project
  root. `agent` writes inside it without review, and Codex cannot do the work from a directory
  that lacks the task's files.
- Review `filesReportedByEditTools` and the git diff before committing.
- `ask`, `plan` and `review` keep Codex's shell and edit tools from writing. An MCP server from
  your Codex config can still write, and full access lifts the sandbox from every mode.
- Codex runs **connected**: web search, MCP servers, and `agent`'s shell. An agent that can both
  read your repo and reach the network is what turns a prompt injection into an exfiltration, so
  do not point a delegation at content you did not write.
- Run verification (tests, lint) after delegation — the delegate skill asks the host to do this.

## Reporting vulnerabilities

Open a [GitHub Security Advisory](https://github.com/andreilungeanu/codex-delegate-mcp/security/advisories/new)
or email the maintainer listed in `package.json`. Do not file a public issue with exploit details.
