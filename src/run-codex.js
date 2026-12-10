import process from "node:process";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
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

/** The result of a run cancelled before Codex was spawned. */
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

  let child;
  let timedOut = false;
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

  const childEnv = { ...env };
  // Recursion marker for nested delegate detection by the parent server.
  childEnv.CODEX_DELEGATE_DEPTH = "1";

  await unlink(resultFile).catch(() => {});

  // The parent's own stdin is the MCP channel and must never reach the child, which
  // would read it straight into the prompt. A pipe we create and close ourselves is
  // a different thing: the child sees only what we write.
  const sendsStdin = typeof stdin === "string";
  const spawnOpts = {
    cwd,
    env: childEnv,
    stdio: [sendsStdin ? "pipe" : "ignore", "pipe", "pipe"],
    windowsHide: true,
    shell: false,
    detached: DETACHED,
  };

  if (signal?.aborted) return cancelledBeforeSpawn();
  child = spawnImpl(command, args, spawnOpts);

  // Unhandled EPIPE/ERR_STREAM_DESTROYED on stdout, stderr, stdin, or the
  // readline re-emit takes the whole server down.
  child.stdout?.on("error", () => {});
  child.stderr?.on("error", () => {});

  // Written and closed immediately. Codex waits for EOF before it starts, and an
  // open pipe would also hold back the 'close' this run waits on — so a stdin left
  // dangling wedges the delegation as surely as an escaped child does.
  if (sendsStdin && child.stdin) {
    child.stdin.on("error", () => {});
    try {
      child.stdin.end(stdin);
    } catch {}
  }

  // 'exit' means the process is gone. 'close' additionally waits for every stdio
  // pipe, including any a background process Codex started inherited — that can
  // be minutes or hours later, so the exit code must not depend on it.
  let settleExit;
  const exited = new Promise((resolve, reject) => {
    settleExit = resolve;
    child.on("error", reject);
    child.on("exit", (code) => resolve(code));
    child.on("close", (code) => resolve(code));
  });
  const pipesClosed = new Promise((resolve) => child.on("close", resolve));

  // One stop per run, which a timeout and a cancel share. It also runs for an exited Codex: on POSIX
  // the commands it started stay in its process group.
  /** @type {Promise<void> | null} */
  let stopping = null;
  let stopUnconfirmed = false;
  const stop = ({ userCancel = false } = {}) => {
    if (userCancel) cancelled = true;
    stopping ??= stopImpl(child).catch(() => false).then((confirmed) => {
      if (confirmed) return;
      stopUnconfirmed = true;
      // With the exit unconfirmed, no 'exit' event may come to settle the run.
      settleExit(null);
    });
  };

  const onAbort = () => stop({ userCancel: true });

  const hardCapMs = timeoutMs > 0 ? timeoutMs : 0;
  const startedAt = Date.now();
  let lastActivityAt = startedAt;
  let sawFirstEvent = false;
  let hardCapTimer;
  let startupTimer;
  let heartbeatTimer;

  const clearTimers = () => {
    clearTimeout(hardCapTimer);
    clearTimeout(startupTimer);
    clearInterval(heartbeatTimer);
    hardCapTimer = undefined;
    startupTimer = undefined;
    heartbeatTimer = undefined;
  };

  const tripTimeout = (reason) => {
    if (timedOut || cancelled) return;
    timedOut = true;
    timeoutReason = reason;
    stop();
  };

  // No mid-turn idle guard: Codex emits nothing for the body of a shell command
  // or a long reasoning pass, so silence cannot be told apart from wedged.
  // Only the startup deadline and the hard cap bound a run.
  const noteActivity = () => {
    lastActivityAt = Date.now();
  };

  // Only a parsed JSONL event clears the startup deadline. That deadline is the one
  // guard on a launcher that never gets going, and a diagnostic on stderr or a banner
  // on stdout is exactly what such a launcher emits on its way to wedging — counting
  // either as "started" handed the run the whole hard cap instead. Both still count
  // as activity, which is what the heartbeat reports.
  const noteEvent = () => {
    noteActivity();
    if (sawFirstEvent) return;
    sawFirstEvent = true;
    clearTimeout(startupTimer);
    startupTimer = undefined;
  };

  const heartbeat = () => {
    const elapsed = Math.round((Date.now() - startedAt) / 1000);
    const quiet = Math.round((Date.now() - lastActivityAt) / 1000);
    const running = events.lastCommand ? `, running: ${events.lastCommand}` : "";
    emit(`still working — ${elapsed}s elapsed, last event ${quiet}s ago${running}`);
  };

  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on("error", () => {});
  rl.on("line", (line) => {
    if (handleLine(line)) noteEvent();
    else noteActivity();
  });

  const drained = new Promise((resolve) => rl.once("close", resolve));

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

    // Every settle path lands here, and two of them carry no code: a death by
    // signal, and a stop that could not see the exit.
    // An unknown code stays unknown — the delegate layer omits it, and the
    // status/reason carry the truthful explanation.
    exitCode = await exited;
    try {
      onExit?.();
    } catch {}
    // Read once, here, rather than after the drain below: `interrupted` discards the
    // final-message file, so a cancel landing in the drain window would throw away an
    // answer the child had already finished writing. A cancel that caused this exit
    // set its flag before the exit arrived, so it is still caught.
    interrupted = cancelled || timedOut || Boolean(signal?.aborted);
    // Disarmed on the same boundary the classification is read from: a hard cap firing
    // during the drain below would contradict the outcome already decided.
    clearTimers();
    // The pipes can still hold queued lines; a dropped turn.failed would read as
    // success. Bounded, and only from the exit onwards: whatever inherited stdout
    // may hold it open for its own lifetime, and waiting on that would wedge this
    // delegation for exactly that long.
    drainEscaped = !(await withDeadline(Promise.all([pipesClosed, drained]).then(() => true), drainMs, false));
    // A taskkill that ended Codex can still be failing on a process it started. Bounded by the stop.
    await stopping;
  } finally {
    // Again, because the clear above is inside the try: a spawn that errors rejects
    // `exited` and skips straight to here with every timer still armed.
    clearTimers();
    if (signal) signal.removeEventListener("abort", onAbort);
    rl.close();
    // Nothing reads these now, and something may still be writing to them.
    child.stdout?.destroy();
    child.stderr?.destroy();
  }

  // Classification runs before the file read, and every path that can outrank
  // the file — cancellation, timeouts, turn failure, a non-zero exit — is decided
  // there. Only a process that otherwise completed can be demoted by its final
  // result: a missing or unreadable file means the CLI broke its output contract,
  // and `completed` must never assert an answer the bridge could not read.
  const outcome = classifyOutcome({
    interrupted,
    timedOut,
    timeoutReason,
    turnStatus: events.turnStatus,
    exitCode,
  });

  const final = await readFinalResult({
    filePath: resultFile,
    status: outcome.status,
    exitCode,
  });

  const resultUnavailable = outcome.status === "completed" && !final.finalMessageAvailable;
  const status = resultUnavailable ? "failed" : outcome.status;
  const reason = resultUnavailable ? "result-unavailable" : outcome.reason;

  const result = final.result;

  const stderrTail = meaningfulStderr(stderrText).slice(-STDERR_TAIL_CHARS);

  // A notice the run got past is not its error. A turn that completed after a
  // reconnect used to answer with "Codex error: Reconnecting..." for a problem Codex
  // had already solved, on a completed run and on one whose final file went missing.
  const agentError = events.turnStatus === "completed" ? null : events.agentError;

  const warnings = buildRunWarnings({
    agentError,
    timedOut,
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
    filesReportedByEditTools: [...events.reportedPaths],
    execution: executionSummary(events.toolCalls),
  };
}

