import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildCodexArgs,
  estimateArgvChars,
  validateDelegateInput,
  PLAN_SCHEMA,
  MODES,
  DEFAULT_MODEL,
  DEFAULT_REASONING_EFFORT,
} from "../src/command.js";

const WORKSPACE_REVIEWED = [
  "--sandbox", "workspace-write", "-c", 'approval_policy="on-request"', "-c", 'approvals_reviewer="auto_review"',
  "-c", "sandbox_workspace_write.network_access=true",
];
const READ_ONLY = ["--sandbox", "read-only", "-c", 'approval_policy="never"'];

function assertPermissions(built, flags) {
  assert.deepEqual(built.args.slice(0, 1 + flags.length), ["exec", ...flags]);
  assert.ok(!built.args.includes("--dangerously-bypass-approvals-and-sandbox"));
}

test("validateDelegateInput resolves workspace and fills the rest", () => {
  const cwd = process.cwd();
  const req = validateDelegateInput(
    { workspace: process.cwd(), spec: "do the thing" },
    { cwd }
  );
  assert.equal(req.mode, "agent");
  assert.equal(req.webSearch, true);
  assert.equal(req.fast, false);
  assert.equal(req.workspace, cwd);
  assert.equal(req.model, DEFAULT_MODEL);
  assert.equal(req.reasoningEffort, DEFAULT_REASONING_EFFORT);
});

test("on a custom provider a new thread sends no default model or level, and a named one goes as given", () => {
  const bare = validateDelegateInput({ spec: "x", workspace: process.cwd() }, { provider: "lmstudio" });
  assert.equal(bare.model, undefined);
  assert.equal(bare.reasoningEffort, undefined);
  const named = validateDelegateInput({ spec: "x", workspace: process.cwd(), model: "google/gemma-4-e4b", reasoningEffort: "high" }, { provider: "lmstudio" });
  assert.equal(named.model, "google/gemma-4-e4b");
  assert.equal(named.reasoningEffort, "high");
});

test("workspace must exist and be a directory", () => {
  assert.throws(
    () => validateDelegateInput({ spec: "x", workspace: path.resolve("no-such-dir-xyz") }),
    /workspace does not exist/
  );
  assert.throws(
    () => validateDelegateInput({ spec: "x", workspace: fileURLToPath(import.meta.url) }),
    /workspace is not a directory/
  );
});

test("an omitted or empty workspace is refused, on a first turn and on a resume", () => {
  // Defaulting it ran Codex in this server's own directory — under npx a cache
  // folder — and reported a clean completion for a tree nobody asked about. Resume
  // refused that from the start; the first turn had the same hazard and no guard.
  for (const extra of [{}, { resumeThreadId: "tid-1" }]) {
    assert.throws(
      () => validateDelegateInput({ spec: "x", ...extra }),
      (err) => err.code === "invalid_workspace" && /workspace is required/.test(err.message)
    );
    // An empty string is the same hazard: `raw.workspace || cwd` used to resolve it
    // to the server cwd, exactly what this refuses.
    assert.throws(
      () => validateDelegateInput({ spec: "x", workspace: "   ", ...extra }),
      (err) => err.code === "invalid_workspace"
    );
  }
  const ok = validateDelegateInput({
    spec: "x",
    resumeThreadId: "tid-1",
    workspace: process.cwd(),
  });
  assert.equal(ok.resumeThreadId, "tid-1");
});

test("reasoningEffort takes any level name, not a list fixed at release", () => {
  // CLI-only and future level names stay reachable without updating a bridge enum.
  for (const effort of ["none", "max", "ultra", "persistent", "x_high-2"]) {
    assert.equal(
      validateDelegateInput({ workspace: process.cwd(), spec: "x", reasoningEffort: effort }).reasoningEffort,
      effort
    );
  }
});

test("a numeric reasoning effort is sent as a TOML string", () => {
  const request = validateDelegateInput({ workspace: process.cwd(), spec: "x", reasoningEffort: "16384" });
  const built = buildCodexArgs(request, { resultFile: "/tmp/out.txt" });
  const index = built.args.indexOf('model_reasoning_effort="16384"');
  assert.notEqual(index, -1);
  assert.equal(built.args[index - 1], "-c");
});

