import { test } from "node:test";
import assert from "node:assert/strict";
import process from "node:process";
import {
  parseVersion,
  compareSemver,
  resolveCodex,
  codexOnPath,
} from "../src/resolve-codex.js";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { mkdtemp } from "./fixtures/temp-dir.mjs";
import { inDirectory } from "./fixtures/planted.mjs";
import { tmpdir } from "node:os";
import path from "node:path";

/** The environment of a machine whose PATH holds these directories. */
const pathOf = (...dirs) => ({ PATH: dirs.join(path.delimiter) });

/** An empty standalone release under `root`, a CODEX_HOME or `<home>/.codex`. */
async function standaloneRelease(root, version, platform = "linux") {
  const target = platform === "win32" ? "x86_64-pc-windows-msvc" : "x86_64-unknown-linux-musl";
  const bin = path.join(root, "packages", "standalone", "releases", `${version}-${target}`, "bin", platform === "win32" ? "codex.exe" : "codex");
  await mkdir(path.dirname(bin), { recursive: true });
  await writeFile(bin, "", "utf8");
  return bin;
}

test("parseVersion and compareSemver", () => {
  assert.deepEqual(parseVersion("codex-cli 0.144.4"), [0, 144, 4]);
  assert.equal(compareSemver([0, 144, 0], [0, 143, 9]), 1);
  assert.equal(compareSemver([0, 144, 0], [0, 144, 0]), 0);
});

test("resolveCodex reports the version without gating on it", async () => {
  const base = {
    env: { CODEX_DELEGATE_COMMAND: process.execPath },
    platform: "linux",
    homeDir: "/nonexistent-home",
  };

  // An old CLI is the caller's business, not ours to refuse: any floor we set
  // could only mean "older than we happened to test".
  assert.equal(
    (await resolveCodex({ ...base, runVersion: () => "codex-cli 0.100.0" })).version,
    "0.100.0"
  );

  // An unreadable version does not block resolution either.
  assert.equal(
    (await resolveCodex({ ...base, runVersion: () => "no version here" })).version,
    null
  );
});

test("resolveCodex rejects relative override", async () => {
  await assert.rejects(
    resolveCodex({
      env: { CODEX_DELEGATE_COMMAND: "codex" },
      platform: "linux",
      homeDir: "/nonexistent-home",
      runVersion: () => "codex-cli 0.144.4",
    }),
    (err) => err.code === "override_not_absolute"
  );
});

test("a standalone releases path that cannot be listed is skipped", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "cdm-releases-"));
  const standalone = path.join(home, ".codex", "packages", "standalone");
  await mkdir(standalone, { recursive: true });
  // existsSync is true for a file; readdirSync throws ENOTDIR. The lookup's
  // answer is "no standalone", the same as a missing directory, so the override
  // and PATH still get a turn.
  await writeFile(path.join(standalone, "releases"), "not a directory\n", "utf8");

  try {
    const resolved = await resolveCodex({
      env: { CODEX_DELEGATE_COMMAND: process.execPath },
      platform: "linux",
      homeDir: home,
      runVersion: () => "codex-cli 0.144.4",
      lookupOnPath: () => null,
    });
    assert.equal(resolved.source, "override");
    assert.equal(resolved.command, process.execPath);

    await assert.rejects(
      resolveCodex({
        env: { PATH: "", Path: "" },
        platform: "linux",
        homeDir: home,
        lookupOnPath: () => null,
        runVersion: () => "codex-cli 0.144.4",
      }),
      (err) => err.code === "not_found"
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("a failed resolution keeps the resolver's notes", async () => {
  // The shape of an npm-only Windows install: the only codex on PATH is a .cmd
  // shim, nothing else resolves, and the resolver refuses. The note that says
  // why is written at the same moment it used to be thrown away.
  try {
    await resolveCodex({
      env: { PATH: "", Path: "" },
      platform: "win32",
      homeDir: "D:\\nonexistent-home-no-codex",
      lookupOnPath: () => ({ command: null }),
      runVersion: () => "codex-cli 0.144.4",
    });
    assert.fail("expected not_found");
  } catch (err) {
    assert.equal(err.code, "not_found");
    assert.deepEqual(err.details.warnings, [
      "Codex on PATH is a .cmd shim that cannot be spawned directly; install the standalone Codex or set CODEX_DELEGATE_COMMAND to codex.exe.",
    ]);
  }
});

test("a version-probe failure still carries the resolver's notes", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "cdm-probe-"));
  await standaloneRelease(path.join(home, ".codex"), "0.144.4", "win32");
  try {
    await resolveCodex({
      env: { PATH: "", Path: "" },
      platform: "win32",
      homeDir: home,
      lookupOnPath: () => ({ command: null }),
      runVersion: () => {
        throw new Error("probe exploded");
      },
    });
    assert.fail("expected a throw");
  } catch (err) {
    assert.match(err.message, /probe exploded/);
    assert.deepEqual(err.details.warnings, [
      "Codex on PATH is a .cmd shim that cannot be spawned directly; install the standalone Codex or set CODEX_DELEGATE_COMMAND to codex.exe.",
    ]);
  }
});

