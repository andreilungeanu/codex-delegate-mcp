import { test } from "node:test";
import assert from "node:assert/strict";
import process from "node:process";
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { mkdtemp } from "./fixtures/temp-dir.mjs";
import { inDirectory, nodeAs } from "./fixtures/planted.mjs";
import { preflightReviewTarget, isGitRepo } from "../src/git-preflight.js";

/**
 * `answers` maps a joined argv to true (exit 0), false (git says no, as it does outside a
 * repository), a string (exit 0 with that stdout), or "missing" (no git binary at all).
 */
function fakeGit(answers) {
  const calls = [];
  return {
    calls,
    execFileImpl: async (_cmd, args) => {
      const key = args.join(" ");
      calls.push(key);
      const answer = key in answers ? answers[key] : false;
      if (answer === "missing") {
        const err = new Error("spawn git ENOENT");
        err.code = "ENOENT";
        throw err;
      }
      if (answer === false) {
        const err = new Error("git said no");
        err.code = key === "rev-parse --git-dir" ? 128 : 1;
        err.stderr = err.code === 128 ? "fatal: not a git repository (or any of the parent directories): .git\n" : "";
        throw err;
      }
      return { stdout: typeof answer === "string" ? answer : "", stderr: "" };
    },
  };
}

const REPO = { "rev-parse --git-dir": ".git" };

test("preflight passes a repository with a local base branch", async () => {
  const git = fakeGit({ ...REPO, "rev-parse --verify --quiet main^{commit}": "abc123" });
  await preflightReviewTarget({
    workspace: "/repo",
    reviewTarget: { kind: "base", branch: "main" },
    execFileImpl: git.execFileImpl,
  });
  assert.equal(git.calls.length, 2);
});

test("preflight accepts a base branch that only exists on a remote", async () => {
  // Every CI checkout, and any repo whose local base was deleted after a merge.
  // Codex resolves `main` to `origin/main`; refusing it would block a review that works.
  const git = fakeGit({
    ...REPO,
    remote: "origin\nupstream\n",
    "rev-parse --verify --quiet origin/main^{commit}": "abc123",
  });
  await preflightReviewTarget({
    workspace: "/repo",
    reviewTarget: { kind: "base", branch: "main" },
    execFileImpl: git.execFileImpl,
  });
  assert.deepEqual(git.calls, [
    "rev-parse --git-dir",
    "rev-parse --verify --quiet main^{commit}",
    "remote",
    "rev-parse --verify --quiet origin/main^{commit}",
  ]);
});

test("preflight rejects a base branch that resolves nowhere, local or remote", async () => {
  const git = fakeGit({ ...REPO, remote: "origin\n" });
  await assert.rejects(
    () =>
      preflightReviewTarget({
        workspace: "/repo",
        reviewTarget: { kind: "base", branch: "no-such-branch-xyz" },
        execFileImpl: git.execFileImpl,
      }),
    (err) =>
      err.code === "invalid_review_target" &&
      /no-such-branch-xyz/.test(err.message) &&
      /any remote/.test(err.message)
  );
  assert.ok(git.calls.includes("rev-parse --verify --quiet origin/no-such-branch-xyz^{commit}"));
});

test("preflight does not reject when the remotes cannot be listed", async () => {
  // Nothing here proved the ref unresolvable, so nothing here gets to refuse it.
  const git = fakeGit({ ...REPO });
  await preflightReviewTarget({
    workspace: "/repo",
    reviewTarget: { kind: "base", branch: "main" },
    execFileImpl: git.execFileImpl,
  });
});

test("preflight rejects a workspace that is not a repository", async () => {
  const git = fakeGit({});
  await assert.rejects(
    () =>
      preflightReviewTarget({
        workspace: "/not-a-repo",
        reviewTarget: { kind: "uncommitted" },
        execFileImpl: git.execFileImpl,
      }),
    (err) => err.code === "invalid_workspace"
  );
});

