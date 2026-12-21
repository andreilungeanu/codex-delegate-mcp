import process from "node:process";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * The provider the user's Codex config selects, or null for OpenAI's. Read from the top level of
 * $CODEX_HOME/config.toml: Codex ignores `model_provider` in a project's config, and the bridge passes no
 * `--profile`, `--oss` or provider override.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string | null}
 */
export function customProvider(env = process.env) {
  const id = topLevelString(env, "model_provider");
  return id && id !== "openai" ? id : null;
}

/**
 * The `model` the user's Codex config names, or null.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string | null}
 */
export function configModel(env = process.env) {
  return topLevelString(env, "model");
}

/** @param {NodeJS.ProcessEnv} env @param {string} [homeDir] */
export function codexHome(env, homeDir = os.homedir()) {
  return String(env?.CODEX_HOME ?? "").trim() || path.join(homeDir, ".codex");
}

/** @param {NodeJS.ProcessEnv} env @param {string} key */
function topLevelString(env, key) {
  let text;
  try {
    text = readFileSync(path.join(codexHome(env), "config.toml"), "utf8");
  } catch {
    return null;
  }
  const pattern = new RegExp(`^\\s*${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)')\\s*(?:#.*)?$`);
  for (const line of text.split(/\r?\n/)) {
    // A key after the first table header belongs to that table.
    if (/^\s*\[/.test(line)) break;
    const match = pattern.exec(line);
    if (match) return (match[1] ?? match[2]).trim() || null;
  }
  return null;
}
