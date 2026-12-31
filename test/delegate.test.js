import { test } from "node:test";
import assert from "node:assert/strict";
import { readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { mkdtemp } from "./fixtures/temp-dir.mjs";
import { executeDelegate, envMs } from "../src/delegate.js";
import { createOperationRegistry } from "../src/ops.js";
import { runCodexProcess } from "../src/run-codex.js";
import { z } from "zod";
import { delegateOutputShape } from "./output-shapes.js";
import { resolveCodex } from "../src/resolve-codex.js";
import { codexHome } from "./fixtures/codex-home.mjs";

const TO_MAX = ["low", "medium", "high", "xhigh", "max"];
const TO_ULTRA = [...TO_MAX, "ultra"];

/** What `codex debug models` reports on 0.160.0, reduced to what the preflight reads. */
const CATALOG = [
  ...[
    ["gpt-6-astra", TO_ULTRA],
    ["gpt-6.1-sol", TO_ULTRA],
    ["gpt-6-sol", TO_ULTRA],
    ["gpt-6-luna", TO_MAX],
    ["gpt-5.6-sol", TO_ULTRA],
    ["gpt-5.6-terra", TO_ULTRA],
    ["gpt-5.6-luna", TO_MAX],
    ["gpt-5.5", ["low", "medium", "high", "xhigh"]],
  ].map(([slug, efforts]) => ({
    slug,
    visibility: "list",
    default_reasoning_level: "medium",
    supported_reasoning_levels: efforts.map((effort) => ({ effort })),
  })),
  { slug: "codex-auto-review", visibility: "hide", supported_reasoning_levels: TO_MAX.map((effort) => ({ effort })) },
];

function delegateOptions(threadId) {
  return {
    env: {},
    readCatalog: async () => CATALOG,
    operationRegistry: createOperationRegistry(),
    resolve: () => ({
      command: "/bin/codex",
      version: "0.144.4",
      source: "test",
      warnings: [],
    }),
    runProcess: async () => ({
      status: "completed",
      exitCode: 0,
      threadId,
      timedOut: false,
      cancelled: false,
      result: "done",
      warnings: [],
      filesReportedByEditTools: [],
    }),
  };
}

test("executeDelegate wires resolve + process + edit-tool files", async () => {
  const registry = createOperationRegistry();
  const result = await executeDelegate(
    { spec: "add a comment", mode: "ask", workspace: process.cwd() },
    {
      env: {},
      operationRegistry: registry,
      resolve: () => ({
        command: "/bin/codex",
        version: "0.144.4",
        source: "test",
        warnings: [],
      }),
      runProcess: async ({ onThreadId }) => {
        onThreadId?.("thread-abc");
        return {
          status: "completed",
          exitCode: 0,
          threadId: "thread-abc",
          timedOut: false,
          cancelled: false,
          result: "looks fine",
          warnings: [],
          filesReportedByEditTools: [],
        };
      },
    }
  );

  assert.equal(result.status, "completed");
  assert.equal(result.threadId, "thread-abc");
  assert.equal(result.mode, undefined);
  assert.equal(result.result, "looks fine");
  assert.equal(result.filesReportedByEditTools, undefined);
  assert.equal(result.warnings, undefined);
});

test("a resolved launcher script comes before the Codex args, in the run and the catalog probe", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cdm-launcher-"));
  try {
    const script = path.join(dir, "codex.js");
    await writeFile(
      script,
      [
        "const argv = process.argv.slice(2);",
        "process.stdin.resume();",
        "process.stdin.on('end', () => {",
        "  const out = argv[argv.indexOf('--output-last-message') + 1];",
        "  require('node:fs').writeFileSync(out, JSON.stringify(argv.slice(0, 2)));",
        "  console.log(JSON.stringify({ type: 'turn.completed', usage: {} }));",
        "});",
      ].join("\n"),
      "utf8"
    );
    let catalogProbe;
    // A model other than the default, so the catalog is read to check it.
    const result = await executeDelegate(
      { spec: "hello", mode: "ask", workspace: process.cwd(), model: "gpt-6-sol" },
      {
        env: {},
        operationRegistry: createOperationRegistry(),
        readCatalog: async (opts) => {
          catalogProbe = opts;
          return CATALOG;
        },
        resolve: () => ({ command: process.execPath, commandArgs: [script], version: "0.171.0" }),
        runProcess: (opts) => runCodexProcess({ ...opts, heartbeatMs: 0, drainMs: 60 }),
      }
    );
    assert.equal(result.status, "completed", JSON.stringify(result));
    assert.deepEqual(JSON.parse(result.result), ["exec", "--sandbox"]);
    assert.equal(catalogProbe.command, process.execPath);
    assert.deepEqual(catalogProbe.commandArgs, [script]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a pre-aborted outer signal interrupts before the run", async () => {
  const controller = new AbortController();
  controller.abort(new Error("already done"));
  const result = await executeDelegate(
    { spec: "x", mode: "ask", workspace: process.cwd() },
    {
      env: {},
      signal: controller.signal,
      operationRegistry: createOperationRegistry(),
      resolve: () => ({
        command: "/bin/codex",
        version: "0.144.4",
        source: "test",
        warnings: [],
      }),
      runProcess: async ({ signal }) => {
        assert.equal(signal.aborted, true);
        return {
          status: "interrupted",
          exitCode: 1,
          threadId: null,
          timedOut: false,
          cancelled: true,
          result: "",
          warnings: ["interrupted"],
          filesReportedByEditTools: [],
        };
      },
    }
  );
  assert.equal(result.status, "interrupted");
});

/** A real Codex stand-in that records each `exec` it receives in `exec.started` and completes. */
async function recordingCodex() {
  const dir = await mkdtemp(path.join(tmpdir(), "cdm-gate-"));
  const marker = path.join(dir, "exec.started");
  const script = path.join(dir, "codex.js");
  await writeFile(
    script,
    [
      "const fs = require('node:fs');",
      "const argv = process.argv.slice(2);",
      `fs.writeFileSync(${JSON.stringify(marker)}, argv.join(' '));`,
      "fs.writeFileSync(argv[argv.indexOf('--output-last-message') + 1], 'done');",
      "console.log(JSON.stringify({ type: 'turn.completed', usage: {} }));",
    ].join("\n"),
    "utf8"
  );
  const { existsSync } = await import("node:fs");
  return {
    dir,
    started: () => existsSync(marker),
    resolve: () => ({ command: process.execPath, commandArgs: [script], version: "0.171.0" }),
  };
}

/** A real Codex stand-in that starts the thread `threadId` and runs until it is killed. */
async function hangingCodex(threadId) {
  const dir = await mkdtemp(path.join(tmpdir(), "cdm-hang-"));
  const script = path.join(dir, "codex.js");
  await writeFile(
    script,
    `console.log(JSON.stringify({ type: "thread.started", thread_id: ${JSON.stringify(threadId)} })); setInterval(() => {}, 1000);`,
    "utf8"
  );
  return () => ({ command: process.execPath, commandArgs: [script], version: "0.171.0" });
}

/** @param {Promise<any>} promise @param {string} what */
function within10s(promise, what) {
  let timer;
  const late = new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`${what} never came`)), 10_000)));
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