test("quotes and backslashes in a reasoning effort stay inside one config argument", () => {
  const ordinary = validateDelegateInput({ workspace: process.cwd(), spec: "x" });
  const request = validateDelegateInput({ workspace: process.cwd(), spec: "x", reasoningEffort: 'a"b\\c' });
  const baseline = buildCodexArgs(ordinary, { resultFile: "/tmp/out.txt" }).args;
  const args = buildCodexArgs(request, { resultFile: "/tmp/out.txt" }).args;
  const index = baseline.indexOf(`model_reasoning_effort="${DEFAULT_REASONING_EFFORT}"`);
  assert.notEqual(index, -1);
  assert.equal(args[index - 1], "-c");
  baseline[index] = 'model_reasoning_effort="a\\"b\\\\c"';
  assert.deepEqual(args, baseline, "only the quoted value changes; no argv entries are added");
});

test("a new thread names its service tier, so config.toml's never applies unasked", () => {
  const speed = (input, { provider, cliVersion } = {}) => {
    const request = validateDelegateInput({ workspace: process.cwd(), spec: "x", ...input }, { provider });
    const { args } = buildCodexArgs(request, { resultFile: "/tmp/out.txt", cliVersion });
    return args.filter((a, i) => /service.tier|fast_mode/.test(a) || args[i - 1] === "--service-tier");
  };
  const review = { mode: "review", reviewTarget: { kind: "uncommitted" } };
  assert.deepEqual(speed({}), ['service_tier="default"']);
  assert.deepEqual(speed({}, { cliVersion: "0.180.0" }), ["--service-tier", "default"]);
  assert.deepEqual(speed(review, { cliVersion: "0.180.0" }), ["--service-tier", "default"]);
  assert.deepEqual(speed({ fast: true }), ['service_tier="fast"', "features.fast_mode=true"]);
  assert.deepEqual(speed({}, { provider: "lmstudio" }), []);
  assert.deepEqual(speed({ fast: true }, { provider: "lmstudio" }), ['service_tier="fast"', "features.fast_mode=true"]);
});

test("a resume sends no service tier, since Codex keeps the thread's", () => {
  for (const fast of [true, false]) {
    const { args } = buildCodexArgs(
      { spec: "x", mode: "agent", workspace: "/repo", resumeThreadId: "tid", fast },
      { resultFile: "/tmp/out.txt" }
    );
    assert.ok(!args.some((a) => /service.tier|fast_mode/.test(a)), args.join(" "));
  }
});

test("Codex 0.180.0 and later gets a flag for each setting that has one, and -c for the rest", () => {
  const settings = (request, options) => {
    const { args } = buildCodexArgs(
      { spec: "x", workspace: "/repo", webSearch: true, reasoningEffort: "high", fast: true, ...request },
      { resultFile: "/tmp/out.txt", cliVersion: "0.180.0", ...options }
    );
    const valued = ["--approvals-reviewer", "--web-search", "--service-tier"];
    return args.flatMap((a, i) => {
      if (valued.includes(a)) return [`${a} ${args[i + 1]}`];
      if (a === "-c") return [args[i + 1].split("=")[0]];
      return a.startsWith("--effort") ? [a] : [];
    });
  };
  const review = { mode: "review", reviewTarget: { kind: "uncommitted" } };
  const agent = ["approval_policy", "--approvals-reviewer auto-review", "sandbox_workspace_write.network_access", "--web-search live"];
  const fast = ["--service-tier fast", "features.fast_mode"];

  assert.deepEqual(settings({ mode: "agent" }), [...agent, ...fast, "--effort=high"]);
  assert.deepEqual(settings({ mode: "agent", resumeThreadId: "tid" }), [...agent, "--effort=high"]);
  assert.deepEqual(settings({ mode: "ask", webSearch: false }), ["approval_policy", "--web-search disabled", ...fast, "--effort=high"]);
  assert.deepEqual(settings(review), ["approval_policy", ...fast, "--effort=high", "developer_instructions"]);
  assert.deepEqual(settings({ mode: "agent" }, { fullAccess: true }), ["--web-search live", ...fast, "--effort=high"]);
});

