import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { mkdtemp } from "./fixtures/temp-dir.mjs";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { runDoctor, readLatestCodexVersion, probeSandbox } from "../src/doctor.js";
import { DEFAULT_MODEL, DEFAULT_REASONING_EFFORT } from "../src/command.js";
import { VERSION } from "../src/version.js";
import { codexHome } from "./fixtures/codex-home.mjs";

// Codex's help surfaces, reduced to the flags doctor reads.
const HELP = "--json --output-last-message --sandbox";

const resolved = {
  command: "/bin/codex",
  source: "standalone",
  version: "0.145.0",
  warnings: [],
};

function options(overrides = {}) {
  return {
    workspace: process.cwd(),
    env: {},
    resolve: () => resolved,
    execFileImpl: async () => ({ stdout: "Logged in using ChatGPT", stderr: "" }),
    readUsage: async () => null,
    readLatest: async () => null,
    checkSandbox: async () => ({ "workspace-write": "wrote", "read-only": "refused" }),
    ...overrides,
  };
}

test("doctor reports a resolved CLI, login and workspace, and no section it has nothing for", async () => {
  const out = await runDoctor(options());

  assert.deepEqual(out.plugin, { name: "codex-delegate-mcp", version: VERSION });
  assert.equal(out.agent.found, true);
  assert.equal(out.agent.command, "/bin/codex");
  assert.equal(out.agent.version, "0.145.0");
  assert.deepEqual(out.auth, { status: "ok", method: "chatgpt" });
  assert.equal(out.workspace.path, process.cwd());
  assert.equal(out.workspace.exists, true);
  assert.equal(out.workspace.isGitRepo, true);
  assert.deepEqual(out.warnings, []);
  assert.deepEqual(Object.keys(out), ["plugin", "client", "agent", "auth", "workspace", "warnings"]);
});

test("doctor reads the plugin version fresh rather than from a load-time constant", async () => {
  const out = await runDoctor(options({ readVersion: () => "9.9.9-fresh" }));
  assert.equal(out.plugin.version, "9.9.9-fresh");
});

test("doctor flags a workspace that is not there", async () => {
  const out = await runDoctor(options({ workspace: "/no/such/workspace" }));

  assert.equal(out.workspace.exists, false);
  assert.equal(out.workspace.isGitRepo, undefined);
  assert.match(out.warnings.join("\n"), /workspace does not exist/);
});

test("doctor surfaces a resolution failure instead of throwing", async () => {
  const out = await runDoctor(
    options({
      resolve: () => {
        const err = new Error("Codex CLI not found. Install Codex, or set CODEX_DELEGATE_COMMAND to an absolute binary path.");
        err.code = "not_found";
        throw err;
      },
    })
  );

  assert.equal(out.agent.found, false);
  assert.equal(out.agent.code, "not_found");
  assert.match(out.agent.error, /not found/);
  assert.deepEqual(out.auth, { status: "unknown" });
  assert.deepEqual(out.warnings, [
    "Codex CLI not found. Install Codex, or set CODEX_DELEGATE_COMMAND to an absolute binary path.",
  ]);
});

// On Windows the pinned binary is a .cmd shim to a script, since node cannot spawn a bare script.
test("a CODEX_DELEGATE_COMMAND that fails --version reads as a failed probe, not a missing CLI", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cdm-doctor-pin-"));
  let pinned = path.join(dir, "codex");
  if (process.platform === "win32") {
    await writeFile(path.join(dir, "codex.js"), "process.exit(1)", "utf8");
    pinned = path.join(dir, "codex.cmd");
    await writeFile(pinned, '@node "%~dp0\\codex.js" %*\r\n', "utf8");
  } else {
    await writeFile(pinned, "#!/bin/sh\nexit 1\n", { encoding: "utf8", mode: 0o755 });
  }
  const out = await runDoctor({ workspace: process.cwd(), env: { ...process.env, CODEX_DELEGATE_COMMAND: pinned }, readUsage: async () => null });

  assert.equal(out.agent.code, "override_probe_failed");
  assert.deepEqual(out.warnings, [`Codex CLI did not answer --version: ${out.agent.error}`]);
});

