import { pathsFromFileChangeItem } from "./agent-reported-files.js";

/**
 * Reduces the JSONL stream to the facts the result is built from, read once the run settles. The
 * heartbeat reads `lastCommand` while the run is still going.
 */
export function createEventReducer({ emit, onThreadId }) {
  const state = {
    threadId: null,
    turnStatus: "running",
    agentError: null,
    usage: null,
    nonSuccessfulItems: [],
    notices: [],
    editedPaths: new Set(),
    unlandedPaths: new Set(),
    lastCommand: null,
    // One record per item id, in first-seen order.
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

  // Codex names every file of an edit when it starts and again when it ends. One that failed or never ended
  // can still have changed some of them: Codex writes file by file and reports one status for all.
  const recordEdit = (item, landed) => {
    for (const p of pathsFromFileChangeItem(item)) {
      if (landed) {
        state.editedPaths.add(p);
        state.unlandedPaths.delete(p);
      } else state.unlandedPaths.add(p);
    }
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
        recordEdit(item, !started && !UNSUCCESSFUL.has(item.status));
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
