import { test } from "node:test";
import assert from "node:assert/strict";
import { agentCommand, describeNonSuccessfulItem, readAgentError, readUsage } from "../src/turn-state.js";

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

const PWSH = String.raw`"C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe" -Command`;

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