test("doctor keeps the resolver's notes even when resolution failed", async () => {
  // The notes are the diagnosis: on the machine that fails to resolve, the shim
  // warning is the one line that says what to fix. Dropping them because the
  // resolution itself failed reports "not found" with nothing to act on.
  const out = await runDoctor(
    options({
      resolve: () => {
        const err = new Error("Codex CLI not found.");
        err.code = "not_found";
        err.details = { warnings: ["Codex on PATH is a .cmd shim that cannot be spawned directly."] };
        throw err;
      },
    })
  );

  assert.equal(out.agent.found, false);
  assert.deepEqual(out.agent.notes, [
    "Codex on PATH is a .cmd shim that cannot be spawned directly.",
  ]);
});

test("a non-zero exit from login status reads as logged out, with what to run", async () => {
  const out = await runDoctor(
    options({
      execFileImpl: async () => {
        const err = new Error("exited");
        err.code = 1;
        err.stdout = "";
        err.stderr = "Not logged in";
        throw err;
      },
    })
  );

  assert.deepEqual(out.auth, { status: "logged-out", detail: "Not logged in" });
  assert.ok(out.warnings.includes("Codex is not logged in. Run `codex login`."));
});

test("on a custom provider a logged-out OpenAI account is not warned on, and deep skips the default-model checks", async () => {
  let catalogReads = 0;
  const out = await runDoctor(
    options({
      env: { CODEX_HOME: await codexHome('model_provider = "lmstudio"\n') },
      deep: true,
      execFileImpl: async (_command, args) => {
        const call = args.join(" ");
        if (call === "login status") throw Object.assign(new Error("exited"), { code: 1, stdout: "", stderr: "Not logged in" });
        if (call === "debug models") catalogReads++;
        if (call.startsWith("doctor")) return { stdout: JSON.stringify({ overallStatus: "ok", checks: {} }), stderr: "" };
        return { stdout: call === "debug models" ? JSON.stringify({ models: [] }) : HELP, stderr: "" };
      },
    })
  );

  assert.deepEqual(out.auth, { status: "logged-out", detail: "Not logged in", provider: "lmstudio" });
  assert.deepEqual(out.models, { ran: false, reason: "custom provider" });
  assert.equal(catalogReads, 0);
  assert.deepEqual(out.warnings, []);
});

test("a login probe that never answers is unknown, not logged out", async () => {
  const out = await runDoctor(
    options({
      execFileImpl: async () => {
        const err = new Error("spawn codex ETIMEDOUT");
        err.code = "ETIMEDOUT";
        throw err;
      },
    })
  );

  assert.equal(out.auth.status, "unknown");
  assert.deepEqual(out.warnings, []);
});

test("an API-key login is named as one", async () => {
  const out = await runDoctor(options({ execFileImpl: async () => ({ stdout: "Logged in using an API key - sk-proj-***", stderr: "" }) }));
  assert.deepEqual(out.auth, { status: "ok", method: "api-key" });
});

test("a workload identity login is named as one, without its account ids", async () => {
  // Codex CLI 0.175.0 output, from its login status snapshots.
  const outputs = [
    "Logged in using workload identity\nChatGPT principal ID: user-one\nWorkspace ID: workspace-one\nAccount email: service@example.com",
    "Logged in using workload identity\nAPI service account ID: service-account-one\nAPI project ID: project-one",
  ];
  for (const stdout of outputs) {
    const out = await runDoctor(options({ execFileImpl: async () => ({ stdout, stderr: "" }) }));
    assert.deepEqual(out.auth, { status: "ok", method: "workload-identity" });
  }
});

