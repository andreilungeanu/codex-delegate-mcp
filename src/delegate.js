import process from "node:process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  buildCodexArgs,
  isFullAccess,
  validateDelegateInput,
  PLAN_SCHEMA,
  planSchema,
  DEFAULT_MODEL,
} from "./command.js";
import { readModelCatalog, catalogSlugs, defaultEffort, listedSlugs, modelEfforts } from "./model-catalog.js";
import { resolveCodex } from "./resolve-codex.js";
import { askAppServer } from "./app-server.js";
import {
  runCodexProcess,
  cancelledBeforeSpawn,
  DEFAULT_HARD_CAP_MS,
  DEFAULT_STARTUP_MS,
} from "./run-codex.js";
import { normalizeAgentReportedFiles } from "./agent-reported-files.js";
import { createOperationRegistry } from "./ops.js";
import { preflightReviewTarget, isGitRepo } from "./git-preflight.js";
import { findCodexWorktree } from "./worktree.js";
import { customProvider } from "./codex-config.js";
import { codedError } from "./errors.js";

// Under the ~2.5s an unknown model costs at the API. Not lower: a session's first call usually
// refetches the catalog, and that is when an unusual model name is most likely.
const MODEL_CHECK_MS = 1000;

// `thread/read` answers in about 160 ms (measured); a Codex that hangs costs the resume no more than this.
const THREAD_READ_MS = 5000;

const FAST_ON_RESUME =
  "fast was not applied: Codex keeps a resumed thread on the speed it started with. Fast mode needs a new thread.";

/**
 * The MCP task layer passes delegationId (its task id) and two hooks: the thread start, after which
 * the request is answered with the task, and Codex's exit, after which a cancel changes nothing.
 *
 * @param {any} rawArgs
 * @param {{
 *   delegationId?: string,
 *   onThreadStarted?: (threadId: string, resumeNote?: string) => void,
 *   onRunDecided?: () => void,
 *   [option: string]: any,
 * }} [options]
 */
