import process from "node:process";
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { readFile, unlink } from "node:fs/promises";
import { DETACHED, stopChild, withDeadline } from "./proc.js";
import { createEventReducer } from "./turn-state.js";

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
    const [rest, ...lines] = stdoutDecoder.write(chunk).split("\n");
    partialLine += rest;
    for (const next of lines) {
      readLine(partialLine);
      partialLine = next;
    }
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
    filesReportedByEditTools: [...events.editedPaths],
    unlandedEdits: [...events.unlandedPaths],
    execution: executionSummary(events.toolCalls),
  };
}

/** @param {number | undefined} pid */
function unconfirmedStop(pid) {
  return `the bridge stopped Codex${pid ? ` (pid ${pid})` : ""} but could not confirm that Codex and its processes exited; they may still be running.`;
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
