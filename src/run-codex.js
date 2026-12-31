import process from "node:process";
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { readFile, unlink } from "node:fs/promises";
import { DETACHED, stopChild, withDeadline } from "./proc.js";
import { pathsFromFileChangeItem } from "./edit-tool-files.js";

const STDERR_CAP = 64 * 1024;
const STDERR_TAIL_CHARS = 2000;
const DRAIN_MS = 2000;
/** Spawn to first JSONL event. Silence here does mean a wedged launcher. */
export const DEFAULT_STARTUP_MS = 60_000;
const DEFAULT_HEARTBEAT_MS = 30_000;
export const DEFAULT_HARD_CAP_MS = 21_600_000;

export function cancelledBeforeSpawn() {
  return {
    status: /** @type {const} */ ("interrupted"),
    reason: /** @type {const} */ ("cancelled"),
    exitCode: null,
    threadId: null,
    usage: null,
    result: "",
    warnings: [],
    filesReportedByEditTools: [],
  };
}

/**
 * Spawn `codex …`, reduce JSONL for threadId + coarse progress, accept only
 * the private --output-last-message file after a clean exit.
 *
 * @param {{
 *   command?: string,
 *   args?: string[],
 *   cwd?: string,
 *   env?: NodeJS.ProcessEnv,
 *   resultFile?: string,
 *   stdin?: string | null,
 *   signal?: AbortSignal,
 *   onProgress?: (message: string) => void,
 *   onThreadId?: (threadId: string) => void,
 *   onExit?: () => void,
 *   timeoutMs?: number,
 *   startupMs?: number,
 *   heartbeatMs?: number,
 *   drainMs?: number,
 *   spawnImpl?: any,
 *   stopImpl?: (child: any) => Promise<boolean>,
 * }} [options]
 */