test("a Codex older than 0.180.0, or of unknown version, gets -c, since it refuses the flags", () => {
  for (const cliVersion of ["0.179.0", "0.99.0", null, undefined]) {
    const { args } = buildCodexArgs(
      { spec: "x", mode: "agent", workspace: "/repo", webSearch: true, reasoningEffort: "high", fast: true },
      { resultFile: "/tmp/out.txt", cliVersion }
    );
    assert.ok(!args.some((a) => /^--(approvals-reviewer|web-search|service-tier|effort)/.test(a)), args.join(" "));
    for (const setting of ['approvals_reviewer="auto_review"', 'web_search="live"', 'service_tier="fast"', 'model_reasoning_effort="high"']) {
      assert.equal(args[args.indexOf(setting) - 1], "-c", setting);
    }
  }
});

test("whitespace-only model is rejected; blank reasoningEffort falls back", () => {
  assert.throws(
    () => validateDelegateInput({ workspace: process.cwd(), spec: "x", model: "   " }),
    (err) => err.code === "invalid_model"
  );
  const req = validateDelegateInput({
    workspace: process.cwd(),
    spec: "x",
    reasoningEffort: "\t",
  });
  assert.equal(req.model, DEFAULT_MODEL);
  assert.equal(req.reasoningEffort, DEFAULT_REASONING_EFFORT);
});

test("validateDelegateInput rejects empty spec", () => {
  assert.throws(
    () => validateDelegateInput({ workspace: process.cwd(), spec: "" }),
    (err) => err.code === "invalid_spec"
  );
  assert.throws(
    () => validateDelegateInput({ workspace: process.cwd(), spec: "   " }),
    (err) => err.code === "invalid_spec"
  );
  assert.throws(
    () => validateDelegateInput({ workspace: process.cwd(),}),
    (err) => err.code === "invalid_spec"
  );
});

test("webSearch defaults true in every mode and can be disabled", () => {
  for (const mode of ["agent", "plan", "ask"]) {
    assert.equal(validateDelegateInput({ workspace: process.cwd(), spec: "x", mode }).webSearch, true);
    assert.equal(
      validateDelegateInput({ workspace: process.cwd(), spec: "x", mode, webSearch: false }).webSearch,
      false
    );
  }
  const review = {
    spec: "x",
    mode: "review",
    workspace: process.cwd(),
    reviewTarget: { kind: "uncommitted" },
  };
  assert.equal(validateDelegateInput(review).webSearch, true);
  assert.equal(validateDelegateInput({ workspace: process.cwd(), ...review, webSearch: false }).webSearch, false);
});

test("review requires reviewTarget", () => {
  assert.throws(
    () => validateDelegateInput({ workspace: process.cwd(), spec: "review me", mode: "review" }),
    (err) => err.code === "invalid_review_target"
  );
  const req = validateDelegateInput({ workspace: process.cwd(),
    spec: "look for bugs",
    mode: "review",
    reviewTarget: { kind: "uncommitted" },
  });
  assert.equal(req.reviewTarget.kind, "uncommitted");
});

test("resumeThreadId is forbidden with review", () => {
  assert.throws(
    () =>
      validateDelegateInput({ workspace: process.cwd(),
        spec: "review",
        mode: "review",
        resumeThreadId: "tid-1",
        reviewTarget: { kind: "uncommitted" },
      }),
    (err) => err.code === "invalid_resume"
  );
});

test("validateDelegateInput rejects bad timeoutMs", () => {
  assert.throws(
    () => validateDelegateInput({ workspace: process.cwd(), spec: "x", timeoutMs: 999 }),
    (err) => err.code === "invalid_timeout"
  );
  assert.throws(
    () => validateDelegateInput({ workspace: process.cwd(), spec: "x", timeoutMs: 86_400_001 }),
    (err) => err.code === "invalid_timeout"
  );
  assert.throws(
    () => validateDelegateInput({ workspace: process.cwd(), spec: "x", timeoutMs: 1500.5 }),
    (err) => err.code === "invalid_timeout"
  );
  const ok = validateDelegateInput({ workspace: process.cwd(), spec: "x", timeoutMs: 1000 });
  assert.equal(ok.timeoutMs, 1000);
});

