// The developer machine runs one regtest chain at a time under a shared lock directory (with the sessions'
// REGTEST-LOCK.md beside it). Every script or test that starts bitcoind calls assertRegtestLockHeld() first, so the
// rule is kept by the code rather than by memory: the wrapper that takes the lock exports ZSAT_REGTEST_LOCK_HELD=1.
// The guard is active only where that lock's REGTEST-LOCK.md exists; elsewhere (a CI-style full check on another
// machine) it does nothing.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const DEFAULT_REGTEST_LOCK_DIR = join(homedir(), "zs-work", "session-tools-20261120", "regtest.lock");

export function assertRegtestLockHeld({ env = process.env, exists = existsSync } = {}) {
  const lockDirectory = env.ZSAT_REGTEST_LOCK_DIR || DEFAULT_REGTEST_LOCK_DIR;
  const rules = join(dirname(lockDirectory), "REGTEST-LOCK.md");
  if (!exists(rules)) return;
  if (env.ZSAT_REGTEST_LOCK_HELD === "1" && exists(lockDirectory)) return;
  throw Object.assign(
    new Error(
      `REGTEST_LOCK_NOT_HELD: this starts bitcoind. Take the shared regtest lock first (mkdir ${lockDirectory}, ` +
        `owner line; see ${rules}) and run it from the wrapper that sets ZSAT_REGTEST_LOCK_HELD=1.`,
    ),
    { code: "REGTEST_LOCK_NOT_HELD" },
  );
}