test("a delegation runs under the id its caller gives, and names its thread as it starts", async () => {
  const registry = createOperationRegistry();
  let started;
  const threadStarted = new Promise((resolve) => (started = resolve));
  const run = executeDelegate(
    { spec: "x", mode: "ask", workspace: process.cwd() },
    {
      ...delegateOptions("unused"),
      operationRegistry: registry,
      resolve: await hangingCodex("thread-live"),
      runProcess: undefined,
      delegationId: "task-1",
      onThreadStarted: (threadId, resumeNote) => started({ threadId, resumeNote }),
    }
  );
  try {
    assert.deepEqual(await within10s(threadStarted, "the thread start"), { threadId: "thread-live", resumeNote: undefined });
    const cancel = await registry.cancel({ id: "task-1" });
    assert.equal(cancel.status, "cancelled");
    const result = await run;
    assert.equal(result.status, "interrupted");
    assert.equal(result.threadId, "thread-live");
  } finally {
    await registry.cancel({});
  }
});

test("a resume that came back on another thread says so as the thread starts", async () => {
  const registry = createOperationRegistry();
  let started;
  const threadStarted = new Promise((resolve) => (started = resolve));
  const run = executeDelegate(
    { spec: "x", mode: "ask", workspace: process.cwd(), resumeThreadId: "thread-old" },
    {
      ...delegateOptions("unused"),
      operationRegistry: registry,
      resolve: await hangingCodex("thread-new"),
      runProcess: undefined,
      onThreadStarted: (threadId, resumeNote) => started({ threadId, resumeNote }),
    }
  );
  let threadId, resumeNote;
  try {
    ({ threadId, resumeNote } = await within10s(threadStarted, "the thread start"));
  } finally {
    await registry.cancel({});
    await run;
  }
  assert.equal(threadId, "thread-new");
  assert.match(resumeNote, /thread-new/);
  assert.match(resumeNote, /thread-old/);
});

test("a cancel during the model check keeps Codex from starting", async () => {
  const codex = await recordingCodex();
  try {
    const registry = createOperationRegistry();
    let catalogAsked;
    const asked = new Promise((resolve) => (catalogAsked = resolve));
    let releaseCatalog;
    const held = new Promise((resolve) => (releaseCatalog = resolve));
    // A model outside the startup catalog, so the catalog is read again before the spawn.
    const run = executeDelegate(
      { spec: "x", mode: "ask", workspace: process.cwd(), model: "gpt-6-sol" },
      {
        env: {},
        operationRegistry: registry,
        resolve: codex.resolve,
        readCatalog: async () => {
          catalogAsked();
          await held;
          return CATALOG;
        },
        runProcess: (opts) => runCodexProcess({ ...opts, heartbeatMs: 0, drainMs: 60 }),
      }
    );
    await asked;
    const cancel = registry.cancel({});
    releaseCatalog();
    const [result, cancelled] = await Promise.all([run, cancel]);
    assert.equal(cancelled.status, "cancelled");
    assert.equal(result.status, "interrupted");
    assert.equal(result.reason, "cancelled");
    assert.equal(codex.started(), false, "Codex started after the cancel");
  } finally {
    await rm(codex.dir, { recursive: true, force: true });
  }
});

test("a cancel during the review preflight runs no Codex probe after it", async () => {
  const registry = createOperationRegistry();
  let preflightAsked;
  const asked = new Promise((resolve) => (preflightAsked = resolve));
  let releasePreflight;
  const held = new Promise((resolve) => (releasePreflight = resolve));
  let resolved = 0;
  const run = executeDelegate(
    { spec: "x", mode: "review", workspace: process.cwd(), reviewTarget: { kind: "uncommitted" } },
    {
      ...delegateOptions("t-review"),
      operationRegistry: registry,
      preflight: async () => {
        preflightAsked();
        await held;
      },
      resolve: () => {
        resolved++;
        return { command: "/bin/codex", version: "0.171.0" };
      },
    }
  );
  await asked;
  const cancel = registry.cancel({});
  releasePreflight();
  const [result] = await Promise.all([run, cancel]);
  assert.equal(result.status, "interrupted");
  assert.equal(result.reason, "cancelled");
  assert.equal(resolved, 0, "Codex was resolved after the cancel");
});

// The --version probe never answers, so only the cancel can end it before its 5 s bound.
test("a cancel while Codex resolves ends the delegation without waiting out the probe", { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cdm-resolve-"));
  const script = path.join(dir, "codex.js");
  await writeFile(script, "setInterval(() => {}, 1000);", "utf8");
  const registry = createOperationRegistry();
  const run = executeDelegate(
    { spec: "x", mode: "ask", workspace: process.cwd() },
    {
      ...delegateOptions("unused"),
      operationRegistry: registry,
      resolve: (opts) =>
        resolveCodex({ ...opts, homeDir: path.join(dir, "no-home"), lookupOnPath: () => ({ command: process.execPath, commandArgs: [script] }) }),
    }
  );
  await new Promise((resolve) => setTimeout(resolve, 200));
  const started = Date.now();
  const [result, cancelled] = await Promise.all([run, registry.cancel({})]);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(result.status, "interrupted");
  assert.equal(result.reason, "cancelled");
  assert.ok(Date.now() - started < 2500, `the cancel took ${Date.now() - started} ms`);
});