export async function runCodexProcess({
  command,
  args,
  cwd,
  env = process.env,
  resultFile,
  stdin = null,
  signal,
  onProgress,
  onThreadId,
  onExit,
  timeoutMs = DEFAULT_HARD_CAP_MS,
  startupMs = DEFAULT_STARTUP_MS,
  heartbeatMs = DEFAULT_HEARTBEAT_MS,
  drainMs = DRAIN_MS,
  spawnImpl = spawn,
  stopImpl = stopChild,
} = {}) {
  if (!command) throw new TypeError("command required");
  if (!Array.isArray(args)) throw new TypeError("args required");
  if (!resultFile) throw new TypeError("resultFile required");

  /** @type {"startup-timeout" | "hard-cap" | null} */
  let timeoutReason = null;
  let cancelled = false;

  const emit = (message) => {
    try {
      onProgress?.(message);
    } catch {}
  };

  const { state: events, handleLine } = createEventReducer({ emit, onThreadId });
  let stderrText = "";
  // Keeps a UTF-8 character split across reads whole.
  const stderrDecoder = new StringDecoder("utf8");

  await unlink(resultFile).catch(() => {});

  // Never the server's own stdin: that is the MCP channel, and Codex would read it into the prompt.
  // A pipe this run writes and closes carries only the brief.
  const sendsStdin = typeof stdin === "string";
  const spawnOpts = {
    cwd,
    env,
    stdio: [sendsStdin ? "pipe" : "ignore", "pipe", "pipe"],
    windowsHide: true,
    shell: false,
    detached: DETACHED,
  };

  if (signal?.aborted) return cancelledBeforeSpawn();
  const child = spawnImpl(command, args, spawnOpts);

  // An unhandled EPIPE or ERR_STREAM_DESTROYED on any pipe takes the whole server down.
  child.stdout?.on("error", () => {});
  child.stderr?.on("error", () => {});

  // Closed at once: Codex reads stdin to EOF before it starts, so a pipe left open wedges the run.
  if (sendsStdin && child.stdin) {
    child.stdin.on("error", () => {});
    try {
      child.stdin.end(stdin);
    } catch {}
  }

  // The run settles on 'exit'. 'close' also waits for every pipe, which a background process Codex
  // started can hold open for hours after Codex exits.
  let settleExit;
  const exited = new Promise((resolve, reject) => {
    settleExit = resolve;
    child.on("error", reject);
    child.on("exit", (code) => resolve(code));
    child.on("close", (code) => resolve(code));
  });
  const pipesClosed = new Promise((resolve) => child.on("close", resolve));
  // Out of file handles, spawn makes no pipes and reports the error next.
  if (!child.stdout) await exited;

  // One stop per run, which a timeout and a cancel share. It also runs for an exited Codex: on POSIX
  // the commands it started stay in its process group.
  /** @type {Promise<void> | null} */
  let stopping = null;
  let stopUnconfirmed = false;
  const stop = () => {
    stopping ??= stopImpl(child).catch(() => false).then((confirmed) => {
      if (confirmed) return;
      stopUnconfirmed = true;
      // With the exit unconfirmed, no 'exit' event may come to settle the run.
      settleExit(null);
    });
  };

  const onAbort = () => {
    cancelled = true;
    stop();
  };

  const hardCapMs = timeoutMs > 0 ? timeoutMs : 0;
  const startedAt = Date.now();
  let lastActivityAt = startedAt;
  let hardCapTimer;
  let startupTimer;
  let heartbeatTimer;

  const clearTimers = () => {
    clearTimeout(hardCapTimer);
    clearTimeout(startupTimer);
    clearInterval(heartbeatTimer);
  };

  const tripTimeout = (reason) => {
    if (timeoutReason || cancelled) return;
    timeoutReason = reason;
    stop();
  };

  // No idle guard: Codex is silent through a long shell command or reasoning pass, so silence cannot
  // be told from a wedge. Only the startup deadline and the hard cap bound a run.
  const noteActivity = () => {
    lastActivityAt = Date.now();
  };

  // Only a JSONL event clears the startup deadline: a launcher on its way to wedging prints a stderr
  // diagnostic or a stdout banner first. Both still count as activity for the heartbeat.
  const noteEvent = () => {
    noteActivity();
    clearTimeout(startupTimer);
  };

  const heartbeat = () => {
    const elapsed = Math.round((Date.now() - startedAt) / 1000);
    const quiet = Math.round((Date.now() - lastActivityAt) / 1000);
    const running = events.lastCommand ? `, running: ${events.lastCommand}` : "";
    emit(`still working — ${elapsed}s elapsed, last event ${quiet}s ago${running}`);
  };

  const readLine = (line) => {
    if (handleLine(line)) noteEvent();
    else noteActivity();
  };
  // Split on LF alone: readline also breaks at U+2028 and U+2029, which Codex writes raw inside a string.
  const stdoutDecoder = new StringDecoder("utf8");
  let partialLine = "";
  child.stdout.on("data", (chunk) => {
    const lines = (partialLine + stdoutDecoder.write(chunk)).split("\n");
    partialLine = lines.pop() ?? "";
    lines.forEach(readLine);
  });
  child.stdout.on("end", () => {
    if (partialLine) readLine(partialLine);
  });

  const drained = new Promise((resolve) => child.stdout.once("close", resolve));

  child.stderr.on("data", (chunk) => {
    noteActivity();
    // A rolling tail: the diagnosis is the last thing a dying process writes.
    stderrText = (stderrText + stderrDecoder.write(chunk)).slice(-STDERR_CAP);
  });

  let exitCode;
  let interrupted = false;
  let drainEscaped = false;
  try {
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    if (hardCapMs > 0) hardCapTimer = setTimeout(() => tripTimeout("hard-cap"), hardCapMs);
    if (startupMs > 0) startupTimer = setTimeout(() => tripTimeout("startup-timeout"), startupMs);
    if (heartbeatMs > 0) heartbeatTimer = setInterval(heartbeat, heartbeatMs);

    // A death by signal and a stop that could not see the exit settle with a null code, which the
    // delegate layer omits; status and reason explain the run.
    exitCode = await exited;
    try {
      onExit?.();
    } catch {}
    // Read at the exit, not after the drain: `interrupted` discards the final-message file, so a cancel
    // during the drain would throw away an answer Codex already wrote. A cancel that caused this exit
    // set its flag before the exit arrived.
    interrupted = cancelled || timeoutReason !== null || Boolean(signal?.aborted);
    // A hard cap firing during the drain would contradict the outcome just decided.
    clearTimers();
    // The pipes can still hold a turn.failed, which dropped would read as success. Bounded: whatever
    // inherited stdout can hold it open for its own lifetime.
    drainEscaped = !(await withDeadline(Promise.all([pipesClosed, drained]).then(() => true), drainMs, false));
    // A taskkill that ended Codex can still be failing on a process it started. Bounded by the stop.
    await stopping;
  } finally {
    // Again: a spawn error rejects `exited` and lands here with every timer armed.
    clearTimers();
    if (signal) signal.removeEventListener("abort", onAbort);
    // Nothing reads these now, and something may still be writing to them.
    child.stdout.destroy();
    child.stderr.destroy();
  }

  // A cancel, a timeout, a failed turn and a non-zero exit outrank the file. Otherwise a run without a
  // readable file fails: `completed` never asserts an answer the bridge could not read.
  let { status, reason } = classifyOutcome({ interrupted, timeoutReason, turnStatus: events.turnStatus, exitCode });
  let result = "";
  if (status === "completed") {
    try {
      // Read whole: the model's output limit bounds the file, and a partial read is a partial answer.
      result = await readFile(resultFile, "utf8");
    } catch {
      [status, reason] = ["failed", "result-unavailable"];
    }
  }

  const stderrTail = meaningfulStderr(stderrText).slice(-STDERR_TAIL_CHARS);

  // A notice the run got past is not its error: a completed turn can follow a "Reconnecting..." event.
  const agentError = events.turnStatus === "completed" ? null : events.agentError;

  const warnings = buildRunWarnings({
    agentError,
    timeoutReason,
    startupMs,
    hardCapMs,
    nonSuccessfulItems: events.nonSuccessfulItems,
    notices: events.notices,
    stopUnconfirmed,
    pid: child.pid,
    drainEscaped,
    drainMs,
    status,
    blankResult: status === "completed" && !result.trim(),
    stderrTail,
  });

  return {
    status,
    reason,
    exitCode,
    threadId: events.threadId,
    usage: events.usage,
    result,
    warnings,
    ...editedFiles(events.edits),
    execution: executionSummary(events.toolCalls),
  };
}

