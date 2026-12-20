import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { mkdtemp } from "./temp-dir.mjs";

/** A CODEX_HOME holding `config`, or no config.toml when it is undefined. */
export async function codexHome(config) {
  const home = await mkdtemp(path.join(tmpdir(), "cdm-home-"));
  if (config !== undefined) await writeFile(path.join(home, "config.toml"), config);
  return home;
}
