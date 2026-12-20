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
  const home = String(env?.CODEX_HOME ?? "").trim() || path.join(os.homedir(), ".codex");
  let text;
  try {
    text = readFileSync(path.join(home, "config.toml"), "utf8");
  } catch {
    return null;
  }
  for (const line of text.split(/\r?\n/)) {
    // A key after the first table header belongs to that table.
    if (/^\s*\[/.test(line)) break;
    const match = /^\s*model_provider\s*=\s*(?:"([^"]*)"|'([^']*)')\s*(?:#.*)?$/.exec(line);
    if (match) {
      const id = (match[1] ?? match[2]).trim();
      return id && id !== "openai" ? id : null;
    }
  }
  return null;
}
