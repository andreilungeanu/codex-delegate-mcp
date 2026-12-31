import { codedError } from "./errors.js";
import { runProgram } from "./programs.js";

/** Default worker — orchestrator overrides only when the user asks. */
export const DEFAULT_MODEL = "gpt-6-luna";

/**
 * Default reasoning effort — quality over speed unless the user asks otherwise.
 * `doctor deep` warns if the default model's entry stops listing it.
 */
export const DEFAULT_REASONING_EFFORT = "xhigh";

/** The catalog grows with every model Codex ships; execFile's 1 MB default maxBuffer would fail the read. */
const MAX_CATALOG_BYTES = 8 * 1024 * 1024;

/**
 * The catalog `codex debug models` prints, without spending quota: a copied list goes stale with each
 * model and level Codex ships. Codex answers from its cache in ~0.1s while that is under five minutes
 * old and from the same CLI version, and otherwise fetches it again: ~0.6-1.8s on Windows. Null on any
 * failure, which every caller reads as no objection: `debug` is a debugging surface and can move.
 *
 * @param {{ command?: string | null, commandArgs?: string[], execFileImpl?: any, timeoutMs?: number }} options
 * @returns {Promise<any[] | null>}
 */
export async function readModelCatalog({ command, commandArgs = [], execFileImpl = runProgram, timeoutMs = 8000 }) {
  if (!command) return null;
  let stdout = "";
  try {
    // Not `--bundled`: it skips the fetch and answers a different catalog, which could refuse a model
    // the live CLI runs.
    ({ stdout } = await execFileImpl(command, [...commandArgs, "debug", "models"], {
      timeout: timeoutMs,
      maxBuffer: MAX_CATALOG_BYTES,
    }));
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(stdout);
    return Array.isArray(parsed?.models) ? parsed.models : null;
  } catch {
    return null;
  }
}

/** The slugs a caller may name, hidden ones included. */
export function catalogSlugs(models) {
  return (models || []).map((model) => model?.slug).filter((slug) => typeof slug === "string");
}

/** The models a caller is offered. */
export function listedModels(models) {
  return (models || []).filter((model) => model?.visibility === "list");
}

export function listedSlugs(models) {
  return catalogSlugs(listedModels(models));
}

export function modelEfforts(models, slug) {
  return effortsOf((models || []).find((model) => model?.slug === slug));
}

/** The level Codex runs a model at when none is named, or null. */
export function defaultEffort(models, slug) {
  const level = (models || []).find((model) => model?.slug === slug)?.default_reasoning_level;
  return typeof level === "string" && level.trim() ? level : null;
}

/** The levels a catalog entry advertises, or null when its list is absent, empty or malformed. */
export function effortsOf(entry) {
  if (!Array.isArray(entry?.supported_reasoning_levels)) return null;
  const efforts = entry.supported_reasoning_levels.map((level) => level?.effort);
  if (efforts.some((effort) => typeof effort !== "string" || !effort.trim())) return null;
  return efforts.length ? efforts : null;
}

/** Every advertised level, each once, in the order first seen. */
export function listedEfforts(models) {
  return [...new Set(listedModels(models).flatMap((model) => effortsOf(model) || []))];
}

// Under the ~2.5s an unknown model costs at the API. Not lower: a session's first call usually
// refetches the catalog, and that is when an unusual model name is most likely.
const MODEL_CHECK_MS = 1000;

/** Returns the catalog it trusted, for the reasoning-level check without a second process. */
export async function assertKnownModel(model, { command, commandArgs, readCatalog, catalog }) {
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

/**
 * An unlisted level is warned on, never refused: Codex 0.180.0 runs `none` on luna though its entry does not
 * list it, and runs `ultra` there at the model's default level (measured).
 *
 * @param {{ model?: string, reasoningEffort?: string }} request
 * @param {any[] | null | undefined} models
 */
export function effortWarning({ model, reasoningEffort }, models) {
  // A resume that names no model runs the thread's, which only the rollout knows.
  if (!reasoningEffort || !model) return null;
  const levels = modelEfforts(models, model);
  if (!levels || levels.includes(reasoningEffort)) return null;
  const fallback = defaultEffort(models, model);
  return `reasoningEffort ${reasoningEffort} is not advertised for ${model} (${levels.join(", ")}). Forwarded as given; Codex may run the model's default level${fallback ? ` (${fallback})` : ""} instead, or reject it.`;
}
