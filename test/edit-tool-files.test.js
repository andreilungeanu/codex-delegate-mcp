import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { mkdtemp } from "./fixtures/temp-dir.mjs";
import {
  normalizeEditToolFiles,
  pathsFromFileChangeItem,
} from "../src/edit-tool-files.js";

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

test("normalizeEditToolFiles relativizes and dedupes", () => {
  const workspace = path.resolve("/repo");
  const files = normalizeEditToolFiles(
    [
      path.join(workspace, "src", "a.js"),
      path.join(workspace, "src", "a.js"),
      path.join(workspace, "src", "b.js"),
    ],
    workspace
  );
  assert.deepEqual(files, ["src/a.js", "src/b.js"]);
});

test("normalizeEditToolFiles keeps a workspace file named '..env' relative", async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), "cdm-dotdot-"));
  const dotdot = path.join(workspace, "..env");
  await writeFile(dotdot, "x", "utf8");
  const outside = path.join(path.dirname(workspace), "a.js");
  assert.deepEqual(normalizeEditToolFiles([dotdot, outside], workspace), ["..env", outside]);
});
