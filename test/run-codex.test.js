import { test } from "node:test";
import assert from "node:assert/strict";
import process from "node:process";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { writeFile } from "node:fs/promises";
import { mkdtemp } from "./fixtures/temp-dir.mjs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { promisify } from "node:util";
import {
  agentCommand,
  describeNonSuccessfulItem,
  OLDER_FAILED_COMMANDS,
  RECENT_COMMANDS,
  readUsage,
  meaningfulStderr,
  readAgentError,
  runCodexProcess,
} from "../src/run-codex.js";

function fakeChild({ lines = [], exitCode = 0, writeResult } = {}) {
  const child = new EventEmitter();
  child.pid = 4242;
  child.stdout = Readable.from(lines.map((l) => `${typeof l === "string" ? l : JSON.stringify(l)}\n`));
  child.stderr = Readable.from([]);
  child.exitCode = null;
  child.signalCode = null;
  queueMicrotask(async () => {
    if (writeResult) await writeResult();
    child.exitCode = exitCode;
    child.emit("close", exitCode);
  });
  return child;
}

/** An in-process Codex stand-in: prints `lines`, writes `finalMessage` when given, exits `exitCode`. */
async function runLines(lines, { finalMessage, exitCode = 0, ...options } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "cdm-run-"));
  const resultFile = path.join(dir, "last.txt");
  const writeResult = finalMessage === undefined ? undefined : () => writeFile(resultFile, finalMessage, "utf8");
  return runCodexProcess({
    command: "codex",
    args: ["exec", "--json"],
    cwd: dir,
    resultFile,
    spawnImpl: () => fakeChild({ lines, exitCode, writeResult }),
    heartbeatMs: 0,
    timeoutMs: 5000,
    ...options,
  });
}

test("runCodexProcess parses thread id and requires final file", async () => {
  const progress = [];
  const result = await runLines(
    [
      { type: "thread.started", thread_id: "tid-1" },
      { type: "turn.started" },
      { type: "turn.completed", usage: {} },
    ],
    { finalMessage: "hello from codex", onProgress: (m) => progress.push(m) }
  );

  assert.equal(result.status, "completed");
  assert.equal(result.threadId, "tid-1");
  assert.equal(result.result, "hello from codex");
  assert.ok(progress.includes("thread started: tid-1"));
});

test("runCodexProcess announces each item once, on the event that starts it", async () => {
  const command = {
    id: "i1",
    type: "command_execution",
    command: "npm test",
    status: "in_progress",
  };
  const edit = {
    id: "i2",
    type: "file_change",
    changes: [{ path: path.resolve("a.js"), kind: "add" }],
    status: "in_progress",
  };

  const progress = [];
  const result = await runLines(
    [
      { type: "turn.started" },
      { type: "item.started", item: command },
      { type: "item.completed", item: { ...command, status: "completed" } },
      { type: "item.started", item: edit },
      { type: "item.completed", item: { ...edit, status: "completed" } },
      { type: "turn.completed", usage: {} },
    ],
    { finalMessage: "ok", onProgress: (m) => progress.push(m) }
  );

  assert.equal(result.status, "completed");
  assert.equal(progress.filter((m) => m === "running: npm test").length, 1);
  assert.equal(progress.filter((m) => m === "editing 1 file(s)").length, 1);
  // The completed event still has to do its bookkeeping.
  assert.deepEqual(result.filesReportedByEditTools, [path.resolve("a.js")]);
});

test("a running command reaches progress on one line, uncut and without the shell in front", async () => {
  const payload = `npm run build -- --flag ${"y".repeat(300)}`;
  const command = {
    id: "i1",
    type: "command_execution",
    command: `"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command "\n  ${payload}\n"`,
    status: "in_progress",
  };

  const progress = [];
  const result = await runLines(
    [{ type: "turn.started" }, { type: "item.started", item: command }, { type: "turn.completed", usage: {} }],
    { finalMessage: "ok", onProgress: (m) => progress.push(m) }
  );

  assert.equal(result.status, "completed");
  assert.deepEqual(progress.filter((m) => m.startsWith("running")), [`running: ${payload}`]);
});

test("runCodexProcess trips the startup deadline when Codex never speaks", async () => {
  const { spawn } = await import("node:child_process");
  const dir = await mkdtemp(path.join(tmpdir(), "cdm-startup-"));
  let child;

  const result = await runCodexProcess({
    command: process.execPath,
    args: ["-e", "setInterval(() => {}, 1000)"],
    cwd: dir,
    resultFile: path.join(dir, "last.txt"),
    spawnImpl: (...args) => (child = spawn(...args)),
    startupMs: 300,
    heartbeatMs: 0,
    timeoutMs: 10_000,
  });

  assert.equal(result.reason, "startup-timeout");
  assert.equal(result.status, "interrupted");
  assert.ok(result.warnings.some((w) => /no output within 300ms/.test(w)));
  assert.throws(() => process.kill(child.pid, 0), { code: "ESRCH" }, "the silent child outlived the stop");
});

// The grandchild holds Codex's stdout open past its exit, so the run settles a drain later.
test("onExit fires when Codex exits, not when the run settles after the drain", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cdm-on-exit-"));
  const resultFile = path.join(dir, "last.txt");
  const script = path.join(dir, "codex.js");
  await writeFile(
    script,
    [
      "const { spawn } = require('node:child_process');",
      "spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1500)'], { stdio: ['ignore', 1, 'ignore'], detached: true }).unref();",
      `require('node:fs').writeFileSync(${JSON.stringify(resultFile)}, 'done');`,
      "console.log(JSON.stringify({ type: 'turn.completed', usage: {} }));",
    ].join("\n")
  );
  let exitedAt;
  let calls = 0;
  const result = await runCodexProcess({
    command: process.execPath,
    args: [script],
    resultFile,
    heartbeatMs: 0,
    onExit: () => {
      calls++;
      exitedAt = Date.now();
    },
  });
  const settledAt = Date.now();
  assert.equal(result.status, "completed");
  assert.equal(calls, 1);
  assert.ok(settledAt - exitedAt >= 500, `onExit came ${settledAt - exitedAt}ms before the run settled`);
});

test("a stop that cannot confirm the exit settles without inventing an exit code", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cdm-killcode-"));
  const resultFile = path.join(dir, "last.txt");
  const edited = path.join(dir, "important.ts");
  let childRef = null;

  const result = await runCodexProcess({
    command: "codex",
    args: ["exec"],
    cwd: dir,
    resultFile,
    spawnImpl: () => {
      childRef = new EventEmitter();
      childRef.pid = 31_337;
      childRef.stdout = new Readable({ read() {} });
      childRef.stderr = new Readable({ read() {} });
      childRef.exitCode = null;
      childRef.signalCode = null;
      childRef.stdout.push(
        JSON.stringify({ type: "thread.started", thread_id: "thr_immortal" }) + "\n"
      );
      childRef.stdout.push(JSON.stringify({ type: "turn.started" }) + "\n");
      childRef.stdout.push(
        JSON.stringify({
          type: "item.completed",
          item: { type: "file_change", changes: [{ path: edited, kind: "update" }] },
        }) + "\n"
      );
      return childRef;
    },
    // The kill reaches the pipes but the process never reports close.
    stopImpl: async () => {
      childRef.stdout.push(null);
      childRef.stderr.push(null);
      return false;
    },
    startupMs: 0,
    heartbeatMs: 0,
    timeoutMs: 40,
  });

  assert.equal(result.status, "interrupted");
  assert.equal(result.reason, "hard-cap");
  // The tree never reported a code. An exit code the process never produced is
  // omitted, not synthesized — the delegate layer drops non-integers, and the
  // reason already says what happened.
  assert.equal(result.exitCode, null);
  // The diagnostics that ride along are the reason this matters.
  assert.equal(result.threadId, "thr_immortal");
  assert.deepEqual(result.filesReportedByEditTools, [edited]);
  // A higher cap is the user's call, as the delegate description says of every tuning field.
  assert.ok(result.warnings.some((w) => /Hard-cap timeout.*Ask the user before retrying with a higher timeoutMs/.test(w)));
  assert.ok(result.warnings.some((w) => /may still be running/.test(w)));
});

test("a run without timeoutMs is capped at 6h", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "cdm-defaultcap-"));
  let child = null;
  let killed = false;
  // Real runCodexProcess and its real default; only the clock is fake, so the cap
  // is read from when the kill happens rather than from the constant's value.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const run = runCodexProcess({
    command: "codex",
    args: ["exec"],
    cwd: dir,
    resultFile: path.join(dir, "last.txt"),
    spawnImpl: () => {
      child = new EventEmitter();
      child.pid = 4242;
      child.stdout = new Readable({ read() {} });
      child.stderr = new Readable({ read() {} });
      child.exitCode = null;
      child.signalCode = null;
      return child;
    },
    stopImpl: async () => {
      killed = true;
      child.stdout.push(null);
      child.stderr.push(null);
      child.emit("close", null);
      return true;
    },
    startupMs: 0,
    heartbeatMs: 0,
  });
  const turn = () => new Promise((resolve) => setImmediate(resolve));
  // The caps are armed in the same tick as the spawn, which follows a real unlink.
  while (child === null) await turn();

  t.mock.timers.tick(21_600_000 - 1);
  await turn();
  assert.equal(killed, false, "the run was killed before 6h");

  t.mock.timers.tick(1);
  const result = await run;
  assert.equal(killed, true);
  assert.equal(result.status, "interrupted");
  assert.equal(result.reason, "hard-cap");
  assert.ok(result.warnings.some((w) => /Hard-cap timeout after 21600000ms/.test(w)));
});