/** @param {number | undefined} pid */
function unconfirmedStop(pid) {
  return `the bridge stopped Codex${pid ? ` (pid ${pid})` : ""} but could not confirm that Codex and its processes exited; they may still be running.`;
}

/**
 * Reduces the JSONL stream to the facts the result is built from, read once the run settles. The
 * heartbeat reads `lastCommand` while the run is still going.
 */
function createEventReducer({ emit, onThreadId }) {
  const state = {
    threadId: null,
    turnStatus: "running",
    agentError: null,
    usage: null,
    nonSuccessfulItems: [],
    notices: [],
    lastCommand: null,
    // One record per item id, in first-seen order.
    edits: new Map(),
    toolCalls: new Map(),
  };

  let todoLine = null;
  // Codex reports a step only as done or not, so the current step is the first one not done. Each
  // tick of the list arrives as a whole list, unchanged steps included.
  const announceTodo = (item) => {
    const steps = Array.isArray(item.items) ? item.items : [];
    if (!steps.length) return;
    const i = steps.findIndex((s) => !s?.completed);
    const line =
      i === -1 ? `todos ${steps.length}/${steps.length} complete` : `todo ${i + 1}/${steps.length}: ${oneLine(steps[i]?.text)}`;
    if (line === todoLine) return;
    todoLine = line;
    emit(line);
  };

  const recordToolCall = (item) => {
    const command = item.type === "command_execution" ? commandText(item) : undefined;
    const exitCode = Number.isInteger(item.exit_code) ? item.exit_code : undefined;
    const status = typeof item.status === "string" ? item.status : undefined;
    state.toolCalls.set(item.id ?? Symbol(), { type: item.type, command, exitCode, status });
  };

  // Paths from both announcements: either one alone may carry the full list.
  const recordEdit = (item, failed) => {
    const id = item.id ?? Symbol();
    const paths = [...(state.edits.get(id)?.paths ?? []), ...pathsFromFileChangeItem(item)];
    state.edits.set(id, { paths, failed });
  };

  /** Whether the line was a JSONL event, whatever it said. @returns {boolean} */
  const handleLine = (line) => {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return false;
    }
    reduce(event);
    return true;
  };

  const reduce = (event) => {
    if (event?.type === "thread.started" && event.thread_id) {
      state.threadId = String(event.thread_id);
      try {
        onThreadId?.(state.threadId);
      } catch {}
      emit(`thread started: ${state.threadId}`);
    } else if (event?.type === "turn.started") {
      state.turnStatus = "in_progress";
      emit("turn started");
    } else if (event?.type === "turn.completed") {
      state.turnStatus = "completed";
      state.usage = addUsage(state.usage, readUsage(event.usage));
      emit("turn completed");
    } else if (event?.type === "turn.failed") {
      state.turnStatus = "failed";
      // Outranks earlier error events, which include retry notices ("Reconnecting... 2/5").
      state.agentError = readAgentError(event.error) || state.agentError;
      emit("turn failed");
    } else if (event?.type === "error") {
      // Latest wins until turn.failed settles it: an earlier notice is one the run got
      // past, and the JSONL event carries no flag to tell a retry from a verdict.
      state.agentError = readAgentError(event) || state.agentError;
    } else if (event?.type === "item.updated") {
      // A to-do list, or from Codex 0.180 what a server says of a call it answered with a task.
      const item = event.item;
      if (item?.type === "todo_list") announceTodo(item);
      else if (item?.type === "mcp_tool_call" && oneLine(item.progress)) {
        emit(`${mcpCallLabel(item)}: ${noteText(oneLine(item.progress))}`);
      }
    } else if (event?.type === "item.started" || event?.type === "item.completed") {
      const item = event.item;
      if (!item) return;
      // Codex announces each item twice, started then completed.
      const started = event.type === "item.started";
      // A failed, declined or interrupted call leaves the turn "completed". Reported, not interpreted:
      // a red suite is "failed" too, and on Windows the code is the shell's — pwsh -Command turns a
      // denial, a red suite, a missing binary and `process.exit(3)` all into exit 1.
      if (!started && UNSUCCESSFUL.has(item.status)) {
        state.nonSuccessfulItems.push(describeNonSuccessfulItem(item));
      }
      if (isToolCall(item)) recordToolCall(item);
      if (item.type === "command_execution") {
        // Not cut: a command is model output, bounded by the model's output limit.
        const cmd = commandText(item);
        if (started) {
          state.lastCommand = cmd || null;
          emit(cmd ? `running: ${cmd}` : "running command");
        } else {
          state.lastCommand = null;
        }
      } else if (item.type === "file_change") {
        recordEdit(item, !started && UNSUCCESSFUL.has(item.status));
        if (started) {
          const n = Array.isArray(item.changes) ? item.changes.length : 0;
          emit(n ? `editing ${n} file(s)` : "editing files");
        }
      } else if (item.type === "web_search") {
        // Codex fills in the query and action only once the call returns.
        if (!started) emit(describeWebCall(item));
      } else if (item.type === "mcp_tool_call") {
        if (started) emit(mcpCallLabel(item));
      } else if (item.type === "collab_tool_call") {
        // A `wait` only idles until a subagent ends, which sub_agent_activity reports.
        if (started && item.tool === "spawn_agent") emit("subagent started");
      } else if (item.type === "sub_agent_activity") {
        if (!started && item.kind === "completed") emit("subagent completed");
      } else if (item.type === "agent_message") {
        // The final_answer phase is the result. Commentary is the agent's note between tool calls.
        const text = item.phase === "commentary" ? oneLine(item.text) : "";
        if (text) emit(`Codex: ${noteText(text)}`);
      } else if (item.type === "todo_list") {
        announceTodo(item);
      } else if (item.type === "error") {
        // Codex's own notices, on healthy runs too: a rerouted model (not the one asked for), a
        // deprecated setting (the next breaking CLI), missing metadata. Kept once each, by text.
        const text = oneLine(item.message);
        if (text && !state.notices.includes(text)) state.notices.push(text);
      }
    }
  };

  return { state, handleLine };
}

