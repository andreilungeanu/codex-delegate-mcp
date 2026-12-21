import { copyFileSync, linkSync } from "node:fs";
import process from "node:process";

/** Node under another program's name, so that program's first argument is run as a script. */
export function nodeAs(file) {
  try {
    linkSync(process.execPath, file);
  } catch {
    copyFileSync(process.execPath, file);
  }
  return file;
}

/** Runs `fn` in `dir`, with Windows' lookup of programs in the current directory on, as it is by default. */
export async function inDirectory(dir, fn) {
  const cwd = process.cwd();
  const flag = process.env.NoDefaultCurrentDirectoryInExePath;
  delete process.env.NoDefaultCurrentDirectoryInExePath;
  process.chdir(dir);
  try {
    return await fn();
  } finally {
    process.chdir(cwd);
    if (flag !== undefined) process.env.NoDefaultCurrentDirectoryInExePath = flag;
  }
}