test("a background process holding stdout does not hold the delegation", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cdm-orphan-"));
  const resultFile = path.join(dir, "last.txt");
  let childRef = null;

  const startedAt = Date.now();
  const result = await runCodexProcess({
    command: "codex",
    args: ["exec"],
    cwd: dir,
    resultFile,
    spawnImpl: () => {
      childRef = new EventEmitter();
      childRef.pid = 8080;
      // Codex started a dev server that inherited stdout: the process exits, the
      // pipes stay open for the server's lifetime, so 'close' never arrives.
      childRef.stdout = new Readable({ read() {} });
      childRef.stderr = new Readable({ read() {} });
      childRef.exitCode = null;
      childRef.signalCode = null;
      childRef.stdout.push(JSON.stringify({ type: "thread.started", thread_id: "t-orphan" }) + "\n");
      childRef.stdout.push(JSON.stringify({ type: "turn.started" }) + "\n");
      childRef.stdout.push(JSON.stringify({ type: "turn.completed", usage: {} }) + "\n");
      writeFile(resultFile, "started the dev server", "utf8").then(() => {
        childRef.exitCode = 0;
        childRef.emit("exit", 0, null);
      });
      return childRef;
    },
    heartbeatMs: 0,
    timeoutMs: 30_000,
    drainMs: 100,
  });
  const elapsed = Date.now() - startedAt;

  assert.equal(result.status, "completed");
  assert.equal(result.exitCode, 0);
  assert.equal(result.threadId, "t-orphan");
  assert.equal(result.result, "started the dev server");
  // The pipes are still open right now; the run must not be waiting on them.
  assert.equal(childRef.stdout.readableEnded, false);
  assert.ok(elapsed < 5000, `run took ${elapsed}ms; it should not track the orphan`);
  assert.ok(
    result.warnings.some((w) => /still holds its output open/.test(w)),
    `expected an orphan warning, got ${JSON.stringify(result.warnings)}`
  );
});

test("a completed turn keeps its intermediate tool failures out of warnings", async () => {
  const result = await runLines(
    [
      { type: "thread.started", thread_id: "tid-d" },
      { type: "turn.started" },
      {
        type: "item.completed",
        item: { type: "command_execution", command: "npm test", exit_code: -1, status: "failed" },
      },
      { type: "turn.completed", usage: {} },
    ],
    { finalMessage: "I ran the tests and they pass." }
  );

  assert.equal(result.status, "completed");
  // A command the agent worked around is not the run's outcome. Reporting each one
  // fired on most healthy runs, so it taught the caller to skim the array that also
  // carries capacity errors and truncated results.
  assert.ok(
    !result.warnings.some((w) => /reported failed, declined or interrupted/.test(w)),
    `a completed turn must not warn about its intermediate calls, got ${JSON.stringify(result.warnings)}`
  );
});

test("a decline the agent recovered from stays out of a completed turn", async () => {
  const result = await runLines(
    [
      { type: "thread.started", thread_id: "tid-dec" },
      { type: "turn.started" },
      {
        type: "item.completed",
        item: { type: "command_execution", command: "mkdir out", status: "declined" },
      },
      { type: "turn.completed", usage: {} },
    ],
    { finalMessage: "Created the directory." }
  );

  assert.equal(result.status, "completed");
  // The agent reports the calls it cannot route around; a decline it recovered from
  // is its own business, and the caller establishes success from the workspace.
  assert.ok(
    !result.warnings.some((w) => /declined/.test(w) && /mkdir out/.test(w)),
    `a completed turn must not warn about a decline it handled, got ${JSON.stringify(result.warnings)}`
  );
});

test("a run that broke still reports the calls that failed on the way down", async () => {
  const result = await runLines([
    { type: "thread.started", thread_id: "tid-broke" },
    { type: "turn.started" },
    {
      type: "item.completed",
      item: { type: "command_execution", command: "npm test", exit_code: -1, status: "failed" },
    },
    { type: "turn.failed", error: { message: "capacity" } },
  ]);

  assert.notEqual(result.status, "completed");
  assert.ok(
    result.warnings.some(
      (w) => /reported failed, declined or interrupted/.test(w) && /npm test/.test(w)
    ),
    `a broken run must name the calls that failed, got ${JSON.stringify(result.warnings)}`
  );
});

test("a run that broke reports a subagent call Codex interrupted, by its tool", async () => {
  const result = await runLines([
    { type: "thread.started", thread_id: "tid-interrupted" },
    { type: "turn.started" },
    { type: "item.completed", item: { id: "s1", type: "collab_tool_call", tool: "wait", status: "interrupted" } },
    { type: "turn.failed", error: { message: "capacity" } },
  ]);
  assert.equal(result.status, "failed");
  assert.ok(
    result.warnings.some((w) => w.includes('collab_tool_call "wait" interrupted') && /interrupted: /.test(w)),
    JSON.stringify(result.warnings)
  );
});

test("a red suite on a completed turn is not raised as a warning", async () => {
  const result = await runLines(
    [
      { type: "thread.started", thread_id: "tid-red" },
      { type: "turn.started" },
      {
        type: "item.completed",
        item: { type: "command_execution", command: "npx vitest run", status: "completed" },
      },
      {
        type: "item.completed",
        item: {
          type: "command_execution",
          command: "npx tsc --noEmit",
          exit_code: 2,
          status: "failed",
        },
      },
      { type: "turn.completed", usage: {} },
    ],
    { finalMessage: "5 of 6 tests fail; here is why." }
  );

  assert.equal(result.status, "completed");
  // A red type-check is the normal outcome of work in progress, not the run's verdict.
  assert.ok(
    !result.warnings.some((w) => /exit 2/.test(w) && /npx tsc --noEmit/.test(w)),
    `a red type-check must not warn on a completed turn, got ${JSON.stringify(result.warnings)}`
  );
});

test("an unsuccessful run never promotes streamed narration to result", async () => {
  const result = await runLines(
    [
      { type: "thread.started", thread_id: "tid-s" },
      { type: "turn.started" },
      {
        type: "item.completed",
        item: { type: "agent_message", text: "Halfway through the refactor." },
      },
    ],
    { exitCode: 1 }
  );

  // Narration is a mid-turn breadcrumb, never an answer. Resume reads the real
  // session history; a half-truth in `result` is progress mistaken for outcome.
  assert.equal(result.status, "failed");
  assert.equal(result.result, "");
  assert.equal("resultSource" in result, false);
  assert.equal(result.threadId, "tid-s");
});

test("an authoritative final file wins over streamed narration", async () => {
  const result = await runLines(
    [
      { type: "turn.started" },
      {
        type: "item.completed",
        item: { type: "agent_message", text: "thinking out loud" },
      },
      { type: "turn.completed", usage: {} },
    ],
    { finalMessage: "FINAL ANSWER" }
  );

  assert.equal(result.result, "FINAL ANSWER");
  assert.equal("resultSource" in result, false);
});

test("a completed process with a missing final file fails with result-unavailable", async () => {
  const result = await runLines([
    { type: "thread.started", thread_id: "tid-missing" },
    { type: "turn.started" },
    {
      type: "item.completed",
      item: { type: "agent_message", text: "the only available answer" },
    },
    { type: "turn.completed", usage: {} },
  ]);

  // Exit 0 with no file is the CLI failing its output contract.
  // Completed must mean the authoritative file was read.
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "result-unavailable");
  assert.equal(result.result, "");
  assert.equal("resultSource" in result, false);
  assert.equal(result.threadId, "tid-missing");
});

test("a present but blank final file is a completed result, with a warning", async () => {
  for (const finalMessage of ["", " \n"]) {
    const result = await runLines(
      [{ type: "thread.started", thread_id: "tid-empty" }, { type: "turn.completed", usage: {} }],
      { finalMessage }
    );

    // The file is authoritative, and an agent run can finish its edits without a closing message.
    assert.equal(result.status, "completed");
    assert.equal(result.reason, undefined);
    assert.equal(result.result, finalMessage);
    assert.deepEqual(result.warnings, ["Codex ended the turn without a final message; result is empty."]);
  }
});

test("readUsage keeps only the counts Codex actually reported", () => {
  assert.deepEqual(
    readUsage({ input_tokens: 10, cached_input_tokens: 2, output_tokens: 3 }),
    { scope: "thread", inputTokens: 10, cachedInputTokens: 2, outputTokens: 3 }
  );
  assert.equal(readUsage({}), null);
  assert.equal(readUsage(null), null);
  assert.equal(readUsage({ input_tokens: "many" }), null);
  // Every `codex exec review` turn reports these zeros.
  assert.equal(
    readUsage({
      input_tokens: 0,
      cached_input_tokens: 0,
      cache_write_input_tokens: 0,
      output_tokens: 0,
      reasoning_output_tokens: 0,
    }),
    null
  );
  assert.deepEqual(readUsage({ input_tokens: 0, output_tokens: 5 }), {
    scope: "thread",
    inputTokens: 0,
    outputTokens: 5,
  });
});

test("resumed CLI totals retain their thread scope in the process result", async () => {
  // Captured from an initial turn and its resume: the second turn itself used
  // 12602 input / 52 output, but Codex emitted the thread's cumulative totals.
  for (const [input, output] of [[44007, 944], [56609, 996]]) {
    const result = await runLines(
      [
        { type: "thread.started", thread_id: "same-thread" },
        { type: "turn.completed", usage: { input_tokens: input, output_tokens: output } },
      ],
      { finalMessage: "done" }
    );
    assert.equal(result.status, "completed");
    assert.deepEqual(result.usage, { scope: "thread", inputTokens: input, outputTokens: output });
  }
});

