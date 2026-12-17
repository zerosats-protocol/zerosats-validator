// M6 (design 4.3 as decided by the CTO 2026-12-01): by default a node signs DIGESTs for the earliest active stake with
// its key only; ZSAT_NODE_STAKE_TXID lists the stakes to serve, each with its own automation and state file.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDigestAutomation } from "../node-api/digest-automation.mjs";
import {
  MAX_SERVED_STAKES,
  assignStakeStateFiles,
  combineDigestAutomations,
  discardDigestStateFiles,
  parseServedStakeTxids,
  stakeStateFile,
} from "../node-api/digest-automations.mjs";
import { implementedUpgradeRuleHash } from "../../packages/zsat-core/src/params/upgrade-rule-hashes.mjs";
import { ruleVersionsFor } from "../../packages/zsat-core/src/params/rule-versions.mjs";

const RULE_VERSIONS = ruleVersionsFor("regtest");

const NODE_PK = "02".repeat(32);
const OURS = "11".repeat(32);
const SECOND = "33".repeat(32);
const STRANGER = "22".repeat(32);

function stake(stakeTxid, stakedAtHeight, nodeSignPk = NODE_PK) {
  return { stakeTxid, nodeSignPk, stakedAtHeight, unstakeCompleted: false, unstakeRequestedHeight: null };
}

function chain(stakes, height = 200) {
  const snapshot = {
    height,
    nodeLedger: {
      ruleVersions: RULE_VERSIONS,
      stakes: new Map(stakes.map((entry) => [entry.stakeTxid, entry])),
      latestDigestHeightByStakeTxid: new Map(),
      upgradeVoting: { proposals: [] },
    },
    blockRecords: new Map([[height, { hash: "bb".repeat(32) }]]),
  };
  return { snapshot, follower: { height, read: async (read) => read(snapshot) } };
}

function options(follower, sent, extra = {}) {
  return {
    secretHex: "01".repeat(32),
    publicKey: NODE_PK,
    follower,
    network: "regtest",
    genesisHash: "aa".repeat(32),
    getBlockHash: async () => "bb".repeat(32),
    buildAndBroadcast: async ({ stake: served, height, upgradeSignal }) => {
      sent.push({ stakeTxid: served.stakeTxid, height, upgradeSignal });
      return {
        txid: served.stakeTxid.replace(/^../, "ee"),
        feeRateSatPerVb: 2,
        fields: { stateRoot: "88".repeat(32) },
      };
    },
    ...extra,
  };
}