test("a delegation that arrives once shutdown began starts no Codex", async () => {
  const codex = await recordingCodex();
  try {
    const registry = createOperationRegistry();
    await registry.cancel({ cause: "shutdown" });
    await assert.rejects(
      executeDelegate(
        { spec: "x", mode: "ask", workspace: process.cwd() },
        {
          env: {},
          operationRegistry: registry,
          resolve: codex.resolve,
          runProcess: (opts) => runCodexProcess({ ...opts, heartbeatMs: 0, drainMs: 60 }),
        }
      ),
      { code: "shutting_down" }
    );
    assert.equal(codex.started(), false, "Codex started after shutdown began");
  } finally {
    await rm(codex.dir, { recursive: true, force: true });
  }
});

test("executeDelegate reports a resume only when the observed thread matches", async () => {
  const result = await executeDelegate(
    { spec: "continue", resumeThreadId: "thread-existing", workspace: process.cwd() },
    delegateOptions("thread-existing")
  );

  assert.equal(result.resumed, true);
  assert.equal(result.threadId, "thread-existing");
  assert.equal(result.warnings, undefined);
});

test("a resume that names no model or level sends neither, so Codex keeps the thread's", async () => {
  const sent = [];
  const options = delegateOptions("thread-existing");
  const runProcess = options.runProcess;
  const run = (args) =>
    executeDelegate(args, { ...options, runProcess: (opts) => (sent.push(opts.args), runProcess(opts)) });

  const kept = await run({ spec: "continue", resumeThreadId: "thread-existing", workspace: process.cwd() });
  assert.equal(kept.status, "completed");
  assert.ok(!sent[0].includes("--model"), sent[0].join(" "));
  assert.ok(!sent[0].some((a) => a.startsWith("model_reasoning_effort=")), sent[0].join(" "));

  await run({ spec: "continue", resumeThreadId: "thread-existing", workspace: process.cwd(), model: "gpt-6-sol", reasoningEffort: "low" });
  assert.equal(sent[1][sent[1].indexOf("--model") + 1], "gpt-6-sol");
  assert.ok(sent[1].includes('model_reasoning_effort="low"'));
});

test("the resolved CLI's version decides between a dedicated flag and -c", async () => {
  for (const [version, expected] of [["0.180.0", "--effort=low"], ["0.179.0", 'model_reasoning_effort="low"']]) {
    let sent;
    const options = delegateOptions("thread-1");
    await executeDelegate(
      { spec: "x", workspace: process.cwd(), reasoningEffort: "low" },
      { ...options, resolve: () => ({ command: "/bin/codex", version }), runProcess: (opts) => ((sent = opts.args), options.runProcess(opts)) }
    );
    assert.ok(sent.includes(expected), `${version}: ${sent.join(" ")}`);
  }
});

test("fast on a resume is reported as not applied, and on a new thread raises nothing", async () => {
  const run = (args) => executeDelegate({ spec: "x", workspace: process.cwd(), fast: true, ...args }, delegateOptions("thread-existing"));
  const resumed = await run({ resumeThreadId: "thread-existing" });
  assert.equal(resumed.status, "completed");
  assert.equal(resumed.warnings.length, 1);
  assert.match(resumed.warnings[0], /^fast was not applied: .*new thread/);
  assert.equal((await run({})).warnings, undefined);
});

