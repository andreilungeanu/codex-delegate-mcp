import path from "node:path";

// Only paths from file_change events, which Codex emits for its own edit tool alone: a file a shell
// command wrote (a formatter, codegen, sed) is not listed. No backfill from git, the final message or
// shell output: the list says what Codex itself edited, which a diff against a dirty tree cannot.

function relativize(abs, workspace) {
  if (!workspace) return abs;
  const r = path.relative(workspace, abs);
  if (!r || r === ".." || r.startsWith(".." + path.sep) || path.isAbsolute(r)) return abs;
  return r.split(path.sep).join("/");
}

export function normalizeEditToolFiles(paths, workspace) {
  const abs = paths.map((p) => (workspace ? path.resolve(workspace, p) : path.resolve(p)));
  return [...new Set(abs)].map((f) => relativize(f, workspace));
}

/** Collect path strings from a Codex file_change item.changes array. */
export function pathsFromFileChangeItem(item) {
  if (!item || !Array.isArray(item.changes)) return [];
  const out = [];
  for (const change of item.changes) {
    const p = change?.path;
    if (typeof p === "string" && p.trim()) out.push(p.trim());
  }
  return out;
}
