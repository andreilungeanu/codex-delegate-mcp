import process from "node:process";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { codedError } from "./errors.js";
import { programsOnPath } from "./programs.js";

const execFileAsync = promisify(execFile);

const NOT_A_REPOSITORY = /not a git repository/;

/**
 * `codex exec review` explains a missing repository or an unresolvable base in its final message,
 * and the turn completes with nothing failed. Both are decidable before spawning.
 *
 * @param {{
 *   workspace?: string,
 *   reviewTarget?: any,
 *   execFileImpl?: any,
 * }} [options]
 */
export async function preflightReviewTarget({
  workspace,
  reviewTarget,
  execFileImpl = execFileAsync,
} = {}) {
  if (!reviewTarget || !workspace) return;
  const git = gitRunner(workspace, execFileImpl);

  const repo = await git(["rev-parse", "--git-dir"]);
  // A git that will not run blocks nothing: an unavailable check is no reason to refuse a run.
  if (repo.status === "unknown") return;
  if (repo.status === "no") {
    throw codedError(
      "invalid_workspace",
      NOT_A_REPOSITORY.test(repo.stderr)
        ? `review needs a git repository, and ${workspace} is not one. Codex would run the review anyway and report that it found nothing to inspect.`
        : `review needs git to open ${workspace}, and it refused: ${repo.stderr.replace(/\s+/g, " ").trim()}`
    );
  }

  if (reviewTarget.kind === "base") {
    await requireResolvableBase(git, workspace, reviewTarget.branch);
  } else if (reviewTarget.kind === "commit") {
    await requireResolvable(git, workspace, reviewTarget.sha, "sha");
  }
}

/**
 * Codex resolves a bare branch against the remotes too: `main` finds `origin/main` in a CI clone or
 * once the local branch is deleted. Biased permissive, as a model of Codex's rules: a vague review is a
 * poor answer and a refused one none, so only a ref nothing here resolves is refused.
 */
async function requireResolvableBase(git, workspace, branch) {
  if ((await git(["rev-parse", "--verify", "--quiet", `${branch}^{commit}`])).status !== "no") {
    return;
  }
  const remotes = await git(["remote"]);
  if (remotes.status !== "yes") return;
  for (const remote of remotes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
    const qualified = `${remote}/${branch}^{commit}`;
    if ((await git(["rev-parse", "--verify", "--quiet", qualified])).status !== "no") return;
  }
  throw codedError(
    "invalid_review_target",
    `reviewTarget.branch "${branch}" does not resolve to a commit in ${workspace}, locally or on any remote.`
  );
}

async function requireResolvable(git, workspace, ref, field) {
  if ((await git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).status === "no") {
    throw codedError(
      "invalid_review_target",
      `reviewTarget.${field} "${ref}" does not resolve to a commit in ${workspace}.`
    );
  }
}

/** Reports whether `workspace` is inside a work tree, or null when git cannot say. */
export async function isGitRepo(workspace, execFileImpl = execFileAsync) {
  if (!workspace) return null;
  const { status, stderr } = await gitRunner(workspace, execFileImpl)(["rev-parse", "--git-dir"]);
  if (status === "yes") return true;
  return status === "no" && NOT_A_REPOSITORY.test(stderr) ? false : null;
}

/** @param {string} workspace @param {any} [execFileImpl] */
export function gitRunner(workspace, execFileImpl = execFileAsync) {
  const command = process.platform === "win32" ? programsOnPath("git.exe")[0] : "git";
  return async (args) => {
    if (!command) return { status: "unknown", stdout: "", stderr: "" };
    try {
      // Paging needs no flag: git only pages to a terminal, and execFile gives it a pipe.
      const { stdout } = await execFileImpl(command, args, {
        cwd: workspace,
        encoding: "utf8",
        // Refuses a prompt on stdin that is not there, and keeps git's messages in English to be matched.
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
        timeout: 5000,
        // SIGTERM is catchable and would outlive the timeout.
        killSignal: "SIGKILL",
        windowsHide: true,
        shell: false,
      });
      return { status: "yes", stdout: String(stdout ?? ""), stderr: "" };
    } catch (err) {
      // An exit code is git's answer. A timeout, a missing binary or a failed spawn says nothing.
      return { status: typeof err?.code === "number" ? "no" : "unknown", stdout: "", stderr: String(err?.stderr ?? "") };
    }
  };
}
