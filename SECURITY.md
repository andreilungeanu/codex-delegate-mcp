# Security

## What this plugin does

`codex-delegate-mcp` spawns the **OpenAI Codex CLI** (`codex exec`) in your workspace and
**auto-approves every command it runs** (`--dangerously-bypass-approvals-and-sandbox`), in
every mode — `agent`, `plan`, `ask` and `review`.

Delegated tasks can create, modify, or delete files anywhere your user account can reach, and
reach the network. `webSearch: false` turns off Codex's web search tool only; the worker's
shell has network access regardless. Codex's sandbox modes are not used.

Every run loads `~/.codex/config.toml`, so its plugins, MCP servers, model provider and project
trust apply; the delegate's `model`, `reasoningEffort`, `webSearch` and `fast: true` override it.
Every run passes `--disable hooks`, and not `--trust` or `--ignore-rules`. On Codex CLI 0.175.0
and later a run into a git repository leaves `~/.codex/config.toml` unchanged, and Codex loads the
repository's `.codex/config.toml` only when that config trusts the project.

Treat every `delegate` call like handing an engineer a shell on your machine.
Your MCP host (Claude Code, etc.) is the orchestrator: it should scope the brief, then review
`filesReportedByEditTools` and the git diff. That field lists only what Codex's edit tool
reported touching — files written by a shell command it ran are not in it, and the git diff
misses anything outside the repository, so neither is a complete record.

## Running several at once

Delegations run concurrently. Give them **disjoint workspaces** — necessary, though not
sufficient, since `workspace` is the worker's working directory and a run can reach outside it.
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
  root. A narrower directory does not limit what the run can reach, and Codex cannot do the work
  from a directory that lacks the task's files.
- Review `filesReportedByEditTools` and the git diff before committing.
- Do not rely on `mode: "plan"` or `mode: "ask"` to prevent writes. Every mode can write: `ask`
  sends the brief unchanged, and `plan` adds an output schema for the reply.
- Codex runs **connected**, and `webSearch: false` does not change that — it turns off web search
  only. The worker's shell keeps network access in every configuration. An agent that can both
  read your repo and reach the network is what turns a prompt injection into an exfiltration, so
  do not point a delegation at content you did not write.
- Run verification (tests, lint) after delegation — the delegate skill asks the host to do this.

## Reporting vulnerabilities

Open a [GitHub Security Advisory](https://github.com/andreilungeanu/codex-delegate-mcp/security/advisories/new)
or email the maintainer listed in `package.json`. Do not file a public issue with exploit details.
