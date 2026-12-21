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

// Strings and comments are whole tokens, so what is written inside one is never read as TOML.
const TOML_TOKEN =
  /"""(?:\\[\s\S]|[^\\])*?"""+|'''[\s\S]*?'''+|"(?:\\.|[^"\\\n])*"|'[^'\n]*'|#[^\n]*|[[\]{}=\n]|[^\s"'#[\]{}=]+/g;

/** @param {NodeJS.ProcessEnv} env @param {string} wanted */
function topLevelString(env, wanted) {
  let text;
  try {
    text = readFileSync(path.join(codexHome(env), "config.toml"), "utf8");
  } catch {
    return null;
  }
  let key = "";
  let inValue = false;
  let depth = 0;
  for (const [token] of text.matchAll(TOML_TOKEN)) {
    if (token[0] === "#") continue;
    if (token === "\n") {
      if (depth === 0) [key, inValue] = ["", false];
    } else if (!inValue) {
      // A key after the first table header belongs to that table.
      if (token === "[") return null;
      if (token === "=") inValue = true;
      else key += unquote(token);
    } else if (token === "[" || token === "{") {
      depth++;
    } else if (token === "]" || token === "}") {
      depth--;
    } else if (depth === 0 && key === wanted) {
      return /^["']/.test(token) ? unquote(token).trim() || null : null;
    }
  }
  return null;
}

/** @param {string} token */
function unquote(token) {
  if (token[0] === "'") return token.slice(1, -1);
  if (token[0] !== '"') return token;
  try {
    return JSON.parse(token);
  } catch {
    return token.slice(1, -1);
  }
}