test("validateDelegateInput rejects bad reviewTarget kinds", () => {
  assert.throws(
    () =>
      validateDelegateInput({ workspace: process.cwd(),
        spec: "r",
        mode: "review",
        reviewTarget: { kind: "unknown" },
      }),
    (err) => err.code === "invalid_review_target"
  );
  assert.throws(
    () =>
      validateDelegateInput({ workspace: process.cwd(),
        spec: "r",
        mode: "review",
        reviewTarget: { kind: "base", branch: "" },
      }),
    (err) => err.code === "invalid_review_target"
  );
  assert.throws(
    () =>
      validateDelegateInput({ workspace: process.cwd(),
        spec: "r",
        mode: "review",
        reviewTarget: { kind: "commit", sha: "  " },
      }),
    (err) => err.code === "invalid_review_target"
  );
  assert.throws(
    () =>
      validateDelegateInput({ workspace: process.cwd(),
        spec: "r",
        mode: "agent",
        reviewTarget: { kind: "uncommitted" },
      }),
    (err) => err.code === "invalid_review_target"
  );
  const base = validateDelegateInput({ workspace: process.cwd(),
    spec: "r",
    mode: "review",
    reviewTarget: { kind: "base", branch: "main" },
  });
  assert.deepEqual(base.reviewTarget, { kind: "base", branch: "main" });
  const commit = validateDelegateInput({ workspace: process.cwd(),
    spec: "r",
    mode: "review",
    reviewTarget: { kind: "commit", sha: "abc123" },
  });
  assert.deepEqual(commit.reviewTarget, { kind: "commit", sha: "abc123" });
});

test("mode matrix: approvals, schema, review subcommand, resume", () => {
  assert.deepEqual([...MODES], ["agent", "plan", "ask", "review"]);

  const agent = buildCodexArgs(
    { spec: "a", mode: "agent", workspace: "/repo", webSearch: false },
    { resultFile: "/tmp/out.txt" }
  );
  assertPermissions(agent, WORKSPACE_REVIEWED);
  assert.ok(!agent.args.includes("--output-schema"));
  assert.ok(!agent.args.includes("review"));
  assert.ok(!agent.args.includes("resume"));

  const plan = buildCodexArgs(
    { spec: "p", mode: "plan", workspace: "/repo", webSearch: false },
    { resultFile: "/tmp/out.txt", outputSchemaFile: "/tmp/schema.json" }
  );
  assertPermissions(plan, READ_ONLY);
  assert.ok(plan.args.includes("--output-schema"));
  assert.ok(plan.args.includes("/tmp/schema.json"));
  assert.ok(!plan.args.includes("review"));

  const ask = buildCodexArgs(
    { spec: "q", mode: "ask", workspace: "/repo", webSearch: false },
    { resultFile: "/tmp/out.txt" }
  );
  assertPermissions(ask, READ_ONLY);
  assert.ok(!ask.args.some((a) => a.includes("network_access")), "ask stays offline");
  assert.ok(!ask.args.includes("--output-schema"));
  assert.ok(!ask.args.includes("review"));

  const review = buildCodexArgs(
    {
      spec: "r",
      mode: "review",
      workspace: "/repo",
      webSearch: false,
      reviewTarget: { kind: "uncommitted" },
    },
    { resultFile: "/tmp/out.txt" }
  );
  assertPermissions(review, READ_ONLY);
  assert.ok(review.args.includes("review"));
  assert.ok(review.args.includes("--uncommitted"));
  assert.ok(!review.args.includes("--output-schema"));
  assert.ok(!review.args.includes("resume"));

  const resume = buildCodexArgs(
    {
      spec: "continue",
      mode: "agent",
      workspace: "/repo",
      resumeThreadId: "tid-resume",
      webSearch: false,
    },
    { resultFile: "/tmp/out.txt" }
  );
  assertPermissions(resume, WORKSPACE_REVIEWED);
  assert.ok(resume.args.includes("resume"));
  assert.ok(resume.args.includes("tid-resume"));

  const askResume = buildCodexArgs(
    { spec: "and?", mode: "ask", workspace: "/repo", resumeThreadId: "tid-resume", webSearch: false },
    { resultFile: "/tmp/out.txt" }
  );
  assertPermissions(askResume, READ_ONLY);
});

