import path from "node:path";
import { fileURLToPath } from "node:url";

// Only paths from file_change events, which Codex emits for its own edit tool alone: a file a shell
// command wrote (a formatter, codegen, sed) is not listed. No backfill from git, the final message or
// shell output: the list says what Codex itself edited, which a diff against a dirty tree cannot.

function relativize(abs, workspace) {
  const r = path.relative(workspace, abs);
  if (!r || r === ".." || r.startsWith(".." + path.sep) || path.isAbsolute(r)) return abs;
  return r.split(path.sep).join("/");
}

export function normalizeAgentReportedFiles(paths, workspace) {
  return [...new Set(paths.map((p) => relativize(path.resolve(workspace, p), workspace)))];
}

/**
 * The path in `env://<environment>/<percent-encoded path>`, or null. A second leading slash starts a UNC
 * server and share.
 */
function environmentPath(uri) {
  const rest = typeof uri === "string" ? /^env:\/\/[^/]+(\/.+)$/.exec(uri)?.[1] : null;
  if (!rest) return null;
  try {
    return fileURLToPath(rest.startsWith("//") ? `file:${rest}` : `file://${rest}`);
  } catch {
    return null;
  }
}

/** Collect path strings from a Codex file_change item.changes array, a renamed file under both its names. */
export function pathsFromFileChangeItem(item) {
  if (!item || !Array.isArray(item.changes)) return [];
  const out = [];
  for (const change of item.changes) {
    const p = change?.path;
    if (typeof p === "string" && p.trim()) out.push(p.trim());
    // Codex 0.181 and later; earlier CLIs report a rename under the old name only.
    const renamed = environmentPath(change?.move_path_uri);
    if (renamed) out.push(renamed);
  }
  return out;
}