function classifyOutcome({ interrupted, timeoutReason, turnStatus, exitCode }) {
  if (interrupted) return { status: "interrupted", reason: timeoutReason ?? "cancelled" };
  if (turnStatus === "failed") return { status: "failed", reason: "agent-error" };
  // Process died mid-turn: do not treat a partial --output-last-message as final.
  if (exitCode === 0 && turnStatus === "in_progress") {
    return { status: "failed", reason: "died-mid-turn" };
  }
  // Some review paths exit cleanly without turn events; still require exit 0.
  if (exitCode === 0 && (turnStatus === "completed" || turnStatus === "running")) {
    return { status: "completed", reason: undefined };
  }
  return { status: "failed", reason: "exit-nonzero" };
}

/** Every warning the run itself can raise, in the order the caller reads them. */
function buildRunWarnings({
  agentError,
  timeoutReason,
  startupMs,
  hardCapMs,
  nonSuccessfulItems,
  notices,
  stopUnconfirmed,
  pid,
  drainEscaped,
  drainMs,
  status,
  blankResult,
  stderrTail,
}) {
  const warnings = [];
  if (blankResult) warnings.push("Codex ended the turn without a final message; result is empty.");
  if (agentError) warnings.push(`Codex error: ${agentError}`);
  if (timeoutReason === "startup-timeout") {
    warnings.push(
      `Codex produced no output within ${startupMs}ms of spawning. Run doctor to check the CLI resolves and is logged in; raise CODEX_DELEGATE_STARTUP_MS on a slow machine.`
    );
  } else if (timeoutReason === "hard-cap") {
    warnings.push(`Hard-cap timeout after ${hardCapMs}ms. Ask the user before retrying with a higher timeoutMs.`);
  }
  // Only on a run that broke: most healthy runs recover from a failed call, and a warning on every run
  // trains the caller to skip the array that also carries capacity errors.
  if (nonSuccessfulItems.length && status !== "completed") {
    const shown = nonSuccessfulItems.slice(0, 3).join("; ");
    const more =
      nonSuccessfulItems.length > 3 ? ` (+${nonSuccessfulItems.length - 3} more)` : "";
    warnings.push(
      `${nonSuccessfulItems.length} Codex tool call(s) reported failed, declined or interrupted during this turn: ${shown}${more}. declined: the command never ran, so its effect is absent. failed: it ran and exited non-zero — normal for a red suite, and the status does not identify a cause. interrupted: it stopped before finishing.`
    );
  }
  // On every run, unlike the tool failures above: Codex raises these sparingly, and
  // the two that matter most — a reroute, a deprecation — land on runs that completed.
  for (const notice of notices) warnings.push(`Codex notice: ${notice}`);
  if (stopUnconfirmed) {
    warnings.push(unconfirmedStop(pid));
  } else if (drainEscaped) {
    warnings.push(
      `Codex exited but something it started still holds its output open after ${drainMs}ms.`
    );
  }
  if (status !== "completed" && stderrTail.trim()) {
    warnings.push(`stderr: ${stderrTail.trim()}`);
  }
  return warnings;
}

