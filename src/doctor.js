import { randomUUID } from "node:crypto";
import process from "node:process";
import { existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolveCodex, parseVersion, compareSemver } from "./resolve-codex.js";
import { DEFAULT_MODEL, DEFAULT_REASONING_EFFORT, isFullAccess, hasDedicatedFlags } from "./command.js";
import { readModelCatalog, listedModels, effortsOf } from "./model-catalog.js";
import { readRateLimits, describeUsage } from "./account.js";
import { isGitRepo } from "./git-preflight.js";
import { readPackageVersion } from "./version.js";
import { customProvider } from "./codex-config.js";
import { runProgram } from "./programs.js";

/** Reported when set: each changes how a delegation runs. CODEX_DELEGATE_DEPTH is recursionGuard. */
const ENV_KNOBS = ["CODEX_DELEGATE_COMMAND", "CODEX_DELEGATE_STARTUP_MS", "CODEX_DELEGATE_HARD_CAP_MS", "CODEX_DELEGATE_FULL_ACCESS"];

const PROBE_TIMEOUT_MS = 8000;

/** Codex's own WebSocket check allows 15s, after its HTTP checks. */
const NETWORK_TIMEOUT_MS = 30_000;

/**
 * One fixed directory: Windows Codex records a capability SID per workspace path it sandboxes, so a fresh
 * directory per run would add one each time.
 */
const SANDBOX_PROBE_DIR = path.join(tmpdir(), "codex-delegate-sandbox-probe");

/** Measured: 10s for the first run under a new CODEX_HOME on Windows, while Codex sets the sandbox up. */
const SANDBOX_TIMEOUT_MS = 30_000;

/** Where `codex update` resolves "latest"; its installer falls back to GitHub only when this fails. */
const RELEASE_CHANNEL_URL = "https://releases.openai.com/codex/channels/latest";

/** The resolver raises these before it runs a binary; any other resolve error came from one that exists. */
const NOT_FOUND_CODES = new Set(["not_found", "override_missing", "override_not_absolute"]);

/**
 * @param {{
 *   deep?: boolean,
 *   workspace?: string,
 *   resolve?: any,
 *   env?: NodeJS.ProcessEnv,
 *   getClientInfo?: any,
 *   execFileImpl?: any,
 *   readUsage?: typeof readRateLimits,
 *   readLatest?: typeof readLatestCodexVersion,
 *   readVersion?: () => string,
 *   checkSandbox?: typeof probeSandbox,
 * }} [options]
 */
export async function runDoctor({
  deep = false,
  workspace = process.cwd(),
  resolve = resolveCodex,
  env = process.env,
  getClientInfo,
  execFileImpl = runProgram,
  readUsage = readRateLimits,
  readLatest = readLatestCodexVersion,
  readVersion = readPackageVersion,
  checkSandbox = probeSandbox,
} = {}) {
  /** @type {string[]} */
  const warnings = [];
  /** @type {any} */
  let agent = { found: false };
  try {
    const resolved = await resolve({ env });
    agent = {
      found: true,
      command: resolved.command,
      ...(resolved.commandArgs?.length ? { commandArgs: [...resolved.commandArgs] } : {}),
      source: resolved.source,
      ...(resolved.shim ? { shim: resolved.shim } : {}),
      version: resolved.version,
    };
  } catch (err) {
    agent = { found: false, error: err?.message || String(err), code: err?.code };
    // On a failed resolution the notes name what this machine tried and why each path was refused.
    if (Array.isArray(err?.details?.warnings) && err.details.warnings.length) {
      agent.notes = [...err.details.warnings];
    }
    warnings.push(
      agent.code === "not_found"
        ? agent.error
        : NOT_FOUND_CODES.has(agent.code)
          ? `Codex CLI not found: ${agent.error}`
          : `Codex CLI did not answer --version: ${agent.error}`
    );
  }

  // Never rejects, so it can wait unawaited while the login probe runs.
  const latestRead = agent.found ? readLatest() : null;
  const provider = customProvider(env);
  const auth = await probeLogin(agent, execFileImpl);
  if (provider) auth.provider = provider;
  // `codex login status` checks the OpenAI login whichever provider config.toml selects.
  if (auth.status === "logged-out" && !provider) warnings.push("Codex is not logged in. Run `codex login`.");
  const latest = await latestRead;
  if (latest) {
    agent.latestVersion = latest;
    const installed = parseVersion(agent.version);
    if (installed && compareSemver(parseVersion(latest), installed) > 0) {
      // Delegations resolve the CLI per call; only the field lists are read once, at startup.
      warnings.push(`Codex ${latest} is available. Run \`codex update\`, then reconnect this server to refresh its model list.`);
    }
  }

  /** @type {Record<string, any>} */
  const out = {
    plugin: { name: "codex-delegate-mcp", version: readVersion() },
    client: describeClient(getClientInfo),
    agent,
    auth,
    workspace: await describeWorkspace(workspace, warnings, execFileImpl),
  };

  const depth = env.CODEX_DELEGATE_DEPTH;
  if (depth && String(depth).trim()) out.recursionGuard = { depth };
  const set = ENV_KNOBS.filter((name) => env[name] !== undefined);
  if (set.length) out.env = Object.fromEntries(set.map((name) => [name, env[name]]));
  out.warnings = warnings;

  if (deep && agent.found) {
    const [, models, rawUsage, network, sandbox] = await Promise.all([
      checkHelpSurfaces(agent, execFileImpl, warnings, isFullAccess(env)),
      // Codex prints OpenAI's catalog unless the provider supplies one, and no default goes to a custom provider.
      provider ? { ran: false, reason: "custom provider" } : probeModelCatalog(agent, execFileImpl, warnings),
      readUsage({ command: agent.command, commandArgs: agent.commandArgs }),
      probeNetwork(agent, execFileImpl, warnings),
      checkSandbox(agent, execFileImpl, warnings, { fullAccess: isFullAccess(env) }),
    ]);
    out.models = models;
    out.network = network;
    out.sandbox = sandbox;
    const usage = describeUsage(rawUsage, warnings);
    if (usage) {
      const { plan, ...rest } = usage;
      if (plan) auth.plan = plan;
      out.usage = rest;
    } else {
      out.usage = { ran: false, reason: "unreadable" };
    }
  }

  return out;
}

