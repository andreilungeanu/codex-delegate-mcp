import { test } from "node:test";
import assert from "node:assert/strict";
import { codexHome } from "./fixtures/codex-home.mjs";
import { customProvider } from "../src/codex-config.js";

test("customProvider reads the top-level model_provider of $CODEX_HOME/config.toml", async () => {
  for (const [config, expected] of [
    ['model_provider = "lmstudio"\n', "lmstudio"],
    ["\uFEFFmodel = 'x'\r\nmodel_provider = 'openrouter' # remote\r\n", "openrouter"],
    ['model_provider = "openai"\n', null],
    ['[model_providers.local]\nbase_url = "http://127.0.0.1:1234/v1"\nmodel_provider = "local"\n', null],
    ['model = "gpt-6-luna"\n', null],
    [undefined, null],
  ]) {
    assert.equal(customProvider({ CODEX_HOME: await codexHome(config) }), expected, JSON.stringify(config));
  }
});