test("a resume that names only a model or only a level keeps the thread's other one", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cdm-thread-"));
  const script = path.join(dir, "codex.js");
  // Stands in for `codex app-server`: answers thread/read for the one thread it knows, as Codex 0.180.0 does.
  await writeFile(script, `
    if (process.argv[2] !== "app-server") process.exit(9);
    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method, params } = JSON.parse(line);
      if (method === "initialize") console.log(JSON.stringify({ id, result: {} }));
      if (method !== "thread/read") return;
      const known = params.threadId === "thread-existing";
      console.log(JSON.stringify(known
        ? { id, result: { thread: { id: params.threadId, model: "gpt-6-sol", reasoningEffort: "ultra" } } }
        : { id, error: { code: -32600, message: "thread not loaded" } }));
    });`);
  const run = async (args) => {
    let sent;
    const id = args.resumeThreadId ?? "thread-existing";
    const options = delegateOptions(id);
    const out = await executeDelegate(
      { spec: "continue", workspace: process.cwd(), resumeThreadId: id, ...args },
      {
        ...options,
        resolve: () => ({ command: process.execPath, commandArgs: [script], version: "0.180.0" }),
        runProcess: (opts) => ((sent = opts.args), options.runProcess(opts)),
      }
    );
    assert.equal(out.status, "completed");
    const model = sent.includes("--model") ? sent[sent.indexOf("--model") + 1] : undefined;
    return { model, effort: sent.find((a) => a.startsWith("--effort="))?.slice(9), warnings: out.warnings };
  };

  assert.deepEqual(await run({ reasoningEffort: "low" }), { model: "gpt-6-sol", effort: "low", warnings: undefined });
  assert.deepEqual(await run({ model: "gpt-6-astra" }), { model: "gpt-6-astra", effort: "ultra", warnings: undefined });
  assert.deepEqual(await run({}), { model: undefined, effort: undefined, warnings: undefined });

  // gpt-5.6-luna tops out at max, so the thread's ultra is not carried to it.
  const capped = await run({ model: "gpt-5.6-luna" });
  assert.equal(capped.effort, undefined);
  assert.match(capped.warnings.join(), /^gpt-5\.6-luna does not advertise the thread's reasoning level, ultra,/);

  const noModel = await run({ resumeThreadId: "gone", reasoningEffort: "low" });
  assert.deepEqual([noModel.model, noModel.effort], [undefined, "low"]);
  assert.match(noModel.warnings.join(), /did not report the thread's model/);
  const noLevel = await run({ resumeThreadId: "gone", model: "gpt-6-sol" });
  assert.deepEqual([noLevel.model, noLevel.effort], ["gpt-6-sol", undefined]);
  assert.match(noLevel.warnings.join(), /did not report the thread's reasoning level/);
});

test("on a custom provider no model or level is sent unless named, and a named one skips the catalog check", async () => {
  const sent = [];
  let catalogReads = 0;
  const options = delegateOptions("thread-p");
  const env = { CODEX_HOME: await codexHome('model_provider = "lmstudio"\n') };
  const run = ({ catalog = null, ...args }) =>
    executeDelegate(
      { spec: "x", workspace: process.cwd(), ...args },
      {
        ...options,
        env,
        catalog,
        readCatalog: async () => (catalogReads++, CATALOG),
        runProcess: (opts) => (sent.push(opts.args), options.runProcess(opts)),
      }
    );
  assert.equal((await run({})).status, "completed");
  assert.ok(!sent[0].includes("--model"), sent[0].join(" "));
  assert.ok(!sent[0].some((a) => a.startsWith("model_reasoning_effort=")), sent[0].join(" "));

  assert.equal((await run({ model: "google/gemma-4-e4b", reasoningEffort: "high" })).status, "completed");
  assert.equal(sent[1][sent[1].indexOf("--model") + 1], "google/gemma-4-e4b");
  assert.ok(sent[1].includes('model_reasoning_effort="high"'));

  // A server started on OpenAI holds its catalog, and a provider can serve a model under the same id.
  const sameId = await run({ model: "gpt-5.6-luna", reasoningEffort: "ultra", catalog: CATALOG });
  assert.equal(sameId.warnings, undefined);
  assert.equal(catalogReads, 0);
});

test("CODEX_DELEGATE_FULL_ACCESS=1 or true runs with the sandbox and reviewer off, and anything else keeps them", async () => {
  const flagsFor = async (value) => {
    let sent;
    const options = delegateOptions("thread-a");
    const runProcess = options.runProcess;
    await executeDelegate(
      { spec: "x", workspace: process.cwd() },
      { ...options, env: value === undefined ? {} : { CODEX_DELEGATE_FULL_ACCESS: value }, runProcess: (opts) => ((sent = opts.args), runProcess(opts)) }
    );
    return sent.slice(1, 3).join(" ");
  };
  assert.match(await flagsFor("1"), /^--dangerously-bypass-approvals-and-sandbox /);
  assert.match(await flagsFor(" TRUE "), /^--dangerously-bypass-approvals-and-sandbox /);
  for (const value of [undefined, "", "0", "false", "yes"]) assert.equal(await flagsFor(value), "--sandbox workspace-write", String(value));
});

test("executeDelegate reports resumed:false, and nothing more, when a resume starts a new thread", async () => {
  const result = await executeDelegate(
    { spec: "continue", resumeThreadId: "thread-stale", workspace: process.cwd() },
    delegateOptions("thread-new")
  );

  assert.equal(result.resumed, false);
  assert.equal(result.threadId, "thread-new");
  assert.equal(result.warnings, undefined);
});

test("executeDelegate does not infer a thread when a requested resume has no observed id", async () => {
  const result = await executeDelegate(
    { spec: "continue", resumeThreadId: "thread-stale", workspace: process.cwd() },
    delegateOptions(null)
  );

  assert.equal(result.resumed, false);
  assert.equal(result.threadId, undefined);
  assert.equal(result.warnings, undefined);
});

test("executeDelegate reports a fresh run as not resumed", async () => {
  const result = await executeDelegate(
    { spec: "start", workspace: process.cwd() },
    delegateOptions("thread-new")
  );

  assert.equal(result.resumed, undefined);
  assert.equal(result.threadId, "thread-new");
  assert.equal(result.warnings, undefined);
});

test("executeDelegate plan mode fails with result-unavailable on non-JSON", async () => {
  const registry = createOperationRegistry();
  let capturedSchema = null;
  const result = await executeDelegate(
    { spec: "outline the work", mode: "plan", workspace: process.cwd() },
    {
      env: {},
      operationRegistry: registry,
      resolve: () => ({
        command: "/bin/codex",
        version: "0.144.4",
        source: "test",
        warnings: [],
      }),
      runProcess: async ({ args }) => {
        const idx = args.indexOf("--output-schema");
        assert.ok(idx !== -1, "plan mode must pass --output-schema");
        capturedSchema = args[idx + 1];
        assert.ok(capturedSchema);
        return {
          status: "completed",
          exitCode: 0,
          threadId: "plan-tid",
          timedOut: false,
          cancelled: false,
          result: "not-json{{{",
          warnings: [],
          filesReportedByEditTools: [],
        };
      },
    }
  );

  // Plan mode promised structured output; prose that cannot be parsed is a
  // failed result contract, not a completed run with a warning.
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "result-unavailable");
  assert.equal(result.plan, undefined);
  // The run is paid for, so its text still reaches the caller.
  assert.equal(result.result, "not-json{{{");
  assert.match(result.warnings?.[0] ?? "", /not a valid plan/);
});

// E2BIG: a review brief past the OS limit on Linux or macOS, where the bridge sets no cap of its own.
test("the temp directory is removed when Codex cannot be spawned", async () => {
  const before = (await readdir(tmpdir())).filter((n) => n.startsWith("codex-delegate-")).length;
  await assert.rejects(
    executeDelegate(
      { spec: "x", mode: "review", reviewTarget: { kind: "uncommitted" }, workspace: process.cwd() },
      {
        ...delegateOptions("tid-big"),
        preflight: async () => {},
        runProcess: async () => {
          throw Object.assign(new Error("spawn E2BIG"), { code: "E2BIG" });
        },
      }
    ),
    /E2BIG/
  );
  const after = (await readdir(tmpdir())).filter((n) => n.startsWith("codex-delegate-")).length;
  assert.equal(after, before);
});

test("a cancel landing after a clean finish is not reported as cancelled", async () => {
  const registry = createOperationRegistry();
  const options = delegateOptions("tid-race");
  options.operationRegistry = registry;
  options.runProcess = async () => {
    // Fire, don't await: cancel now waits for this run to settle, so awaiting it
    // from inside the run would deadlock by construction.
    registry.cancel({ threadId: undefined, cause: "user" }).catch(() => {});
    await new Promise((r) => setTimeout(r, 5));
    return {
      status: "completed",
      exitCode: 0,
      threadId: "tid-race",
      timedOut: false,
      cancelled: false,
      result: "done",
      warnings: [],
      filesReportedByEditTools: [],
    };
  };
  const result = await executeDelegate({ spec: "hi", workspace: process.cwd() }, options);
  assert.equal(result.status, "completed");
  assert.equal(result.reason, undefined);
});

test("plan mode returns the plan once, with result holding only the overview", async () => {
  const plan = {
    overview: "Split the parser out of the reducer.",
    steps: [
      { title: "Extract", detail: "Move the JSONL branch chain into parse-event.js." },
      { title: "Wire", detail: "Call it from run-codex.js and keep the reducer stateless." },
    ],
  };
  const raw = JSON.stringify(plan);
  const options = delegateOptions("tid-plan");
  options.runProcess = async () => ({
    status: "completed",
    exitCode: 0,
    threadId: "tid-plan",
    result: raw,
    warnings: [],
    filesReportedByEditTools: [],
  });

  const result = await executeDelegate(
    { spec: "plan it", mode: "plan", workspace: process.cwd() },
    options
  );

  assert.deepEqual(result.plan, plan);
  assert.equal(result.result, plan.overview);
  assert.ok(!result.result.includes("steps"), "result must not repeat the plan JSON");
  // The plan must be carried once, not once in `plan` and again in `result`.
  // Counting an occurrence beats budgeting bytes: the envelope also holds the
  // workspace path and a uuid, so a byte cap passes or fails on cwd length.
  const serialized = JSON.stringify(result);
  for (const step of plan.steps) {
    assert.equal(serialized.split(step.detail).length - 1, 1, `${step.title} detail sent twice`);
  }
});

test("plan output rejects extra properties at both object levels", async () => {
  const step = { title: "Inspect", detail: "Read the parser" };
  for (const plan of [
    { overview: "Plan", steps: [step], extra: true },
    { overview: "Plan", steps: [{ ...step, extra: true }] },
  ]) {
    const result = await executeDelegate(
      { spec: "plan", mode: "plan", workspace: process.cwd() },
      {
        ...delegateOptions("t-plan-extra"),
        runProcess: async () => ({
          status: "completed", exitCode: 0, threadId: "t-plan-extra",
          result: JSON.stringify(plan), warnings: [], filesReportedByEditTools: [],
        }),
      }
    );
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "result-unavailable");
    assert.equal(result.plan, undefined);
    assert.equal(result.result, JSON.stringify(plan));
  }
});

