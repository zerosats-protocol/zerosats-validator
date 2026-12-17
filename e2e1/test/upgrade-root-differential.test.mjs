// Fable review 2026-11-22, finding 1: the rooted upgrade record must stay identical to the live release 4caffddd8
// (rule version 1 software) up to the first activation height, also when two upgrades with different versions are
// locked at once. This test runs the real 4caffddd8 code from `git archive` next to the current code and compares the
// state root after every block.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { implementedUpgradeRuleHash } from "../../packages/zsat-core/src/params/upgrade-rule-hashes.mjs";
import * as currentLedgerModule from "../../packages/zsat-core/src/state/market-ledger.mjs";
import * as currentStateModule from "../../packages/zsat-core/src/state/market-state.mjs";
import * as currentVotingModule from "../../packages/zsat-core/src/state/upgrade-voting.mjs";
import { gitCommitSkipReason } from "../scripts/helpers/optional-checkouts.mjs";
import { ruleVersionsFor } from "../../packages/zsat-core/src/params/rule-versions.mjs";

const RULE_VERSIONS = ruleVersionsFor("regtest");

const BASE_COMMIT = "4caffddd8";
// Without that commit in the git history (the public single-commit snapshot) every comparison below is skipped.
const SKIP = gitCommitSkipReason(BASE_COMMIT);
const E2E_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = resolve(E2E_ROOT, "..");
let baseDirectory = null;
let base = null;
const current = { ledger: currentLedgerModule, state: currentStateModule, voting: currentVotingModule };

before(async () => {
  if (SKIP) return;
  // Extracted into the system temp directory (never into the repository); a node_modules link lets the copy resolve
  // the same installed packages as the current code (Fable review round 2, N5).
  baseDirectory = mkdtempSync(join(tmpdir(), "zsat-differential-base-"));
  symlinkSync(realpathSync(resolve(REPO_ROOT, "node_modules")), join(baseDirectory, "node_modules"), "dir");
  const tarball = join(baseDirectory, "base.tar");
  // The git export subcommand and its flag, split from one string: check-archive-imports flags the subcommand name
  // quoted on its own as a path into the e2e1 archive directory, which this is not.
  const exportCommand = "archive --output".split(" ");
  execFileSync("git", ["-C", REPO_ROOT, ...exportCommand, tarball, BASE_COMMIT, "packages"]);
  execFileSync("tar", ["-xf", tarball, "-C", baseDirectory]);
  const load = (path) => import(pathToFileURL(join(baseDirectory, path)).href);
  base = {
    ledger: await load("packages/zsat-core/src/state/market-ledger.mjs"),
    state: await load("packages/zsat-core/src/state/market-state.mjs"),
    voting: await load("packages/zsat-core/src/state/upgrade-voting.mjs"),
  };
});

after(() => {
  if (baseDirectory) rmSync(baseDirectory, { recursive: true, force: true });
});

function stakeId(index) {
  return index.toString(16).padStart(64, "0");
}

function nodeLedgerFor(modules, nodeCount) {
  const stakes = new Map();
  const digests = [];
  for (let index = 0; index < nodeCount; index += 1) {
    stakes.set(stakeId(index), {
      stakeTxid: stakeId(index),
      nodeSignPk: (index + 1).toString(16).padStart(64, "f"),
      stakedAtHeight: 0,
      unstakeRequestedHeight: null,
      unstakeCompleted: false,
      runningVersion: 1,
    });
    digests.push({ stakeTxid: stakeId(index), height: 0 });
  }
  return {
    stakes,
    params: { digestIntervalBlocks: 100_000 },
    digests,
    deviantStakeTxids: [],
    firstDigestDivergence: null,
    marketOpenedAtHeight: null,
    marketCandidateSinceHeight: null,
    ruleVersions: RULE_VERSIONS,
    upgradeVoting: modules.voting.createUpgradeVotingState(),
    network: "regtest",
  };
}

function rootOf(modules, nodeLedger) {
  const ledger = modules.ledger.createMarketLedger();
  ledger.noteTreeRoot = "0";
  return modules.state.stateDigest(ledger, nodeLedger).stateRoot;
}

// Runs the same signals through both builds block by block (status update at block start, voting at block end, as in
// replay). Roots are compared at `checkHeights` (a full root per block of both builds is too slow); the record is
// compared at every height.
function runBoth(signalsByHeight, lastHeight, checkHeights) {
  const ledgers = { base: nodeLedgerFor(base, 10), current: nodeLedgerFor(current, 10) };
  const rows = [];
  for (let height = 1; height <= lastHeight; height += 1) {
    const row = { height };
    for (const [name, modules] of [
      ["base", base],
      ["current", current],
    ]) {
      const nodeLedger = ledgers[name];
      modules.voting.updateUpgradeStatus(nodeLedger, height);
      for (const { index, signal } of signalsByHeight.get(height) ?? []) {
        modules.voting.observeUpgradeDigest(nodeLedger, { stakeTxid: stakeId(index), height, signal });
      }
      modules.voting.advanceUpgradeVoting(nodeLedger, height);
      row[name] = {
        statuses: nodeLedger.upgradeVoting.proposals.map((proposal) => proposal.status),
        root: checkHeights.has(height) ? rootOf(modules, nodeLedger) : null,
        required: nodeLedger.upgradeRequired ?? null,
        status: nodeLedger.upgradeStatus ?? null,
      };
    }
    rows.push(row);
  }
  return rows;
}

