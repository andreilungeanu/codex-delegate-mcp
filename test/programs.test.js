import { test } from "node:test";
import assert from "node:assert/strict";
import process from "node:process";
import { readdirSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { mkdtemp } from "./fixtures/temp-dir.mjs";
import { programsOnPath, runProgram } from "../src/programs.js";

test("a program that ignores SIGTERM cannot outlive its timeout", { timeout: 30_000 }, async () => {
  const started = Date.now();
  await assert.rejects(
    runProgram(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1 << 30);"], { timeout: 400 }),
    { killed: true, signal: "SIGKILL" }
  );
  assert.ok(Date.now() - started < 15_000, "the program outlived its timeout");
});

test("runProgram passes shell characters through as text", async () => {
  const text = 'a & echo b | "c" $(d) %PATH%';
  const { stdout } = await runProgram(process.execPath, ["-p", "process.argv[1]", text]);
  assert.equal(stdout.trim(), text);
});

test("a directory named like the program is not one", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cdm-programs-"));
  await mkdir(path.join(dir, "codex.exe"));
  assert.deepEqual(programsOnPath("codex.exe", { PATH: dir }), []);
});

// winget, bash and the Store's own programs: files Node's stat and existsSync cannot open.
const aliases = path.join(process.env.LOCALAPPDATA ?? "", "Microsoft", "WindowsApps");
let alias;
try {
  alias = process.platform === "win32" ? readdirSync(aliases).find((name) => /\.exe$/i.test(name)) : undefined;
} catch {}
test("a Microsoft Store alias on PATH is found", { skip: alias ? false : "no Store alias here" }, () => {
  assert.deepEqual(programsOnPath(alias, { PATH: aliases }), [path.join(aliases, alias)]);
});