test("a run that continues a goal sums its turns into the thread total", async () => {
  // Codex 0.178.0+: the first turn reports the thread total so far, each goal turn after it only its own.
  const out = await runEvents([
    { type: "thread.started", thread_id: "goal-thread" },
    { type: "turn.started" },
    { type: "turn.completed", usage: { input_tokens: 56609, cached_input_tokens: 40000, output_tokens: 996 } },
    { type: "turn.started" },
    { type: "turn.completed", usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 } },
    { type: "turn.started" },
    { type: "turn.completed", usage: { input_tokens: 12602, cached_input_tokens: 11000, output_tokens: 52 } },
  ]);
  assert.equal(out.status, "completed");
  assert.deepEqual(out.usage, { scope: "thread", inputTokens: 69211, cachedInputTokens: 51000, outputTokens: 1048 });
});

test("describeNonSuccessfulItem names the tool, its status and its exit code", () => {
  assert.equal(
    describeNonSuccessfulItem({
      type: "command_execution",
      command: "ls",
      status: "failed",
      exit_code: -1,
    }),
    'command_execution "ls" failed exit -1'
  );
  assert.equal(
    describeNonSuccessfulItem({
      type: "command_execution",
      command: "mkdir out",
      status: "declined",
    }),
    'command_execution "mkdir out" declined'
  );
  assert.equal(describeNonSuccessfulItem({ type: "file_change" }), "file_change");
});

test("describeNonSuccessfulItem names the server, tool and error of an MCP call", () => {
  // No command to quote: the server and tool are what the caller can act on, and
  // the error is the one line that says why.
  assert.equal(
    describeNonSuccessfulItem({
      type: "mcp_tool_call",
      server: "exa",
      tool: "web_search_exa",
      status: "failed",
      error: { message: "timed out\n  after 60s" },
    }),
    'mcp_tool_call "exa/web_search_exa" failed: timed out after 60s'
  );
});

test("an MCP call is announced once, by server and tool", async () => {
  const call = {
    id: "m1",
    type: "mcp_tool_call",
    server: "exa",
    tool: "web_search_exa",
    arguments: {},
    status: "in_progress",
  };

  const progress = [];
  const result = await runLines(
    [
      { type: "turn.started" },
      { type: "item.started", item: call },
      { type: "item.completed", item: { ...call, status: "completed" } },
      { type: "turn.completed", usage: {} },
    ],
    { finalMessage: "ok", onProgress: (m) => progress.push(m) }
  );

  assert.equal(result.status, "completed");
  assert.equal(progress.filter((m) => m === "mcp: exa/web_search_exa").length, 1);
});

// Printed by Codex 0.180.0 for a delegate call this server answered with a task, arguments and result cut.
const MCP_TASK_LINES = [
  '{"type":"item.started","item":{"id":"item_2","type":"mcp_tool_call","server":"probe","tool":"delegate","arguments":{"mode":"ask","spec":"hello"},"result":null,"error":null,"status":"in_progress"}}',
  '{"type":"item.updated","item":{"id":"item_2","type":"mcp_tool_call","server":"probe","tool":"delegate","arguments":{"mode":"ask","spec":"hello"},"progress":"thread started: inner-thread","result":null,"error":null,"status":"in_progress"}}',
  '{"type":"item.updated","item":{"id":"item_2","type":"mcp_tool_call","server":"probe","tool":"delegate","arguments":{"mode":"ask","spec":"hello"},"progress":"running: step 1","result":null,"error":null,"status":"in_progress"}}',
  '{"type":"item.updated","item":{"id":"item_2","type":"mcp_tool_call","server":"probe","tool":"delegate","arguments":{"mode":"ask","spec":"hello"},"progress":"running: step 2","result":null,"error":null,"status":"in_progress"}}',
  '{"type":"item.completed","item":{"id":"item_2","type":"mcp_tool_call","server":"probe","tool":"delegate","arguments":{"mode":"ask","spec":"hello"},"result":null,"error":null,"status":"completed"}}',
];

test("an MCP call that runs as a task reports what its server says of it, and counts as one call", async () => {
  const progress = [];
  const long = MCP_TASK_LINES[1].replace("thread started: inner-thread", "y".repeat(500));
  const blank = MCP_TASK_LINES[1].replace("thread started: inner-thread", " ");
  const out = await runLines([...MCP_TASK_LINES.slice(0, 4), long, blank, MCP_TASK_LINES[4]], {
    finalMessage: "ok",
    onProgress: (m) => progress.push(m),
  });
  assert.deepEqual(progress.filter((m) => m.startsWith("mcp")), [
    "mcp: probe/delegate",
    "mcp: probe/delegate: thread started: inner-thread",
    "mcp: probe/delegate: running: step 1",
    "mcp: probe/delegate: running: step 2",
    `mcp: probe/delegate: ${"y".repeat(400)}…`,
  ]);
  assert.deepEqual(out.execution.toolCalls, { mcp_tool_call: 1 });
});

// Printed by Codex 0.179.0, a web call cut to its first result.
const TODO_LINES = [
  '{"type":"item.started","item":{"id":"item_2","type":"todo_list","items":[{"text":"Create a.txt containing the word alpha.","completed":false},{"text":"Create b.txt containing the word beta.","completed":false},{"text":"Run git status --short.","completed":false},{"text":"Reply with one line naming the two files.","completed":false}]}}',
  '{"type":"item.updated","item":{"id":"item_2","type":"todo_list","items":[{"text":"Create a.txt containing the word alpha.","completed":true},{"text":"Create b.txt containing the word beta.","completed":false},{"text":"Run git status --short.","completed":false},{"text":"Reply with one line naming the two files.","completed":false}]}}',
  '{"type":"item.updated","item":{"id":"item_2","type":"todo_list","items":[{"text":"Create a.txt containing the word alpha.","completed":true},{"text":"Create b.txt containing the word beta.","completed":true},{"text":"Run git status --short.","completed":false},{"text":"Reply with one line naming the two files.","completed":false}]}}',
  '{"type":"item.updated","item":{"id":"item_2","type":"todo_list","items":[{"text":"Create a.txt containing the word alpha.","completed":true},{"text":"Create b.txt containing the word beta.","completed":true},{"text":"Run git status --short.","completed":true},{"text":"Reply with one line naming the two files.","completed":false}]}}',
  '{"type":"item.updated","item":{"id":"item_2","type":"todo_list","items":[{"text":"Create a.txt containing the word alpha.","completed":true},{"text":"Create b.txt containing the word beta.","completed":true},{"text":"Run git status --short.","completed":true},{"text":"Reply with one line naming the two files.","completed":true}]}}',
  '{"type":"item.completed","item":{"id":"item_2","type":"todo_list","items":[{"text":"Create a.txt containing the word alpha.","completed":true},{"text":"Create b.txt containing the word beta.","completed":true},{"text":"Run git status --short.","completed":true},{"text":"Reply with one line naming the two files.","completed":true}]}}',
];
const WEB_LINES = [
  '{"type":"item.started","item":{"id":"item_1","type":"web_search","call_id":"exec-1f3e94dc-0952-4d7a-867e-fcce452ff802","query":"","action":{"type":"other"}}}',
  '{"type":"item.completed","item":{"id":"item_1","type":"web_search","call_id":"exec-1f3e94dc-0952-4d7a-867e-fcce452ff802","query":"Rust 1.100.0 announcement","action":{"type":"search","query":"Rust 1.100.0 announcement"},"results":[{"type":"text_result","domain":"blog.rust-lang.org","ref_id":"turn0search0","title":"Announcing Rust 1.100.0 | Rust Blog","url":"https://blog.rust-lang.org/releases/latest/"}]}}',
  '{"type":"item.started","item":{"id":"item_3","type":"web_search","call_id":"exec-3acb2c05-f804-4fb4-b8e2-dbb90b2bb022","query":"","action":{"type":"other"}}}',
  '{"type":"item.completed","item":{"id":"item_3","type":"web_search","call_id":"exec-3acb2c05-f804-4fb4-b8e2-dbb90b2bb022","query":"","action":{"type":"other"},"results":[{"type":"text_result","domain":"blog.rust-lang.org","ref_id":"turn1view0","title":"Announcing Rust 1.100.0 | Rust Blog","url":"https://blog.rust-lang.org/2026/11/12/Rust-1.100.0/"}]}}',
  '{"type":"item.started","item":{"id":"item_5","type":"web_search","call_id":"exec-f9ab610b-5d95-483d-a706-dc465e26b7f5","query":"","action":{"type":"other"}}}',
  `{"type":"item.completed","item":{"id":"item_5","type":"web_search","call_id":"exec-f9ab610b-5d95-483d-a706-dc465e26b7f5","query":"'stabilized'","action":{"type":"find_in_page","pattern":"stabilized"},"results":[{"type":"text_result","domain":"blog.rust-lang.org","ref_id":"turn2view0","title":"Announcing Rust 1.100.0 | Rust Blog","url":"https://blog.rust-lang.org/2026/11/12/Rust-1.100.0/"}]}}`,
  '{"type":"item.started","item":{"id":"item_1","type":"web_search","call_id":"exec-58d535d9-3ab2-418c-a58d-8a60ec994c26","query":"","action":{"type":"other"}}}',
  '{"type":"item.completed","item":{"id":"item_1","type":"web_search","call_id":"exec-58d535d9-3ab2-418c-a58d-8a60ec994c26","query":"https://blog.rust-lang.org/releases/","action":{"type":"open_page","url":"https://blog.rust-lang.org/releases/"},"results":[{"type":"text_result","domain":"blog.rust-lang.org","ref_id":"turn0view0","title":"The Rust Release Announcements","url":"https://blog.rust-lang.org/releases/"}]}}',
];
const SUBAGENT_LINES = [
  '{"type":"item.started","item":{"id":"item_0","type":"collab_tool_call","tool":"spawn_agent","sender_thread_id":"01a29377-3517-7eb2-b925-0bb12e5a4049","receiver_thread_ids":["01a29377-4a3e-7c53-b162-3fd5701d42b3"],"prompt":null,"agents_states":{},"status":"in_progress"}}',
  '{"type":"item.completed","item":{"id":"item_0","type":"collab_tool_call","tool":"spawn_agent","sender_thread_id":"01a29377-3517-7eb2-b925-0bb12e5a4049","receiver_thread_ids":["01a29377-4a3e-7c53-b162-3fd5701d42b3"],"prompt":null,"agents_states":{},"status":"completed"}}',
  '{"type":"item.started","item":{"id":"item_1","type":"collab_tool_call","tool":"spawn_agent","sender_thread_id":"01a29377-3517-7eb2-b925-0bb12e5a4049","receiver_thread_ids":["01a29377-5136-7712-8da6-e2b8db8abf47"],"prompt":null,"agents_states":{},"status":"in_progress"}}',
  '{"type":"item.completed","item":{"id":"item_1","type":"collab_tool_call","tool":"spawn_agent","sender_thread_id":"01a29377-3517-7eb2-b925-0bb12e5a4049","receiver_thread_ids":["01a29377-5136-7712-8da6-e2b8db8abf47"],"prompt":null,"agents_states":{},"status":"completed"}}',
  '{"type":"item.started","item":{"id":"item_2","type":"sub_agent_activity","kind":"interacted"}}',
  '{"type":"item.completed","item":{"id":"item_2","type":"sub_agent_activity","kind":"interacted"}}',
  '{"type":"item.started","item":{"id":"item_3","type":"collab_tool_call","tool":"wait","sender_thread_id":"01a29377-3517-7eb2-b925-0bb12e5a4049","receiver_thread_ids":[],"prompt":null,"agents_states":{},"status":"in_progress"}}',
  '{"type":"item.started","item":{"id":"item_4","type":"sub_agent_activity","kind":"completed"}}',
  '{"type":"item.completed","item":{"id":"item_4","type":"sub_agent_activity","kind":"completed"}}',
  '{"type":"item.completed","item":{"id":"item_3","type":"collab_tool_call","tool":"wait","sender_thread_id":"01a29377-3517-7eb2-b925-0bb12e5a4049","receiver_thread_ids":[],"prompt":null,"agents_states":{},"status":"completed"}}',
  '{"type":"item.started","item":{"id":"item_5","type":"collab_tool_call","tool":"wait","sender_thread_id":"01a29377-3517-7eb2-b925-0bb12e5a4049","receiver_thread_ids":[],"prompt":null,"agents_states":{},"status":"in_progress"}}',
  '{"type":"item.completed","item":{"id":"item_5","type":"collab_tool_call","tool":"wait","sender_thread_id":"01a29377-3517-7eb2-b925-0bb12e5a4049","receiver_thread_ids":[],"prompt":null,"agents_states":{},"status":"completed"}}',
  '{"type":"item.started","item":{"id":"item_7","type":"sub_agent_activity","kind":"completed"}}',
  '{"type":"item.completed","item":{"id":"item_7","type":"sub_agent_activity","kind":"completed"}}',
  '{"type":"item.started","item":{"id":"item_8","type":"sub_agent_activity","kind":"interrupted"}}',
  '{"type":"item.completed","item":{"id":"item_8","type":"sub_agent_activity","kind":"interrupted"}}',
];
const MESSAGE_LINES = [
  '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"I’ll inspect `check.mjs` and `math.js` to identify the failing behavior.","phase":"commentary"}}',
  '{"type":"item.completed","item":{"id":"item_3","type":"agent_message","text":"I found the bug: `add` subtracts its arguments, so I’ll change it to addition.","phase":"commentary"}}',
  '{"type":"item.completed","item":{"id":"item_6","type":"agent_message","text":"I’ll run `node check.mjs` to confirm the fix.","phase":"commentary"}}',
  '{"type":"item.completed","item":{"id":"item_9","type":"agent_message","text":"Fixed `math.js`; `node check.mjs` passes.","phase":"final_answer"}}',
];