/** A run's first turn reports the thread's total, earlier turns on a resume included. */
export function readUsage(raw) {
  if (!raw || typeof raw !== "object") return null;
  const pick = (key) => (Number.isFinite(raw[key]) ? raw[key] : undefined);
  const usage = {
    inputTokens: pick("input_tokens"),
    cachedInputTokens: pick("cached_input_tokens"),
    cacheWriteInputTokens: pick("cache_write_input_tokens"),
    outputTokens: pick("output_tokens"),
    reasoningOutputTokens: pick("reasoning_output_tokens"),
  };
  const kept = Object.entries(usage).filter(([, v]) => v !== undefined);
  if (!kept.length) return null;
  // `codex exec review` reports every count as 0 on turns that plainly spent
  // tokens. A field that is present and always meaningless is worse than absent.
  if (kept.every(([, v]) => v === 0)) return null;
  return { scope: "thread", ...Object.fromEntries(kept) };
}

/** Codex 0.178.0+ keeps one run going across goal turns, each after the first reporting only its own counts. */
function addUsage(total, turn) {
  if (!turn) return total;
  if (!total) return turn;
  const sum = { ...total };
  for (const [key, value] of Object.entries(turn)) {
    if (key !== "scope") sum[key] = (sum[key] ?? 0) + value;
  }
  return sum;
}

// Codex reports a multi-line script verbatim, and a warning or a result field is read as one line.
const oneLine = (value) => String(value ?? "").replace(/\s+/g, " ").trim();

