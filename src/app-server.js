import { spawn } from "node:child_process";
import { stopChild } from "./proc.js";
import { VERSION } from "./version.js";

/**
 * One request to `codex app-server`, no model call. The server is experimental in Codex's help, so
 * anything but a well-formed answer is null. It exits once stdin closes; the kill is for one that hangs.
 *
 * @param {{ command?: string | null, commandArgs?: string[], method: string, params?: any, timeoutMs?: number }} options
 * @returns {Promise<any | null>}
 */
export async function askAppServer({ command, commandArgs = [], method, params, timeoutMs = 10_000 }) {
  if (!command) return null;
  let child;
  try {
    child = spawn(command, [...commandArgs, "app-server"], {
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
      shell: false,
    });
  } catch {
    return null;
  }
  return new Promise((resolve) => {
    let buffer = "";
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.stdin.end(); } catch {}
      resolve(value);
    };
    const send = (message) => {
      try { child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`); } catch {}
    };
    const timer = setTimeout(() => {
      finish(null);
      stopChild(child).catch(() => {});
    }, timeoutMs);
    child.on("error", () => finish(null));
    child.on("exit", () => finish(null));
    // Out of file handles, spawn makes no pipes and reports the error next.
    if (!child.stdin) return;
    child.stdin.on("error", () => {});
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.id === 1) {
          if (message.error) return finish(null);
          send({ method: "initialized" });
          send({ id: 2, method, params });
        } else if (message.id === 2) {
          finish(message.error ? null : message.result ?? null);
        }
      }
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "codex-delegate-mcp", version: VERSION } } });
  });
}