/** The progress lines a run reports for `lines`, printed verbatim. */
async function progressOf(lines) {
  const progress = [];
  const result = await runLines(lines, { finalMessage: "ok", onProgress: (m) => progress.push(m) });
  assert.equal(result.status, "completed");
  return progress;
}

test("a to-do list is announced by its current step, and again only when that changes", async () => {
  const progress = await progressOf(TODO_LINES);
  assert.deepEqual(progress.filter((m) => /^todos? /.test(m)), [
    "todo 1/4: Create a.txt containing the word alpha.",
    "todo 2/4: Create b.txt containing the word beta.",
    "todo 3/4: Run git status --short.",
    "todo 4/4: Reply with one line naming the two files.",
    "todos 4/4 complete",
  ]);
});

test("a web call is announced once it returns, by its query, its page or its find", async () => {
  const progress = await progressOf(WEB_LINES);
  assert.deepEqual(progress.filter((m) => m.startsWith("web")), [
    "web search: Rust 1.100.0 announcement",
    "web: https://blog.rust-lang.org/2026/11/12/Rust-1.100.0/",
    'web: find "stabilized" in https://blog.rust-lang.org/2026/11/12/Rust-1.100.0/',
    "web: https://blog.rust-lang.org/releases/",
  ]);
});

test("a subagent is announced when it starts and when it completes, and nothing else of it", async () => {
  const progress = await progressOf(SUBAGENT_LINES);
  assert.deepEqual(progress.filter((m) => m.startsWith("subagent")), [
    "subagent started",
    "subagent started",
    "subagent completed",
    "subagent completed",
  ]);
});

test("the agent's commentary between tool calls is announced, its final answer is not", async () => {
  const progress = await progressOf(MESSAGE_LINES);
  assert.deepEqual(progress.filter((m) => m.startsWith("Codex: ")), [
    "Codex: I’ll inspect `check.mjs` and `math.js` to identify the failing behavior.",
    "Codex: I found the bug: `add` subtracts its arguments, so I’ll change it to addition.",
    "Codex: I’ll run `node check.mjs` to confirm the fix.",
  ]);
  assert.ok(!progress.some((m) => m.includes("Fixed `math.js`")), JSON.stringify(progress));
});

test("a long commentary is cut to 400 characters", async () => {
  const text = "a".repeat(395) + " bcdefghij";
  const line = JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "agent_message", text, phase: "commentary" } });
  const progress = await progressOf([line]);
  assert.deepEqual(progress.filter((m) => m.startsWith("Codex: ")), [`Codex: ${text.slice(0, 400)}…`]);
});

test("describeNonSuccessfulItem collapses a multi-line command onto one line", () => {
  assert.equal(
    describeNonSuccessfulItem({
      type: "command_execution",
      command: "pwsh -Command 'Remove-Item cache\n  exit $code'",
      status: "declined",
      exit_code: -1,
    }),
    'command_execution "pwsh -Command \'Remove-Item cache exit $code\'" declined exit -1'
  );
});

test("describeNonSuccessfulItem reports a long command whole", () => {
  // On Windows the interpreter path is the first ~50 characters of every command, so
  // a cut spent the budget on the wrapper and dropped the flag that explains the
  // rejection. A command is model output and bounded by the model's own limit.
  const long = `pwsh -Command '${"x".repeat(300)}'`;
  const out = describeNonSuccessfulItem({
    type: "command_execution",
    command: long,
    status: "declined",
    exit_code: -1,
  });
  assert.equal(out, `command_execution "${long}" declined exit -1`);
  assert.ok(!out.includes("truncated"));
});

test("readAgentError unwraps the nested Codex error envelope", () => {
  const raw = JSON.stringify({
    type: "error",
    error: { type: "invalid_request_error", message: "Unsupported value: 'minimal'" },
    status: 400,
  });
  assert.equal(readAgentError({ message: raw }), "Unsupported value: 'minimal'");
  assert.equal(readAgentError("plain failure"), "plain failure");
  assert.equal(readAgentError({ message: "   " }), null);
  assert.equal(readAgentError(undefined), null);
});

test("readAgentError keeps the whole reason a run failed", () => {
  // The shape that made a cut expensive: the accepted set, the reset time, the
  // thing the caller has to act on, all sit at the end of a long message. This is
  // the only string that says why the run failed.
  const tail = "try again at Aug 20th, 2026 10:02 AM.";
  const message = `You've hit your usage limit. ${"detail ".repeat(120)}${tail}`;
  const raw = JSON.stringify({ type: "error", error: { message }, status: 429 });

  const out = readAgentError({ message: raw });
  assert.equal(out, message);
  assert.ok(out.endsWith(tail), "the actionable end of the message must survive");
  assert.ok(!out.includes("…"));
});

test("meaningfulStderr drops the benign stdin notice and keeps the rest", () => {
  const stderr = "Reading additional input from stdin...\nreal failure\n";
  assert.equal(meaningfulStderr(stderr).trim(), "real failure");
  assert.equal(meaningfulStderr("Reading additional input from stdin...").trim(), "");
});

test("runCodexProcess surfaces the reason from a turn.failed event", async () => {
  const detail = JSON.stringify({ error: { message: "model rejected the request" } });

  const result = await runLines(
    [
      { type: "thread.started", thread_id: "tid-e" },
      { type: "turn.started" },
      { type: "error", message: detail },
      { type: "turn.failed", error: { message: detail } },
    ],
    { exitCode: 1 }
  );

  assert.equal(result.status, "failed");
  assert.ok(result.warnings.some((w) => w === "Codex error: model rejected the request"));
});