test("doctor reports the recursion guard and env knobs only when set", async () => {
  const out = await runDoctor(
    options({
      env: { CODEX_DELEGATE_DEPTH: "1", CODEX_DELEGATE_STARTUP_MS: "90000", CODEX_DELEGATE_FULL_ACCESS: "1", UNRELATED: "x" },
    })
  );

  assert.deepEqual(out.recursionGuard, { depth: "1" });
  assert.deepEqual(out.env, { CODEX_DELEGATE_STARTUP_MS: "90000", CODEX_DELEGATE_FULL_ACCESS: "1" });

  const quiet = await runDoctor(options());
  assert.equal("recursionGuard" in quiet, false);
  assert.equal("env" in quiet, false);
});

test("doctor deep probes the exec surfaces it depends on", async () => {
  const seen = [];
  const out = await runDoctor(
    options({
      deep: true,
      execFileImpl: async (_cmd, args) => {
        seen.push(args.join(" "));
        return { stdout: HELP, stderr: "" };
      },
    })
  );

  assert.deepEqual(out.warnings, [], "a CLI matching the assumptions warns about nothing");
  for (const surface of ["exec", "exec review", "exec resume"]) assert.ok(seen.includes(`${surface} --help`));
});

test("a help surface that fails or drops a flag delegation passes is a warning", async () => {
  const out = await runDoctor(
    options({
      deep: true,
      execFileImpl: async (_cmd, args) => {
        const call = args.join(" ");
        if (call === "exec review --help") {
          const err = new Error("exited");
          err.code = 2;
          throw err;
        }
        if (call === "exec resume --help") return { stdout: "--json", stderr: "" };
        return { stdout: HELP, stderr: "" };
      },
    })
  );

  assert.deepEqual(out.warnings, [
    "`codex exec review --help` failed (exit 2); delegation runs through it.",
    "`codex exec resume --help` does not list --output-last-message, which delegation passes.",
  ]);
});

test("exec's help is checked for the permission flags the configured access passes", async () => {
  const run = (env) =>
    runDoctor(options({ deep: true, env, execFileImpl: async () => ({ stdout: "--json --output-last-message", stderr: "" }) }));
  assert.deepEqual((await run({})).warnings, ["`codex exec --help` does not list --sandbox, which delegation passes."]);
  assert.deepEqual((await run({ CODEX_DELEGATE_FULL_ACCESS: "1" })).warnings, [
    "`codex exec --help` does not list --dangerously-bypass-approvals-and-sandbox, which delegation passes.",
  ]);
});

test("from 0.180.0 each exec surface is checked for the dedicated flags delegation passes there", async () => {
  const missing = async (version, env = {}) =>
    (await runDoctor(options({ deep: true, env, resolve: () => ({ ...resolved, version }), execFileImpl: async () => ({ stdout: `${HELP} --dangerously-bypass-approvals-and-sandbox`, stderr: "" }) })))
      .warnings.map((w) => w.match(/^`codex (.+) --help` does not list (\S+),/)?.slice(1).join(" "));
  const review = ["exec review --service-tier", "exec review --effort"];
  const resume = ["exec resume --web-search", "exec resume --effort"];
  const exec = ["exec --web-search", "exec --service-tier", "exec --effort"];
  assert.deepEqual(await missing("0.180.0"), ["exec --approvals-reviewer", ...exec, ...review, ...resume]);
  assert.deepEqual(await missing("0.180.0", { CODEX_DELEGATE_FULL_ACCESS: "1" }), [...exec, ...review, ...resume]);
  assert.deepEqual(await missing("0.179.0"), []);
});

test("a help surface that lists a longer flag does not pass for the one delegation passes", async () => {
  const out = await runDoctor(
    options({ deep: true, execFileImpl: async () => ({ stdout: "--json-schema --output-last-message --sandbox-mode", stderr: "" }) })
  );
  assert.ok(out.warnings.includes("`codex exec --help` does not list --sandbox, which delegation passes."), JSON.stringify(out.warnings));
  assert.ok(out.warnings.includes("`codex exec --help` does not list --json, which delegation passes."), JSON.stringify(out.warnings));
});