async function withDirectory(callback) {
  const directory = await mkdtemp(join(tmpdir(), "zsat-digest-stakes-"));
  try {
    await callback(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function listed(stakeTxids, files, follower, sent, extra = {}) {
  return combineDigestAutomations(
    stakeTxids.map((stakeTxid) => ({
      stakeTxid,
      automation: createDigestAutomation({
        ...options(follower, sent, extra),
        stateFile: files.get(stakeTxid),
        stakeTxid,
      }),
    })),
    { primaryStakeTxid: stakeTxids[0] },
  );
}

test("ZSAT_NODE_STAKE_TXID: unset means the default; a list is lowercase, unique and at most 8", () => {
  assert.equal(parseServedStakeTxids(undefined), null);
  assert.equal(parseServedStakeTxids("  "), null);
  assert.deepEqual(parseServedStakeTxids(` ${OURS.toUpperCase()} , ${SECOND}`), [OURS, SECOND]);
  assert.equal(MAX_SERVED_STAKES, 8);
  const nine = Array.from({ length: 9 }, (unused, index) => index.toString(16).padStart(64, "0")).join(",");
  for (const bad of [`${OURS},${OURS}`, "11", `${OURS},`, nine]) {
    assert.throws(() => parseServedStakeTxids(bad), { name: "TypeError" }, bad);
  }
  assert.equal(stakeStateFile("/var/lib/zsat/digest-state.json", SECOND), `/var/lib/zsat/digest-state-${SECOND}.json`);
});

test("one matching stake: a listed stake behaves and persists byte for byte like the default", async () => {
  await withDirectory(async (directory) => {
    const results = [];
    for (const mode of ["default", "listed"]) {
      const { follower } = chain([stake(OURS, 1)]);
      const sent = [];
      const stateFile = join(directory, `${mode}.json`);
      const automation =
        mode === "default"
          ? createDigestAutomation({ ...options(follower, sent), stateFile })
          : createDigestAutomation({ ...options(follower, sent), stateFile, stakeTxid: OURS });
      await automation.poll();
      results.push({ sent, status: automation.status, file: await readFile(stateFile, "utf8") });
    }
    assert.deepEqual(results[1], results[0]);
    assert.equal(results[0].status.stakeTxid, OURS);
    assert.equal(results[0].sent.length, 1);
  });
});

test("a stranger's stake with this node's key is never signed for unless the operator lists it", async () => {
  // The stranger staked first: the default serves the earliest matching stake, which is why operators list theirs.
  const { follower } = chain([stake(STRANGER, 1), stake(OURS, 5)]);
  const defaultSent = [];
  const byDefault = createDigestAutomation(options(follower, defaultSent));
  await byDefault.poll();
  assert.deepEqual(
    defaultSent.map((entry) => entry.stakeTxid),
    [STRANGER],
  );
  const listedSent = [];
  const onlyOurs = listed([OURS], new Map([[OURS, null]]), follower, listedSent);
  await onlyOurs.poll();
  assert.deepEqual(
    listedSent.map((entry) => entry.stakeTxid),
    [OURS],
  );
  // The default never adds a second matching stake on its own: one stake, one DIGEST.
  const { follower: laterStranger } = chain([stake(OURS, 1), stake(STRANGER, 5)]);
  const laterSent = [];
  await createDigestAutomation(options(laterStranger, laterSent)).poll();
  assert.deepEqual(
    laterSent.map((entry) => entry.stakeTxid),
    [OURS],
  );
});

test("two listed stakes keep separate state files and a failure of one does not stop the other", async () => {
  await withDirectory(async (directory) => {
    const base = join(directory, "digest-state.json");
    const files = await assignStakeStateFiles(base, [OURS, SECOND]);
    assert.equal(files.get(OURS), base);
    assert.equal(files.get(SECOND), stakeStateFile(base, SECOND));
    const { follower } = chain([stake(OURS, 1), stake(SECOND, 2), stake(STRANGER, 3)]);
    const sent = [];
    const automations = listed([OURS, SECOND], files, follower, sent);
    await automations.restore();
    await automations.poll();
    assert.deepEqual(sent.map((entry) => entry.stakeTxid).sort(), [OURS, SECOND].sort());
    assert.equal(JSON.parse(await readFile(base, "utf8")).pending.stakeTxid, OURS);
    assert.equal(JSON.parse(await readFile(files.get(SECOND), "utf8")).pending.stakeTxid, SECOND);
    assert.deepEqual((await readdir(directory)).sort(), ["digest-state.json", `digest-state-${SECOND}.json`].sort());
    const status = automations.status;
    assert.equal(status.stakeTxid, OURS);
    assert.deepEqual(
      status.servedStakes.map((entry) => [entry.listedStakeTxid, entry.state]),
      [
        [OURS, "pending"],
        [SECOND, "pending"],
      ],
    );
    // One stake's broadcast throws; the other still polls and the failure is recorded on the failing stake only.
    const { follower: next } = chain([stake(OURS, 1), stake(SECOND, 2)], 300);
    const calls = [];
    const failing = listed(
      [OURS, SECOND],
      new Map([
        [OURS, null],
        [SECOND, null],
      ]),
      next,
      calls,
      {
        buildAndBroadcast: async ({ stake: served }) => {
          calls.push(served.stakeTxid);
          if (served.stakeTxid === OURS) throw Object.assign(new Error("boom"), { code: "DIGEST_RPC_ERROR" });
          return { txid: "ef".repeat(32), feeRateSatPerVb: 2, fields: {} };
        },
      },
    );
    await failing.poll();
    assert.deepEqual(calls, [OURS, SECOND]);
    assert.equal(failing.status.servedStakes[1].state, "pending");
  });
});

test("the configured state file stays with the stake it already records, wherever that stake is listed", async () => {
  await withDirectory(async (directory) => {
    const base = join(directory, "digest-state.json");
    await writeFile(base, JSON.stringify({ version: 2, pending: { stakeTxid: SECOND, txid: "ab".repeat(32) } }), {
      mode: 0o600,
    });
    const files = await assignStakeStateFiles(base, [OURS, SECOND]);
    assert.equal(files.get(SECOND), base);
    assert.equal(files.get(OURS), stakeStateFile(base, OURS));
    // Fable review 18 H-1: a file that records an unlisted stake (a stranger's) goes to no listed stake.
    const unlisted = await assignStakeStateFiles(base, [OURS]);
    assert.equal(unlisted.get(OURS), stakeStateFile(base, OURS));
    const accepted = join(directory, "accepted.json");
    await writeFile(
      accepted,
      JSON.stringify({
        version: 2,
        accepted: { stakeTxid: STRANGER, height: 150 },
      }),
    );
    assert.deepEqual(
      [...(await assignStakeStateFiles(accepted, [OURS, SECOND]))],
      [
        [OURS, stakeStateFile(accepted, OURS)],
        [SECOND, stakeStateFile(accepted, SECOND)],
      ],
    );
    const empty = join(directory, "empty.json");
    await writeFile(empty, JSON.stringify({ version: 2, pending: null, accepted: null }));
    assert.equal((await assignStakeStateFiles(empty, [OURS, SECOND])).get(OURS), empty);
    assert.equal(
      (await assignStakeStateFiles(join(directory, "absent.json"), [SECOND])).get(SECOND),
      join(directory, "absent.json"),
    );
    assert.deepEqual([...(await assignStakeStateFiles(null, [OURS]))], [[OURS, null]]);
  });
});

test("discarding the DIGEST state removes every stake's state file and nothing else", async () => {
  await withDirectory(async (directory) => {
    const base = join(directory, "digest-state.json");
    await discardDigestStateFiles(base);
    await discardDigestStateFiles(join(directory, "missing", "digest-state.json"));
    const kept = ["digest-state-notes.json", `other-${OURS}.json`, `digest-state-${OURS}.json.bak`, "relay.json"];
    for (const name of ["digest-state.json", `digest-state-${OURS}.json`, `digest-state-${STRANGER}.json`, ...kept]) {
      await writeFile(join(directory, name), "{}");
    }
    await discardDigestStateFiles(base);
    assert.deepEqual((await readdir(directory)).sort(), kept.sort());
  });
});

test("a listed stake that is not an active stake of this key is logged and skipped", async () => {
  const { follower } = chain([stake(OURS, 1), stake(SECOND, 2, "03".repeat(32))]);
  const sent = [];
  const logs = [];
  const automations = listed(
    [SECOND, OURS],
    new Map([
      [SECOND, null],
      [OURS, null],
    ]),
    follower,
    sent,
    {
      log: (line) => logs.push(line),
    },
  );
  await automations.poll();
  assert.deepEqual(
    sent.map((entry) => entry.stakeTxid),
    [OURS],
  );
  assert.equal(automations.status.servedStakes[0].state, "no_stake");
  assert.match(logs.join("\n"), new RegExp(`listed STAKE ${SECOND} is not an active stake of this node signing key`));
});

test("the upgrade signal goes out with the DIGEST of every listed stake", async () => {
  const { follower } = chain([stake(OURS, 1), stake(SECOND, 2)]);
  const sent = [];
  const automations = listed(
    [OURS, SECOND],
    new Map([
      [OURS, null],
      [SECOND, null],
    ]),
    follower,
    sent,
    {
      upgradeSignalSetting: { lane: "normal", V: 2, ruleHash: implementedUpgradeRuleHash(2) },
    },
  );
  await automations.poll();
  assert.equal(sent.length, 2);
  for (const entry of sent) assert.equal(entry.upgradeSignal?.V, 2, entry.stakeTxid);
});

// Fable review 18 H-1: a state file whose DIGESTs belong to another stake. Before the fix the automation took the other
// stake's accepted DIGEST for its own stake's, found it "reorged" (its stake has no DIGEST) and re-issued it from the
// spent inputs every block, so the stake it serves never got a DIGEST.
const OLD_STAKE = "44".repeat(32);

async function writeRecordedState(file, record) {
  await writeFile(
    file,
    `${JSON.stringify({
      version: 2,
      network: "regtest",
      genesisHash: "aa".repeat(32),
      tipHeight: 200,
      tipHash: "bb".repeat(32),
      attemptedHeights: [150],
      pending: null,
      accepted: null,
      ...record,
    })}\n`,
    { mode: 0o600 },
  );
}

const otherAccepted = {
  accepted: {
    height: 150,
    stakeTxid: OLD_STAKE,
    txid: "e1".repeat(32),
    fields: { stateRoot: "77".repeat(32) },
  },
};
const otherPending = {
  pending: {
    height: 199,
    lastAttemptTip: 199,
    stakeTxid: OLD_STAKE,
    txid: "e2".repeat(32),
    replacement: { fundingRow: { txid: "f1".repeat(32), vout: 0 } },
    fields: { stateRoot: "77".repeat(32) },
  },
};

// Polls twice at the tip, then once more after the ledger accepted the DIGEST: the served stake gets exactly one fresh
// DIGEST (no replacement of the other stake's) and the file ends up recording that DIGEST for the served stake.
async function assertServesOnlyItsOwnStake({ stakes, recorded, served = OURS, extra = {} }) {
  await withDirectory(async (directory) => {
    const stateFile = join(directory, "digest-state.json");
    await writeRecordedState(stateFile, recorded);
    const { snapshot, follower } = chain(stakes);
    snapshot.nodeLedger.latestDigestHeightByStakeTxid.set(OLD_STAKE, 150);
    const sent = [];
    const recovered = [];
    const logs = [];
    const automation = createDigestAutomation({
      ...options(follower, sent),
      stateFile,
      recoverPendingInputs: async (pending) => {
        recovered.push(pending.txid);
        return false;
      },
      isTransactionKnown: async () => true,
      buildAndBroadcast: async ({ stake: target, height, replacementOf }) => {
        sent.push({
          stakeTxid: target.stakeTxid,
          height,
          replacementOf: replacementOf?.txid ?? null,
        });
        return {
          txid: "ed".repeat(32),
          feeRateSatPerVb: 2,
          fields: { stateRoot: "88".repeat(32) },
        };
      },
      log: (line) => logs.push(line),
      ...extra,
    });
    await automation.restore();
    await automation.poll();
    await automation.poll();
    assert.deepEqual(sent, [{ stakeTxid: served, height: 200, replacementOf: null }]);
    assert.deepEqual(recovered, recorded.pending ? [recorded.pending.txid] : []);
    assert.match(logs.join("\n"), new RegExp(`discarded DIGEST state recorded for STAKE ${OLD_STAKE}`));
    snapshot.height = 201;
    snapshot.blockRecords.set(201, { hash: "cc".repeat(32) });
    snapshot.nodeLedger.latestDigestHeightByStakeTxid.set(served, 200);
    await automation.poll();
    assert.equal(sent.length, 1);
    assert.equal(automation.status.state, "ready");
    const saved = JSON.parse(await readFile(stateFile, "utf8"));
    assert.equal(saved.pending, null);
    assert.equal(saved.accepted.stakeTxid, served);
    assert.equal(saved.accepted.txid, "ed".repeat(32));
  });
}

test("H-1: a listed stake ignores a state file recorded for a stranger's stake", async () => {
  // The stranger staked first with this key; the node served it until the operator listed its own stake.
  const stakes = [stake(OLD_STAKE, 1), stake(OURS, 5)];
  for (const recorded of [otherAccepted, otherPending]) {
    await assertServesOnlyItsOwnStake({
      stakes,
      recorded,
      extra: { stakeTxid: OURS },
    });
  }
  // And the file itself is left alone: the listed stake gets a file of its own.
  await withDirectory(async (directory) => {
    const base = join(directory, "digest-state.json");
    await writeRecordedState(base, otherAccepted);
    const before = await readFile(base, "utf8");
    const files = await assignStakeStateFiles(base, [OURS]);
    const { follower } = chain(stakes);
    const sent = [];
    const automations = listed([OURS], files, follower, sent);
    await automations.restore();
    await automations.poll();
    assert.deepEqual(
      sent.map((entry) => entry.stakeTxid),
      [OURS],
    );
    assert.equal(await readFile(base, "utf8"), before);
    assert.equal(JSON.parse(await readFile(stakeStateFile(base, OURS), "utf8")).pending.stakeTxid, OURS);
  });
});

test("H-1: after NODE_KEY_REPLACE the new key's stake does not inherit the old key's DIGESTs", async () => {
  // The old stake names the old key; the default automation now runs with the new key (NODE_PK).
  const stakes = [stake(OLD_STAKE, 1, "03".repeat(32)), stake(OURS, 180)];
  for (const recorded of [otherAccepted, otherPending]) {
    await assertServesOnlyItsOwnStake({ stakes, recorded });
  }
});

test("H-1: unstaking and restaking with the same key starts the new stake afresh", async () => {
  const unstaked = {
    ...stake(OLD_STAKE, 1),
    unstakeCompleted: true,
    unstakeRequestedHeight: 170,
  };
  const stakes = [unstaked, stake(OURS, 180)];
  for (const recorded of [otherAccepted, otherPending]) {
    await assertServesOnlyItsOwnStake({ stakes, recorded });
  }
});

test("H-1: an accepted DIGEST of the served stake is still re-issued when a reorg drops it", async () => {
  await withDirectory(async (directory) => {
    const stateFile = join(directory, "digest-state.json");
    await writeRecordedState(stateFile, {
      accepted: { ...otherAccepted.accepted, stakeTxid: OURS },
    });
    const { follower } = chain([stake(OURS, 1)]);
    const sent = [];
    const automation = createDigestAutomation({
      ...options(follower, sent),
      stateFile,
      buildAndBroadcast: async ({ stake: target, replacementOf, reorg }) => {
        sent.push({
          stakeTxid: target.stakeTxid,
          replacementOf: replacementOf?.txid ?? null,
          reorg,
        });
        return { txid: "ed".repeat(32), feeRateSatPerVb: 2, fields: {} };
      },
    });
    await automation.restore();
    await automation.poll();
    assert.deepEqual(sent, [{ stakeTxid: OURS, replacementOf: "e1".repeat(32), reorg: true }]);
  });
});