// A host shows progress as one status line.
const MAX_NOTE_CHARS = 400;
const noteText = (text) => (text.length > MAX_NOTE_CHARS ? text.slice(0, MAX_NOTE_CHARS) + "…" : text);

const mcpCallLabel = (item) => (item.server && item.tool ? `mcp: ${item.server}/${item.tool}` : "mcp tool call");

// Codex 0.179 reports a page opened by reference as action `other`, and a find with no URL; the
// page is the first result in both.
function describeWebCall(item) {
  const action = item.action ?? {};
  const url = oneLine(action.url || item.results?.[0]?.url);
  if (action.type === "search") {
    const query = oneLine(action.query || item.query);
    return query ? `web search: ${query}` : "web search";
  }
  if (action.type === "find_in_page") return `web: find "${oneLine(action.pattern)}"${url ? ` in ${url}` : ""}`;
  return url ? `web: ${url}` : "web search";
}

// Not tool calls; a todo_list is one item Codex keeps updating for the whole turn, and a
// function_call_output is the result of a call already counted.
const NOT_TOOL_CALLS = new Set([
  "agent_message",
  "reasoning",
  "todo_list",
  "error",
  "function_call_output",
  "hook_prompt",
  "sub_agent_activity",
]);

// Codex 0.180 reports each command and edit inside an `exec` tool_call of its own.
const isToolCall = (item) =>
  typeof item.type === "string" && !NOT_TOOL_CALLS.has(item.type) && !(item.type === "tool_call" && item.tool === "exec");

const UNSUCCESSFUL = new Set(["failed", "declined", "interrupted"]);

/**
 * A failed edit can still have changed some of its files: Codex writes a patch file by file and reports one
 * status for all of them. A path leaves `failedEdits` once a later edit of it succeeds.
 *
 * @param {Map<unknown, { paths: string[], failed: boolean }>} edits
 */
function editedFiles(edits) {
  const reported = new Set();
  const failedEdits = new Set();
  for (const { paths, failed } of edits.values()) {
    for (const p of paths) {
      if (failed) failedEdits.add(p);
      else {
        reported.add(p);
        failedEdits.delete(p);
      }
    }
  }
  return { filesReportedByEditTools: [...reported], failedEdits: [...failedEdits] };
}

// The newest commands, where a test run usually lands, plus older ones that failed.
export const RECENT_COMMANDS = 8;
export const OLDER_FAILED_COMMANDS = 5;
const MAX_COMMAND_CHARS = 150;

const commandFailed = (c) => (c.exitCode !== undefined && c.exitCode !== 0) || (c.status !== undefined && c.status !== "completed");

/**
 * Codex marks a non-zero exit `failed`, so a command's `status` is listed only when it has no exit code.
 *
 * @param {Map<unknown, { type: string, command?: string, exitCode?: number, status?: string }>} toolCalls
 */
function executionSummary(toolCalls) {
  const calls = [...toolCalls.values()];
  if (!calls.length) return null;
  // A Map, so a type such as "__proto__" is counted, not read off Object.
  const types = new Map();
  for (const c of calls) types.set(c.type, (types.get(c.type) ?? 0) + 1);
  // Keyed by the full text, so two commands sharing a truncated prefix stay apart. Re-inserting
  // moves a command to its last run.
  const byText = new Map();
  for (const c of calls) {
    if (c.type !== "command_execution") continue;
    const text = c.command ?? "";
    const runs = (byText.get(text)?.runs ?? 0) + 1;
    byText.delete(text);
    byText.set(text, { runs, exitCode: c.exitCode, status: c.status });
  }
  const all = [...byText].map(([text, c]) => ({ text, ...c }));
  const recent = all.slice(-RECENT_COMMANDS);
  const olderFailed = all.slice(0, -RECENT_COMMANDS).filter(commandFailed).slice(-OLDER_FAILED_COMMANDS);
  const listed = [...olderFailed, ...recent].map((c) => ({
    command: c.text.length > MAX_COMMAND_CHARS ? c.text.slice(0, MAX_COMMAND_CHARS) + "…" : c.text,
    ...(c.exitCode !== undefined ? { exitCode: c.exitCode } : {}),
    ...(c.exitCode === undefined && c.status !== undefined && c.status !== "completed" ? { status: c.status } : {}),
    ...(c.runs > 1 ? { runs: c.runs } : {}),
  }));
  /** @type {{ toolCalls: Record<string, number>, commands?: any[], commandsOmitted?: number }} */
  const out = { toolCalls: Object.fromEntries(types) };
  if (listed.length) out.commands = listed;
  if (all.length > listed.length) out.commandsOmitted = all.length - listed.length;
  return out;
}

