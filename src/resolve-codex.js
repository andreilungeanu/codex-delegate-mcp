import process from "node:process";
import os from "node:os";
import path from "node:path";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { codexHome } from "./codex-config.js";
import { programsOnPath, runProgram } from "./programs.js";

class CodexResolveError extends Error {
  constructor(message, { code = "codex_resolve_failed", details = {} } = {}) {
    super(message);
    this.name = "CodexResolveError";
    this.code = code;
    this.details = details;
  }
}

const UNUSABLE_SHIM =
  "Codex on PATH is a .cmd shim that cannot be spawned directly; install the standalone Codex or set CODEX_DELEGATE_COMMAND to codex.exe.";

/**
 * Resolved on every call, never cached: `codex update` installs the new release beside the old one,
 * which stays on disk, and a stored path would run the old CLI, without its new models, until a restart.
 * The cost is one `codex --version`. Aborting `signal` kills it.
 *
 * @param {{ env?: NodeJS.ProcessEnv, platform?: string, homeDir?: string, runVersion?: any, lookupOnPath?: typeof codexOnPath, signal?: AbortSignal }} [options]
 */
export async function resolveCodex({
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
  runVersion = defaultRunVersion,
  lookupOnPath = codexOnPath,
  signal,
} = {}) {
  /** @param {{ command: string, commandArgs?: string[], source: string, shim?: string }} candidate */
  const probe = async ({ command, commandArgs = [], source, shim }) => {
    // Reported, never gated on: a floor could only say "older than what was tested", and refusing an
    // install on that basis breaks setups that work.
    const version = parseVersion(await runVersion(command, commandArgs, { signal }));
    // commandArgs go before every Codex argument: the bin script when an npm shim resolves to node.
    return { command, commandArgs, source, ...(shim ? { shim } : {}), version: version ? version.join(".") : null };
  };

  const override = String(env.CODEX_DELEGATE_COMMAND || "").trim();
  if (override) {
    const pinned = pinnedCommand(override, platform);
    try {
      return await probe({ ...pinned, source: "override" });
    } catch (err) {
      // A pinned binary is used as given: another install in its place runs a CLI nobody chose.
      throw new CodexResolveError(
        `CODEX_DELEGATE_COMMAND failed its version probe: ${override} (${err?.message || err})`,
        { code: "override_probe_failed", details: { ...err?.details } }
      );
    }
  }

  let failure = null;
  // Codex's installer uses CODEX_HOME. ~/.codex still counts, for a CODEX_HOME set after the install.
  const standalone =
    findNewestStandalone(codexHome(env, homeDir), platform) ?? findNewestStandalone(codexHome({}, homeDir), platform);
  if (standalone) {
    try {
      return await probe({ command: standalone, source: "standalone" });
    } catch (err) {
      failure = err;
    }
    // A cancel ends resolution here: PATH is not probed.
    signal?.throwIfAborted();
  }

  const onPath = lookupOnPath(platform, env);
  if (onPath?.command) {
    try {
      return await probe({ ...onPath, source: "path" });
    } catch (err) {
      failure = err;
    }
  }

  // The note is the diagnosis on a machine whose only codex is a shim nothing can run.
  const notes = onPath && !onPath.command ? { warnings: [UNUSABLE_SHIM] } : {};
  if (!failure) {
    throw new CodexResolveError(
      "Codex CLI not found. Install Codex, or set CODEX_DELEGATE_COMMAND to an absolute binary path.",
      { code: "not_found", details: notes }
    );
  }
  if (!notes.warnings) throw failure;
  throw new CodexResolveError(failure.message, { code: failure.code, details: { ...failure.details, ...notes } });
}