// A custom provider's model can ignore the output schema and fence its JSON.
test("a plan inside one code fence is read, and one that is not a plan is not", async () => {
  const plan = { overview: "Split it.", steps: [{ title: "Extract", detail: "Keep the ```js fence``` in the docs." }] };
  const planOf = async (result) => {
    const options = delegateOptions("tid-fence");
    options.runProcess = async () => ({ status: "completed", exitCode: 0, threadId: "tid-fence", result, warnings: [], filesReportedByEditTools: [] });
    return executeDelegate({ spec: "plan it", mode: "plan", workspace: process.cwd() }, options);
  };
  for (const fence of ["```json\n", "```\r\n", "\n```JSON\n"]) {
    const out = await planOf(fence + JSON.stringify(plan, null, 2) + "\n```\n");
    assert.deepEqual([out.status, out.plan, out.result, out.warnings], ["completed", plan, plan.overview, undefined]);
  }
  assert.equal((await planOf("```json\n[]\n```")).reason, "result-unavailable");
  // Nothing to hand over, and the run itself warns of an empty message.
  const empty = await planOf("");
  assert.deepEqual([empty.reason, empty.result, empty.warnings], ["result-unavailable", "", undefined]);
});

test("cancel resolves only after the delegation has actually settled", async () => {
  const registry = createOperationRegistry();
  const options = delegateOptions("tid-cancel");
  options.operationRegistry = registry;

  let releaseRun;
  const runGate = new Promise((resolve) => {
    releaseRun = resolve;
  });
  const order = [];

  options.runProcess = async ({ signal }) => {
    signal.addEventListener("abort", () => order.push("abort-seen"), { once: true });
    await runGate;
    order.push("run-settled");
    return {
      status: "interrupted",
      reason: "cancelled",
      exitCode: 1,
      threadId: "tid-cancel",
      result: "",
      warnings: [],
      filesReportedByEditTools: [],
    };
  };

  const delegation = executeDelegate({ spec: "long", workspace: process.cwd() }, options);
  await new Promise((r) => setTimeout(r, 10));

  const cancelling = registry.cancel({ cause: "user" }).then((out) => {
    order.push("cancel-returned");
    return out;
  });

  // Cancel must still be pending while the run is in flight.
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(order, ["abort-seen"]);

  releaseRun();
  const [cancelResult] = await Promise.all([cancelling, delegation]);

  assert.equal(cancelResult.status, "cancelled");
  assert.deepEqual(order, ["abort-seen", "run-settled", "cancel-returned"]);
});

test("a malformed or non-positive timeout knob falls back to its default", () => {
  for (const raw of [undefined, null, "   ", "soon", "-1", "0"]) assert.equal(envMs(raw, 5000), 5000);
  assert.equal(envMs("250", 5000), 250);
});

test("a timeout knob above Node's timer limit is clamped to it", () => {
  assert.equal(envMs("2147483647", 5000), 2_147_483_647);
  assert.equal(envMs("3000000000", 5000), 2_147_483_647);
});