test("full access bypasses the sandbox and reviewer in every mode, ahead of any subcommand", () => {
  const base = { spec: "x", workspace: "/repo", webSearch: false };
  const built = [
    buildCodexArgs({ ...base, mode: "agent" }, { resultFile: "/tmp/o.txt", fullAccess: true }),
    buildCodexArgs({ ...base, mode: "ask", resumeThreadId: "tid" }, { resultFile: "/tmp/o.txt", fullAccess: true }),
    buildCodexArgs({ ...base, mode: "plan" }, { resultFile: "/tmp/o.txt", outputSchemaFile: "/tmp/s.json", fullAccess: true }),
    buildCodexArgs({ ...base, mode: "review", reviewTarget: { kind: "uncommitted" } }, { resultFile: "/tmp/o.txt", fullAccess: true }),
  ];
  for (const { args } of built) {
    assert.deepEqual(args.slice(0, 2), ["exec", "--dangerously-bypass-approvals-and-sandbox"]);
    assert.ok(!args.includes("--approve-for-me") && !args.includes("--sandbox"), args.join(" "));
  }
});

test("build initial agent args", () => {
  const { args } = buildCodexArgs(
    {
      spec: "fix it",
      mode: "agent",
      workspace: "D:\\repo",
      webSearch: false,
    },
    { resultFile: "D:\\tmp\\out.txt" }
  );
  assert.ok(args.includes("exec"));
  assert.ok(args.includes("--json"));
  assert.ok(args.includes("--output-last-message"));
  assert.ok(args.includes("workspace-write"));
  assert.ok(args.includes("--skip-git-repo-check"));
  // The brief goes down stdin, so argv carries only the marker that says so.
  assert.equal(args.at(-1), "-");
  assert.ok(!args.includes("fix it"));
});

test("every run loads the user's Codex config and tolerates a key this CLI does not know", () => {
  // Codex 0.175.0+ refuses an unknown -c key or feature on its own; --strict-config would also fail
  // every run over a stale key in the user's config.toml.
  const base = { spec: "x", workspace: "/repo", reasoningEffort: "high", fast: true };
  const initial = buildCodexArgs({ ...base, mode: "agent" }, { resultFile: "/tmp/out.txt" });
  const resume = buildCodexArgs(
    { ...base, mode: "agent", resumeThreadId: "tid" },
    { resultFile: "/tmp/out.txt" }
  );
  const review = buildCodexArgs(
    { ...base, mode: "review", reviewTarget: { kind: "uncommitted" } },
    { resultFile: "/tmp/out.txt" }
  );
  for (const [run, built] of Object.entries({ initial, resume, review })) {
    assert.ok(!built.args.includes("--ignore-user-config"), `${run} skips the user config`);
    assert.ok(!built.args.includes("--strict-config"), `${run} refuses an unknown config key`);
  }
});

test("webSearch drives the Codex web search mode", () => {
  const off = buildCodexArgs(
    { spec: "x", mode: "agent", workspace: "/repo", webSearch: false },
    { resultFile: "/tmp/out.txt" }
  );
  assert.ok(off.args.includes('web_search="disabled"'));

  const on = buildCodexArgs(
    { spec: "x", mode: "agent", workspace: "/repo", webSearch: true },
    { resultFile: "/tmp/out.txt" }
  );
  assert.ok(on.args.includes('web_search="live"'));
});

test("a review sends no web search setting, which Codex turns off there itself", () => {
  for (const webSearch of [true, false]) {
    const { args } = buildCodexArgs(
      { spec: "x", mode: "review", workspace: "/repo", webSearch, reviewTarget: { kind: "uncommitted" } },
      { resultFile: "/tmp/out.txt" }
    );
    assert.ok(!args.some((a) => /web.search/.test(a)), args.join(" "));
  }
});