test("PATH is searched only when no pinned or standalone Codex answers", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "cdm-order-"));
  const standalone = await standaloneRelease(path.join(home, ".codex"), "0.179.0");
  let searches = 0;
  const lookupOnPath = () => {
    searches++;
    return { command: "/usr/bin/codex" };
  };
  const answer = () => "codex-cli 0.179.0";
  const pinned = await resolveCodex({ env: { CODEX_DELEGATE_COMMAND: process.execPath }, platform: "linux", homeDir: home, runVersion: answer, lookupOnPath });
  assert.equal(pinned.source, "override");
  const installed = await resolveCodex({ env: {}, platform: "linux", homeDir: home, runVersion: answer, lookupOnPath });
  assert.equal(installed.command, standalone);
  assert.equal(searches, 0);
});

for (const platform of ["win32", "linux"]) {
  test(`a standalone release that fails --version gives way to the codex on PATH on ${platform}`, async () => {
    const home = await mkdtemp(path.join(tmpdir(), "cdm-broken-"));
    const standalone = await standaloneRelease(path.join(home, ".codex"), "0.179.0", platform);
    const resolved = await resolveCodex({
      env: {},
      platform,
      homeDir: home,
      lookupOnPath: () => ({ command: "/bin/codex" }),
      runVersion: (command) => {
        if (command === standalone) throw new Error("half-installed");
        return "codex-cli 0.178.0";
      },
    });
    assert.equal(resolved.command, "/bin/codex");
    assert.equal(resolved.source, "path");
  });
}

// What npm's cmd-shim writes for `npm i -g @openai/codex`: it runs bin/codex.js with node.
const NPM_SHIM = [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
  "",
  'IF EXIST "%dp0%\\node.exe" (',
  '  SET "_prog=%dp0%\\node.exe"',
  ") ELSE (",
  '  SET "_prog=node"',
  "  SET PATHEXT=%PATHEXT:;.JS;=;%",
  ")",
  "",
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
  "",
].join("\r\n");

// What pnpm's @zkochan/cmd-shim writes: the same target, through %~dp0.
const PNPM_SHIM = [
  "@SETLOCAL",
  '@IF EXIST "%~dp0\\node.exe" (',
  '  "%~dp0\\node.exe"  "%~dp0\\global\\5\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
  ") ELSE (",
  "  @SET PATHEXT=%PATHEXT:;.JS;=;%",
  '  node  "%~dp0\\global\\5\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
  ")",
  "",
].join("\r\n");

async function shimDir(shim, target, body = "") {
  const dir = await mkdtemp(path.join(tmpdir(), "cdm-shim-"));
  const file = path.join(dir, ...target.split("\\"));
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, body, "utf8");
  const cmd = path.join(dir, "codex.cmd");
  await writeFile(cmd, shim, { encoding: "utf8", mode: 0o755 });
  return { dir, cmd, file };
}

