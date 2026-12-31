import process from "node:process";
import path from "node:path";
import { statSync } from "node:fs";
import { z } from "zod";
import { codedError } from "./errors.js";
import { parseVersion, compareSemver } from "./resolve-codex.js";

/** @type {readonly [string, ...string[]]} */
export const MODES = Object.freeze(["agent", "plan", "ask", "review"]);

/** Default worker — orchestrator overrides only when the user asks. */
export const DEFAULT_MODEL = "gpt-6-luna";

/**
 * Default reasoning effort — quality over speed unless the user asks otherwise.
 * `doctor deep` warns if the default model's entry stops listing it.
 */
export const DEFAULT_REASONING_EFFORT = "xhigh";

/**
 * Headroom under the 32,767-char Windows CreateProcess limit. Review on Windows only: every other mode
 * sends the brief on stdin, and Linux and macOS allow far longer arguments.
 */
const MAX_REVIEW_ARGV_CHARS = 28_000;

/**
 * `-` makes Codex read the prompt from stdin. A brief quotes the user's exact values, and any local
 * process can read a command line (`/proc/<pid>/cmdline`, WMI); stdin also lifts the argv length limit.
 */
const STDIN_PROMPT = "-";

// The plan mode result. Codex gets it as JSON Schema through --output-schema; the reply is checked
// against it.
export const planSchema = z.object({
  overview: z.string(),
  steps: z.array(z.object({ title: z.string(), detail: z.string() }).strict()),
}).strict();
const { $schema: _dialect, ...planJsonSchema } = z.toJSONSchema(planSchema);
export const PLAN_SCHEMA = Object.freeze(planJsonSchema);

/**
 * Codex 0.180.0 added flags for the settings the bridge passed with `-c`, and prints a deprecation line on
 * stderr for each one still passed that way. Earlier CLIs refuse the flags, so an older or unknown version
 * gets `-c`.
 *
 * @param {string | null | undefined} cliVersion
 */
export function hasDedicatedFlags(cliVersion) {
  const version = parseVersion(cliVersion);
  return version !== null && compareSemver(version, [0, 180, 0]) >= 0;
}

/**
 * Build argv for one `codex exec` invocation.
 * Codex binary is resolved separately; this only returns args after the executable.
 *
 * @param {any} request
 * @param {{
 *   resultFile?: string,
 *   outputSchemaFile?: string | null,
 *   platform?: string,
 *   fullAccess?: boolean,
 *   cliVersion?: string | null,
 * }} [options]
 */
export function buildCodexArgs(request, { resultFile, outputSchemaFile, platform = process.platform, fullAccess = false, cliVersion = null } = {}) {
  const flags = hasDedicatedFlags(cliVersion);
  if (request.mode === "review") return buildReviewArgs(request, { resultFile, platform, fullAccess, flags });
  if (request.resumeThreadId) return buildResumeArgs(request, { resultFile, outputSchemaFile, fullAccess, flags });
  return buildInitialArgs(request, { resultFile, outputSchemaFile, fullAccess, flags });
}

/**
 * Length of the win32 command line Node builds from this argv, quoted as CommandLineToArgvW reads it
 * back, plus one separator per token. An undercount passes a command line the OS refuses with ENAMETOOLONG.
 */
