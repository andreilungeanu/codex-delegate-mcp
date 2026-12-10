import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PKG_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");

function readVersion() {
  return JSON.parse(readFileSync(PKG_PATH, "utf8")).version;
}

// Captured once, for the MCP identity and icon URLs sent at connect.
export const VERSION = readVersion();

// Read fresh for doctor: /reload-plugins does not restart the server, so the constant goes stale
// after an in-place upgrade, just when doctor confirms it. The running code stays old until a restart.
export function readPackageVersion() {
  try {
    return readVersion();
  } catch {
    return VERSION;
  }
}