test("a run with both timeout knobs above Node's timer limit completes", async () => {
  const codex = await recordingCodex();
  try {
    const result = await executeDelegate(
      { spec: "x", mode: "ask", workspace: process.cwd() },
      {
        env: { CODEX_DELEGATE_HARD_CAP_MS: "3000000000", CODEX_DELEGATE_STARTUP_MS: "3000000000" },
        operationRegistry: createOperationRegistry(),
        readCatalog: async () => CATALOG,
        resolve: codex.resolve,
        runProcess: (opts) => runCodexProcess({ ...opts, heartbeatMs: 0, drainMs: 60 }),
      }
    );
    assert.equal(result.status, "completed", JSON.stringify(result));
  } finally {
    await rm(codex.dir, { recursive: true, force: true });
  }
});

test("the delegation id is announced before the run and returned with it", async () => {
  const progress = [];
  const result = await executeDelegate(
    { spec: "x", mode: "ask", workspace: process.cwd() },
    { ...delegateOptions("thread-1"), onProgress: (m) => progress.push(m) }
  );

  assert.ok(result.delegationId);
  // First, so a caller has a cancel handle for a run that wedges before Codex
  // ever announces a thread id.
  assert.equal(progress[0], `delegation id: ${result.delegationId}`);
});

test("an onProgress throwing on the announce still releases the lease", async () => {
  const registry = createOperationRegistry();
  // The server's sink cannot throw; a library caller's can. The delegate fails
  // either way — what matters is that the record is gone, so a later cancel
  // settles instead of waiting on a run that will never start.
  await assert.rejects(
    () =>
      executeDelegate(
        { spec: "x", mode: "ask", workspace: process.cwd() },
        {
          ...delegateOptions("thread-1"),
          operationRegistry: registry,
          onProgress: () => {
            throw new Error("progress sink broke");
          },
        }
      ),
    /progress sink broke/
  );

  const cancel = await registry.cancel({ cause: "user" });
  assert.equal(cancel.status, "nothing-active");
});

test("a delegation gets a 6h hard cap unless the call or the environment says otherwise", async () => {
  const capFor = async (args, env) => {
    let seen = null;
    await executeDelegate(
      { spec: "x", mode: "ask", workspace: process.cwd(), ...args },
      {
        ...delegateOptions("thread-1"),
        env,
        runProcess: async (opts) => {
          seen = opts.timeoutMs;
          return {
            status: "completed",
            exitCode: 0,
            threadId: "thread-1",
            timedOut: false,
            cancelled: false,
            result: "done",
            warnings: [],
            filesReportedByEditTools: [],
          };
        },
      }
    );
    return seen;
  };

  assert.equal(await capFor({}, {}), 21_600_000);
  assert.equal(await capFor({}, { CODEX_DELEGATE_HARD_CAP_MS: "90000" }), 90_000);
  assert.equal(await capFor({ timeoutMs: 120_000 }, { CODEX_DELEGATE_HARD_CAP_MS: "90000" }), 120_000);
  assert.equal(await capFor({}, { CODEX_DELEGATE_HARD_CAP_MS: "0" }), 21_600_000);
});

test("an unadvertised model is checked before the worker is spawned", async () => {
  let spawned = false;
  let seenOptions = null;
  await assert.rejects(
    () =>
      executeDelegate(
        { spec: "x", workspace: process.cwd(), model: "luma" },
        {
          ...delegateOptions("thread-1"),
          readCatalog: async (opts) => {
            seenOptions = opts;
            return CATALOG;
          },
          runProcess: async () => {
            spawned = true;
            throw new Error("must not spawn");
          },
        }
      ),
    (err) => {
      assert.equal(err.code, "invalid_model");
      assert.match(err.message, /Unknown model "luma"/);
      // The advertised set, so nobody is pointed at an internal model.
      assert.match(err.message, /gpt-5.6-terra/);
      assert.ok(!err.message.includes("codex-auto-review"));
      return true;
    }
  );
  assert.equal(spawned, false, "the point of the check is that no run starts");
  // The reader's own default is 8 s, longer than the API takes to reject the model.
  assert.equal(seenOptions?.timeoutMs, 1000);
});

test("a hidden model the CLI still serves is not refused", async () => {
  const out = await executeDelegate(
    { spec: "x", workspace: process.cwd(), model: "codex-auto-review" },
    delegateOptions("thread-1")
  );

  // visibility decides what a caller is offered, not what the API will serve.
  assert.equal(out.status, "completed");
});

test("a model in the startup catalog is taken on trust, with no catalog read at all", async () => {
  let reads = 0;
  const out = await executeDelegate(
    { spec: "x", workspace: process.cwd(), model: "gpt-6.1-sol" },
    {
      ...delegateOptions("thread-1"),
      catalog: CATALOG,
      readCatalog: async () => {
        reads++;
        return CATALOG;
      },
    }
  );

  assert.equal(out.status, "completed");
  assert.equal(reads, 0, "a slug the description named is not worth a process to confirm");
});

test("the default is taken on trust even when the startup catalog was not read", async () => {
  let reads = 0;
  const out = await executeDelegate(
    { spec: "x", workspace: process.cwd() },
    {
      ...delegateOptions("thread-1"),
      catalog: null,
      readCatalog: async () => {
        reads++;
        return CATALOG;
      },
    }
  );

  assert.equal(out.status, "completed");
  // A CLI whose catalog did not answer at startup would otherwise cost every call a read.
  assert.equal(reads, 0);
});

test("a model the startup catalog lacks is read again, so one released mid-session runs", async () => {
  let reads = 0;
  const out = await executeDelegate(
    { spec: "x", workspace: process.cwd(), model: "gpt-9-shipped-after-startup" },
    {
      ...delegateOptions("thread-1"),
      catalog: CATALOG,
      readCatalog: async () => {
        reads++;
        return [...CATALOG, { slug: "gpt-9-shipped-after-startup", visibility: "list" }];
      },
    }
  );

  assert.equal(out.status, "completed");
  assert.equal(reads, 1);
});

