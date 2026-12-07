import test from "node:test";
import assert from "node:assert/strict";
import { findNodeOnlyUses } from "../scripts/check-browser-entry.mjs";

test("Node-only globals and node:* imports are found", () => {
  const source = [
    'const bytes = Buffer.from(hex, "hex");',
    "const home = process.env.HOME;",
    'const fs = require("fs");',
    "const here = __dirname;",
    "global.x = 1;",
    "setImmediate(run);",
    'import { readFile } from "node:fs/promises";',
    'const os = await import("node:os");',
  ].join("\n");
  assert.deepEqual(
    findNodeOnlyUses(source).map(({ line, name }) => `${line} ${name}`),
    [
      "1 Buffer",
      "2 process",
      "3 require",
      "4 __dirname/__filename",
      "5 global",
      "6 setImmediate",
      "7 a node:* import",
      "8 a node:* import",
    ],
  );
});

test("comments, method calls and look-alike names are not Node-only uses", () => {
  const source = [
    "// Buffer does not exist in the browser",
    "/* process.env and",
    "   require() */",
    'const script = protocol.require("treasuryScriptHex");',
    "const value = globalThis.crypto;",
    'const url = "https://example.invalid"; // Buffer',
    "const subprocess = run.process.id;",
  ].join("\n");
  assert.deepEqual(findNodeOnlyUses(source), []);
});