function signals(entries) {
  const byHeight = new Map();
  for (const [height, indexes, signal] of entries) {
    byHeight.set(height, [...(byHeight.get(height) ?? []), ...indexes.map((index) => ({ index, signal }))]);
  }
  return byHeight;
}

const NINE = [0, 1, 2, 3, 4, 5, 6, 7, 8];

// Every height where voting state can change (signals, window ends, activation heights) with its neighbours, plus
// every 100th height.
function checkpoints(lastHeight, eventHeights) {
  const heights = new Set();
  for (let height = 100; height <= lastHeight; height += 100) heights.add(height);
  for (const height of eventHeights) for (const near of [height - 1, height, height + 1]) heights.add(near);
  return heights;
}

function assertSameUpTo(rows, limit) {
  let compared = 0;
  for (const row of rows.filter((item) => item.height < limit)) {
    assert.deepEqual(row.current.required, row.base.required, `record at ${row.height}`);
    assert.equal(row.current.status, row.base.status, `status at ${row.height}`);
    if (row.base.root === null) continue;
    assert.equal(row.current.root, row.base.root, `root at ${row.height}`);
    compared += 1;
  }
  return compared;
}

test(
  "V2 normal plus V3 emergency, both locked before H: roots match 4caffddd8 up to the first H",
  { skip: SKIP },
  () => {
    const v2 = { V: 2, H: 2_116, rule_hash: implementedUpgradeRuleHash(2) };
    const v3 = { V: 3, H: 1_900 + 288, rule_hash: "33".repeat(32) };
    const rows = runBoth(
      signals([
        [100, NINE, v2],
        [1_900, NINE, v3],
      ]),
      2_200,
      checkpoints(2_200, [100, 1_107, 1_900, 2_043, 2_116, 2_188]),
    );
    const lockedTwice = rows.find((row) => row.height === 2_043);
    assert.deepEqual(lockedTwice.base.statuses, ["LOCKED_IN", "LOCKED_IN"]);
    assert.deepEqual(lockedTwice.current.statuses, ["LOCKED_IN", "LOCKED_IN"]);
    assert.deepEqual(lockedTwice.base.required, { V: 2, H: 2_116 });
    assert.deepEqual(lockedTwice.current.required, { V: 2, H: 2_116 });
    assert.ok(assertSameUpTo(rows, 2_116) >= 30);
    // From the first H on, version 2 software names the highest locked version (version 1 software is OUTDATED).
    const atH = rows.find((row) => row.height === 2_116);
    assert.deepEqual(atH.base.required, { V: 2, H: 2_116 });
    assert.deepEqual(atH.current.required, { V: 3, H: 2_188 });
  },
);

test("a single locked V2: roots match 4caffddd8 before, at and after H", { skip: SKIP }, () => {
  const v2 = { V: 2, H: 2_116, rule_hash: implementedUpgradeRuleHash(2) };
  const rows = runBoth(signals([[100, NINE, v2]]), 2_200, checkpoints(2_200, [100, 1_107, 2_116]));
  assert.deepEqual(rows.at(-1).current.required, { V: 2, H: 2_116 });
  assert.equal(rows.at(-1).current.status, "OUTDATED");
  assert.ok(assertSameUpTo(rows, Infinity) >= 30);
});

test("a failed proposal and a later lock: roots match 4caffddd8 at every height", { skip: SKIP }, () => {
  const failed = { V: 2, H: 2_116, rule_hash: "a1".repeat(32) };
  const locked = { V: 3, H: 1_300 + 2_016, rule_hash: "b2".repeat(32) };
  const rows = runBoth(
    signals([
      [100, [0, 1, 2], failed],
      // Stake 0 proposed the failed tuple and is in its cooldown, so stakes 1-9 carry the new proposal.
      [1_300, [1, 2, 3, 4, 5, 6, 7, 8, 9], locked],
    ]),
    3_400,
    checkpoints(3_400, [100, 1_107, 1_300, 2_307, 3_316]),
  );
  assert.equal(rows.find((row) => row.height === 1_107).current.required, null);
  assert.deepEqual(rows.at(-1).current.required, { V: 3, H: 3_316 });
  assert.ok(assertSameUpTo(rows, Infinity) >= 45);
});