test("a catalog that cannot be read refuses nothing", async () => {
  const out = await executeDelegate(
    { spec: "x", workspace: process.cwd(), model: "gpt-9-shipped-after-this-release" },
    { ...delegateOptions("thread-1"), readCatalog: async () => null }
  );

  // Fail open: a moved debug surface must not become a bridge that refuses every model.
  assert.equal(out.status, "completed");
});

test("a catalog with nothing published names no models at all", async () => {
  const hiddenOnly = [
    { slug: "codex-auto-review", visibility: "hide" },
    { slug: "secret-internal", visibility: "hide" },
  ];

  await assert.rejects(
    () =>
      executeDelegate(
        { spec: "x", workspace: process.cwd(), model: "luma" },
        { ...delegateOptions("thread-1"), readCatalog: async () => hiddenOnly }
      ),
    (err) => {
      // Refused either way; the suggestion is what goes, not the refusal.
      assert.equal(err.code, "invalid_model");
      assert.equal(err.message, 'Unknown model "luma".');
      return true;
    }
  );
});

test("an unlisted level is forwarded, with a warning naming the advertised levels", async () => {
  let args = null;
  const out = await executeDelegate(
    { spec: "x", workspace: process.cwd(), model: "gpt-6-luna", reasoningEffort: "ultra" },
    {
      ...delegateOptions("thread-1"),
      catalog: CATALOG,
      runProcess: async (opts) => {
        args = opts.args;
        return { ...(await delegateOptions("thread-1").runProcess()), warnings: [] };
      },
    }
  );

  assert.equal(out.status, "completed");
  assert.ok(args.includes('model_reasoning_effort="ultra"'), "the level is sent as asked");
  assert.deepEqual(out.warnings, [
    "reasoningEffort ultra is not advertised for gpt-6-luna (low, medium, high, xhigh, max). Forwarded as given; Codex may run the model's default level (medium) instead, or reject it.",
  ]);
});

test("a listed level, or one checked against no catalog, raises no warning", async () => {
  const listed = await executeDelegate(
    { spec: "x", workspace: process.cwd(), model: "gpt-6-sol", reasoningEffort: "ultra" },
    { ...delegateOptions("thread-1"), catalog: CATALOG }
  );
  assert.equal(listed.warnings, undefined);

  // The default model is taken on trust without a read, so there is nothing to check.
  const unread = await executeDelegate(
    { spec: "x", workspace: process.cwd(), reasoningEffort: "persistent" },
    { ...delegateOptions("thread-1"), catalog: null }
  );
  assert.equal(unread.warnings, undefined);

  const noLevels = await executeDelegate(
    { spec: "x", workspace: process.cwd(), model: "gpt-9-no-levels", reasoningEffort: "persistent" },
    { ...delegateOptions("thread-1"), readCatalog: async () => [{ slug: "gpt-9-no-levels", visibility: "list" }] }
  );
  assert.equal(noLevels.warnings, undefined);
});

test("a model read again is checked against the levels that read returned", async () => {
  const out = await executeDelegate(
    { spec: "x", workspace: process.cwd(), model: "gpt-9-shipped-after-startup", reasoningEffort: "xhigh" },
    {
      ...delegateOptions("thread-1"),
      catalog: CATALOG,
      readCatalog: async () => [
        ...CATALOG,
        {
          slug: "gpt-9-shipped-after-startup",
          visibility: "list",
          supported_reasoning_levels: [{ effort: "low" }, { effort: "persistent" }],
        },
      ],
    }
  );

  assert.equal(out.status, "completed");
  assert.match(out.warnings?.[0] ?? "", /not advertised for gpt-9-shipped-after-startup \(low, persistent\)\. .* default level instead/);
});

/** A real Codex stand-in that prints `items` as completed JSONL items in one turn, then completes. */
async function itemsCodex(items) {
  const dir = await mkdtemp(path.join(tmpdir(), "cdm-items-"));
  const script = path.join(dir, "codex.js");
  const events = [
    { type: "turn.started" },
    ...items.map((item) => ({ type: "item.completed", item })),
    { type: "turn.completed", usage: {} },
  ];
  await writeFile(
    script,
    [
      "const argv = process.argv.slice(2);",
      `for (const e of ${JSON.stringify(events)}) console.log(JSON.stringify(e));`,
      "require('node:fs').writeFileSync(argv[argv.indexOf('--output-last-message') + 1], 'done');",
    ].join("\n"),
    "utf8"
  );
  return () => ({ command: process.execPath, commandArgs: [script], version: "0.175.0" });
}

for (const [name, items, execution] of [
  [
    "the run's tool calls reach the result in the documented shape",
    [{ id: "c1", type: "command_execution", command: "bash -lc 'npm test'", exit_code: 1, status: "failed" }],
    { toolCalls: { command_execution: 1 }, commands: [{ command: "npm test", exitCode: 1 }] },
  ],
  [
    "a run without tool calls leaves execution out of the result",
    [{ id: "a1", type: "agent_message", text: "done" }],
    undefined,
  ],
]) {
  test(name, async () => {
    const out = await executeDelegate(
      { spec: "x", mode: "ask", workspace: process.cwd() },
      {
        env: {},
        operationRegistry: createOperationRegistry(),
        readCatalog: async () => CATALOG,
        resolve: await itemsCodex(items),
        runProcess: (opts) => runCodexProcess({ ...opts, heartbeatMs: 0, drainMs: 60 }),
      }
    );
    assert.equal(out.status, "completed", JSON.stringify(out));
    assert.deepEqual(out.execution, execution);
    const parsed = z.object(delegateOutputShape).strict().safeParse(out);
    assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues));
  });
}