export async function executeDelegate(rawArgs, options = {}) {
  const {
    cwd = process.cwd(),
    env = process.env,
    resolve = resolveCodex,
    runProcess = runCodexProcess,
    operationRegistry = createOperationRegistry(),
    onProgress,
    signal: outerSignal,
    preflight = preflightReviewTarget,
    readCatalog = readModelCatalog,
    catalog = null,
    delegationId: requestedId,
    onThreadStarted,
    onRunDecided,
  } = options;

  const provider = customProvider(env);
  const request = validateDelegateInput(rawArgs, { cwd, provider });

  const controller = new AbortController();
  // A cancel waits for the run to settle, so "cancelled" means Codex has stopped. The stop is bounded.
  let markSettled;
  const settled = new Promise((resolve) => {
    markSettled = resolve;
  });
  // Acquired before the preflight, so a cancel or shutdown during the review or model check
  // reaches the run before Codex starts.
  const lease = operationRegistry.acquire({
    id: requestedId,
    threadId: request.resumeThreadId || null,
    cancel: async () => {
      controller.abort(new Error("cancelled"));
      await settled;
    },
  });
  const delegationId = lease.delegationId;
  const forward = () => controller.abort(outerSignal?.reason);
  if (outerSignal) {
    if (outerSignal.aborted) controller.abort(outerSignal.reason);
    else outerSignal.addEventListener("abort", forward, { once: true });
  }

  /** @type {any} */
  let codex;
  /** @type {any} */
  let processResult;
  const warnings = [];
  try {
    // Announced first: the only handle on a run that wedges before Codex names a thread.
    // Inside the try, so a throwing progress sink still releases the lease.
    onProgress?.(`delegation id: ${delegationId}`);
    processResult = await setUpAndRun();
  } finally {
    markSettled();
    lease.release();
    if (outerSignal) outerSignal.removeEventListener("abort", forward);
  }

  // A cancel during setup ends the run before the next step. Each probe is bounded.
  async function setUpAndRun() {
    const cancelled = () => controller.signal.aborted;
    if (request.mode === "review") await preflight({ workspace: request.workspace, reviewTarget: request.reviewTarget });
    if (request.worktree && (await isGitRepo(request.workspace)) === false) {
      throw codedError("invalid_workspace", `worktree needs a git repository, and ${request.workspace} is not one.`);
    }
    if (cancelled()) return cancelledBeforeSpawn();
    try {
      codex = await resolve({ env, signal: controller.signal });
    } catch (err) {
      // A cancel kills the probe in flight, so the error is the cancel's.
      if (!cancelled()) throw err;
    }
    if (cancelled()) return cancelledBeforeSpawn();
    const commandArgs = codex.commandArgs ?? [];
    // A custom provider's models are not in the catalog Codex prints unless the provider supplies one, and
    // Codex warns itself when it runs a model it has no metadata for.
    const trusted = provider
      ? null
      : request.model
        ? await assertKnownModel(request.model, { command: codex.command, commandArgs, readCatalog, catalog })
        : catalog;
    if (cancelled()) return cancelledBeforeSpawn();
    const keptNote = await keepThreadSettings(request, { command: codex.command, commandArgs, models: trusted });
    if (keptNote) warnings.push(keptNote);
    if (cancelled()) return cancelledBeforeSpawn();
    const effortNote = effortWarning(request, trusted);
    if (effortNote) warnings.push(effortNote);
    if (request.fast && request.resumeThreadId) warnings.push(FAST_ON_RESUME);

    const tmp = await mkdtemp(path.join(tmpdir(), "codex-delegate-"));
    try {
      const resultFile = path.join(tmp, "last-message.txt");
      let outputSchemaFile = null;
      if (request.mode === "plan") {
        outputSchemaFile = path.join(tmp, "plan.schema.json");
        await writeFile(outputSchemaFile, JSON.stringify(PLAN_SCHEMA), "utf8");
      }

      const built = buildCodexArgs(request, {
        resultFile,
        outputSchemaFile,
        fullAccess: isFullAccess(env),
        cliVersion: codex.version,
      });

      return await runProcess({
        command: codex.command,
        args: [...commandArgs, ...built.args],
        cwd: request.workspace,
        env,
        resultFile,
        stdin: built.stdin,
        signal: controller.signal,
        timeoutMs: request.timeoutMs ?? envMs(env.CODEX_DELEGATE_HARD_CAP_MS, DEFAULT_HARD_CAP_MS),
        startupMs: envMs(env.CODEX_DELEGATE_STARTUP_MS, DEFAULT_STARTUP_MS),
        onProgress,
        onThreadId: (id) => {
          lease.updateThreadId(id);
          const resumeNote = request.resumeThreadId && id !== request.resumeThreadId
            ? `Codex started thread ${id} instead of resuming ${request.resumeThreadId}, so the earlier context did not carry over.`
            : undefined;
          onThreadStarted?.(id, resumeNote);
        },
        onExit: onRunDecided,
      });
    } finally {
      // Removed before markSettled(): a shutdown exits as soon as its cancel settles.
      await rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  }

  warnings.push(...(processResult.warnings || []));

  let { status, reason, result } = processResult;
  let plan;
  if (request.mode === "plan" && status === "completed") {
    // The final message is the plan JSON: `plan` carries it and `result` only the overview, so the
    // payload is not sent twice.
    plan = parsePlan(result);
    if (plan) result = plan.overview;
    else {
      [status, reason] = ["failed", "result-unavailable"];
      if (result.trim()) warnings.push("Codex's final message is not a valid plan; result holds it as written.");
    }
  }

  let worktree;
  let workspace = request.workspace;
  if ((request.worktree || request.resumeThreadId) && processResult.threadId) {
    // A resumed turn runs in the thread's own directory, whichever one the call names.
    if (request.resumeThreadId) workspace = (await readThread(codex, processResult.threadId))?.cwd || workspace;
    const found = await findCodexWorktree({ workspace, threadId: processResult.threadId });
    if (found) ({ root: worktree, cwd: workspace } = found);
    else if (request.worktree) warnings.push("Codex ran in a new worktree the bridge could not locate; `git worktree list` in the repository lists it.");
  }

  const files = normalizeAgentReportedFiles(processResult.filesReportedByEditTools || [], workspace);
  const unlandedEdits = normalizeAgentReportedFiles(processResult.unlandedEdits || [], workspace);
  if (unlandedEdits.length) {
    warnings.push(`Codex's edits to these files failed, were refused or did not finish, and can be partly made; check the diff: ${unlandedEdits.join(", ")}`);
  }
  // Omit empty optional fields: a field present on every call stops being read.
  return {
    result,
    status,
    // The run names a reason for every outcome but `completed`, cancellation included.
    reason,
    threadId: processResult.threadId || undefined,
    delegationId,
    resumed: request.resumeThreadId ? processResult.threadId === request.resumeThreadId : undefined,
    workspace,
    worktree,
    cliVersion: codex?.version || undefined,
    usage: processResult.usage ?? undefined,
    filesReportedByEditTools: files.length ? files : undefined,
    execution: processResult.execution ?? undefined,
    plan,
    warnings: warnings.length ? warnings : undefined,
    exitCode: status === "completed" ? undefined : processResult.exitCode ?? undefined,
  };
}

/** The plan in Codex's final message, or undefined when it is not one. A model that ignores the output schema can fence it. */
function parsePlan(text) {
  const fenced = /^\s*```\w*\s([^]*)```\s*$/.exec(text);
  try {
    return planSchema.parse(JSON.parse(fenced ? fenced[1] : text));
  } catch {
    return undefined;
  }
}

// A malformed or non-positive value falls back to the default, so a blank var (Number("") is 0)
// cannot arm a zero-length deadline. Node fires a delay above 2^31-1 ms after 1 ms, hence the clamp.
export function envMs(raw, fallback) {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.min(value, 2 ** 31 - 1) : fallback;
}

/** Returns the catalog it trusted, for the reasoning-level check without a second process. */
async function assertKnownModel(model, { command, commandArgs, readCatalog, catalog }) {
  // Not worth a process: `doctor deep` reports the default going missing.
  if (model === DEFAULT_MODEL || catalogSlugs(catalog).includes(model)) return catalog;
  // A typo or a model newer than the server, which only the CLI can tell apart.
  const models = await readCatalog({ command, commandArgs, timeoutMs: MODEL_CHECK_MS });
  const slugs = catalogSlugs(models);
  // Hidden models pass: `visibility` decides what a caller is offered, not what the API serves.
  if (slugs.length === 0 || slugs.includes(model)) return models;
  const offered = listedSlugs(models);
  // Advertised slugs only, even when there are none, so the message never names a hidden model.
  throw codedError(
    "invalid_model",
    offered.length
      ? `Unknown model ${JSON.stringify(model)}. This Codex CLI offers: ${offered.join(", ")}.`
      : `Unknown model ${JSON.stringify(model)}.`
  );
}

/** What Codex records of a thread, or null when it does not say. */
async function readThread({ command, commandArgs = [] }, threadId) {
  const answer = await askAppServer({ command, commandArgs, method: "thread/read", params: { threadId }, timeoutMs: THREAD_READ_MS });
  return answer?.thread ?? null;
}

/**
 * Codex restores a thread's model and level only on a resume that names neither: one that names either runs
 * its config's value for the other. This fills in the thread's, and returns a warning when it cannot.
 *
 * @param {{ resumeThreadId?: string, model?: string, reasoningEffort?: string }} request
 * @param {{ command: string, commandArgs: string[], models: any[] | null | undefined }} options
 */
async function keepThreadSettings(request, { command, commandArgs, models }) {
  const { resumeThreadId: threadId, model, reasoningEffort } = request;
  if (!threadId || Boolean(model) === Boolean(reasoningEffort)) return null;
  const thread = await readThread({ command, commandArgs }, threadId);
  if (!model) {
    if (thread?.model) request.model = thread.model;
    else return "Codex did not report the thread's model, so this resume runs the model in Codex's config. Name model to choose it.";
    return null;
  }
  if (!thread) return "Codex did not report the thread's reasoning level, so this resume runs the level in Codex's config. Name reasoningEffort to choose it.";
  // Null on a thread that never had one set.
  if (!thread.reasoningEffort) return null;
  const levels = modelEfforts(models, model);
  if (levels && !levels.includes(thread.reasoningEffort)) {
    return `${model} does not advertise the thread's reasoning level, ${thread.reasoningEffort}, so this resume runs the level in Codex's config. Name reasoningEffort to choose it.`;
  }
  request.reasoningEffort = thread.reasoningEffort;
  return null;
}

/**
 * An unlisted level is warned on, never refused: Codex 0.180.0 runs `none` on luna though its entry does not
 * list it, and runs `ultra` there at the model's default level (measured).
 *
 * @param {{ model?: string, reasoningEffort?: string }} request
 * @param {any[] | null | undefined} models
 */
function effortWarning({ model, reasoningEffort }, models) {
  // A resume that names no model runs the thread's, which only the rollout knows.
  if (!reasoningEffort || !model) return null;
  const levels = modelEfforts(models, model);
  if (!levels || levels.includes(reasoningEffort)) return null;
  const fallback = defaultEffort(models, model);
  return `reasoningEffort ${reasoningEffort} is not advertised for ${model} (${levels.join(", ")}). Forwarded as given; Codex may run the model's default level${fallback ? ` (${fallback})` : ""} instead, or reject it.`;
}