/** What CODEX_DELEGATE_COMMAND names: a binary, or the target of an npm or pnpm shim. */
function pinnedCommand(override, platform) {
  if (!path.isAbsolute(override)) {
    throw new CodexResolveError(`CODEX_DELEGATE_COMMAND must be an absolute path (got "${override}").`, {
      code: "override_not_absolute",
    });
  }
  if (!existsSync(override) || !statSync(override).isFile()) {
    throw new CodexResolveError(`CODEX_DELEGATE_COMMAND not found: ${override}`, { code: "override_missing" });
  }
  const target = platform === "win32" && /\.cmd$/i.test(override) ? readCmdShim(override) : null;
  return target ? { ...target, shim: override } : { command: override };
}

function findNewestStandalone(home, platform) {
  const releases = path.join(home, "packages", "standalone", "releases");
  let names;
  try {
    names = readdirSync(releases);
  } catch {
    return null;
  }
  const binary = platform === "win32" ? "codex.exe" : "codex";
  let newest = null;
  for (const name of names) {
    const version = parseVersion(name);
    if (!version || (newest && compareSemver(version, newest.version) <= 0)) continue;
    const command = path.join(releases, name, "bin", binary);
    if (existsSync(command)) newest = { version, command };
  }
  return newest?.command ?? null;
}

/**
 * The codex on PATH, or null. `command` is null when all PATH has is a .cmd shim whose target cannot be read.
 *
 * @param {string} platform
 * @param {NodeJS.ProcessEnv} env
 * @returns {{ command: string | null, commandArgs?: string[], shim?: string } | null}
 */
export function codexOnPath(platform, env) {
  const [command] = programsOnPath(platform === "win32" ? "codex.exe" : "codex", env);
  if (command) return { command };
  if (platform !== "win32") return null;
  // An npm or pnpm codex.cmd runs bin/codex.js with node. Its target runs directly: the .cmd needs
  // cmd.exe, which would parse the caller's text in the argv.
  const shims = programsOnPath("codex.cmd", env);
  for (const shim of shims) {
    const target = readCmdShim(shim);
    if (target) return { ...target, shim };
  }
  return shims.length ? { command: null } : null;
}

/**
 * The program an npm or pnpm .cmd shim runs, or null, matched as npm's read-cmd-shim does. A .js
 * target gets this server's node, as the shim does when no node.exe sits beside it.
 * @returns {{ command: string, commandArgs: string[] } | null}
 */
function readCmdShim(file) {
  let text;
  try {
    if (statSync(file).size > 64 * 1024) return null;
    text = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const relative = text.match(/"%(?:~dp0|dp0%)\\([^"]+?)"\s+%[*]/)?.[1];
  if (!relative) return null;
  const target = path.join(path.dirname(file), ...relative.split(/[\\/]/).filter(Boolean));
  try {
    if (!statSync(target).isFile()) return null;
  } catch {
    return null;
  }
  if (/\.exe$/i.test(target)) return { command: target, commandArgs: [] };
  if (/\.[cm]?js$/i.test(target)) return { command: process.execPath, commandArgs: [target] };
  return null;
}

/** @param {string} command @param {string[]} [commandArgs] @param {{ signal?: AbortSignal }} [options] */
async function defaultRunVersion(command, commandArgs = [], { signal } = {}) {
  try {
    const { stdout, stderr } = await runProgram(command, [...commandArgs, "--version"], { signal, timeout: 5000 });
    return `${stdout || ""}${stderr || ""}`;
  } catch (err) {
    // execFile reports its own timeout as a kill with no code.
    if (err?.killed) throw Object.assign(new Error(`spawn ${command} ETIMEDOUT`), { code: "ETIMEDOUT" });
    // A spawn failure or a cancel passes through; an exit, by code or by signal, is the CLI's answer.
    if (typeof err?.code !== "number" && !err?.signal) throw err;
    throw new CodexResolveError(`codex --version failed (exit ${err.code})`, {
      code: "version_probe_failed",
      details: { stderr: String(err.stderr || "").slice(0, 400) },
    });
  }
}

/** @returns {[number, number, number] | null} */
export function parseVersion(text) {
  const m = String(text || "").match(/(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function compareSemver(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}
