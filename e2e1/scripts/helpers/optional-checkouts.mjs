// Checks and tests that need something outside this repository: the web front end checked out beside it, or commits
// from the internal git history. Without them the caller skips and prints the reason instead of failing.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

// The public repository holds snapshots of internal commits; this is the latest. The internal history is not published.
export const SNAPSHOT_SOURCE_COMMIT = "782fed7d6";

// The web front end's src directory: ZSAT_FRONTEND_DIR (relative to the repository root), else the sibling checkout.
export function frontendSourceRoot(env = process.env) {
  return resolve(REPO_ROOT, env.ZSAT_FRONTEND_DIR ?? "../zerosats_web", "src");
}

// False when the front end is checked out, otherwise why a check that reads it is skipped.
export function frontendSkipReason(env = process.env) {
  const source = frontendSourceRoot(env);
  if (existsSync(source)) return false;
  return (
    `requires a zerosats-web checkout next to this repo (${source} not found; ` +
    "set ZSAT_FRONTEND_DIR to use another)"
  );
}

// False when `commit` is in this checkout's git history, otherwise why a test that exports it is skipped.
export function gitCommitSkipReason(commit) {
  try {
    execFileSync("git", ["-C", REPO_ROOT, "cat-file", "-e", `${commit}^{commit}`], { stdio: "ignore" });
    return false;
  } catch {
    return (
      `requires commit ${commit} from the internal git history; this repository is a single-commit snapshot of ` +
      `internal commit ${SNAPSHOT_SOURCE_COMMIT}`
    );
  }
}