test("the plan schema Codex is given is closed and requires every field", () => {
  assert.deepEqual(PLAN_SCHEMA, {
    type: "object",
    additionalProperties: false,
    required: ["overview", "steps"],
    properties: {
      overview: { type: "string" },
      steps: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["title", "detail"],
          properties: { title: { type: "string" }, detail: { type: "string" } },
        },
      },
    },
  });
});

test("build review args use developer_instructions and target flags", () => {
  const { args } = buildCodexArgs(
    {
      spec: "focus on auth",
      mode: "review",
      workspace: "/tmp/repo",
      webSearch: false,
      reviewTarget: { kind: "base", branch: "main" },
    },
    { resultFile: "/tmp/out.txt" }
  );
  assert.ok(args.includes("review"));
  assert.ok(args.includes("--base"));
  assert.ok(args.includes("main"));
  assert.ok(args.some((a) => String(a).startsWith("developer_instructions=")));

  const commit = buildCodexArgs(
    {
      spec: "focus",
      mode: "review",
      workspace: "/tmp/repo",
      webSearch: false,
      reviewTarget: { kind: "commit", sha: "deadbeef" },
    },
    { resultFile: "/tmp/out.txt" }
  );
  assert.ok(commit.args.includes("--commit"));
  assert.ok(commit.args.includes("deadbeef"));
});

test("worktree asks Codex for a new worktree, and only a new thread outside review can", () => {
  const ws = process.cwd();
  const req = validateDelegateInput({ spec: "x", workspace: ws, worktree: true });
  assert.equal(req.worktree, true);
  const args = buildCodexArgs(req, { resultFile: "/tmp/out.txt" }).args;
  assert.ok(args.includes("--worktree"));
  assert.ok(!buildCodexArgs(validateDelegateInput({ spec: "x", workspace: ws }), { resultFile: "/tmp/out.txt" }).args.includes("--worktree"));
  for (const extra of [{ resumeThreadId: "tid" }, { mode: "review", reviewTarget: { kind: "uncommitted" } }]) {
    assert.throws(
      () => validateDelegateInput({ spec: "x", workspace: ws, worktree: true, ...extra }),
      (err) => err.code === "invalid_worktree"
    );
  }
});

test("images resolve against workspace and reach a new thread and a resume, one --image per file", () => {
  const ws = process.cwd();
  const logo = path.join(ws, "assets", "logo-light.png");
  const fresh = validateDelegateInput({ spec: "x", workspace: ws, images: ["assets/logo-light.png", logo] });
  assert.deepEqual(fresh.images, [logo, logo]);
  const args = buildCodexArgs(fresh, { resultFile: "/tmp/out.txt" }).args;
  assert.deepEqual(args.slice(args.indexOf("--image"), args.indexOf("--cd")), ["--image", logo, "--image", logo]);
  const resumed = buildCodexArgs(validateDelegateInput({ spec: "x", workspace: ws, resumeThreadId: "tid", images: [logo] }), { resultFile: "/tmp/out.txt" }).args;
  assert.deepEqual(resumed.slice(resumed.indexOf("--image"), resumed.indexOf("--skip-git-repo-check")), ["--image", logo]);
  assert.ok(resumed.indexOf("--image") > resumed.indexOf("resume"));
  assert.equal(validateDelegateInput({ spec: "x", workspace: ws, images: [] }).images, undefined);
});

test("images refuse review, a missing file, a directory and a non-array", () => {
  const ws = process.cwd();
  for (const extra of [
    { mode: "review", reviewTarget: { kind: "uncommitted" }, images: ["assets/logo-light.png"] },
    { images: ["assets/no-such.png"] },
    { images: ["assets"] },
    { images: [" "] },
    { images: "assets/logo-light.png" },
  ]) {
    assert.throws(() => validateDelegateInput({ spec: "x", workspace: ws, ...extra }), (err) => err.code === "invalid_images");
  }
});

