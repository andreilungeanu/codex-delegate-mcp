import process from "node:process";
import { existsSync } from "node:fs";
import path from "node:path";

// Windows looks a program named without a path up in the child's directory before PATH, and that is
// the project a host opened or the workspace: files nobody here vouched for.

/** One of Windows' own programs. @param {string} file */
export function system32(file) {
  return path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", file);
}

/** The first `file` in PATH's absolute directories, or null. @param {string} file @returns {string | null} */
export function fileOnPath(file) {
  for (const entry of (process.env.PATH ?? "").split(path.delimiter)) {
    const dir = entry.trim().replace(/^"(.*)"$/, "$1");
    if (path.isAbsolute(dir) && existsSync(path.join(dir, file))) return path.join(dir, file);
  }
  return null;
}