/** @param {number | undefined} pid */
function unconfirmedStop(pid) {
  return `the bridge stopped Codex${pid ? ` (pid ${pid})` : ""} but could not confirm that Codex and its processes exited; they may still be running.`;
}

/**
 * Reduce the JSONL event stream to the handful of facts the result is built from.
 * Everything it accumulates is read once, after the run settles — `lastCommand` is
 * the exception, and the heartbeat reads it while the run is still going.
 */
function createEventReducer({ emit, onThreadId }) {
  const state = {
    threadId: null,
    turnStatus: "running",
    agentError: null,
    usage: null,
    nonSuccessfulItems: [],
    notices: [],
    reportedPaths: new Set(),
    lastCommand: null,
    // One record per item id, in first-seen order: Codex announces each item twice.
    toolCalls: new Map(),
  };

  const recordToolCall = (item) => {
    const command =
      item.type === "command_execution" ? oneLine(agentCommand(String(item.command || item.command_line || ""))) : undefined;
    const exitCode = Number.isInteger(item.exit_code) ? item.exit_code : undefined;
    const status = typeof item.status === "string" ? item.status : undefined;
    state.toolCalls.set(item.id ?? Symbol(), { type: item.type, command, exitCode, status });
  };

  /**
   * Reports whether the line was a JSONL event at all. The caller needs that apart
   * from anything the event said: it is what the startup deadline is waiting for,
   * and a line Codex printed that is not JSON is not the launcher getting going.
   *
   * @returns {boolean}
   */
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
      const id = String(event.thread_id);
      state.threadId = id;
      try {
        onThreadId?.(state.threadId);
      } catch {}
      emit(`thread started: ${state.threadId}`);
    } else if (event?.type === "turn.started") {
      state.turnStatus = "in_progress";
      emit("turn started");
    } else if (event?.type === "turn.completed") {
      state.turnStatus = "completed";
      state.usage = readUsage(event.usage) ?? state.usage;
      emit("turn completed");
    } else if (event?.type === "turn.failed") {
      state.turnStatus = "failed";
      // The turn's own reason outranks the stream before it. Retry notices travel as
      // error events too ("Reconnecting... 2/5"), and the first of those used to stand
      // in for the reason the turn actually failed.
      state.agentError = readAgentError(event.error) || state.agentError;
      emit("turn failed");
    } else if (event?.type === "error") {
      // Latest wins until turn.failed settles it: an earlier notice is one the run got
      // past, and the JSONL event carries no flag to tell a retry from a verdict.
      state.agentError = readAgentError(event) || state.agentError;
    } else if (event?.type === "item.started" || event?.type === "item.completed") {
      const item = event.item;
      if (!item) return;
      // Codex announces each item twice. Notify on the first; the second used to
      // announce a finished command as "running".
      const started = event.type === "item.started";
      // A failed or declined tool call leaves the turn "completed"; without this
      // a run where nothing worked is indistinguishable from one that did.
      // Report the producer's status as fact and nothing more: Codex marks a
      // command_execution "failed" on any non-zero exit, which is the normal
      // outcome of a red test suite, so this cannot stand in for proof that the
      // work did not happen. On Windows the reported code is the shell's, not the
      // program's — pwsh -Command collapses a denial, a red suite, a missing binary
      // and a clean `process.exit(3)` all to exit 1 — so neither the status nor the
      // code is evidence of which one occurred. Report both; infer neither.
      if (!started && (item.status === "failed" || item.status === "declined")) {
        state.nonSuccessfulItems.push(describeNonSuccessfulItem(item));
      }
      if (typeof item.type === "string" && !NOT_TOOL_CALLS.has(item.type)) recordToolCall(item);
      if (item.type === "command_execution") {
        // Collapsed onto one line the way a reported command is — Codex sends a
        // multi-line script verbatim and both channels are read as one line. Not
        // cut: a command is model output, bounded by the model's own output limit,
        // which is the reason the content caps came out.
        const cmd = String(item.command || item.command_line || "")
          .replace(/\s+/g, " ")
          .trim();
        if (started) {
          state.lastCommand = cmd || null;
          emit(cmd ? `running: ${cmd}` : "running command");
        } else {
          state.lastCommand = null;
        }
      } else if (item.type === "file_change") {
        // Collected from both events: either one alone may carry the full list,
        // and Codex announces each item twice, so the Set keeps each path once.
        for (const p of pathsFromFileChangeItem(item)) {
          state.reportedPaths.add(p);
        }
        if (started) {
          const n = Array.isArray(item.changes) ? item.changes.length : 0;
          emit(n ? `editing ${n} file(s)` : "editing files");
        }
      } else if (item.type === "web_search") {
        emit("web search");
      } else if (item.type === "mcp_tool_call") {
        if (started) {
          emit(item.server && item.tool ? `mcp: ${item.server}/${item.tool}` : "mcp tool call");
        }
      } else if (item.type === "error") {
        // Codex's own notices — a rerouted model, a deprecated setting, metadata it
        // could not find — arrive as items, on healthy runs too. A reroute means the
        // model that ran is not the one asked for; a deprecation names the next
        // breaking CLI. Kept by text, once each: an item is announced twice.
        const text = String(item.message || "")
          .replace(/\s+/g, " ")
          .trim();
        if (text && !state.notices.includes(text)) state.notices.push(text);
      }
    }
  };

  return { state, handleLine };
}

