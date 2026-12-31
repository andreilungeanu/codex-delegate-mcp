import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { mkdtemp } from "./fixtures/temp-dir.mjs";
import { findCodexWorktree } from "../src/worktree.js";

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();

/** A repository with a `sub` directory, and a detached worktree whose owner record names `threadId`, as Codex 0.179 writes it. */
async function repoWithCodexWorktree(threadId, gitConfig = []) {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "cdm-wt-")));
  const repo = path.join(base, "repo");
  await mkdir(path.join(repo, "sub"), { recursive: true });
  await writeFile(path.join(repo, "sub", "a.txt"), "a\n");
  git(repo, "init", "-q");
  git(repo, "-c", "user.email=p@example.com", "-c", "user.name=p", "commit", "-q", "--allow-empty", "-m", "root");
  git(repo, "add", ".");
  git(repo, "-c", "user.email=p@example.com", "-c", "user.name=p", "commit", "-q", "-m", "seed");
  const checkout = path.join(base, "codex-worktrees", "1a2b", "repo");
  git(repo, ...gitConfig, "worktree", "add", "-q", "--detach", checkout, "HEAD");
  const record = path.resolve(checkout, git(checkout, "rev-parse", "--git-path", "codex-thread.json"));
  await writeFile(record, JSON.stringify({ version: 1, ownerThreadId: threadId }));
  return { repo, checkout };
}

test("findCodexWorktree finds the checkout Codex bound to the thread, at the workspace's place in it", async () => {
  const { repo, checkout } = await repoWithCodexWorktree("tid-owner");
  assert.deepEqual(await findCodexWorktree({ workspace: path.join(repo, "sub"), threadId: "tid-owner" }), {
    root: checkout,
    cwd: path.join(checkout, "sub"),
  });
  assert.deepEqual(await findCodexWorktree({ workspace: repo, threadId: "tid-owner" }), { root: checkout, cwd: checkout });
  assert.deepEqual(await findCodexWorktree({ workspace: checkout, threadId: "tid-owner" }), { root: checkout, cwd: checkout });
});

test("findCodexWorktree finds a checkout git recorded with a relative path", async () => {
  const { repo, checkout } = await repoWithCodexWorktree("tid-relative", ["-c", "worktree.useRelativePaths=true"]);
  assert.deepEqual(await findCodexWorktree({ workspace: repo, threadId: "tid-relative" }), { root: checkout, cwd: checkout });
});

test("findCodexWorktree is null when no checkout names the thread", async () => {
  const { repo } = await repoWithCodexWorktree("tid-owner");
  assert.equal(await findCodexWorktree({ workspace: repo, threadId: "tid-other" }), null);
  assert.equal(await findCodexWorktree({ workspace: await mkdtemp(path.join(tmpdir(), "cdm-nogit-")), threadId: "tid-owner" }), null);
});
