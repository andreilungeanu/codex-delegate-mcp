import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { mkdtemp } from "./fixtures/temp-dir.mjs";
import {
  normalizeAgentReportedFiles,
  pathsFromFileChangeItem,
} from "../src/agent-reported-files.js";

test("pathsFromFileChangeItem extracts path strings", () => {
  assert.deepEqual(
    pathsFromFileChangeItem({
      type: "file_change",
      changes: [
        { path: "C:\\tmp\\a.txt", kind: "add" },
        { path: "C:\\tmp\\b.txt", kind: "update" },
        { path: "  ", kind: "add" },
        { kind: "delete" },
      ],
    }),
    ["C:\\tmp\\a.txt", "C:\\tmp\\b.txt"]
  );
  assert.deepEqual(pathsFromFileChangeItem(null), []);
  assert.deepEqual(pathsFromFileChangeItem({ changes: "nope" }), []);
});

test("a renamed file is listed under both its names", () => {
  const workspace = path.resolve("/repo");
  const [from, to] = [path.join(workspace, "old.txt"), path.join(workspace, "src", "new name #1.txt")];
  const renamed = (uri) => pathsFromFileChangeItem({ changes: [{ path: from, kind: "update", move_path_uri: uri }] });

  const paths = renamed(`env://local${pathToFileURL(to).pathname}`);
  assert.deepEqual(paths, [from, to]);
  assert.deepEqual(normalizeAgentReportedFiles(paths, workspace), ["old.txt", "src/new name #1.txt"]);

  for (const unusable of [undefined, null, 7, "", "env://local", "env://local/", "https://example.com/x", "env://local/%E0%A4%A"]) {
    assert.deepEqual(renamed(unusable), [from], String(unusable));
  }
});

test("a file renamed on a network share keeps its server and share", { skip: process.platform !== "win32" }, () => {
  const change = { path: "\\\\server\\share\\a.txt", kind: "update", move_path_uri: "env://local//server/share/b%20c.txt" };
  assert.deepEqual(pathsFromFileChangeItem({ changes: [change] }), ["\\\\server\\share\\a.txt", "\\\\server\\share\\b c.txt"]);
});

test("normalizeAgentReportedFiles relativizes and dedupes", () => {
  const workspace = path.resolve("/repo");
  const files = normalizeAgentReportedFiles(
    [
      path.join(workspace, "src", "a.js"),
      path.join(workspace, "src", "a.js"),
      path.join(workspace, "src", "b.js"),
    ],
    workspace
  );
  assert.deepEqual(files, ["src/a.js", "src/b.js"]);
});

test("normalizeAgentReportedFiles keeps a workspace file named '..env' relative", async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), "cdm-dotdot-"));
  const dotdot = path.join(workspace, "..env");
  await writeFile(dotdot, "x", "utf8");
  const outside = path.join(path.dirname(workspace), "a.js");
  assert.deepEqual(normalizeAgentReportedFiles([dotdot, outside], workspace), ["..env", outside]);
});
