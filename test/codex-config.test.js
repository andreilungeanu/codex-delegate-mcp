import { test } from "node:test";
import assert from "node:assert/strict";
import { codexHome } from "./fixtures/codex-home.mjs";
import { customProvider, configModel } from "../src/codex-config.js";

test("customProvider reads the top-level model_provider of $CODEX_HOME/config.toml", async () => {
  for (const [config, expected] of [
    ['model_provider = "lmstudio"\n', "lmstudio"],
    ["\uFEFFmodel = 'x'\r\nmodel_provider = 'openrouter' # remote\r\n", "openrouter"],
    ['model_provider = "openai"\n', null],
    ['[model_providers.local]\nbase_url = "http://127.0.0.1:1234/v1"\nmodel_provider = "local"\n', null],
    ['model = "gpt-6-luna"\n', null],
    [undefined, null],
    // What TOML allows ahead of the key: strings and arrays over several lines, and a quoted key.
    ['developer_instructions = """\n[Rules]\nmodel_provider = "text"\n"""\nmodel_provider = "lmstudio"\n', "lmstudio"],
    ["developer_instructions = '''\n[Rules]\n'''\nmodel_provider = 'lmstudio'\n", "lmstudio"],
    ['notify = [\n  "a # b", # model_provider = "comment"\n  ["c"],\n]\nmodel_provider = "lmstudio"\n', "lmstudio"],
    ['"model_provider" = "lmstudio"\n', "lmstudio"],
    ['tui = { model_provider = "nested" }\nother.model_provider = "dotted"\n', null],
  ]) {
    assert.equal(customProvider({ CODEX_HOME: await codexHome(config) }), expected, JSON.stringify(config));
  }
});

test("configModel reads the top-level model, not one under a table", async () => {
  assert.equal(configModel({ CODEX_HOME: await codexHome('model_provider = "cloud"\nmodel = "DeepSeek-V4.1-Flash-1214"\n') }), "DeepSeek-V4.1-Flash-1214");
  assert.equal(configModel({ CODEX_HOME: await codexHome('[profiles.fast]\nmodel = "gpt-6-luna"\n') }), null);
});