/**
 * One outcome, one reason. `reason` replaces the timedOut/cancelled booleans:
 * it says which of the several ways to not finish actually happened.
 */
function classifyOutcome({ interrupted, timedOut, timeoutReason, turnStatus, exitCode }) {
  if (interrupted) {
    return { status: "interrupted", reason: timedOut ? timeoutReason : "cancelled" };
  }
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
  timedOut,
  timeoutReason,
  startupMs,
  hardCapMs,
  nonSuccessfulItems,
  notices = [],
  stopUnconfirmed,
  pid,
  drainEscaped,
  drainMs,
  status,
  stderrTail,
}) {
  const warnings = [];
  if (agentError) warnings.push(`Codex error: ${agentError}`);
  if (timedOut && timeoutReason === "startup-timeout") {
    warnings.push(
      `Codex produced no output within ${startupMs}ms of spawning. Run doctor to check the CLI resolves and is logged in; raise CODEX_DELEGATE_STARTUP_MS on a slow machine.`
    );
  } else if (timedOut && timeoutReason === "hard-cap") {
    warnings.push(`Hard-cap timeout after ${hardCapMs}ms. Ask the user before retrying with a higher timeoutMs.`);
  }
  // Only on a run that broke. Recovered failures fired on most healthy runs, so
  // the caller stopped reading the array that also carries capacity errors.
  if (nonSuccessfulItems.length && status !== "completed") {
    const shown = nonSuccessfulItems.slice(0, 3).join("; ");
    const more =
      nonSuccessfulItems.length > 3 ? ` (+${nonSuccessfulItems.length - 3} more)` : "";
    warnings.push(
      `${nonSuccessfulItems.length} Codex tool call(s) reported failed or declined during this turn: ${shown}${more}. declined: the command never ran, so its effect is absent. failed: it ran and exited non-zero — normal for a red suite, and the status does not identify a cause.`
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

/** Codex reports cumulative thread totals, including earlier turns on a resume. */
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

// Codex reports a multi-line script verbatim, and a warning or a result field is read as one line.
const oneLine = (value) => String(value ?? "").replace(/\s+/g, " ").trim();

// Not tool calls; a todo_list is one item Codex keeps updating for the whole turn.
const NOT_TOOL_CALLS = new Set(["agent_message", "reasoning", "todo_list", "error"]);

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
export function executionSummary(toolCalls) {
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
  // act on, and its error is the one line that says why.
  const detail =
    oneLine(item?.command || item?.command_line) ||
    (item?.server && item?.tool ? `${item.server}/${item.tool}` : "");
  const status = item?.status ? ` ${item.status}` : "";
  const exit = Number.isInteger(item?.exit_code) ? ` exit ${item.exit_code}` : "";
  const error = oneLine(item?.error?.message);
  // Reported whole. A cut here landed mid-token and read as a syntax error, and the
  // command that explains a rejection is the reason the warning exists at all — the
  // same argument that took the caps off the result.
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
  // Kept whole. This is the one string that says why a run failed — the model name
  // that was rejected, the quota that ran out and when it resets, the limit that was
  // exceeded — and the part that names it can sit anywhere in the message.
  return message;
}

/**
 * The final-message file is written by the model and read whole: its size is
 * bounded by the model's own output limit, and a partial read would be a partial
 * answer — the exact thing this contract refuses to produce.
 *
 * @param {{
 *   filePath?: string,
 *   status?: string,
 *   exitCode?: number | null,
 * }} [options]
 */
export async function readFinalResult({ filePath, status, exitCode } = {}) {
  if (status !== "completed" || exitCode !== 0) {
    return { result: "", finalMessageAvailable: false };
  }
  try {
    return { result: await readFile(filePath, "utf8"), finalMessageAvailable: true };
  } catch {
    // The run layer reports this as reason "result-unavailable".
    return { result: "", finalMessageAvailable: false };
  }
}