test("doctor runs login, help and catalog probes through a resolved launcher script", async () => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const path = (await import("node:path")).default;
  const dir = await mkdtemp(path.join(tmpdir(), "cdm-doctor-launcher-"));
  try {
    const script = path.join(dir, "codex.js");
    await writeFile(
      script,
      [
        "const args = process.argv.slice(2), call = args.join(' ');",
        "if (call === 'login status') console.log('Logged in using ChatGPT');",
        "else if (call === 'doctor --network-only --json') console.log(JSON.stringify({ overallStatus: 'ok', checks: { 'network.env': { id: 'network.env', status: 'ok' } } }));",
        // A sandbox that lets only :workspace write: the command really runs there, in -C's directory.
        "else if (args[0] === 'sandbox') { const cmd = args.slice(args.indexOf('--') + 1); if (args[2] === ':workspace') require('child_process').execFileSync(cmd[0], cmd.slice(1), { cwd: args[4], stdio: 'inherit' }); else console.log('started'); }",
        "else if (call.endsWith('--help')) console.log(call === 'exec --help' ? '--json --output-last-message --sandbox -C, --cd <DIR>' : '--json --output-last-message');",
        `else if (call === 'debug models') console.log(JSON.stringify({ models: [{ slug: ${JSON.stringify(DEFAULT_MODEL)}, visibility: 'list', supported_reasoning_levels: [{ effort: ${JSON.stringify(DEFAULT_REASONING_EFFORT)} }] }] }));`,
        "else process.exit(9);",
      ].join("\n"),
      "utf8"
    );
    const out = await runDoctor({
      workspace: process.cwd(),
      env: {},
      deep: true,
      readUsage: async () => null,
      readLatest: async () => null,
      resolve: () => ({ command: process.execPath, commandArgs: [script], source: "path", version: "0.171.0" }),
    });
    assert.deepEqual(out.agent.commandArgs, [script]);
    assert.deepEqual(out.auth, { status: "ok", method: "chatgpt" });
    assert.deepEqual(out.warnings, []);
    assert.equal(out.models.defaultAvailable, true, JSON.stringify(out.models));
    assert.deepEqual(out.network, { status: "ok" });
    assert.deepEqual(out.sandbox, { "workspace-write": "wrote", "read-only": "refused" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("doctor deep probes nothing when the CLI did not resolve", async () => {
  let latestReads = 0;
  const out = await runDoctor(
    options({
      deep: true,
      resolve: () => {
        throw new Error("nope");
      },
      readLatest: async () => (latestReads++, "0.177.3"),
    })
  );

  assert.equal(latestReads, 0);
  assert.equal("latestVersion" in out.agent, false);
  assert.equal("models" in out, false);
  assert.equal("usage" in out, false);
});

test("doctor tolerates a client that cannot report itself", async () => {
  const out = await runDoctor(
    options({
      getClientInfo: () => {
        throw new Error("no client");
      },
    })
  );

  assert.deepEqual(out.client, { name: null, version: null });
});

test("doctor reports the host's protocol revision, and leaves it out when the host named none", async () => {
  const named = await runDoctor(options({ getClientInfo: () => ({ version: {}, protocolVersion: "2026-07-28" }) }));
  assert.equal(named.client.protocolVersion, "2026-07-28");
  const unnamed = await runDoctor(options({ getClientInfo: () => ({ version: {} }) }));
  assert.equal("protocolVersion" in unnamed.client, false);
});

/** Listed slugs for the catalogs below, default first. */
const MODELS = [DEFAULT_MODEL, "gpt-6-sol", "gpt-5.5"];

/** `codex debug models`, reduced to the fields the catalog check reads. */
function catalogJson(models) {
  return JSON.stringify({
    models: models.map((model) => ({
      slug: model.slug,
      visibility: model.visibility ?? "list",
      supported_reasoning_levels: (model.efforts || []).map((effort) => ({ effort })),
      // The real catalog carries null until a retirement is scheduled.
      upgrade: model.upgrade ?? null,
    })),
  });
}

function deepExec({ catalog, onDebug } = {}) {
  return async (_cmd, args) => {
    const invocation = args.join(" ");
    if (invocation !== "debug models") return { stdout: HELP, stderr: "" };
    if (onDebug) return onDebug();
    return { stdout: catalog, stderr: "" };
  };
}

test("doctor deep reports the catalog and the levels each model takes", async () => {
  const out = await runDoctor(
    options({
      deep: true,
      execFileImpl: deepExec({
        catalog: catalogJson([
          ...MODELS.map((slug) => ({ slug, efforts: ["low", "high", "xhigh", "max", "ultra"] })),
          { slug: "codex-auto-review", visibility: "hide", efforts: ["low"] },
        ]),
      }),
    })
  );

  assert.deepEqual(out.models, {
    default: DEFAULT_MODEL,
    defaultAvailable: true,
    // a model the CLI hides is not one a caller can ask for
    available: [...MODELS],
    efforts: ["low", "high", "xhigh", "max", "ultra"],
  });
  assert.deepEqual(out.warnings, []);
});

test("doctor deep states the common level list once and names only the models that differ", async () => {
  const out = await runDoctor(
    options({
      deep: true,
      execFileImpl: deepExec({
        catalog: catalogJson([
          { slug: "gpt-6-sol", efforts: ["low", "high", "ultra"] },
          { slug: DEFAULT_MODEL, efforts: ["low", "high"] },
          { slug: "gpt-6-astra", efforts: ["low", "high", "ultra"] },
        ]),
      }),
    })
  );

  assert.deepEqual(out.models.efforts, ["low", "high", "ultra"]);
  assert.deepEqual(out.models.effortsByModel, { [DEFAULT_MODEL]: ["low", "high"] });
});

test("doctor deep warns when the default model stops listing the default level", async () => {
  const out = await runDoctor(
    options({
      deep: true,
      execFileImpl: deepExec({
        catalog: catalogJson(
          MODELS.map((slug) => ({
            slug,
            efforts: slug === DEFAULT_MODEL ? ["low", "high"] : ["high", DEFAULT_REASONING_EFFORT],
          }))
        ),
      }),
    })
  );

  assert.equal(out.warnings.length, 1);
  assert.ok(
    out.warnings[0].includes(
      `The default reasoning level ${DEFAULT_REASONING_EFFORT} is not among the levels the catalog lists for ${DEFAULT_MODEL} (low, high)`
    )
  );
  assert.match(out.warnings[0], /is forwarded with a warning, and Codex may run the model's default level instead, or reject it\. Name a level on each call, or update codex-delegate-mcp\.$/);
});

test("doctor treats malformed default reasoning lists as unknown", async () => {
  for (const levels of [[{ effort: "low" }, {}], { effort: "low" }]) {
    const out = await runDoctor(options({
      deep: true,
      execFileImpl: deepExec({
        catalog: JSON.stringify({ models: [{ slug: DEFAULT_MODEL, visibility: "list", supported_reasoning_levels: levels }] }),
      }),
    }));
    assert.deepEqual(out.models.efforts, []);
    assert.deepEqual(out.warnings, []);
  }
});

test("doctor deep warns when the default model is gone from the catalog", async () => {
  const out = await runDoctor(
    options({
      deep: true,
      execFileImpl: deepExec({
        catalog: catalogJson(
          MODELS.filter((slug) => slug !== DEFAULT_MODEL).map((slug) => ({
            slug,
            efforts: ["high"],
          }))
        ),
      }),
    })
  );

  assert.equal(out.models.defaultAvailable, false);
  assert.ok(
    out.warnings.join(" ").includes(`The default model ${DEFAULT_MODEL} is not in the catalog`),
    "a default nothing answers to fails every delegation that omits model"
  );
});

test("a catalog probe that fails leaves the rest of doctor standing", async () => {
  const out = await runDoctor(
    options({
      deep: true,
      execFileImpl: deepExec({
        onDebug: () => {
          const err = new Error("unrecognized subcommand 'debug'");
          err.code = 2;
          throw err;
        },
      }),
    })
  );

  // One shape for a probe that died and one that printed nonsense: neither is readable,
  // and no warning is worth raising off a catalog nobody got.
  assert.deepEqual(out.models, { ran: false, reason: "unreadable" });
  assert.deepEqual(out.warnings, [], "a surface this cannot read reports nothing, it does not guess");
});

test("models the catalog adds, drops or dates for retirement are not drift", async () => {
  const out = await runDoctor(
    options({
      deep: true,
      execFileImpl: deepExec({
        catalog: catalogJson([
          { slug: DEFAULT_MODEL, efforts: ["high", DEFAULT_REASONING_EFFORT] },
          { slug: "gpt-7-unannounced", efforts: ["high"] },
          {
            slug: "gpt-5.5",
            efforts: ["high"],
            upgrade: { model: "gpt-7-unannounced", retirement_at: "2026-10-14T19:00:00Z", migration_markdown: "…" },
          },
        ]),
      }),
    })
  );

  // The model field is described from this same catalog at startup, so there is no
  // second list for it to disagree with. The date is still reported, just not warned on.
  assert.deepEqual(out.warnings, []);
  assert.deepEqual(out.models.available, [DEFAULT_MODEL, "gpt-7-unannounced", "gpt-5.5"]);
  assert.deepEqual(out.models.retiring, { "gpt-5.5": "2026-10-14T19:00:00Z" });
});

test("a retiring default is named as the default", async () => {
  const out = await runDoctor(
    options({
      deep: true,
      execFileImpl: deepExec({
        catalog: catalogJson(
          MODELS.map((slug) => ({
            slug,
            efforts: ["high", DEFAULT_REASONING_EFFORT],
            upgrade: slug === DEFAULT_MODEL ? { model: null, retirement_at: "2027-01-01T00:00:00Z" } : null,
          }))
        ),
      }),
    })
  );

  assert.equal(out.warnings.length, 1);
  assert.equal(
    out.warnings[0],
    `The default model ${DEFAULT_MODEL} retires on 2027-01-01T00:00:00Z. Before then, update codex-delegate-mcp or name a model on each call.`
  );
});

test("a retired default is reported once, by the message that says what it costs", async () => {
  const out = await runDoctor(
    options({
      deep: true,
      execFileImpl: deepExec({
        catalog: catalogJson(
          MODELS.filter((slug) => slug !== DEFAULT_MODEL).map((slug) => ({ slug, efforts: ["high"] }))
        ),
      }),
    })
  );

  // Not twice: the default is the one case where the generic message would say less.
  assert.equal(out.warnings.length, 1);
  assert.ok(out.warnings[0].includes(`The default model ${DEFAULT_MODEL} is not in the catalog`));
  // The catalog omits models the API still serves, so its silence is not a refusal.
  assert.match(out.warnings[0], /the API may refuse it\. Name a model on each call, or update codex-delegate-mcp\.$/);
});

/** A local release channel answering every request with `handler`; resolves to its URL. */
async function releaseChannel(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}/codex/channels/latest`;
}

function answer(status, body) {
  return (_req, res) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(body);
  };
}

test("doctor names the latest Codex release and warns only when it is newer than the installed one", async (t) => {
  const url = await releaseChannel(t, answer(200, JSON.stringify({ assets: [], tag_name: "rust-v0.177.3" })));
  const run = (version) =>
    runDoctor(options({ resolve: () => ({ ...resolved, version }), readLatest: () => readLatestCodexVersion({ url }) }));

  const behind = await run("0.175.0");
  assert.equal(behind.agent.latestVersion, "0.177.3");
  assert.deepEqual(behind.warnings, [
    "Codex 0.177.3 is available. Run `codex update`, then reconnect this server to refresh its model list.",
  ]);
  for (const version of ["0.177.3", "0.178.0"]) {
    const out = await run(version);
    assert.equal(out.agent.latestVersion, "0.177.3");
    assert.deepEqual(out.warnings, [], version);
  }
});

test("a release channel that fails, stalls or answers no version reads as unknown", async (t) => {
  const bodies = [
    answer(500, JSON.stringify({ tag_name: "rust-v9.9.9" })),
    answer(200, "<html>"),
    answer(200, JSON.stringify({ tag_name: "nightly" })),
    // never answers
    () => {},
  ];
  for (const handler of bodies) {
    const url = await releaseChannel(t, handler);
    assert.equal(await readLatestCodexVersion({ url, timeoutMs: 300 }), null);
  }

  const out = await runDoctor(options());
  assert.equal("latestVersion" in out.agent, false);
  assert.deepEqual(out.warnings, []);
});

/** A failing Codex check exits 1 with its report on stdout. */
function networkExec(report, { exit } = {}) {
  return async (_cmd, args) => {
    if (args.join(" ") !== "doctor --network-only --json") return { stdout: HELP, stderr: "" };
    if (!exit) return { stdout: JSON.stringify(report), stderr: "" };
    throw Object.assign(new Error("exited"), { code: exit, stdout: report ? JSON.stringify(report) : "", stderr: "" });
  };
}

test("doctor deep turns each network check Codex flags into a warning with its remediation", async () => {
  const report = {
    overallStatus: "fail",
    checks: {
      "network.env": { id: "network.env", status: "warning", summary: "proxy env vars are set but unreadable.", remediation: null },
      "network.provider_reachability": {
        id: "network.provider_reachability",
        status: "fail",
        summary: "one or more required provider endpoints are unreachable over HTTP",
        remediation: "Check proxy, VPN, firewall, DNS, and custom CA configuration.",
      },
      "network.websocket_reachability": { id: "network.websocket_reachability", status: "ok", summary: "handshake succeeded" },
    },
  };
  const out = await runDoctor(options({ deep: true, execFileImpl: networkExec(report, { exit: 1 }) }));
  assert.deepEqual(out.network, {
    status: "fail",
    checks: [
      { id: "network.env", status: "warning", summary: "proxy env vars are set but unreadable." },
      {
        id: "network.provider_reachability",
        status: "fail",
        summary: "one or more required provider endpoints are unreachable over HTTP",
        remediation: "Check proxy, VPN, firewall, DNS, and custom CA configuration.",
      },
    ],
  });
  assert.deepEqual(out.warnings, [
    "Codex's network check network.env warned: proxy env vars are set but unreadable.",
    "Codex's network check network.provider_reachability failed: one or more required provider endpoints are unreachable over HTTP. Check proxy, VPN, firewall, DNS, and custom CA configuration.",
  ]);
});

test("a CLI without --network-only leaves the network unreported, and a stalled check warns", async () => {
  const older = await runDoctor(options({ deep: true, execFileImpl: networkExec(null, { exit: 2 }) }));
  assert.deepEqual(older.network, { ran: false, reason: "unreadable" });
  assert.deepEqual(older.warnings, []);

  const stalled = await runDoctor(
    options({
      deep: true,
      execFileImpl: async (_cmd, args) => {
        if (args[0] !== "doctor") return { stdout: HELP, stderr: "" };
        throw Object.assign(new Error("killed"), { killed: true, signal: "SIGKILL", code: null, stdout: "" });
      },
    })
  );
  assert.deepEqual(stalled.network, { ran: false, reason: "timeout" });
  assert.deepEqual(stalled.warnings, ["`codex doctor --network-only` did not finish within 30s."]);
});

/** The directory a sandbox probe asks its shell to make. */
const probeName = (args) => args.at(-1).match(/^mkdir (\S+?)[; ]/)[1];

/** `codex sandbox -P <profile> -C <dir> -- ...`, where each profile does what `behave` says. */
function sandboxExec(behave) {
  return async (_cmd, args) => {
    assert.equal(args[0], "sandbox");
    const profile = args[2];
    const dir = args[4];
    const act = behave[profile];
    if (act === "write") {
      mkdirSync(path.join(dir, probeName(args)));
      return { stdout: "started\n", stderr: "" };
    }
    if (act === "refuse") return { stdout: "Access is denied.\nstarted\n", stderr: "" };
    throw Object.assign(new Error("exited"), act);
  };
}

test("the sandbox probe passes when agent's sandbox writes and the read-only one refuses, and cleans up", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "cdm-sandbox-"));
  const warnings = [];
  const out = await probeSandbox(resolved, sandboxExec({ ":workspace": "write", ":read-only": "refuse" }), warnings, { root });
  assert.deepEqual(out, { "workspace-write": "wrote", "read-only": "refused" });
  assert.deepEqual(warnings, []);
  assert.deepEqual(readdirSync(path.join(root, "workspace")), []);
});

test("a second sandbox probe of the same directory leaves the first one's answer alone", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "cdm-sandbox-"));
  const exec = sandboxExec({ ":workspace": "write", ":read-only": "refuse" });
  const answers = { "workspace-write": "wrote", "read-only": "refused" };
  const warnings = [];
  let second;
  // The second probe starts and ends between the first one's write and its look at the directory.
  const first = await probeSandbox(resolved, async (cmd, args) => {
    const done = await exec(cmd, args);
    if (args[2] === ":workspace") second = await probeSandbox(resolved, exec, warnings, { root });
    return done;
  }, warnings, { root });
  assert.deepEqual([first, second, warnings], [answers, answers, []]);
});

test("a sandbox that cannot start, refuses agent's write, or lets a read-only write through is a warning", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "cdm-sandbox-"));
  const warnings = [];
  const out = await probeSandbox(
    resolved,
    sandboxExec({ ":workspace": { code: 1, stdout: "", stderr: "bwrap: setting up uid map: Permission denied\nmore" }, ":read-only": "write" }),
    warnings,
    { root }
  );
  assert.deepEqual(out, { "workspace-write": "did not run", "read-only": "wrote" });
  assert.deepEqual(warnings, [
    "Codex's workspace-write sandbox did not run a command (bwrap: setting up uid map: Permission denied), so agent's shell commands fail. CODEX_DELEGATE_FULL_ACCESS=1 runs without it.",
    "Codex's read-only sandbox let a write through, so ask, plan and review can change files.",
  ]);

  const refused = [];
  await probeSandbox(resolved, sandboxExec({ ":workspace": "refuse", ":read-only": { killed: true, code: null, stdout: "" } }), refused, { root });
  assert.deepEqual(refused, [
    "Codex's workspace-write sandbox refused a write inside the workspace, so agent cannot edit files.",
    "Codex's read-only sandbox did not run a command (did not finish within 30s), so ask, plan and review's shell commands fail. CODEX_DELEGATE_FULL_ACCESS=1 runs without it.",
  ]);
});

test("the sandbox probe stands down under full access and on a CLI whose sandbox takes no -P", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "cdm-sandbox-"));
  const warnings = [];
  const usage = { code: 2, stdout: "", stderr: "error: unexpected argument '-P' found\n\nUsage: codex sandbox <COMMAND>" };
  assert.deepEqual(await probeSandbox(resolved, sandboxExec({ ":workspace": usage, ":read-only": usage }), warnings, { root }), {
    ran: false,
    reason: "this CLI's `codex sandbox` takes no -P",
  });
  assert.deepEqual(await probeSandbox(resolved, async () => assert.fail("ran under full access"), warnings, { fullAccess: true, root }), {
    ran: false,
    reason: "CODEX_DELEGATE_FULL_ACCESS",
  });
  assert.deepEqual(warnings, []);
});

test("a probe directory that cannot be used leaves the rest of doctor deep standing", async () => {
  const root = path.join(await mkdtemp(path.join(tmpdir(), "cdm-sandbox-")), "file");
  await writeFile(root, "");
  const out = await runDoctor(
    options({ deep: true, checkSandbox: (agent, exec, warnings) => probeSandbox(agent, exec, warnings, { root }) })
  );
  assert.equal(out.sandbox.ran, false);
  assert.ok(out.sandbox.reason.includes(root), out.sandbox.reason);
  assert.equal(out.agent.found, true);
});
