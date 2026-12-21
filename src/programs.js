import process from "node:process";
import { execFile } from "node:child_process";
import { accessSync, constants, lstatSync, statSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Runs a program to its end for its text output, with no console window.
 *
 * @param {string} command
 * @param {string[]} args
 * @param {import("node:child_process").ExecFileOptions} [options]
 */
export function runProgram(command, args, options) {
  // SIGKILL: SIGTERM is catchable and would outlive the timeout.
  return execFileAsync(command, args, { encoding: "utf8", windowsHide: true, killSignal: "SIGKILL", ...options });
}

// Windows looks a program named without a path up in the child's directory before PATH, and that is
// the project a host opened or the workspace: files nobody here vouched for.

/** One of Windows' own programs. @param {string} file */
export function system32(file) {
  return path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", file);
}

/** Every program named `file` in PATH's absolute directories, in PATH order. @param {string} file @param {NodeJS.ProcessEnv} [env] */
export function programsOnPath(file, env = process.env) {
  return (env.PATH ?? "")
    .split(path.delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
    .filter((dir) => path.isAbsolute(dir))
    .map((dir) => path.join(dir, file))
    .filter(isProgram);
}

/** @param {string} file */
function isProgram(file) {
  try {
    // lstat: stat refuses a Microsoft Store alias (EACCES), which runs like any other program.
    if (process.platform === "win32") return !lstatSync(file).isDirectory();
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}