test("the PATH lookup reads a pnpm .cmd shim, and runs an .exe target directly", async () => {
  const pnpm = await shimDir(PNPM_SHIM, "global\\5\\node_modules\\@openai\\codex\\bin\\codex.js");
  const exe = await shimDir(NPM_SHIM.replace("bin\\codex.js", "bin\\codex.exe"), "node_modules\\@openai\\codex\\bin\\codex.exe");
  assert.deepEqual(codexOnPath("win32", pathOf(pnpm.dir)), { command: process.execPath, commandArgs: [pnpm.file], shim: pnpm.cmd });
  assert.deepEqual(codexOnPath("win32", pathOf(exe.dir)), { command: exe.file, commandArgs: [], shim: exe.cmd });
});

test("the PATH lookup prefers a codex.exe over a readable shim before it, and a readable shim over an unreadable one", async () => {
  const unreadable = await shimDir("@volta run %~n0 %*", "codex.js");
  const shim = await shimDir(NPM_SHIM, "node_modules\\@openai\\codex\\bin\\codex.js");
  const native = await mkdtemp(path.join(tmpdir(), "cdm-native-"));
  const exe = path.join(native, "codex.exe");
  await writeFile(exe, "", { mode: 0o755 });
  assert.deepEqual(codexOnPath("win32", pathOf(shim.dir, native)), { command: exe });
  assert.equal(codexOnPath("win32", pathOf(unreadable.dir, shim.dir))?.shim, shim.cmd);
  assert.deepEqual(codexOnPath("win32", pathOf(unreadable.dir)), { command: null });
  assert.equal(codexOnPath("win32", pathOf(tmpdir())), null);
});

const win32Only = { skip: process.platform === "win32" ? false : "Windows program lookup" };

test("the PATH lookup skips a codex in the server's own directory", win32Only, async () => {
  const opened = await shimDir(NPM_SHIM, "node_modules\\@openai\\codex\\bin\\codex.js");
  await inDirectory(opened.dir, async () => assert.equal(codexOnPath("win32", pathOf("", ".", tmpdir())), null));
});

