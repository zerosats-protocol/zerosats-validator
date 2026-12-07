import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { findRepeatedByteSecretLiterals, scanSourceRoots } from "../scripts/check-production-secrets.mjs";
import { frontendSkipReason, frontendSourceRoot } from "../scripts/helpers/optional-checkouts.mjs";

test("repeated-byte secret scanner detects the fixed test view-secret pattern", async () => {
  const directory = await mkdtemp(join(tmpdir(), "zerosats-secret-scan-"));
  try {
    const file = join(directory, "module.mjs");
    await writeFile(file, `const leakedViewSecret = '${"ab".repeat(32)}';\n`);
    assert.deepEqual(await findRepeatedByteSecretLiterals([file]), [{ file, byte: "ab" }]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("production runtime sources contain no repeated-byte secret literals", async () => {
  const root = resolve(import.meta.dirname, "..");
  assert.deepEqual(await scanSourceRoots([join(root, "src"), join(root, "wallet-api")]), []);
});

test("web front end sources contain no repeated-byte secret literals", { skip: frontendSkipReason() }, async () => {
  assert.deepEqual(await scanSourceRoots([frontendSourceRoot()]), []);
});