export function estimateArgvChars(args) {
  let total = 0;
  for (const raw of args) {
    const token = String(raw);
    if (token !== "" && !/[\s"]/.test(token)) {
      total += token.length + 1;
      continue;
    }
    let inside = 0;
    let slashes = 0;
    for (const ch of token) {
      if (ch === "\\") {
        slashes += 1;
      } else if (ch === '"') {
        inside += slashes * 2 + 2; // doubled run + \"
        slashes = 0;
      } else {
        inside += slashes + 1;
        slashes = 0;
      }
    }
    total += inside + slashes * 2 + 2 + 1; // trailing run doubles before the closing quote
  }
  return total;
}

function assertReviewArgvLength(args) {
  const chars = estimateArgvChars(args);
  if (chars <= MAX_REVIEW_ARGV_CHARS) return;
  throw codedError(
    "argv_too_long",
    `Codex argv is too long (${chars} chars; limit ${MAX_REVIEW_ARGV_CHARS}). Shorten the spec brief: review cannot send it on stdin.`
  );
}

function buildInitialArgs(request, { resultFile, outputSchemaFile, fullAccess, flags }) {
  const args = [
    "exec",
    ...permissionFlags(request.mode, fullAccess, flags),
    ...commonFlags(request, resultFile, outputSchemaFile, flags),
    ...imageArgs(request.images),
    "--cd",
    request.workspace,
    ...(request.worktree ? ["--worktree"] : []),
    "--skip-git-repo-check",
    "--",
    STDIN_PROMPT,
  ];
  return { args, stdin: request.spec };
}

function buildResumeArgs(request, { resultFile, outputSchemaFile, fullAccess, flags }) {
  // `codex exec resume` has no --cd: CLI 0.172.0+ runs the turn in the thread's saved
  // directory, earlier CLIs in the child's cwd, which delegate.js sets to request.workspace.
  const args = [
    "exec",
    ...permissionFlags(request.mode, fullAccess, flags),
    "resume",
    ...commonFlags(request, resultFile, outputSchemaFile, flags),
    ...imageArgs(request.images),
    "--skip-git-repo-check",
    // The thread id is positional too: --last here must never select another thread.
    "--",
    request.resumeThreadId,
    STDIN_PROMPT,
  ];
  return { args, stdin: request.spec };
}

function buildReviewArgs(request, { resultFile, platform, fullAccess, flags }) {
  const args = [
    "exec",
    ...permissionFlags(request.mode, fullAccess, flags),
    "review",
    ...commonFlags(request, resultFile, null, flags),
    "-c",
    `developer_instructions=${tomlString(request.spec)}`,
    "--skip-git-repo-check",
    ...reviewTargetArgs(request.reviewTarget),
  ];
  // No stdin: `exec review` rejects a positional prompt alongside a target, so the brief goes in argv,
  // on the command line and under the cap.
  if (platform === "win32") assertReviewArgvLength(args);
  return { args, stdin: null };
}

/** CODEX_DELEGATE_FULL_ACCESS, set to `1` or `true`, runs every mode with the sandbox and reviewer off. */
export function isFullAccess(env) {
  return /^(1|true)$/i.test(String(env?.CODEX_DELEGATE_FULL_ACCESS ?? "").trim());
}

/**
 * What a run may do without review, by mode. `codex exec` takes these before `resume` and `review`, not after.
 * Full access is for a machine or provider where Codex's sandbox or reviewer cannot run.
 */
function permissionFlags(mode, fullAccess, flags) {
  if (fullAccess) return ["--dangerously-bypass-approvals-and-sandbox"];
  if (mode === "agent") {
    return [
      // What --approve-for-me sets, with the sandbox as --sandbox: a `default_permissions` profile in config.toml
      // outranks a -c sandbox_mode and would switch the sandbox off.
      "--sandbox", "workspace-write", "-c", 'approval_policy="on-request"',
      ...(flags ? ["--approvals-reviewer", "auto-review"] : ["-c", 'approvals_reviewer="auto_review"']),
      // With network off, Linux's seccomp filter also fails Node's execSync and spawnSync (openai/codex#64509).
      "-c", "sandbox_workspace_write.network_access=true",
    ];
  }
  // `never`, not the reviewer: a reviewer can approve an escalated write.
  return ["--sandbox", "read-only", "-c", 'approval_policy="never"'];
}

function commonFlags(request, resultFile, outputSchemaFile, flags) {
  const args = [
    "--json",
    "--output-last-message",
    resultFile,
    // The user's ~/.codex/config.toml applies, with its plugins and MCP servers; what follows overrides it.
    "--disable",
    "hooks",
    // config.toml's notify program runs after every turn, and --disable hooks does not cover it.
    "-c",
    "notify=[]",
  ];

  // Codex turns web search off in every review itself.
  if (request.mode !== "review") {
    const search = request.webSearch ? "live" : "disabled";
    args.push(...(flags ? ["--web-search", search] : ["-c", `web_search=${tomlString(search)}`]));
  }

  // A resumed thread keeps the tier it started with (measured on Codex 0.177.4, 0.179.0 and 0.180.0);
  // delegate.js warns. A new one names its tier, since config.toml's can be the fast one. A custom
  // provider keeps its config's: the tiers are OpenAI's.
  if (!request.resumeThreadId && (request.fast || !request.provider)) {
    const tier = request.fast ? "fast" : "default";
    args.push(...(flags ? ["--service-tier", tier] : ["-c", `service_tier=${tomlString(tier)}`]));
    if (request.fast) args.push("-c", "features.fast_mode=true");
  }

  if (outputSchemaFile) args.push("--output-schema", outputSchemaFile);
  if (request.model) args.push("--model", request.model);
  if (request.reasoningEffort) {
    // One token: the level is the caller's text, and a leading `-` would read as another flag.
    if (flags) args.push(`--effort=${request.reasoningEffort}`);
    else args.push("-c", `model_reasoning_effort=${tomlString(request.reasoningEffort)}`);
  }
  return args;
}

// One flag per path: `exec resume` takes one value per `--image`, where `exec` takes several.
function imageArgs(images) {
  return (images ?? []).flatMap((file) => ["--image", file]);
}

function reviewTargetArgs(target) {
  if (target.kind === "base") return ["--base", target.branch];
  if (target.kind === "commit") return ["--commit", target.sha];
  return ["--uncommitted"];
}

function tomlString(value) {
  return JSON.stringify(String(value));
}

/**
 * @param {any} raw
 * @param {{ cwd?: string, provider?: string | null }} [options] provider: a non-OpenAI provider from Codex's config.
 */
export function validateDelegateInput(raw, { cwd = process.cwd(), provider = null } = {}) {
  if (!raw || typeof raw !== "object") throw codedError("invalid_input", "delegate args must be an object");
  const spec = String(raw.spec ?? "").trim();
  if (!spec) throw codedError("invalid_spec", "spec is required");

  const mode = raw.mode ?? "agent";
  if (!MODES.includes(mode)) throw codedError("invalid_mode", `mode must be one of ${MODES.join(", ")}`);

  // Required: this server's own directory is the npx cache or $HOME, a tree nobody asked about.
  if (!raw.workspace || !String(raw.workspace).trim()) {
    throw codedError(
      "invalid_workspace",
      "workspace is required: name the directory Codex should work in"
    );
  }
  // Codex's first write would create a missing path, and a typo would look like success.
  const workspace = path.resolve(cwd, String(raw.workspace).trim());
  let workspaceStat;
  try {
    workspaceStat = statSync(workspace);
  } catch {
    throw codedError("invalid_workspace", `workspace does not exist: ${workspace}`);
  }
  if (!workspaceStat.isDirectory()) {
    throw codedError("invalid_workspace", `workspace is not a directory: ${workspace}`);
  }

  let resumeThreadId;
  if (raw.resumeThreadId != null && String(raw.resumeThreadId).trim()) {
    resumeThreadId = String(raw.resumeThreadId).trim();
    if (mode === "review") throw codedError("invalid_resume", "resumeThreadId is not allowed with review");
    if (resumeThreadId.startsWith("-")) {
      throw codedError("invalid_resume", "resumeThreadId must be a thread identifier, not a CLI option");
    }
  }

  // Codex makes a worktree only for a new thread; a resume runs in the thread's own directory.
  const worktree = raw.worktree === true;
  if (worktree && (resumeThreadId || mode === "review")) {
    throw codedError("invalid_worktree", "worktree applies to a new thread, not a resume or a review");
  }

  const images = normalizeImages(raw.images, { mode, workspace });

  let reviewTarget;
  if (mode === "review") {
    reviewTarget = normalizeReviewTarget(raw.reviewTarget);
  } else if (raw.reviewTarget != null) {
    throw codedError("invalid_review_target", "reviewTarget is only valid in review mode");
  }

  const { timeoutMs } = raw;
  if (timeoutMs != null && (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 86_400_000)) {
    throw codedError("invalid_timeout", "timeoutMs must be an integer from 1000 to 86400000");
  }

  // Left unset on a resume, where Codex 0.178.0+ runs the thread's own model and level, and on a custom
  // provider, where it runs the config's.
  const bridgeDefaults = !resumeThreadId && !provider;
  const model = raw.model == null ? (bridgeDefaults ? DEFAULT_MODEL : undefined) : String(raw.model).trim();
  if (model === "") throw codedError("invalid_model", "model must be a non-empty string when provided");
  const reasoningEffort =
    String(raw.reasoningEffort ?? "").trim() || (bridgeDefaults ? DEFAULT_REASONING_EFFORT : undefined);

  return {
    spec,
    mode,
    workspace,
    provider,
    resumeThreadId,
    model,
    reasoningEffort,
    fast: raw.fast === true,
    webSearch: raw.webSearch !== false,
    timeoutMs,
    reviewTarget,
    worktree,
    images,
  };
}

/** Absolute, so neither the child's cwd nor a resume's saved directory changes which file Codex reads. */
function normalizeImages(value, { mode, workspace }) {
  if (value == null) return undefined;
  if (!Array.isArray(value)) throw codedError("invalid_images", "images must be an array of file paths");
  if (!value.length) return undefined;
  if (mode === "review") throw codedError("invalid_images", "images are not supported in review");
  return value.map((entry) => {
    const text = String(entry ?? "").trim();
    if (!text) throw codedError("invalid_images", "each image must be a non-empty path");
    const file = path.resolve(workspace, text);
    let stat;
    try {
      stat = statSync(file);
    } catch {
      throw codedError("invalid_images", `image does not exist: ${file}`);
    }
    if (!stat.isFile()) throw codedError("invalid_images", `image is not a file: ${file}`);
    return file;
  });
}

function normalizeReviewTarget(value) {
  if (!value || typeof value !== "object") {
    throw codedError("invalid_review_target", "review mode requires reviewTarget");
  }
  if (value.kind === "uncommitted") return { kind: "uncommitted" };
  if (value.kind === "base") {
    const branch = String(value.branch || "").trim();
    if (!branch) throw codedError("invalid_review_target", "reviewTarget.branch required");
    return { kind: "base", branch };
  }
  if (value.kind === "commit") {
    const sha = String(value.sha || "").trim();
    if (!sha) throw codedError("invalid_review_target", "reviewTarget.sha required");
    return { kind: "commit", sha };
  }
  throw codedError("invalid_review_target", "reviewTarget.kind must be uncommitted|base|commit");
}