/**
 * The newest Codex release, as x.y.z, or null when the channel cannot be read.
 *
 * @param {{ url?: string, timeoutMs?: number }} [options]
 * @returns {Promise<string | null>}
 */
export async function readLatestCodexVersion({ url = RELEASE_CHANNEL_URL, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const body = /** @type {any} */ (await res.json());
    const tag = body?.tag_name;
    // Tags read `rust-v0.177.3`.
    const match = typeof tag === "string" ? /^(?:rust-)?v?(\d+\.\d+\.\d+)$/.exec(tag) : null;
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

function describeClient(getClientInfo) {
  try {
    const info = getClientInfo?.() || {};
    return {
      name: info.version?.name ?? null,
      version: info.version?.version ?? null,
      // The MCP revision the host speaks: 2026-07-28 or a 2025-era one.
      ...(typeof info.protocolVersion === "string" ? { protocolVersion: info.protocolVersion } : {}),
    };
  } catch {
    return { name: null, version: null };
  }
}

/** The workspace path and, for a directory, whether git sees a repo (review needs one). */
async function describeWorkspace(workspace, warnings, execFileImpl) {
  const out = { path: workspace };
  let stat = null;
  try {
    stat = statSync(workspace);
  } catch {}
  out.exists = Boolean(stat);
  out.isDirectory = Boolean(stat?.isDirectory());
  if (!out.exists) {
    warnings.push(`workspace does not exist: ${workspace}`);
  } else if (!out.isDirectory) {
    warnings.push(`workspace is not a directory: ${workspace}`);
  } else {
    // Asked of git, not a .git lookup: the skill passes the smallest fitting directory, usually a
    // subdirectory, and the answer has to match the review preflight's.
    const repo = await isGitRepo(workspace, execFileImpl);
    if (repo !== null) out.isGitRepo = repo;
  }
  return out;
}

function runCodex(agent, args, execFileImpl, timeout = PROBE_TIMEOUT_MS) {
  return execFileImpl(agent.command, [...(agent.commandArgs ?? []), ...args], { timeout });
}

/** `codex login status` exits 0 when logged in and non-zero when not. */
async function probeLogin(agent, execFileImpl) {
  if (!agent.found) return { status: "unknown" };
  try {
    const { stdout, stderr } = await runCodex(agent, ["login", "status"], execFileImpl);
    const text = `${stdout || ""}${stderr || ""}`.trim();
    // Workload identity first: its status names a ChatGPT or API account on the lines below.
    const method = /workload identity/i.test(text)
      ? "workload-identity"
      : /chatgpt/i.test(text)
        ? "chatgpt"
        : /api key/i.test(text)
          ? "api-key"
          : null;
    return method ? { status: "ok", method } : { status: "ok", detail: text.slice(0, 400) || null };
  } catch (err) {
    const text = `${err.stdout || ""}${err.stderr || ""}`.trim();
    return {
      // A number is the CLI's own exit; anything else (timeout, spawn failure) says nothing about login.
      status: typeof err?.code === "number" ? "logged-out" : "unknown",
      detail: text.slice(0, 400) || err?.message || null,
    };
  }
}

/** The help of each exec surface delegation runs, checked for the flags it passes. Warns only. */
async function checkHelpSurfaces(agent, execFileImpl, warnings, fullAccess) {
  // `codex exec` takes the permission flags ahead of `review` and `resume`, so only its help lists them.
  const permissions = fullAccess ? ["--dangerously-bypass-approvals-and-sandbox"] : ["--sandbox"];
  /** @type {Record<string, string[]>} */
  const dedicated = hasDedicatedFlags(agent.version)
    ? {
        exec: [...(fullAccess ? [] : ["--approvals-reviewer"]), "--web-search", "--service-tier", "--effort"],
        "exec review": ["--service-tier", "--effort"],
        "exec resume": ["--web-search", "--effort"],
      }
    : {};
  for (const surface of ["exec", "exec review", "exec resume"]) {
    let help = "";
    try {
      const { stdout, stderr } = await runCodex(agent, [...surface.split(" "), "--help"], execFileImpl);
      help = `${stdout || ""}${stderr || ""}`;
    } catch (err) {
      const why = typeof err?.code === "number" ? `exit ${err.code}` : err?.message;
      warnings.push(`\`codex ${surface} --help\` failed (${why}); delegation runs through it.`);
      continue;
    }
    for (const flag of ["--json", "--output-last-message", ...(surface === "exec" ? permissions : []), ...(dedicated[surface] ?? [])]) {
      // Whole flag only: `--sandbox` must not pass on `--sandbox-mode`.
      if (!new RegExp(`${flag}(?![\\w-])`).test(help)) warnings.push(`\`codex ${surface} --help\` does not list ${flag}, which delegation passes.`);
    }
  }
}

/** `codex doctor --network-only`: config, proxy environment, provider HTTP and Responses WebSocket, as Codex reaches them. */
async function probeNetwork(agent, execFileImpl, warnings) {
  let stdout = "";
  try {
    ({ stdout } = await runCodex(agent, ["doctor", "--network-only", "--json"], execFileImpl, NETWORK_TIMEOUT_MS));
  } catch (err) {
    // A failing check exits 1 with the report on stdout.
    stdout = err?.stdout || "";
    if (!stdout && err?.killed) {
      warnings.push(`\`codex doctor --network-only\` did not finish within ${NETWORK_TIMEOUT_MS / 1000}s.`);
      return { ran: false, reason: "timeout" };
    }
  }
  let report = null;
  try {
    report = JSON.parse(stdout);
  } catch {}
  const checks = Object.values(report?.checks ?? {}).filter((check) => check && typeof check === "object");
  // A CLI without --network-only, or one whose report changed shape.
  if (!checks.length) return { ran: false, reason: "unreadable" };
  const flagged = checks.filter((check) => check.status !== "ok");
  for (const { id, status, summary, remediation } of flagged) {
    const what = String(summary ?? "").replace(/\.$/, "");
    warnings.push(`Codex's network check ${id} ${status === "fail" ? "failed" : "warned"}: ${what}.${remediation ? ` ${remediation}` : ""}`);
  }
  return {
    status: report.overallStatus ?? null,
    ...(flagged.length
      ? { checks: flagged.map(({ id, status, summary, remediation }) => ({ id, status, summary, ...(remediation ? { remediation } : {}) })) }
      : {}),
  };
}

/**
 * Creates a directory under each sandbox delegation runs commands in, with no model call: `agent`'s must
 * allow it and the read-only modes' must refuse it. The file system answers, since both exit 0.
 *
 * @returns {Promise<Record<string, string> | { ran: false, reason: string }>}
 */
export async function probeSandbox(agent, execFileImpl, warnings, { fullAccess = false, platform = process.platform, root = SANDBOX_PROBE_DIR } = {}) {
  if (fullAccess) return { ran: false, reason: "CODEX_DELEGATE_FULL_ACCESS" };
  let write, readOnly;
  try {
    [write, readOnly] = await Promise.all([
      sandboxMkdir(agent, execFileImpl, ":workspace", path.join(root, "workspace"), platform),
      sandboxMkdir(agent, execFileImpl, ":read-only", path.join(root, "read-only"), platform),
    ]);
  } catch (err) {
    // On a shared temp directory the probe directory can be another user's.
    return { ran: false, reason: `cannot use the probe directory: ${err?.message || err}` };
  }
  if (write.unsupported || readOnly.unsupported) return { ran: false, reason: "this CLI's `codex sandbox` takes no -P" };

  if (!write.started) {
    warnings.push(`Codex's workspace-write sandbox did not run a command (${write.detail}), so agent's shell commands fail. CODEX_DELEGATE_FULL_ACCESS=1 runs without it.`);
  } else if (!write.wrote) {
    warnings.push("Codex's workspace-write sandbox refused a write inside the workspace, so agent cannot edit files.");
  }
  if (!readOnly.started) {
    warnings.push(`Codex's read-only sandbox did not run a command (${readOnly.detail}), so ask, plan and review's shell commands fail. CODEX_DELEGATE_FULL_ACCESS=1 runs without it.`);
  } else if (readOnly.wrote) {
    warnings.push("Codex's read-only sandbox let a write through, so ask, plan and review can change files.");
  }
  return {
    "workspace-write": write.started ? (write.wrote ? "wrote" : "refused") : "did not run",
    "read-only": readOnly.started ? (readOnly.wrote ? "wrote" : "refused") : "did not run",
  };
}

async function sandboxMkdir(agent, execFileImpl, profile, dir, platform) {
  // A name of its own: another doctor may be probing the same directory.
  const name = `probe-${randomUUID()}`;
  const target = path.join(dir, name);
  mkdirSync(dir, { recursive: true });
  // System shells, so the probe depends on nothing outside the OS.
  const command = platform === "win32" ? ["cmd", "/d", "/c", `mkdir ${name} & echo started`] : ["sh", "-c", `mkdir ${name}; echo started`];
  let stdout = "";
  let detail = "";
  try {
    ({ stdout } = await runCodex(agent, ["sandbox", "-P", profile, "-C", dir, "--", ...command], execFileImpl, SANDBOX_TIMEOUT_MS));
  } catch (err) {
    stdout = err?.stdout || "";
    const stderr = String(err?.stderr || "").trim();
    // clap's usage error: a CLI that predates `sandbox -P`.
    if (err?.code === 2 && /^error: (unexpected argument|unrecognized subcommand)/m.test(stderr)) return { unsupported: true };
    detail = err?.killed
      ? `did not finish within ${SANDBOX_TIMEOUT_MS / 1000}s`
      : (stderr.split("\n")[0] || (typeof err?.code === "number" ? `exit ${err.code}` : err?.message) || "").slice(0, 200);
  }
  const wrote = existsSync(target);
  rmSync(target, { recursive: true, force: true });
  return { started: /\bstarted\b/.test(stdout), wrote, detail: detail || "no output" };
}

/**
 * The model and reasoningEffort fields are described from the catalog at startup, so only the two
 * defaults this bridge pins are checked against it.
 */
async function probeModelCatalog(agent, execFileImpl, warnings) {
  const all = await readModelCatalog({ command: agent.command, commandArgs: agent.commandArgs, execFileImpl, timeoutMs: PROBE_TIMEOUT_MS });
  if (!all) return { ran: false, reason: "unreadable" };
  const listed = listedModels(all);
  const available = listed.map((model) => model.slug);
  const levels = listed.map((model) => effortsOf(model) || []);
  // The most common level list is stated once; only models that differ from it are named.
  const counts = new Map();
  for (const list of levels) counts.set(String(list), (counts.get(String(list)) || 0) + 1);
  const common = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
  const efforts = common ? common.split(",") : [];
  const effortsByModel = Object.fromEntries(available.map((slug, i) => [slug, levels[i]]).filter(([, list]) => String(list) !== common));
  const retiring = Object.fromEntries(
    listed.filter((model) => model.upgrade?.retirement_at).map((model) => [model.slug, model.upgrade.retirement_at])
  );

  const defaultEntry = all.find((model) => model?.slug === DEFAULT_MODEL);
  if (!defaultEntry) {
    warnings.push(
      `The default model ${DEFAULT_MODEL} is not in the catalog this CLI prints. Every new thread that does not name its own model asks for it, and the API may refuse it. Name a model on each call, or update codex-delegate-mcp.`
    );
  }

  // Said while the default can still change, not once every delegation naming no model fails.
  const retiresAt = defaultEntry?.upgrade?.retirement_at;
  if (retiresAt) {
    const replacement = defaultEntry.upgrade.model
      ? `; the catalog names ${defaultEntry.upgrade.model} as its replacement`
      : "";
    warnings.push(
      `The default model ${DEFAULT_MODEL} retires on ${retiresAt}${replacement}. Before then, update codex-delegate-mcp or name a model on each call.`
    );
  }

  // The default effort rides on every delegation that names no level. An entry with no list says
  // nothing either way.
  const defaultEfforts = effortsOf(defaultEntry);
  if (defaultEfforts && !defaultEfforts.includes(DEFAULT_REASONING_EFFORT)) {
    warnings.push(
      `The default reasoning level ${DEFAULT_REASONING_EFFORT} is not among the levels the catalog lists for ${DEFAULT_MODEL} (${defaultEfforts.join(", ")}). A delegation that uses both defaults is forwarded with a warning, and Codex may run the model's default level instead, or reject it. Name a level on each call, or update codex-delegate-mcp.`
    );
  }

  return {
    default: DEFAULT_MODEL,
    defaultAvailable: Boolean(defaultEntry),
    available,
    efforts,
    ...(Object.keys(effortsByModel).length ? { effortsByModel } : {}),
    ...(Object.keys(retiring).length ? { retiring } : {}),
  };
}
