import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";

const coreRoot = resolve(import.meta.dirname, "../../packages/zsat-core/src");

async function sourceFiles(directory) {
  const paths = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) paths.push(...(await sourceFiles(path)));
    else if (entry.name.endsWith(".mjs")) paths.push(path);
  }
  return paths;
}

test("zsat-core source has no Node built-in imports or Buffer dependency", async () => {
  const paths = await sourceFiles(coreRoot);
  const violations = [];
  for (const path of paths) {
    const source = await readFile(path, "utf8");
    if (/from\s*["']node:|import\s*["']node:|\bBuffer\b/.test(source)) violations.push(path);
  }
  assert.deepEqual(violations, []);
});