test("preflight rejects a commit sha that does not resolve, without guessing at remotes", async () => {
  const git = fakeGit({ ...REPO });
  await assert.rejects(
    () =>
      preflightReviewTarget({
        workspace: "/repo",
        reviewTarget: { kind: "commit", sha: "deadbeef" },
        execFileImpl: git.execFileImpl,
      }),
    (err) => err.code === "invalid_review_target"
  );
  assert.ok(!git.calls.includes("remote"));
});

test("preflight blocks nothing when git itself cannot be run", async () => {
  const git = fakeGit({ "rev-parse --git-dir": "missing" });
  await preflightReviewTarget({
    workspace: "/repo",
    reviewTarget: { kind: "base", branch: "main" },
    execFileImpl: git.execFileImpl,
  });
  assert.equal(git.calls.length, 1);
});

test("preflight only checks a ref when the target names one", async () => {
  const git = fakeGit(REPO);
  await preflightReviewTarget({
    workspace: "/repo",
    reviewTarget: { kind: "uncommitted" },
    execFileImpl: git.execFileImpl,
  });
  assert.deepEqual(git.calls, ["rev-parse --git-dir"]);
});

test("isGitRepo asks git rather than looking for a .git entry", async () => {
  const inside = fakeGit(REPO);
  assert.equal(await isGitRepo("/repo/src", inside.execFileImpl), true);
  assert.deepEqual(inside.calls, ["rev-parse --git-dir"]);

  const outside = fakeGit({});
  assert.equal(await isGitRepo("/tmp", outside.execFileImpl), false);

  const noGit = fakeGit({ "rev-parse --git-dir": "missing" });
  assert.equal(await isGitRepo("/repo", noGit.execFileImpl), null);
});

test("the preflight runs the git on PATH, not one in the workspace", { skip: process.platform === "win32" ? false : "Windows program lookup" }, async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), "cdm-git-"));
  nodeAs(path.join(workspace, "git.exe"));
  await writeFile(path.join(workspace, "rev-parse.js"), 'console.log(".git")');
  await inDirectory(tmpdir(), async () => assert.equal(await isGitRepo(workspace), false));
});

test("a git that never answers blocks nothing, and is not a missing repository", { timeout: 30_000 }, async () => {
  const bin = await mkdtemp(path.join(tmpdir(), "cdm-slow-git-"));
  const workspace = await mkdtemp(path.join(tmpdir(), "cdm-slow-ws-"));
  if (process.platform === "win32") {
    nodeAs(path.join(bin, "git.exe"));
    await writeFile(path.join(workspace, "rev-parse.js"), "setInterval(() => {}, 1000)");
  } else {
    await writeFile(path.join(bin, "git"), "#!/bin/sh\nexec sleep 60\n", { mode: 0o755 });
  }
  const PATH = process.env.PATH;
  process.env.PATH = bin + path.delimiter + PATH;
  try {
    const [, repo] = await Promise.all([
      preflightReviewTarget({ workspace, reviewTarget: { kind: "uncommitted" } }),
      isGitRepo(workspace),
    ]);
    assert.equal(repo, null);
  } finally {
    process.env.PATH = PATH;
  }
});

test("a repository git refuses to open is refused in git's words, not as a missing repository", async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), "cdm-owner-"));
  execFileSync("git", ["init", "-q"], { cwd: workspace, windowsHide: true });
  process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = "1";
  // GitHub's runners trust every directory in git's system config.
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  try {
    await assert.rejects(preflightReviewTarget({ workspace, reviewTarget: { kind: "uncommitted" } }), (err) => {
      assert.equal(err.code, "invalid_workspace");
      assert.match(err.message, /dubious ownership.*safe\.directory/);
      assert.doesNotMatch(err.message, /is not one/);
      return true;
    });
    assert.equal(await isGitRepo(workspace), null);
  } finally {
    delete process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
    delete process.env.GIT_CONFIG_NOSYSTEM;
  }
});
