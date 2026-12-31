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