test("a retry notice the run got past stays out of a completed turn", async () => {
  const result = await runLines(
    [
      { type: "thread.started", thread_id: "tid-retry" },
      { type: "turn.started" },
      // Codex streams its reconnects as error events with no flag to tell them
      // from a verdict; the turn.completed after them is what says it recovered.
      { type: "error", message: "Reconnecting... 2/5 (stream disconnected)" },
      { type: "turn.completed", usage: {} },
    ],
    { finalMessage: "done" }
  );

  assert.equal(result.status, "completed");
  assert.ok(
    !result.warnings.some((w) => w.startsWith("Codex error:")),
    `a completed turn must not carry the notice it recovered from, got ${JSON.stringify(result.warnings)}`
  );
});

test("the reason a turn failed outranks the retry notices before it", async () => {
  const verdict = JSON.stringify({ error: { message: "capacity exhausted until 14:00" } });

  const result = await runLines(
    [
      { type: "thread.started", thread_id: "tid-retry-fail" },
      { type: "turn.started" },
      { type: "error", message: "Reconnecting... 2/5 (stream disconnected)" },
      { type: "turn.failed", error: { message: verdict } },
    ],
    { exitCode: 1 }
  );

  assert.equal(result.status, "failed");
  assert.ok(
    result.warnings.some((w) => w === "Codex error: capacity exhausted until 14:00"),
    `the turn's own reason must be the one reported, got ${JSON.stringify(result.warnings)}`
  );
  assert.ok(!result.warnings.some((w) => /Reconnecting/.test(w)));
});

test("without a turn verdict, the last error event is the one reported", async () => {
  const result = await runLines(
    [
      { type: "thread.started", thread_id: "tid-last-err" },
      { type: "turn.started" },
      { type: "error", message: "Reconnecting... 1/5 (stream disconnected)" },
      { type: "error", message: "stream closed by server" },
    ],
    { exitCode: 1 }
  );

  assert.equal(result.status, "failed");
  assert.ok(result.warnings.some((w) => w === "Codex error: stream closed by server"));
  assert.ok(!result.warnings.some((w) => /Reconnecting/.test(w)));
});

test("a notice Codex raised reaches warnings once, on a completed turn too", async () => {
  const notice = { id: "item_0", type: "error", message: "model rerouted: gpt-6-sol -> gpt-6-luna (capacity)" };

  const result = await runLines(
    [
      { type: "thread.started", thread_id: "tid-notice" },
      // Announced twice like every item, and once more under a second id: the
      // text is what the caller acts on, so the text is what is kept once.
      { type: "item.started", item: notice },
      { type: "item.completed", item: notice },
      { type: "item.completed", item: { ...notice, id: "item_1" } },
      { type: "turn.started" },
      { type: "turn.completed", usage: {} },
    ],
    { finalMessage: "done" }
  );

  assert.equal(result.status, "completed");
  assert.deepEqual(result.warnings, [
    "Codex notice: model rerouted: gpt-6-sol -> gpt-6-luna (capacity)",
  ]);
});

test("runCodexProcess non-zero exit yields failed without final message", async () => {
  const result = await runLines(
    [{ type: "thread.started", thread_id: "tid-nz" }, { type: "turn.started" }],
    { exitCode: 2, finalMessage: "should be ignored" }
  );

  assert.equal(result.status, "failed");
  assert.equal(result.exitCode, 2);
  assert.equal(result.result, "");
  // status and exitCode already say this; a warning repeating them is noise.
  assert.deepEqual(result.warnings, []);
});

test("exit 0 while turn still in_progress is not completed", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cdm-inprog-"));
  const resultFile = path.join(dir, "last.txt");
  await writeFile(resultFile, "STALE_OR_PARTIAL", "utf8");

  const result = await runCodexProcess({
    command: "codex",
    args: ["exec"],
    cwd: dir,
    resultFile,
    spawnImpl: () =>
      fakeChild({
        lines: [
          JSON.stringify({ type: "thread.started", thread_id: "t-inprog" }),
          JSON.stringify({ type: "turn.started" }),
        ],
        writeResult: () => writeFile(resultFile, "SHOULD_NOT_COUNT", "utf8"),
      }),
    heartbeatMs: 0,
    timeoutMs: 5000,
  });

  assert.notEqual(result.status, "completed");
  assert.equal(result.result, "");
});

test("turn.completed with non-zero exit refuses final file contents", async () => {
  const result = await runLines(
    [{ type: "thread.started", thread_id: "t-nz" }, { type: "turn.completed", usage: {} }],
    { exitCode: 3, finalMessage: "LOOKS_FINAL_BUT_EXIT_BAD" }
  );

  assert.equal(result.status, "failed");
  assert.equal(result.result, "");
});

test("malformed JSONL lines are ignored; later valid events still apply", async () => {
  const result = await runLines(
    [
      "this is not json",
      "{broken",
      { type: "thread.started", thread_id: "t-junk" },
      { type: "turn.completed", usage: {} },
    ],
    { finalMessage: "ok" }
  );

  assert.equal(result.threadId, "t-junk");
  assert.equal(result.status, "completed");
  assert.equal(result.result, "ok");
});

test("onProgress throwing must not crash the run", async () => {
  const result = await runLines(
    [{ type: "thread.started", thread_id: "t-prog" }, { type: "turn.completed", usage: {} }],
    {
      finalMessage: "survived",
      onProgress: () => {
        throw new Error("progress sink exploded");
      },
    }
  );

  assert.equal(result.status, "completed");
  assert.equal(result.result, "survived");
});

test("runCodexProcess turn.failed yields failed status", async () => {
  const progress = [];
  const result = await runLines(
    [
      { type: "thread.started", thread_id: "tid-fail" },
      { type: "turn.started" },
      { type: "turn.failed", error: { message: "boom" } },
    ],
    { exitCode: 1, onProgress: (m) => progress.push(m) }
  );

  assert.equal(result.status, "failed");
  assert.ok(progress.includes("turn failed"));
});

test("runCodexProcess abort signal marks interrupted and cancelled", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cdm-abort-"));
  const resultFile = path.join(dir, "last.txt");
  const controller = new AbortController();
  let childRef = null;

  const spawnImpl = () => {
    const child = new EventEmitter();
    child.pid = 9999;
    child.stdout = new Readable({
      read() {
        /* parked until closed after kill */
      },
    });
    child.stderr = Readable.from([]);
    child.exitCode = null;
    child.signalCode = null;
    childRef = child;
    queueMicrotask(() => controller.abort(new Error("cancelled")));
    return child;
  };

  const result = await runCodexProcess({
    command: "codex",
    args: ["exec"],
    cwd: dir,
    resultFile,
    signal: controller.signal,
    spawnImpl,
    stopImpl: async () => {
      childRef.stdout.push(null);
      childRef.exitCode = 1;
      childRef.emit("close", 1);
      return true;
    },
    timeoutMs: 30_000,
  });

  assert.equal(result.status, "interrupted");
  assert.equal(result.reason, "cancelled");
  assert.equal(result.result, "");
});

test("runCodexProcess does not spawn for a pre-aborted signal", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cdm-preabort-"));
  const resultFile = path.join(dir, "last.txt");
  const controller = new AbortController();
  controller.abort(new Error("cancelled"));
  let spawnCalls = 0;

  const result = await runCodexProcess({
    command: "codex",
    args: ["exec"],
    cwd: dir,
    resultFile,
    signal: controller.signal,
    spawnImpl: () => {
      spawnCalls += 1;
      return fakeChild();
    },
  });

  assert.equal(spawnCalls, 0);
  assert.equal(result.status, "interrupted");
  assert.equal(result.reason, "cancelled");
  assert.equal(result.result, "");
  // No process ever existed, so there is no exit code to report.
  assert.equal(result.exitCode, null);
  // Same shape as every other return path, usage included.
  assert.equal(result.usage, null);
  assert.deepEqual(result.warnings, []);
});

test("runCodexProcess removes abort listener after a spawn error", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cdm-spawn-error-"));
  const resultFile = path.join(dir, "last.txt");
  const listeners = new Set();
  const signal = {
    aborted: false,
    addEventListener(_type, listener) {
      listeners.add(listener);
    },
    removeEventListener(_type, listener) {
      listeners.delete(listener);
    },
  };

  await assert.rejects(
    () =>
      runCodexProcess({
        command: "codex",
        args: ["exec"],
        cwd: dir,
        resultFile,
        signal,
        timeoutMs: 30_000,
        spawnImpl: () => {
          const child = new EventEmitter();
          child.pid = undefined;
          child.stdout = Readable.from([]);
          child.stderr = Readable.from([]);
          queueMicrotask(() => child.emit("error", new Error("ENOENT")));
          return child;
        },
      }),
    /ENOENT/
  );
  assert.equal(listeners.size, 0);
});

test("runCodexProcess collects file_change paths", async () => {
  const absA = path.resolve("a.txt");
  const absB = path.resolve("b.txt");

  const result = await runLines(
    [
      { type: "thread.started", thread_id: "tid-fc" },
      { type: "turn.started" },
      {
        type: "item.completed",
        item: {
          type: "file_change",
          changes: [
            { path: absA, kind: "add" },
            { path: absB, kind: "update" },
          ],
        },
      },
      { type: "turn.completed" },
    ],
    { finalMessage: "ok" }
  );

  assert.equal(result.status, "completed");
  assert.deepEqual(result.filesReportedByEditTools.sort(), [absA, absB].sort());
});

// Codex announces a file_change twice; the deduplication Set keeps each path
// once, and with the count cap gone there is no second behavior to check.
test("a path announced in both events is still reported exactly once", async () => {
  const item = {
    type: "file_change",
    changes: Array.from({ length: 501 }, (_, i) => ({ path: `f${i}.txt` })),
  };

  const out = await runLines(
    [{ type: "item.started", item }, { type: "item.completed", item }, { type: "turn.completed", usage: {} }],
    { finalMessage: "ok" }
  );

  assert.equal(out.filesReportedByEditTools.length, 501);
});