const SHELL = /^(?:bash|sh|zsh|dash|pwsh|powershell|cmd)(?:\.exe)?$/i;
const SCRIPT_FLAG = /^(?:-l?c|-command|\/c)$/i;

/**
 * The script the agent wrote. Codex reports the argv it ran, POSIX-quoted, with the shell in front:
 * `"C:\\...\\pwsh.exe" -Command 'npm test'`, `bash -lc ls`. Any other shape is returned as reported.
 *
 * @param {string} command
 */
export function agentCommand(command) {
  const argv = shellWords(command);
  if (!argv || argv.length < 3) return command;
  const flags = argv.slice(1, -1);
  const shell = argv[0].split(/[\\/]/).pop();
  if (!SHELL.test(shell) || !SCRIPT_FLAG.test(flags.at(-1)) || !flags.every((f) => /^[-/]/.test(f))) {
    return command;
  }
  return argv.at(-1);
}

const commandText = (item) => oneLine(agentCommand(String(item.command || item.command_line || "")));

/** POSIX shell words, or null for an unterminated quote. */
function shellWords(text) {
  const words = [];
  let word = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "'") {
      const end = text.indexOf("'", i + 1);
      if (end < 0) return null;
      word = (word ?? "") + text.slice(i + 1, end);
      i = end;
    } else if (c === '"') {
      word ??= "";
      for (i++; i < text.length && text[i] !== '"'; i++) {
        if (text[i] === "\\" && '\\"$`'.includes(text[i + 1])) i++;
        word += text[i];
      }
      if (i >= text.length) return null;
    } else if (c === "\\") {
      word = (word ?? "") + (text[++i] ?? "");
    } else if (/\s/.test(c)) {
      if (word !== null) words.push(word);
      word = null;
    } else {
      word = (word ?? "") + c;
    }
  }
  if (word !== null) words.push(word);
  return words;
}

export function describeNonSuccessfulItem(item) {
  const kind = String(item?.type || "item");
  // An MCP call has no command to quote; its server and tool are what the caller can
  // act on, and its error is the one line that says why. A subagent call has only its tool.
  const detail =
    oneLine(item?.command || item?.command_line) ||
    (item?.server && item?.tool ? `${item.server}/${item.tool}` : oneLine(item?.tool));
  const status = item?.status ? ` ${item.status}` : "";
  const exit = Number.isInteger(item?.exit_code) ? ` exit ${item.exit_code}` : "";
  const error = oneLine(item?.error?.message);
  // Not cut: a cut lands mid-token and reads as a syntax error, and the command explains a rejection.
  const label = detail ? `${kind} "${detail}"` : kind;
  return `${label}${status}${exit}${error ? `: ${error}` : ""}`;
}

/** Codex prints these on runs that succeed too: a piped prompt, and project-local config skipped in an untrusted project. */
const BENIGN_STDERR = [
  /^Reading additional input from stdin\.\.\.$/,
  /^warning: Untrusted project-local configuration is disabled\. Run `codex exec --trust` /,
];

export function meaningfulStderr(stderr) {
  return String(stderr || "")
    .split(/\r?\n/)
    .filter((line) => !BENIGN_STDERR.some((pattern) => pattern.test(line.trim())))
    .join("\n");
}

/**
 * Codex nests the actionable reason as a JSON string inside error.message.
 * Unwrap one level so the caller reads prose, not a serialized envelope.
 */
export function readAgentError(source) {
  const raw = typeof source === "string" ? source : source?.message;
  const text = String(raw ?? "").trim();
  if (!text) return null;
  let message = text;
  try {
    const parsed = JSON.parse(text);
    const nested = parsed?.error?.message ?? parsed?.message;
    if (typeof nested === "string" && nested.trim()) message = nested.trim();
  } catch {}
  // Not cut: the part that says why the run failed — a rejected model, a quota and when it resets, an
  // exceeded limit — can sit anywhere in the message.
  return message;
}