test("build resume args", () => {
  const { args } = buildCodexArgs(
    {
      spec: "continue",
      mode: "agent",
      workspace: "/tmp/repo",
      resumeThreadId: "019f64c2-4592-7213-ab3c-253dd1a1c42c",
      webSearch: false,
    },
    { resultFile: "/tmp/out.txt" }
  );
  assert.ok(args.includes("resume"));
  assert.ok(args.includes("019f64c2-4592-7213-ab3c-253dd1a1c42c"));
  assert.ok(args.includes("--skip-git-repo-check"));
  assert.ok(!args.includes("--cd"));
  assert.ok(!args.includes("/tmp/repo"));
  assert.deepEqual(args.slice(args.indexOf("--") + 1), [
    "019f64c2-4592-7213-ab3c-253dd1a1c42c",
    "-",
  ]);
});

test("resume rejects option-like thread ids before starting Codex", () => {
  for (const resumeThreadId of ["--help", "--last", "--all", " -h ", "--", "-"]) {
    assert.throws(
      () => validateDelegateInput({ spec: "continue", workspace: process.cwd(), resumeThreadId }),
      (err) => err.code === "invalid_resume",
      resumeThreadId
    );
  }
});

test("the resume argument builder keeps even an unvalidated id positional", () => {
  const { args } = buildCodexArgs(
    { spec: "continue", mode: "agent", workspace: "/tmp/repo", resumeThreadId: "--last" },
    { resultFile: "/tmp/out.txt" }
  );
  assert.deepEqual(args.slice(args.indexOf("--") + 1), ["--last", "-"]);
});

test("a spec that looks like CLI flags never reaches argv", () => {
  const spec = "--json --help; rm -rf /";
  const { args, stdin } = buildCodexArgs(
    { spec, mode: "ask", workspace: "/tmp/r", webSearch: false },
    { resultFile: "/tmp/o.txt" }
  );
  assert.equal(stdin, spec);
  assert.ok(!args.includes(spec));
  const sep = args.indexOf("--");
  assert.ok(sep > 0);
  assert.equal(args[sep + 1], "-");
});

test("review on Windows refuses a spec past CreateProcess's limit, because its brief is still argv", () => {
  const huge = "x".repeat(30_000);
  assert.throws(
    () =>
      buildCodexArgs(
        {
          spec: huge,
          mode: "review",
          workspace: "/tmp/repo",
          webSearch: false,
          reviewTarget: { kind: "uncommitted" },
        },
        { resultFile: "/tmp/out.txt", platform: "win32" }
      ),
    (err) => err.code === "argv_too_long"
  );
});

// Linux takes 128 KiB per argument and macOS about 1 MiB in all.
test("review on Linux and macOS takes a spec past the Windows limit", () => {
  for (const platform of ["linux", "darwin"]) {
    const built = buildCodexArgs(
      { spec: "x".repeat(30_000), mode: "review", workspace: "/tmp/repo", webSearch: false, reviewTarget: { kind: "uncommitted" } },
      { resultFile: "/tmp/out.txt", platform }
    );
  }
});

test("a spec far past the CreateProcess limit is fine once it leaves argv", () => {
  const req = validateDelegateInput({ spec: "x".repeat(200_000), workspace: process.cwd() });
  const built = buildCodexArgs(req, { resultFile: "/tmp/o.txt" });
  assert.equal(built.stdin.length, 200_000);
  assert.ok(estimateArgvChars(built.args) < 2_000);
});

test("the argv estimate follows the Windows quoting rule for backslashes around quotes", () => {
  // The rule Node applies when it joins argv into a win32 command line, and the
  // rule CommandLineToArgvW applies reading it back: backslashes double only when
  // they precede a quote or terminate a quoted argument. Escaping only the quote
  // undercounts exactly the tokens whose length is hardest to eyeball — Windows
  // paths beside quoted values in a review brief.
  const cases = [
    // plain quote: a\"b wrapped            -> 4 + 2 quotes + 1 separator
    ['a"b', 7],
    // one backslash before the quote doubles: a + \\ + \" + b -> 6 + 2 + 1
    ['a\\"b', 9],
    // two backslashes before the quote: \\\\ + \" -> 6 + 2 + 1
    ['\\\\"', 9],
    // a trailing backslash on a quoted arg doubles: x y\\ -> 5 + 2 + 1
    ["x y\\", 8],
  ];
  for (const [token, expected] of cases) {
    assert.equal(estimateArgvChars([token]), expected, JSON.stringify(token));
  }
});