// The rolling tail is byte-bounded, not char-bounded: multibyte stderr stays
// intact through the buffer and the warning that carries it.
test("multibyte stderr survives the rolling tail", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cdm-stderr-bytes-"));
  const resultFile = path.join(dir, "last.txt");
  const stderr = "€".repeat(30_000);

  const result = await runCodexProcess({
    command: "codex",
    args: ["exec"],
    cwd: dir,
    resultFile,
    spawnImpl: () => {
      const child = new EventEmitter();
      child.pid = 4242;
      child.stdout = Readable.from([]);
      child.stderr = Readable.from([stderr]);
      child.exitCode = null;
      child.signalCode = null;
      child.stderr.on("end", () => {
        child.exitCode = 1;
        child.emit("close", 1);
      });
      return child;
    },
    timeoutMs: 5000,
  });

  assert.equal(result.status, "failed");
  const stderrWarning = result.warnings.find((w) => w.startsWith("stderr:"));
  assert.ok(stderrWarning, `expected an stderr warning, got ${JSON.stringify(result.warnings)}`);
  assert.ok(stderrWarning.includes("€€€"), "the tail must not be mangled multibyte text");
});

test("a noisy stderr keeps the failure at its end, not the padding at its front", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cdm-stderr-tail-"));
  const resultFile = path.join(dir, "last.txt");
  const noise = "E".repeat(1024 * 1024);
  const reason = "fatal: the real reason is at the very end";

  const result = await runCodexProcess({
    command: "codex",
    args: ["exec"],
    cwd: dir,
    resultFile,
    spawnImpl: () => {
      const child = new EventEmitter();
      child.pid = 4242;
      child.stdout = Readable.from([]);
      child.stderr = Readable.from([noise, `\n${reason}\n`]);
      child.exitCode = null;
      child.signalCode = null;
      child.stderr.on("end", () => {
        child.exitCode = 1;
        child.emit("close", 1);
      });
      return child;
    },
    heartbeatMs: 0,
    timeoutMs: 5000,
  });

  assert.equal(result.status, "failed");
  assert.ok(
    result.warnings.some((w) => w.includes(reason)),
    "the warning has to carry the diagnosis, not a megabyte of padding"
  );
  // And still bounded: the last 2000 chars of what the tail kept, not the
  // megabyte that came before them.
  const stderrWarning = result.warnings.find((w) => w.startsWith("stderr:"));
  assert.ok(stderrWarning, `expected an stderr warning, got ${JSON.stringify(result.warnings)}`);
  assert.ok(stderrWarning.length <= "stderr: ".length + 2000);
});

test("runCodexProcess does not time out a silent mid-turn run", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cdm-quiet-"));
  const resultFile = path.join(dir, "last.txt");
  let childRef = null;

  const result = await runCodexProcess({
    command: "codex",
    args: ["exec"],
    cwd: dir,
    resultFile,
    spawnImpl: () => {
      const child = new EventEmitter();
      child.pid = 7777;
      child.stdout = new Readable({ read() {} });
      child.stderr = Readable.from([]);
      child.exitCode = null;
      child.signalCode = null;
      childRef = child;
      // One event, then a long silence, then a clean finish.
      childRef.stdout.push(JSON.stringify({ type: "turn.started" }) + "\n");
      setTimeout(async () => {
        childRef.stdout.push(JSON.stringify({ type: "turn.completed" }) + "\n");
        childRef.stdout.push(null);
        await writeFile(resultFile, "quiet but fine", "utf8");
        childRef.exitCode = 0;
        childRef.emit("close", 0);
      }, 120);
      return child;
    },
    timeoutMs: 30_000,
    startupMs: 5000,
    heartbeatMs: 0,
  });

  assert.equal(result.status, "completed");
  assert.equal(result.reason, undefined);
  assert.equal(result.result, "quiet but fine");
});

// stdin is the one pipe the run closes itself; the child's 'close' waits for every pipe.
function stdinChild({ lines = [], exitCode = 0, writeResult, stdinImpl } = {}) {
  const child = new EventEmitter();
  child.pid = 4243;
  child.stdout = Readable.from(lines.map((l) => `${l}\n`));
  child.stderr = Readable.from([]);
  child.exitCode = null;
  child.signalCode = null;
  child.stdin = stdinImpl ?? new Writable({ write: (_c, _e, cb) => cb() });
  child.stdin.written = "";
  queueMicrotask(async () => {
    if (writeResult) await writeResult();
    child.exitCode = exitCode;
    child.emit("close", exitCode);
  });
  return child;
}

test("the spec is written to stdin, and the pipe is closed rather than left open", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cdm-stdin-"));
  const resultFile = path.join(dir, "last.txt");
  const chunks = [];
  let ended = false;
  const sink = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(chunk.toString("utf8"));
      cb();
    },
  });
  sink.on("finish", () => {
    ended = true;
  });

  let sawStdio;
  const out = await runCodexProcess({
    command: "codex",
    args: ["exec", "--", "-"],
    cwd: dir,
    resultFile,
    stdin: "the whole brief",
    spawnImpl: (_cmd, _args, opts) => {
      sawStdio = opts.stdio;
      return stdinChild({
        lines: ['{"type":"thread.started","thread_id":"t-stdin"}'],
        stdinImpl: sink,
        writeResult: () => writeFile(resultFile, "OK", "utf8"),
      });
    },
  });

  assert.equal(sawStdio[0], "pipe");
  assert.equal(chunks.join(""), "the whole brief");
  assert.equal(ended, true);
  assert.equal(out.status, "completed");
  assert.equal(out.threadId, "t-stdin");
});

test("stdin stays closed when there is nothing to send", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cdm-nostdin-"));
  const resultFile = path.join(dir, "last.txt");
  let sawStdio;

  // Review mode sends no stdin; inheriting the parent's would feed the MCP channel
  // straight into the prompt.
  const out = await runCodexProcess({
    command: "codex",
    args: ["exec", "review"],
    cwd: dir,
    resultFile,
    spawnImpl: (_cmd, _args, opts) => {
      sawStdio = opts.stdio;
      return fakeChild({ writeResult: () => writeFile(resultFile, "OK", "utf8") });
    },
  });

  assert.equal(sawStdio[0], "ignore");
  assert.equal(out.status, "completed");
});

test("a child that dies mid-write does not take the server down with it", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cdm-epipe-"));
  const resultFile = path.join(dir, "last.txt");
  // EPIPE on a stream with no error listener is an unhandled 'error' event, which
  // is fatal to the process, not to the run.
  const exploding = new Writable({
    write(_chunk, _enc, cb) {
      cb(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    },
  });

  const out = await runCodexProcess({
    command: "codex",
    args: ["exec", "--", "-"],
    cwd: dir,
    resultFile,
    stdin: "brief that never lands",
    spawnImpl: () =>
      stdinChild({ stdinImpl: exploding, exitCode: 1 }),
  });

  assert.equal(out.status, "failed");
  assert.equal(out.exitCode, 1);
});

test("an error on stdout or stderr does not take the server down", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cdm-pipe-err-"));
  const resultFile = path.join(dir, "last.txt");
  const child = new EventEmitter();
  child.pid = 4242;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new Readable({ read() {} });
  child.stderr = new Readable({ read() {} });

  const out = await runCodexProcess({
    command: "/bin/codex",
    args: [],
    resultFile,
    // Scheduled from inside spawnImpl so the emit lands after runCodexProcess has
    // attached its listeners — the point of the test is the missing listener, not a
    // race with the spawn.
    spawnImpl: () => {
      queueMicrotask(async () => {
        child.stdout.emit("error", Object.assign(new Error("EPIPE"), { code: "EPIPE" }));
        child.stderr.emit("error", Object.assign(new Error("EPIPE"), { code: "EPIPE" }));
        await writeFile(resultFile, "DONE", "utf8");
        child.stdout.push(null);
        child.stderr.push(null);
        child.exitCode = 0;
        child.emit("close", 0);
      });
      return child;
    },
  });
  assert.equal(out.exitCode, 0);
});

// A real process with no file handle left, where spawn makes no pipes.
test("a Codex that cannot be spawned for want of file handles fails its own run, not the server", { skip: process.platform === "win32" ? "POSIX file limits" : false }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cdm-emfile-"));
  const script = path.join(dir, "server.mjs");
  const module = (name) => JSON.stringify(new URL(`../src/${name}`, import.meta.url).href);
  await writeFile(script, `
import { openSync } from "node:fs";
import { readRateLimits } from ${module("account.js")};
import { runCodexProcess } from ${module("run-codex.js")};
try { for (;;) openSync("/dev/null"); } catch {}
const run = await runCodexProcess({ command: "/bin/sh", args: [], resultFile: ${JSON.stringify(path.join(dir, "last.txt"))} }).catch((err) => err.code);
const usage = await readRateLimits({ command: "/bin/sh" });
setImmediate(() => console.log(JSON.stringify([run, usage])));
`);
  const { stdout } = await promisify(execFile)("/bin/sh", ["-c", 'ulimit -n 64; exec "$0" "$1"', process.execPath, script]);
  assert.deepEqual(JSON.parse(stdout), ["EMFILE", null]);
});

