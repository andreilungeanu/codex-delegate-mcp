# Terms of Use

Codex Delegate is provided under the MIT License on an "as is" basis, without warranties or guarantees.

The plugin runs locally and starts the OpenAI Codex CLI with access to the workspace selected for a delegation. An `agent` run may create, modify, or delete files, and so may any run with `CODEX_DELEGATE_FULL_ACCESS` set. `ask`, `plan` and `review` run Codex's commands and edits in a read-only sandbox, which does not cover MCP servers from your Codex config. You are responsible for choosing an appropriate workspace, reviewing changes, protecting credentials, and complying with the terms that apply to Codex/OpenAI, your MCP host, and any model you select.

The project author does not operate the Codex service, receive delegated source code, or control the behavior of third-party models and clients. Do not use the plugin for unlawful activity or in a way that violates third-party rights or service terms.
