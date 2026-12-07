import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertRegtestLockHeld } from "../scripts/helpers/regtest-lock-guard.mjs";

const PROCESSES_URL = new URL("./helpers/regtest-processes.mjs", import.meta.url).href;

test("bitcoind-starting checks need the shared regtest lock where its rules exist, and only there", async () => {
  const tools = await mkdtemp(join(tmpdir(), "regtest-lock-guard-"));
  try {
    const lock = join(tools, "regtest.lock");
    const notHeld = { code: "REGTEST_LOCK_NOT_HELD" };
    // No REGTEST-LOCK.md beside the lock directory: not the shared machine (a CI-style run); nothing is required.
    assert.doesNotThrow(() => assertRegtestLockHeld({ env: { ZSAT_REGTEST_LOCK_DIR: lock } }));
    await writeFile(join(tools, "REGTEST-LOCK.md"), "rules\n");
    assert.throws(() => assertRegtestLockHeld({ env: { ZSAT_REGTEST_LOCK_DIR: lock } }), notHeld);
    assert.throws(
      () => assertRegtestLockHeld({ env: { ZSAT_REGTEST_LOCK_DIR: lock, ZSAT_REGTEST_LOCK_HELD: "1" } }),
      notHeld,
    );
    await mkdir(lock);
    assert.throws(() => assertRegtestLockHeld({ env: { ZSAT_REGTEST_LOCK_DIR: lock } }), notHeld);
    assert.doesNotThrow(() =>
      assertRegtestLockHeld({ env: { ZSAT_REGTEST_LOCK_DIR: lock, ZSAT_REGTEST_LOCK_HELD: "1" } }),
    );
    // The slow tests' findBitcoind refuses before it looks for bitcoind.
    const env = { PATH: process.env.PATH, HOME: process.env.HOME };
    const guarded = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const { findBitcoind } = await import(${JSON.stringify(PROCESSES_URL)});
         try { await findBitcoind(); console.log("ran"); } catch (error) { console.log(error.code); }`,
      ],
      { encoding: "utf8", env: { ...env, ZSAT_REGTEST_LOCK_DIR: join(tools, "regtest.lock.absent") } },
    );
    assert.equal(guarded.stdout.trim(), "REGTEST_LOCK_NOT_HELD");
  } finally {
    await rm(tools, { recursive: true, force: true });
  }
});

// Every file that starts a regtest bitcoind goes through the guard: it calls assertRegtestLockHeld (or the Python
// assert_regtest_lock_held), or gets bitcoind from findBitcoind in helpers/regtest-processes.mjs.
test("every script and test that passes -regtest to bitcoind checks the lock", async () => {
  const roots = [
    new URL("./", import.meta.url),
    new URL("./helpers/", import.meta.url),
    new URL("../scripts/", import.meta.url),
  ];
  const unguarded = [];
  for (const root of roots) {
    for (const name of await readdir(root)) {
      if (!/\.(mjs|py)$/.test(name) || name === "regtest-lock-guard.test.mjs") continue;
      const source = await readFile(new URL(name, root), "utf8");
      if (!/["']-regtest(=1)?["']/.test(source)) continue;
      const usesSharedFind =
        source.includes('from "./helpers/regtest-processes.mjs"') && /\bfindBitcoind\b/.test(source);
      const guarded = /assertRegtestLockHeld\(\)|assert_regtest_lock_held\(\)/.test(source) || usesSharedFind;
      if (!guarded) unguarded.push(new URL(name, root).pathname);
    }
  }
  assert.deepEqual(unguarded, []);
});