// The drain runs from 'exit' to 'close'. The child writes only once spawned, since the run
// deletes the result file before it spawns, and 'close' waits for the cancel.
test("a cancel during the drain does not discard a result the child already wrote", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cdm-late-cancel-"));
  const resultFile = path.join(dir, "last.txt");
  const controller = new AbortController();
  let child;

  const out = await runCodexProcess({
    command: "/bin/codex",
    args: [],
    resultFile,
    signal: controller.signal,
    spawnImpl: () => {
      child = new EventEmitter();
      child.pid = 4242;
      child.exitCode = null;
      child.signalCode = null;
      child.stdout = Readable.from([`${JSON.stringify({ type: "turn.completed" })}\n`]);
      child.stderr = Readable.from([]);
      writeFile(resultFile, "DONE", "utf8").then(() => {
        child.exitCode = 0;
        child.emit("exit", 0);
      });
      return child;
    },
    // Deferred past the outcome the run reads on exit.
    onExit: () =>
      setImmediate(() => {
        controller.abort();
        child.emit("close", 0);
      }),
    stopImpl: async () => true,
  });

  // The work landed: interrupted would drop the final-message file with the run.
  assert.equal(out.status, "completed");
  assert.equal(out.reason, undefined);
  assert.equal(out.result, "DONE");
});

// A real process tree: an injected spawnImpl or stopImpl cannot notice that `detached` was
// dropped from the spawn or that the kill never reached the group.
test("cancelling a live run kills the tree Codex started, not just Codex", async () => {
  const { spawn } = await import("node:child_process");
  const { existsSync, readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");

  const dir = await mkdtemp(path.join(tmpdir(), "cdm-live-kill-"));
  const resultFile = path.join(dir, "last.txt");
  const pidFile = path.join(dir, "grandchild.pid");
  const fixture = fileURLToPath(new URL("./fixtures/spawns-grandchild.mjs", import.meta.url));

  const controller = new AbortController();
  const run = runCodexProcess({
    command: process.execPath,
    args: [fixture, pidFile, "lingers"],
    cwd: dir,
    resultFile,
    signal: controller.signal,
    spawnImpl: spawn,
    heartbeatMs: 0,
    startupMs: 15_000,
    timeoutMs: 30_000,
  });

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (existsSync(pidFile) && readFileSync(pidFile, "utf8").includes("\n")) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  const grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
  const alive = () => {
    try {
      process.kill(grandchildPid, 0);
    } catch (err) {
      return err.code === "EPERM";
    }
    try {
      const stat = readFileSync(`/proc/${grandchildPid}/stat`, "utf8");
      return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] !== "Z";
    } catch {
      return true;
    }
  };
  assert.ok(alive(), "grandchild must be running before the cancel");

  controller.abort();
  const out = await run;
  assert.equal(out.status, "interrupted");

  const until = Date.now() + 15_000;
  while (Date.now() < until && alive()) await new Promise((r) => setTimeout(r, 25));
  try {
    assert.equal(alive(), false, "the grandchild outlived the cancel");
  } finally {
    try {
      process.kill(grandchildPid, "SIGKILL");
    } catch {}
  }
});

// taskkill stands in as a process that exits 1, killing nothing.
for (const script of ["process.exit(1)"]) {
  test(
    "a cancel whose taskkill fails ends Codex and warns of the commands it started",
    { skip: process.platform === "win32" ? false : "windows taskkill" },
    async () => {
      const { spawn } = await import("node:child_process");
      const { createRequire, syncBuiltinESMExports } = await import("node:module");
      const cp = createRequire(import.meta.url)("node:child_process");
      const execFile = cp.execFile;
      cp.execFile = (file, args, opts, cb) =>
        path.basename(file, ".exe") === "taskkill"
          ? execFile(process.execPath, ["-e", script, args[1]], opts, cb)
          : execFile(file, args, opts, cb);
      syncBuiltinESMExports();

      const dir = await mkdtemp(path.join(tmpdir(), "cdm-taskkill-fails-"));
      const controller = new AbortController();
      let child;
      const run = runCodexProcess({
        command: process.execPath,
        args: ["-e", "setInterval(() => {}, 1000)"],
        cwd: dir,
        resultFile: path.join(dir, "last.txt"),
        signal: controller.signal,
        spawnImpl: (...args) => (child = spawn(...args)),
        heartbeatMs: 0,
        startupMs: 15_000,
        timeoutMs: 30_000,
      });
      try {
        await new Promise((r) => setTimeout(r, 500));
        const started = Date.now();
        controller.abort();
        const out = await run;
        assert.ok(Date.now() - started < 6000, `the run took ${Date.now() - started} ms to settle`);
        assert.equal(out.status, "interrupted");
        assert.notEqual(child.exitCode ?? child.signalCode, null, "Codex outlived the cancel");
        assert.ok(
          out.warnings.some((w) => /could not confirm that Codex and its processes exited/.test(w)),
          JSON.stringify(out.warnings)
        );
      } finally {
        cp.execFile = execFile;
        syncBuiltinESMExports();
        try {
          child?.kill("SIGKILL");
        } catch {}
      }
    }
  );
}

test("a timeout and a cancel share one stop", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cdm-one-stop-"));
  const controller = new AbortController();
  let child;
  let stops = 0;
  const run = runCodexProcess({
    command: "codex",
    args: ["exec"],
    cwd: dir,
    resultFile: path.join(dir, "last.txt"),
    signal: controller.signal,
    spawnImpl: () => {
      child = new EventEmitter();
      child.pid = 777;
      child.stdout = new Readable({ read() {} });
      child.stderr = new Readable({ read() {} });
      child.exitCode = null;
      child.signalCode = null;
      return child;
    },
    // Still running when the cancel lands at 60 ms.
    stopImpl: async () => {
      stops++;
      await new Promise((r) => setTimeout(r, 100));
      child.exitCode = 1;
      child.stdout.push(null);
      child.stderr.push(null);
      child.emit("close", 1);
      return true;
    },
    startupMs: 20,
    heartbeatMs: 0,
    timeoutMs: 10_000,
  });
  setTimeout(() => controller.abort(), 60);
  const out = await run;
  assert.equal(stops, 1);
  assert.equal(out.reason, "startup-timeout");
});

test("a stderr line before any JSONL does not disarm the startup deadline", async () => {
  const { spawn } = await import("node:child_process");
  const dir = await mkdtemp(path.join(tmpdir(), "cdm-startup-stderr-"));

  const out = await runCodexProcess({
    command: process.execPath,
    args: ["-e", 'process.stderr.write("a diagnostic\\n"); setInterval(() => {}, 1000);'],
    cwd: dir,
    resultFile: path.join(dir, "last.txt"),
    spawnImpl: spawn,
    heartbeatMs: 0,
    startupMs: 300,
    timeoutMs: 8000,
  });

  assert.equal(out.reason, "startup-timeout");
  assert.equal(out.status, "interrupted");
});

test("a non-JSON stdout line before any JSONL does not disarm the startup deadline", async () => {
  const { spawn } = await import("node:child_process");
  const dir = await mkdtemp(path.join(tmpdir(), "cdm-startup-junk-"));

  const out = await runCodexProcess({
    command: process.execPath,
    args: ["-e", 'console.log("not json"); setInterval(() => {}, 1000);'],
    cwd: dir,
    resultFile: path.join(dir, "last.txt"),
    spawnImpl: spawn,
    heartbeatMs: 0,
    startupMs: 300,
    timeoutMs: 8000,
  });

  assert.equal(out.reason, "startup-timeout");
  assert.equal(out.status, "interrupted");
});

test("a JSONL event does disarm the startup deadline", async () => {
  const { spawn } = await import("node:child_process");
  const dir = await mkdtemp(path.join(tmpdir(), "cdm-startup-ok-"));
  const resultFile = path.join(dir, "last.txt");

  const out = await runCodexProcess({
    command: process.execPath,
    args: [
      "-e",
      `console.log(JSON.stringify({ type: "turn.started" }));
       setTimeout(() => {
         console.log(JSON.stringify({ type: "turn.completed" }));
         require("fs").writeFileSync(process.argv[1], "done");
         process.exit(0);
       }, 600);`,
      resultFile,
    ],
    cwd: dir,
    resultFile,
    spawnImpl: spawn,
    heartbeatMs: 0,
    startupMs: 300,
    timeoutMs: 8000,
  });

  assert.equal(out.status, "completed");
  assert.equal(out.result, "done");
});

test("a failed run's stderr warning leaves out the untrusted-config notice and keeps the error", async () => {
  const { spawn } = await import("node:child_process");
  const dir = await mkdtemp(path.join(tmpdir(), "cdm-untrusted-"));
  const notice =
    "warning: Untrusted project-local configuration is disabled. Run `codex exec --trust` to allow project configuration and MCP servers for this and future chats in the project, including MCP commands outside the sandbox. Explicitly untrusted projects must have their trust setting updated first.";

  const out = await runCodexProcess({
    command: process.execPath,
    args: ["-e", "process.stderr.write(process.argv[1] + '\\nerror: config.toml is invalid\\n'); process.exit(1);", notice],
    cwd: dir,
    resultFile: path.join(dir, "last.txt"),
    spawnImpl: spawn,
    heartbeatMs: 0,
    timeoutMs: 8000,
  });

  assert.equal(out.status, "failed");
  assert.equal(out.warnings.find((w) => w.startsWith("stderr:")), "stderr: error: config.toml is invalid");
});

/** A real Codex stand-in that prints `events` as JSONL, writes its final message and exits 0. */
async function runEvents(events) {
  const dir = await mkdtemp(path.join(tmpdir(), "cdm-exec-"));
  const resultFile = path.join(dir, "last.txt");
  const script = path.join(dir, "codex.js");
  await writeFile(
    script,
    `for (const e of ${JSON.stringify(events)}) console.log(JSON.stringify(e));\n` +
      `require("node:fs").writeFileSync(${JSON.stringify(resultFile)}, "done");`,
    "utf8"
  );
  return runCodexProcess({
    command: process.execPath,
    args: [script],
    cwd: dir,
    resultFile,
    heartbeatMs: 0,
    drainMs: 60,
    timeoutMs: 15_000,
  });
}

