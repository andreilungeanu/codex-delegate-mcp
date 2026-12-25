# Codex Delegate

**Turn your coding agent into a council. Bring GPT-6.3 Astra and GPT-6.2 Sol into the conversation, then hand them the work.**

[![npm version](https://img.shields.io/npm/v/codex-delegate-mcp)](https://www.npmjs.com/package/codex-delegate-mcp)
[![npm downloads](https://img.shields.io/npm/dt/codex-delegate-mcp)](https://www.npmjs.com/package/codex-delegate-mcp)
[![MCP Registry](https://img.shields.io/badge/MCP%20Registry-listed-blue)](https://registry.modelcontextprotocol.io/v0.1/servers?search=codex-delegate&version=latest)
[![codex-delegate-mcp MCP server](https://glama.ai/mcp/servers/andreilungeanu/codex-delegate-mcp/badges/score.svg)](https://glama.ai/mcp/servers/andreilungeanu/codex-delegate-mcp)
[![node](https://img.shields.io/node/v/codex-delegate-mcp)](https://nodejs.org)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![tests](https://github.com/andreilungeanu/codex-delegate-mcp/actions/workflows/test.yml/badge.svg)](https://github.com/andreilungeanu/codex-delegate-mcp/actions/workflows/test.yml)

<img src="assets/logo-light.png" alt="Codex Delegate logo" width="105" align="left" hspace="15">

Codex Delegate is the MCP bridge to the **OpenAI Codex CLI**. From Claude Code, Cursor, Copilot or any MCP client, your agent can ask Codex for a second opinion, put one question to several models at once, or hand Codex a plan, a fix or a review, and get a structured result back from each call.

<br clear="left">

![A terminal recording of Claude Code asking Codex (GPT-6.2 Sol) why a repo prints "today 0": in ask mode Codex finds that commits are bucketed by UTC while the grid uses local dates; Codex then builds the fix on the same thread with a test that fails on the old code, and Claude checks the diff and the tests before reporting today 4](assets/demo.gif)

## 🧠 Get a second opinion

> Ask Codex what it thinks about moving the session store to SQLite.

Codex reads the repo and answers in `ask` mode, and your agent sets that answer beside its own. You see where the two disagree before you choose a direction.

Ask several at once, and your agent sends each the same brief in parallel, compares the answers, and checks the claims that matter:

> Ask gpt-6.2-sol and gpt-6-luna whether we should split this service, and tell me where they disagree.

With [Grok Delegate](https://github.com/andreilungeanu/grok-delegate-mcp) or [Antigravity Delegate](https://github.com/andreilungeanu/agy-delegate-mcp) installed too, the same prompt reaches Grok, Composer or Gemini.

## 🛠️ Hand off the work

> Use Codex to migrate src/api from callbacks to async/await and update the tests. Plan it first.

Your agent writes the brief, Codex edits the files, and your agent reads the diff and runs the tests before it reports back.

- 📋 **Plan, approve, build** — `plan` returns schema-validated steps; once you approve, the same thread implements them.
- 🔎 **Native review** — `review` runs Codex's own reviewer over uncommitted work, a base branch, or a single commit.
- 🧵 **Resume** — follow up on the same thread with `resumeThreadId`. `resumed: false` tells you the context did not carry over.

![You and your agent understand the task, write the brief and review the diff; the MCP delegate tool hands that brief to the OpenAI Codex CLI, which implements it and edits your workspace; one compact JSON result comes back with what changed, which files, and the thread id](assets/flow.png)

## Features

- 📦 **One result you can review** — a compact JSON block: the final answer, `status`, the files Codex's edit tools reported changing, cumulative thread token counts, and the `threadId` to continue from. Fields that carry no signal are omitted.
- ⏳ **Runs in the background, with MCP Tasks** — `delegate` serves the MCP Tasks extension (`io.modelcontextprotocol/tasks`), so a host that speaks it gets a task back once Codex starts its thread and the result when Codex finishes. In the main session of the interactive Claude Code CLI, you keep working and the result arrives as a task notification; calls from subagents wait for the result.
- 🧑‍🤝‍🧑 **Run several, cancel cleanly** — the same question across models, or independent workers, each in its own directory or Codex worktree (`worktree: true`). `cancel` waits for the exit; when it cannot confirm one, the delegate result warns.
- 🔒 **Sandboxed by mode** — `ask`, `plan` and `review` run read-only and offline. `agent` writes inside the workspace with network access, and Codex's auto-reviewer approves or refuses anything beyond it.
- 🔋 **Runs on Codex's own account** — delegated work uses whatever the Codex CLI is signed in with, plan or API key, separate from your host's chat quota.
- 🤝 **One-command install** — Claude Code, Google Antigravity, GitHub Copilot CLI, Cursor and VS Code take it as a plugin, with a skill that teaches your agent to write the brief and review the result. JetBrains, Devin Desktop (Windsurf), Visual Studio and the rest add the stdio server in settings.
- 🩺 **`doctor`** — checks the Codex CLI, login and workspace, and lists what needs action.

![A delegate result: one compact JSON block with the final answer, status, thread and delegation ids, workspace, Codex CLI version, cumulative thread token usage, and the files the edit tools reported changing](assets/result-json.png)

## Your agent and its peers

Each plugin works on its own, and they are built to work together. Install the ones your subscriptions cover, and the agent you already use can bring Gemini 4 Neon or Carbon, Gemini Helium, GPT-6.3 Astra or GPT-6.2 Sol, and Grok 4.7 or Composer 2.5 into the same conversation as peers. One question goes to all of them in parallel, and your agent sets their answers beside its own.

> Ask Gemini Neon, Codex Sol and Grok 4.7 how they would restructure the auth module, then tell me where they agree.

![A terminal recording of Claude Code asking Gemini Neon, Codex Sol 6.2 and Grok 4.7 why a repo prints "today 0": three delegate calls run as background tasks, the answers come back one by one, and Claude lists where the models agree and where they differ; Grok then builds the fix in the same session, and Claude confirms the new test fails on the old code and all four tests pass](assets/council.gif)

- **Codex Delegate** (this one) — the OpenAI Codex CLI: GPT-6.3 Astra, GPT-6.2 Sol and the other Codex models
- [Grok Delegate](https://github.com/andreilungeanu/grok-delegate-mcp) — the Grok Build CLI: Grok 4.7, Composer 2.5
- [Antigravity Delegate](https://github.com/andreilungeanu/agy-delegate-mcp) — Google Antigravity's CLI: Gemini 4 Neon and Carbon, and Gemini Helium

Model names are examples; each CLI offers what your account includes.

## Local or cloud models

Codex Delegate runs whichever model provider Codex's `~/.codex/config.toml` selects: a local server such as LM Studio, or a cloud provider that serves the Responses API. Set it up [as Codex documents](https://developers.openai.com/codex/config-advanced); a delegation runs the model that config names unless the agent asks for another the provider serves.

<table>
<tr>
<td align="center" width="50%"><img src="assets/providers-local.gif" width="100%" alt="A terminal recording of Claude Code asking Muse Glimmer 1.5, running locally in LM Studio, why a repo prints &quot;today 0&quot;: Codex finds that commits are bucketed by UTC date while the grid uses local dates, then fixes it with a test, and Claude confirms the tests pass"><br><b>Muse Glimmer 1.5</b> · Local - LM Studio</td>
<td align="center" width="50%"><img src="assets/providers-cloud.gif" width="100%" alt="A terminal recording of Claude Code asking DeepSeek-V4.1-Flash-1214, on a cloud provider, why a repo prints &quot;today 0&quot;: Codex finds that commits are bucketed by UTC date while the grid uses local dates, then fixes it with a test, and Claude confirms the test fails on the old code and passes on the new"><br><b>DeepSeek-V4.1-Flash-1214</b> · Cloud Provider</td>
</tr>
</table>

## Install

You need [Node.js 20+](https://nodejs.org/) and the [OpenAI Codex CLI](https://github.com/openai/codex), already logged in (`codex login`).

### Claude Code

```shell
/plugin marketplace add andreilungeanu/codex-delegate-mcp
/plugin install codex-delegate@codex-delegate-mcp
```

Then just ask:

> Delegate to Codex: migrate src/api from callbacks to async/await and update the tests, then walk me through what changed.

That's the whole loop — Claude writes the brief, Codex edits the files, Claude walks you through the diff.

### Cursor

[![Add to Cursor](https://cursor.com/deeplink/mcp-install-dark.svg)](https://cursor.com/en/install-mcp?name=codex-delegate&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsImNvZGV4LWRlbGVnYXRlLW1jcCJdfQ%3D%3D)

Or add it under **Customize → MCPs** in the sidebar, or in `~/.cursor/mcp.json` (every project) or `.cursor/mcp.json` (this project):

```json
{
  "mcpServers": {
    "codex-delegate": {
      "command": "npx",
      "args": ["-y", "codex-delegate-mcp"]
    }
  }
}
```

Then ask Cursor to delegate implementation to Codex the same way.

### Google Antigravity

```shell
agy plugin install https://github.com/andreilungeanu/codex-delegate-mcp
```

Restart the Antigravity app to load it. If you added `codex-delegate` to `mcp_config.json` by hand, remove that entry.

The server runs the latest npm release at each start. The skill stays at the installed copy; to update it, run `agy plugin uninstall delegate-to-codex` and install again.

Without the CLI, use the manual config under [More clients](#more-clients).

### GitHub Copilot CLI

```shell
copilot plugin marketplace add andreilungeanu/codex-delegate-mcp
copilot plugin install codex-delegate@codex-delegate-mcp
```

The server alone, without the skill: `copilot mcp add codex-delegate -- npx -y codex-delegate-mcp`.

### More clients

<details>
<summary><strong>VS Code</strong> — one-click install, or <code>.vscode/mcp.json</code></summary>

[![Install in VS Code](https://img.shields.io/badge/VS_Code-Install_server-0098FF?style=flat-square&logo=visualstudiocode&logoColor=white)](https://vscode.dev/redirect/mcp/install?name=codex-delegate&config=%7B%22type%22%3A%22stdio%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22codex-delegate-mcp%22%5D%7D)
[![Install in VS Code Insiders](https://img.shields.io/badge/VS_Code_Insiders-Install_server-24bfa5?style=flat-square&logo=visualstudiocode&logoColor=white)](https://insiders.vscode.dev/redirect/mcp/install?name=codex-delegate&config=%7B%22type%22%3A%22stdio%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22codex-delegate-mcp%22%5D%7D&quality=insiders)

```json
{
  "servers": {
    "codex-delegate": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "codex-delegate-mcp"]
    }
  }
}
```

Or run **Chat: Install Plugin From Source** with this repository's URL (needs the `chat.plugins.enabled` setting).

</details>

<details>
<summary><strong>JetBrains AI Assistant</strong> — Settings → Tools → AI Assistant → MCP</summary>

Under **Settings → Tools → AI Assistant → Model Context Protocol (MCP)**, click **Add** and paste this JSON:

```json
{
  "mcpServers": {
    "codex-delegate": {
      "command": "npx",
      "args": ["-y", "codex-delegate-mcp"]
    }
  }
}
```

</details>

<details>
<summary><strong>Devin Desktop (formerly Windsurf)</strong> — <code>~/.config/devin/mcp_config.json</code></summary>

This config is for Devin Local, the default agent (Local 3.6+). On Windows the file is `%APPDATA%\devin\mcp_config.json`. Legacy Cascade and older Windsurf builds read `~/.codeium/windsurf/mcp_config.json`.

```json
{
  "mcpServers": {
    "codex-delegate": {
      "command": "npx",
      "args": ["-y", "codex-delegate-mcp"]
    }
  }
}
```

Heads-up: Devin Desktop's Cascade agent caps you at 100 tools across all servers.

</details>

<details>
<summary><strong>Visual Studio 2026 / 2022</strong> — <code>%USERPROFILE%\.mcp.json</code></summary>

```json
{
  "servers": {
    "codex-delegate": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "codex-delegate-mcp"]
    }
  }
}
```

Visual Studio 2022 needs 17.14+. Note the top-level key is `servers`, not `mcpServers`. A `.mcp.json` in the solution directory scopes it to that solution.

</details>

<details>
<summary><strong>OpenCode</strong> — <code>~/.config/opencode/opencode.json</code> or project <code>opencode.json</code></summary>

OpenCode does **not** use `mcpServers`. Local servers go under `mcp`, with `type: "local"` and `command` as one array:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "codex-delegate": {
      "type": "local",
      "command": ["npx", "-y", "codex-delegate-mcp"],
      "enabled": true
    }
  }
}
```

This is the v1 shape, which OpenCode v2 still reads (v2's native form is `mcp.servers`).

</details>

<details>
<summary><strong>Google Antigravity</strong> (without the plugin) — <code>~/.gemini/config/mcp_config.json</code> or workspace <code>.agents/mcp_config.json</code></summary>

```json
{
  "mcpServers": {
    "codex-delegate": {
      "command": "npx",
      "args": ["-y", "codex-delegate-mcp@latest"],
      "timeoutSeconds": 21660,
      "tools": { "delegate": { "background": "always" } }
    }
  }
}
```

</details>

<details>
<summary><strong>Kilo Code</strong> — <code>kilo.jsonc</code> (<code>mcp</code> key, not <code>mcpServers</code>)</summary>

Same shape as OpenCode: `type: "local"` and `command` as one array.

```json
{
  "mcp": {
    "codex-delegate": {
      "type": "local",
      "command": ["npx", "-y", "codex-delegate-mcp"],
      "enabled": true
    }
  }
}
```

In the VS Code extension: **Settings → MCP → Add Server → Local (stdio)**. On Windows, if `npx` is not found, use command `cmd` with arguments `/c`, `npx`, `-y`, `codex-delegate-mcp`.

</details>

### Kiro and any other MCP client

Add the following server to the client's MCP config — for Kiro, `~/.kiro/settings/mcp.json` (user) or `.kiro/settings/mcp.json` (workspace):

```json
{
  "mcpServers": {
    "codex-delegate": {
      "command": "npx",
      "args": ["-y", "codex-delegate-mcp"]
    }
  }
}
```

MIT © [Andrei Lungeanu](https://github.com/andreilungeanu)

<sub>[Technical reference](TECHNICAL.md) · [Security](SECURITY.md) · [Privacy](PRIVACY.md) · [Terms](TERMS.md) · [Changelog](CHANGELOG.md)</sub>
