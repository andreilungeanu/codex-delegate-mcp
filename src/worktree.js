import { realpathSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { gitRunner } from "./git-preflight.js";

/**
 * The checkout `codex exec --worktree` made for a thread. Its JSONL never names it, so it is read from the
 * `codex-thread.json` owner record Codex keeps in each managed worktree's git metadata. Null when no record
 * names the thread.
 *
 * @param {{ workspace: string, threadId: string, execFileImpl?: any }} options
 * @returns {Promise<{ root: string, cwd: string } | null>}
 */
export async function findCodexWorktree({ workspace, threadId, execFileImpl }) {
  const git = gitRunner(workspace, execFileImpl);
  const common = await git(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const top = await git(["rev-parse", "--show-toplevel"]);
  if (common.status !== "yes" || top.status !== "yes") return null;
  const metadata = path.join(common.stdout.trim(), "worktrees");
  let names;
  try {
    names = await readdir(metadata);
  } catch {
    return null;
  }
  for (const name of names) {
    try {
      const record = JSON.parse(await readFile(path.join(metadata, name, "codex-thread.json"), "utf8"));
      if (record?.ownerThreadId !== threadId) continue;
      // `gitdir` holds the path of the checkout's `.git` file, relative to its own directory under worktree.useRelativePaths.
      const gitdir = (await readFile(path.join(metadata, name, "gitdir"), "utf8")).trim();
      const root = path.dirname(path.resolve(metadata, name, gitdir));
      // Codex runs at the workspace's place in the checkout, as it does for a subdirectory of the repository.
      const relative = path.relative(realpathSync.native(top.stdout.trim()), realpathSync.native(workspace));
      return { root, cwd: path.join(root, relative) };
    } catch {}
  }
  return null;
}