// Shaped as Codex 0.175.0 reports a command on Windows.
const PWSH = String.raw`"C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe" -Command`;
const commandItem = (id, command, status = "in_progress", exitCode = null) => ({
  id, type: "command_execution", command, aggregated_output: "", exit_code: exitCode, status,
});
const started = (item) => ({ type: "item.started", item });
const completed = (item) => ({ type: "item.completed", item });
const ran = (id, command, exitCode) => [
  started(commandItem(id, command)),
  completed(commandItem(id, command, exitCode === 0 ? "completed" : "failed", exitCode)),
];
const turn = (items) => [{ type: "turn.started" }, ...items, { type: "turn.completed", usage: {} }];

test("a run of several turns keeps the commands, edits and failed calls of the earlier ones", async () => {
  const edit = (id, file, status) => ({ id, type: "file_change", changes: [{ path: file, kind: "update" }], status });
  const out = await runEvents([
    ...turn([
      ...ran("c1", "bash -lc 'npm test'", 1),
      completed(edit("e1", "landed.js", "completed")),
      started(edit("e2", "unfinished.js", "in_progress")),
    ]),
    ...turn(ran("c2", "bash -lc ls", 0)),
    { type: "turn.started" },
    // Failed calls are reported only on a run that broke.
    { type: "turn.failed", error: { message: "usage limit reached" } },
  ]);
  assert.equal(out.status, "failed");
  assert.deepEqual(out.execution, {
    toolCalls: { command_execution: 2, file_change: 2 },
    commands: [{ command: "npm test", exitCode: 1 }, { command: "ls", exitCode: 0 }],
  });
  assert.deepEqual(out.filesReportedByEditTools, ["landed.js"]);
  assert.deepEqual(out.unlandedEdits, ["unfinished.js"]);
  assert.ok(out.warnings.some((w) => w.startsWith("1 Codex tool call(s)") && w.includes("npm test")), out.warnings.join("\n"));
});

test("execution counts each tool call once by type and lists a repeated command once, at its last run", async () => {
  const edit = { id: "e1", type: "file_change", changes: [{ path: "a.js", kind: "update" }], status: "in_progress" };
  const mcp = { id: "m1", type: "mcp_tool_call", server: "docs", tool: "search", arguments: {}, status: "in_progress" };
  const search = { id: "w1", type: "web_search", query: "node", action: { type: "search" } };
  const todo = { id: "t1", type: "todo_list", items: [{ text: "fix", completed: false }] };
  const out = await runEvents(turn([
    ...ran("c1", `${PWSH} 'npm test'`, 1),
    started(edit), completed({ ...edit, status: "completed" }),
    started(mcp), completed({ ...mcp, status: "completed" }),
    started(search), completed(search),
    ...ran("c2", `${PWSH} 'npm test'`, 0),
    completed({ id: "r1", type: "reasoning", text: "thinking" }),
    started(todo), completed(todo),
    completed({ id: "x1", type: "error", message: "a notice" }),
    completed({ id: "a1", type: "agent_message", text: "Tests pass." }),
  ]));
  assert.equal(out.status, "completed");
  assert.deepEqual(out.execution, {
    toolCalls: { command_execution: 2, file_change: 1, mcp_tool_call: 1, web_search: 1 },
    commands: [{ command: "npm test", exitCode: 0, runs: 2 }],
  });
});

// Codex writes both separators raw inside a JSON string, where they are ordinary characters.
test("an event holding a Unicode line separator is read whole", async () => {
  const command = "echo a\u2028b\u2029c";
  const { execution } = await runEvents(turn(ran("c1", command, 0)));
  assert.deepEqual(execution, { toolCalls: { command_execution: 1 }, commands: [{ command: "echo a b c", exitCode: 0 }] });
});

// Written in two parts, with no newline at the end.
test("an event split inside a character is joined, and the last line needs no newline", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cdm-split-"));
  const resultFile = path.join(dir, "last.txt");
  const script = path.join(dir, "codex.js");
  await writeFile(
    script,
    `const bytes = Buffer.from(${JSON.stringify(turn(ran("c1", "echo é", 0)).map((e) => JSON.stringify(e)).join("\r\n"))});
     const cut = bytes.lastIndexOf(0xc3) + 1;
     require("node:fs").writeFileSync(${JSON.stringify(resultFile)}, "done");
     process.stdout.write(bytes.subarray(0, cut), () => setTimeout(() => process.stdout.write(bytes.subarray(cut)), 100));`,
    "utf8"
  );
  const out = await runCodexProcess({ command: process.execPath, args: [script], cwd: dir, resultFile, heartbeatMs: 0, timeoutMs: 15_000 });
  assert.equal(out.status, "completed", JSON.stringify(out));
  assert.deepEqual(out.execution?.commands, [{ command: "echo é", exitCode: 0 }]);
});

test("execution leaves out the exec wrapper, results, hook prompts and subagent activity Codex reports as items", async () => {
  const spawn = { id: "s1", type: "collab_tool_call", tool: "spawn_agent", status: "in_progress" };
  const out = await runEvents(turn([
    started({ id: "t1", type: "tool_call", tool: "exec" }),
    ...ran("c1", "bash -lc ls", 0),
    completed({ id: "t1", type: "tool_call", tool: "exec" }),
    completed({ id: "t2", type: "tool_call", tool: "view_image" }),
    completed({ id: "f1", type: "function_call_output", name: "exec" }),
    completed({ id: "h1", type: "hook_prompt" }),
    started(spawn), completed({ ...spawn, status: "completed" }),
    completed({ id: "a2", type: "sub_agent_activity", kind: "completed" }),
  ]));
  assert.deepEqual(out.execution, {
    toolCalls: { command_execution: 1, tool_call: 1, collab_tool_call: 1 },
    commands: [{ command: "ls", exitCode: 0 }],
  });
});

test("execution gives a status only to a command without an exit code", async () => {
  const out = await runEvents(turn([
    started(commandItem("c1", "bash -lc 'npm run dev'")),
    completed(commandItem("c2", "bash -lc 'rm -rf build'", "declined")),
    ...ran("c3", "bash -lc 'npm test'", 3),
  ]));
  assert.deepEqual(out.execution.commands, [
    { command: "npm run dev", status: "in_progress" },
    { command: "rm -rf build", status: "declined" },
    { command: "npm test", exitCode: 3 },
  ]);
});

// Commands run once each, in order: i fails with exit 2 when failing(i), else passes.
const commandRun = (count, failing = () => false) =>
  Array.from({ length: count }, (_, i) => ran(`c${i}`, `bash -lc 'step ${i}'`, failing(i) ? 2 : 0)).flat();

test("execution lists the newest commands, passing ones included, and keeps older failures", async () => {
  const events = commandRun(15, (i) => i === 1);
  // Started early and never finished: a failure for this purpose, kept though older.
  events.splice(4, 0, started(commandItem("bg", "bash -lc 'npm run dev'")));
  events.push(...ran("long", `bash -lc '${"x".repeat(400)}'`, 0));
  const out = await runEvents(turn(events));
  assert.equal(out.execution.toolCalls.command_execution, 17);
  assert.deepEqual(out.execution.commands.slice(0, 2), [
    { command: "step 1", exitCode: 2 },
    { command: "npm run dev", status: "in_progress" },
  ]);
  const recent = out.execution.commands.slice(2);
  assert.equal(recent.length, RECENT_COMMANDS);
  assert.deepEqual(recent.slice(0, -1).map((c) => c.command), ["step 8", "step 9", "step 10", "step 11", "step 12", "step 13", "step 14"]);
  assert.deepEqual(recent.at(-1), { command: "x".repeat(150) + "…", exitCode: 0 });
  assert.equal(out.execution.commandsOmitted, 17 - 2 - RECENT_COMMANDS);
});

test("execution keeps at most a few older failures, the newest of them", async () => {
  const out = await runEvents(turn(commandRun(12 + RECENT_COMMANDS, (i) => i < 12)));
  const older = out.execution.commands.slice(0, -RECENT_COMMANDS);
  assert.deepEqual(older.map((c) => c.command), ["step 7", "step 8", "step 9", "step 10", "step 11"]);
  assert.equal(older.length, OLDER_FAILED_COMMANDS);
  assert.equal(out.execution.commandsOmitted, 12 - OLDER_FAILED_COMMANDS);
});

test("execution is absent when Codex called no tools", async () => {
  const todo = { id: "t1", type: "todo_list", items: [] };
  const out = await runEvents(turn([
    completed({ id: "r1", type: "reasoning", text: "thinking" }),
    started(todo), completed(todo),
    completed({ id: "a1", type: "agent_message", text: "Nothing to do." }),
  ]));
  assert.equal(out.status, "completed");
  assert.equal(out.execution, null);
});

test("agentCommand unquotes the script from the shell Codex ran it in", () => {
  // The first three as Codex 0.175.0 quoted them on Windows.
  const cases = [
    [`${PWSH} "Write-Output 'it''s'"`, "Write-Output 'it''s'"],
    [String.raw`${PWSH} "Write-Output \"a\\b\""`, String.raw`Write-Output "a\b"`],
    [`${PWSH} 'Write-Output $PSVersionTable.PSVersion.Major'`, "Write-Output $PSVersionTable.PSVersion.Major"],
    [String.raw`"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -Command 'Get-Location'`, "Get-Location"],
    ["bash -lc ls", "ls"],
    [`/bin/zsh -lc 'npm test -- --grep "a b"'`, `npm test -- --grep "a b"`],
    ["cmd.exe /c dir", "dir"],
    ["git status", "git status"],
    ["node -e 'x' extra", "node -e 'x' extra"],
    ["bash -lc 'unterminated", "bash -lc 'unterminated"],
  ];
  for (const [reported, script] of cases) assert.equal(agentCommand(reported), script, reported);
});