test("resolveCodex probes the version through an npm shim's script, in a real process", async () => {
  const script = 'console.log("codex-cli 9.9.9 " + JSON.stringify(process.argv.slice(2)))';
  const { dir, cmd, file } = await shimDir(NPM_SHIM, "node_modules\\@openai\\codex\\bin\\codex.js", script);
  try {
    const resolved = await resolveCodex({
      env: pathOf(dir),
      platform: "win32",
      homeDir: path.join(dir, "no-home"),
    });
    assert.equal(resolved.command, process.execPath);
    assert.deepEqual(resolved.commandArgs, [file]);
    assert.equal(resolved.source, "path");
    assert.equal(resolved.shim, cmd);
    assert.equal(resolved.version, "9.9.9");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a CODEX_DELEGATE_COMMAND naming an npm shim runs the shim's script, in a real process", async () => {
  const script = 'console.log("codex-cli 9.9.9 " + JSON.stringify(process.argv.slice(2)))';
  const { dir, cmd, file } = await shimDir(NPM_SHIM, "node_modules\\@openai\\codex\\bin\\codex.js", script);
  try {
    const resolved = await resolveCodex({
      env: { CODEX_DELEGATE_COMMAND: cmd },
      platform: "win32",
      homeDir: path.join(dir, "no-home"),
      lookupOnPath: () => null,
    });
    assert.equal(resolved.command, process.execPath);
    assert.deepEqual(resolved.commandArgs, [file]);
    assert.equal(resolved.source, "override");
    assert.equal(resolved.shim, cmd);
    assert.equal(resolved.version, "9.9.9");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// On Windows the pinned binary is an npm shim, since node cannot spawn a bare script; elsewhere a shell script.
test("a CODEX_DELEGATE_COMMAND that fails --version is an error, not a fallback to the working codex on PATH", async () => {
  const script = 'console.error("unknown flag"); process.exit(1)';
  const shim = await shimDir(NPM_SHIM, "node_modules\\@openai\\codex\\bin\\codex.js", script);
  let pinned = shim.cmd;
  if (process.platform !== "win32") {
    pinned = path.join(shim.dir, "codex");
    await writeFile(pinned, "#!/bin/sh\necho 'unknown flag' >&2\nexit 1\n", { encoding: "utf8", mode: 0o755 });
  }
  try {
    await assert.rejects(
      resolveCodex({
        env: { CODEX_DELEGATE_COMMAND: pinned },
        homeDir: path.join(shim.dir, "no-home"),
        lookupOnPath: () => ({ command: process.execPath }),
      }),
      (err) => {
        assert.equal(err.code, "override_probe_failed");
        assert.ok(err.message.includes(pinned), err.message);
        assert.match(err.details.stderr, /unknown flag/);
        return true;
      }
    );
  } finally {
    await rm(shim.dir, { recursive: true, force: true });
  }
});

test("a --version that never answers ends at the 5 s bound as ETIMEDOUT", { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cdm-hung-"));
  const script = path.join(dir, "codex.js");
  await writeFile(script, "setInterval(() => {}, 1000);", "utf8");
  await assert.rejects(
    resolveCodex({
      env: {},
      homeDir: path.join(dir, "no-home"),
      lookupOnPath: () => ({ command: process.execPath, commandArgs: [script] }),
    }),
    { code: "ETIMEDOUT" }
  );
});

test("a cancel during the standalone probe ends resolution without searching PATH", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "cdm-cancel-"));
  await standaloneRelease(path.join(home, ".codex"), "0.171.0");
  const controller = new AbortController();
  await assert.rejects(
    resolveCodex({
      env: {},
      platform: "linux",
      homeDir: home,
      signal: controller.signal,
      runVersion: () => {
        controller.abort();
        throw new Error("killed by the cancel");
      },
      lookupOnPath: () => assert.fail("PATH was searched after the cancel"),
    }),
    { name: "AbortError" }
  );
});

test("off Windows the PATH lookup takes the first codex that can run", { skip: process.platform === "win32" ? "POSIX file modes" : false }, async () => {
  const [plain, first, second] = await Promise.all(["a", "b", "c"].map((name) => mkdtemp(path.join(tmpdir(), `cdm-which-${name}-`))));
  await writeFile(path.join(plain, "codex"), "");
  for (const dir of [first, second]) await writeFile(path.join(dir, "codex"), "#!/bin/sh\n", { mode: 0o755 });
  assert.deepEqual(codexOnPath(process.platform, pathOf(plain, first, second)), { command: path.join(first, "codex") });
});

test("a standalone release installed after the first call is picked up on the next", async () => {
  // `codex update` adds the new release and leaves the old one on disk. A stored path
  // that still existed kept the server on the old CLI, refusing its new models.
  const home = await mkdtemp(path.join(tmpdir(), "cdm-update-"));
  const install = (version) => standaloneRelease(path.join(home, ".codex"), version);
  const opts = {
    env: {},
    platform: "linux",
    homeDir: home,
    runVersion: (command) => `codex-cli ${parseVersion(command).join(".")}`,
    lookupOnPath: () => null,
  };

  try {
    const oldBin = await install("0.164.0");
    assert.equal((await resolveCodex(opts)).command, oldBin);

    const newBin = await install("0.171.0");
    const resolved = await resolveCodex(opts);
    assert.equal(resolved.command, newBin);
    assert.equal(resolved.version, "0.171.0");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("the standalone release under CODEX_HOME comes before the one under ~/.codex", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "cdm-codex-home-"));
  const codexHome = path.join(home, "elsewhere");
  const command = async () =>
    (await resolveCodex({
      env: { CODEX_HOME: codexHome },
      platform: "linux",
      homeDir: home,
      runVersion: () => "codex-cli 0.179.0",
      lookupOnPath: () => null,
    })).command;

  const atDefault = await standaloneRelease(path.join(home, ".codex"), "0.180.0");
  assert.equal(await command(), atDefault);
  const atCodexHome = await standaloneRelease(codexHome, "0.179.0");
  assert.equal(await command(), atCodexHome);
});
