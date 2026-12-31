# delegate reference

What a result field or failure `reason` means and what to do next.

## Result

One compact JSON text block; a `delegate` run as an MCP task returns it as the task's result.
Fields that carry no signal are omitted, so anything present is worth reading.

| Field | When present | Meaning |
| --- | --- | --- |
| `status` | always | `completed`, `failed` or `interrupted`. |
| `result` | always | Codex's final message on `completed`, or the plan's `overview` in `plan` mode; a final message that is not a valid plan is here as written, with `status: "failed"`. Empty on every other outcome, where the thread and `warnings` say what happened. Partial answers are never substituted. |
| `reason` | not `completed` | See the table below. |
| `warnings` | non-empty | Read first. Codex's own notices (a rerouted model, a deprecated setting) appear on every status. Files whose edit failed, was refused or did not finish, with no later edit that succeeded, are named on every status. Other tool calls Codex reported as failed, declined or interrupted appear only when the run did not complete, and failures it only narrates in prose never do, so absence is not a clean bill of health. |
| `filesReportedByEditTools` | non-empty | Files Codex's edit tool reported changing. Paths inside the workspace are relative; others are absolute. `git status` and the diff are the better record. |
| `execution` | Codex called a tool | `toolCalls`: count per item type (`command_execution`, `file_change`, `mcp_tool_call`, `web_search`, …). `commands`: `{command, exitCode?, status?, runs?}`, the last 8, after up to 5 older ones that failed or did not complete; `commandsOmitted` counts the rest. `command` is the script Codex passed to the shell; a command run more than once appears once, at its last run. `status` appears only without an exit code: `declined` (never ran) or `in_progress` (running when Codex stopped). |
| `resumed` | resume requested | `false`: Codex started a fresh thread and the prior context did not carry over. |
| `usage` | when reported | Cumulative token counts for the thread (`scope: "thread"`), earlier turns included; do not sum across results for one thread. Absent in `review`. |
| `delegationId` | always | This run's `cancel` handle. |
| `threadId` | when Codex reported one | Pass as `resumeThreadId` to continue. |
| `plan` | `plan` mode, valid plan | The structured plan. |
| `exitCode` | not `completed`, code observed | Process exit code; absent after a signal. |
| `workspace` | always | The directory Codex ran in: inside `worktree` when there is one. A worktree the bridge could not locate leaves the requested directory here, with a warning. |
| `worktree` | `worktree: true` or a resume of such a thread, once located | The checkout Codex made, in `~/.codex/worktrees` unless `desktop.git-worktree-root` in its config names another root. Review and merge from there; `git worktree remove` it when done. |
| `cliVersion` | version known | |

| `reason` | Next step |
| --- | --- |
| `cancelled` | Stopped by `cancel` or the host. Resume the thread if the work should continue. |
| `startup-timeout` | No JSONL event from Codex before the startup deadline (60s by default). Run `doctor`. |
| `hard-cap` | The whole-run cap elapsed. Resume the thread; a longer `timeoutMs` is the user's call. |
| `agent-error` | Codex reported the turn failed; `warnings` carries its error. Act on that error before resuming. |
| `died-mid-turn`, `exit-nonzero` | The process ended without finishing the turn. Check `git status` and the diff for partial work, then resume the thread. |
| `result-unavailable` | The run finished but its final message was missing, unreadable or (in `plan`) not a valid plan. Use the text in `result` when there is one, or resume the thread and ask for a concise final answer. |

## Resume

On CLI 0.172.0 and later a resumed turn runs in the directory the thread started in, whatever
`workspace` names; `filesReportedByEditTools` is relative to the result's `workspace`. A resume
that omits `model` or `reasoningEffort` keeps the thread's on CLI 0.178.0 and later, and runs
Codex's own default on earlier CLIs. Naming one keeps the thread's other one; a warning says when it
could not be kept. A thread keeps the speed it started with: `fast` applies to new
threads only. A `review`,
or a run that failed before Codex published a thread, cannot be resumed; rerun it instead. A task
id works as `resumeThreadId` only while this server process runs. IDs beginning with `-` are
rejected.

## Review

`reviewTarget` is exactly one of `{ "kind": "uncommitted" }`, `{ "kind": "base", "branch": "main" }`
or `{ "kind": "commit", "sha": "..." }`. A review whose repository or target does not resolve is
refused before anything spawns.

## Models and effort

The `model` and `reasoningEffort` fields list what the installed CLI advertised at server start;
`doctor deep` lists each model's levels. On a custom provider (a top-level `model_provider` other
than `openai` in Codex's `config.toml`), a new thread that omits either runs the config's, and any
`model` is forwarded. Otherwise, when the catalog is readable, an unknown model is refused
before the run, naming the ids the CLI advertises (a hidden id is accepted); otherwise the id is
forwarded and Codex decides. A level the model does not advertise can run at the model's default
level: on CLI 0.179.0 and 0.180.0, `ultra` on `gpt-6-luna` runs at `medium`. The catalog omits
`none`, which `gpt-6-luna` and `gpt-6-sol` accept, and `gpt-6-astra`, `gpt-6.3-astra` and
`gpt-6.2-sol` refuse. On models that advertise `ultra`, it turns on the CLI's own task delegation;
work those subagents do is absent from `usage` and `filesReportedByEditTools`.