test("an edit that failed or was refused is a warning, not a reported file, unless a later one succeeded", async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), "cdm-edits-"));
  const outside = path.join(tmpdir(), "refused.txt");
  // Codex 0.180.0 reports a refusal as failed too, and one file that cannot be written fails its whole patch.
  const edit = (id, status, ...files) => ({ id, type: "file_change", status, changes: files.map((f) => ({ path: path.resolve(workspace, f), kind: "update" })) });
  const out = await executeDelegate(
    { spec: "x", workspace },
    {
      ...delegateOptions("t"),
      resolve: await itemsCodex([
        edit("e1", "failed", "retried.js"),
        edit("e2", "completed", "retried.js", "fine.js"),
        edit("e3", "failed", "written.js", "locked.js"),
        edit("e4", "failed", outside),
      ]),
      runProcess: (opts) => runCodexProcess({ ...opts, heartbeatMs: 0, drainMs: 60 }),
    }
  );
  assert.equal(out.status, "completed", JSON.stringify(out));
  assert.deepEqual(out.filesReportedByEditTools, ["retried.js", "fine.js"]);
  assert.equal(out.warnings?.length, 1, JSON.stringify(out.warnings));
  assert.ok(out.warnings[0].endsWith(`: written.js, locked.js, ${outside}`), out.warnings[0]);
});

test("an edit that started and never finished is a warning, whether or not an earlier one failed", async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), "cdm-unfinished-"));
  const script = path.join(workspace, "codex.js");
  const event = (type, id, status, file) => ({ type, item: { id, type: "file_change", status, changes: [{ path: path.join(workspace, file), kind: "update" }] } });
  const events = [
    { type: "thread.started", thread_id: "t" },
    { type: "turn.started" },
    event("item.started", "e1", "in_progress", "whole.js"),
    event("item.completed", "e1", "completed", "whole.js"),
    event("item.completed", "e2", "failed", "retried.js"),
    event("item.started", "e3", "in_progress", "retried.js"),
    event("item.started", "e4", "in_progress", "new.js"),
  ];
  await writeFile(script, `for (const e of ${JSON.stringify(events)}) console.log(JSON.stringify(e)); process.exitCode = 3;`);
  const out = await executeDelegate(
    { spec: "x", workspace },
    { ...delegateOptions("t"), resolve: () => ({ command: process.execPath, commandArgs: [script], version: "0.180.0" }), runProcess: (opts) => runCodexProcess({ ...opts, heartbeatMs: 0 }) }
  );
  assert.equal(out.reason, "exit-nonzero", JSON.stringify(out));
  assert.deepEqual(out.filesReportedByEditTools, ["whole.js"]);
  assert.ok(out.warnings.some((w) => w.endsWith(": retried.js, new.js")), JSON.stringify(out.warnings));
});

test("a worktree run and its resumes report the checkout Codex made, with the workspace and edited files inside it", async () => {
  const { execFileSync } = await import("node:child_process");
  const { mkdir, realpath } = await import("node:fs/promises");
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "cdm-dwt-")));
  const repo = path.join(base, "repo");
  await mkdir(path.join(repo, "pkg"), { recursive: true });
  await writeFile(path.join(repo, "pkg", "a.js"), "a\n");
  git(repo, "init", "-q");
  git(repo, "add", ".");
  git(repo, "-c", "user.email=p@example.com", "-c", "user.name=p", "commit", "-q", "-m", "seed");
  const checkout = path.join(base, "codex-worktrees", "9f", "repo");
  const sent = [];
  // Stands in for Codex 0.179 under --worktree: a detached checkout, its owner record, an edit inside it.
  const runProcess = async (opts) => {
    sent.push(opts.args);
    git(repo, "worktree", "add", "-q", "--detach", checkout, "HEAD");
    await writeFile(path.resolve(checkout, git(checkout, "rev-parse", "--git-path", "codex-thread.json")), JSON.stringify({ version: 1, ownerThreadId: "tid-wt" }));
    await writeFile(path.join(checkout, "pkg", "a.js"), "b\n");
    return { status: "completed", exitCode: 0, threadId: "tid-wt", result: "done", warnings: [], filesReportedByEditTools: [path.join(checkout, "pkg", "a.js")] };
  };

  const out = await executeDelegate({ spec: "edit", workspace: path.join(repo, "pkg"), worktree: true }, { ...delegateOptions("tid-wt"), runProcess });
  assert.ok(sent[0].includes("--worktree"));
  assert.equal(out.worktree, checkout);
  assert.equal(out.workspace, path.join(checkout, "pkg"));
  assert.deepEqual(out.filesReportedByEditTools, ["a.js"]);
  assert.equal(z.object(delegateOutputShape).strict().safeParse(out).success, true);

  // Stands in for `codex app-server`, which names the directory the thread's last turn ran in.
  const server = path.join(base, "codex.js");
  await writeFile(server, `
    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method } = JSON.parse(line);
      if (method === "initialize") console.log(JSON.stringify({ id, result: {} }));
      if (method === "thread/read") console.log(JSON.stringify({ id, result: { thread: { cwd: process.argv[2] } } }));
    });`);
  const resume = async (threadId, workspace, ranIn) => {
    const options = delegateOptions(threadId);
    const run = options.runProcess;
    options.resolve = () => ({ command: process.execPath, commandArgs: [server, ranIn], version: "0.180.0" });
    options.runProcess = async (opts) => ({ ...(await run(opts)), filesReportedByEditTools: [path.join(checkout, "pkg", "a.js")] });
    const { worktree, workspace: ran, filesReportedByEditTools, warnings } = await executeDelegate({ spec: "more", workspace, resumeThreadId: threadId }, options);
    return { worktree, workspace: ran, filesReportedByEditTools, warnings };
  };
  const inCheckout = { worktree: checkout, workspace: path.join(checkout, "pkg"), filesReportedByEditTools: ["a.js"], warnings: undefined };
  for (const named of [repo, path.join(repo, "pkg"), checkout]) {
    assert.deepEqual(await resume("tid-wt", named, path.join(checkout, "pkg")), inCheckout);
  }
  const plain = await resume("tid-other", repo, path.join(repo, "pkg"));
  assert.deepEqual([plain.worktree, plain.workspace, plain.warnings], [undefined, path.join(repo, "pkg"), undefined]);

  await assert.rejects(
    executeDelegate({ spec: "edit", workspace: await mkdtemp(path.join(tmpdir(), "cdm-nogit-")), worktree: true }, delegateOptions("tid-x")),
    { code: "invalid_workspace" }
  );
});
