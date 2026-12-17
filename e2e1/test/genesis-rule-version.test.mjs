// Mainnet's chain starts at rule version 4, which contains every rule of version 3: the version 3 opening checks
// protect its upgrade channel from the first block. The test networks still start at version 1 and read a version 4
// header as software without version 4 does. Replays here run the regtest network with mainnet's rule versions, because
// a mainnet replay needs the launch parameters.
import test from "node:test";
import assert from "node:assert/strict";
import { GENESIS_RULE_VERSION, NETWORK_MINT_PARAMETERS } from "../../packages/zsat-core/src/params/consensus.mjs";
import { PHASE_TWO_BLOCKERS } from "../../packages/zsat-core/src/params/launch-phase.mjs";
import { ruleVersionsFor, ruleVersionsOf } from "../../packages/zsat-core/src/params/rule-versions.mjs";
import { setPayloadRuleVersion } from "../../packages/zsat-core/src/encoding/payload-envelope.mjs";
import { ruleDocumentsStatusField } from "../../packages/zsat-core/src/rules/rule-documents.mjs";
import { createMarketLedger, registerMarketListing } from "../../packages/zsat-core/src/state/market-ledger.mjs";
import { statusRuleState } from "../../packages/zsat-core/src/status-view-raw.mjs";
import {
  advanceUpgradeVoting,
  createUpgradeVotingState,
  observeUpgradeDigest,
} from "../../packages/zsat-core/src/state/upgrade-voting.mjs";
import { createCancelPayload } from "../src/market-payload.mjs";
import { getNodeUpgradeStatus } from "../../packages/zsat-core/src/state/upgrade-enforcement.mjs";
import { buildCommitmentSources, createChainFollower } from "../node-api/chain-follower.mjs";
import { digestFieldsForTip, parseUpgradeSignalSetting, planUpgradeSignal } from "../node-api/digest-automation.mjs";
import { nodeUpgradeView } from "../node-api/views.mjs";
import { payloadRuleVersionForBuild } from "../wallet-api/payload-rule-guard.mjs";
import { setWalletNetwork } from "../wallet-api/wallet-network.mjs";
import { isWalletLaunchPhase, isWalletPhaseTwoOpen, isWalletRuleVersion } from "../wallet-api/wallet-network-rules.mjs";
import { createMarketChainStateForTesting, replayMarketBlocksForTesting } from "./helpers/market-replay-testing.mjs";
import { blockSourceFor, chainOf, config, verifyMint } from "./helpers/node-api-fixture.mjs";

const MAINNET = ruleVersionsFor("mainnet");
const OUTPUTS = [{ sats: 1, scriptHex: "51" }];
const LISTING = "a1".repeat(32);
const RULE_HASH = "44".repeat(32);
const START = NETWORK_MINT_PARAMETERS.signet.mintStartHeight;
const id = (index) => index.toString(16).padStart(64, "0");

function cancelTx(ruleVersion) {
  const previous = setPayloadRuleVersion(ruleVersion);
  try {
    const { payloadHex } = createCancelPayload({ listingTxid: LISTING, lotIndexes: [0], outputs: OUTPUTS });
    return {
      txid: "42".repeat(32),
      inputs: [{ txid: LISTING, vout: 0 }],
      outputs: OUTPUTS,
      marketPayloadHex: payloadHex,
    };
  } finally {
    setPayloadRuleVersion(previous);
  }
}

async function replayCancel(headerVersion, ruleVersions) {
  const initialLedger = createMarketLedger();
  initialLedger.mintedAtomic = 1000n;
  initialLedger.circulatingAtomic = 1000n;
  const { listing } = registerMarketListing(initialLedger, {
    listingTxid: LISTING,
    lots: [{ valueAtomic: "1000", unitPriceSats: 10, anchorScriptHex: "51" }],
    sellerRefundPk: "3",
    sellerRefundViewPkHex: "04".repeat(32),
    sellerRecognitionCiphertextHex: "00".repeat(176),
  });
  listing.lots[0].confirmedHeight = 1;
  initialLedger.rawUtxos.set(`${LISTING}:0`, { sats: 330n, scriptHex: "51" });
  const result = await replayMarketBlocksForTesting({
    initialLedger,
    ruleVersions,
    blocks: [{ height: 2, transactions: [cancelTx(headerVersion)] }],
  });
  return { ...result, cancel: result.events.find((event) => event.txid === "42".repeat(32)) };
}

// Ten active stakes on signet; `ruleVersions` overrides the network's.
function votingLedger(ruleVersions = ruleVersionsFor("signet")) {
  const stakes = new Map();
  for (let index = 0; index < 10; index += 1) {
    stakes.set(id(index), {
      stakeTxid: id(index),
      nodeSignPk: (index + 1).toString(16).padStart(64, "f"),
      stakedAtHeight: START,
      unstakeRequestedHeight: null,
      unstakeCompleted: false,
    });
  }
  return {
    stakes,
    params: { digestIntervalBlocks: 144 },
    digests: [],
    deviantStakeTxids: [],
    upgradeVoting: createUpgradeVotingState(),
    network: "signet",
    ruleVersions,
  };
}

const CONTEXT = { network: "signet", mintStartHeight: START, mintSoldOutHeight: null };
function open(ledger, index, height, V) {
  const signal = { V, H: height + 288, rule_hash: RULE_HASH };
  observeUpgradeDigest(ledger, { stakeTxid: id(index), height, signal }, CONTEXT);
  return ledger.upgradeVoting.proposals.some(
    (proposal) => proposal.version === V && proposal.activationHeight === height + 288,
  );
}

// First in this file: nothing has named the wallet's network yet.
test("no network is assumed: not for a wallet that has not named one, nor for a ledger without rule versions", () => {
  const unset = { message: "call setWalletNetwork(network) once at startup before building transactions" };
  assert.throws(() => isWalletRuleVersion(1), unset);
  assert.throws(() => isWalletPhaseTwoOpen(undefined), unset);
  assert.throws(() => isWalletLaunchPhase(undefined), unset);
  assert.throws(() => parseUpgradeSignalSetting(`normal:2:${RULE_HASH}`), { name: "TypeError" });
  for (const ledger of [null, undefined, {}, { upgradeVoting: createUpgradeVotingState() }]) {
    assert.throws(() => ruleVersionsOf(ledger), { message: "node ledger does not name its network's rule versions" });
  }
});

test("mainnet starts at rule version 4; the test networks start at 1 and stop at 3", () => {
  assert.deepEqual(MAINNET, { genesisVersion: 4, maxSupportedVersion: 4 });
  for (const network of ["regtest", "signet"]) {
    assert.deepEqual(ruleVersionsFor(network), { genesisVersion: GENESIS_RULE_VERSION, maxSupportedVersion: 3 });
  }
  assert.throws(() => ruleVersionsFor(undefined), { name: "TypeError" });
});

test("with mainnet's versions a payload needs header version 4 from the first block", async () => {
  const accepted = await replayCancel(4, MAINNET);
  assert.equal(accepted.cancel.reason ?? null, null);
  for (const headerVersion of [1, 3]) {
    const refused = await replayCancel(headerVersion, MAINNET);
    assert.equal(refused.cancel.reason, `CANCEL rule_version ${headerVersion} is not the active rule version 4`);
  }
  assert.equal(statusRuleState(accepted.nodeLedger, 2).ruleVersion, 4);
  assert.equal(statusRuleState(accepted.nodeLedger, 2).upgrade.status, "CURRENT");
});

test("a test network reads a version 4 header as undecodable, not as another rule version", async () => {
  const result = await replayCancel(4);
  assert.equal(result.cancel.reason, "invalid ZSAT payload: unsupported payload rule version");
  assert.deepEqual(result.nodeLedger.ruleVersions, ruleVersionsFor("regtest"));
});

test("block records count a version 4 payload as undecodable on the test networks only", () => {
  const transactions = [cancelTx(4)];
  const failures = (versions) =>
    buildCommitmentSources([], [], transactions, null, null, { maxRuleVersion: versions?.maxSupportedVersion })
      .payloadDecodeFailureCount;
  assert.equal(failures(ruleVersionsFor("signet")), 1);
  assert.equal(failures(MAINNET), 0);
  assert.throws(() => failures(undefined), { message: "commitment sources need the network's highest rule version" });
});

test("with mainnet's versions a failed proposal does not burn its (V, rule_hash)", () => {
  const reopened = (ruleVersions) => {
    const ledger = votingLedger(ruleVersions);
    assert.equal(open(ledger, 1, START + 10, 5), true);
    for (let height = START + 10; height <= START + 160; height += 1) advanceUpgradeVoting(ledger, height, CONTEXT);
    assert.equal(ledger.upgradeVoting.proposals[0].status, "FAILED");
    return open(ledger, 2, START + 161, 5);
  };
  assert.equal(reopened(MAINNET), true);
  assert.equal(reopened(undefined), false);
});

// The floor compares with the active version only. Two proposals for one version with different rules could both lock.
test("PHASE_TWO_BLOCKERS lists that a locked version can be proposed again", () => {
  const ledger = votingLedger(MAINNET);
  assert.equal(open(ledger, 1, START + 10, 5), true);
  Object.assign(ledger.upgradeVoting.proposals[0], { status: "LOCKED_IN", ruleHash: "55".repeat(32) });
  const isListed = PHASE_TWO_BLOCKERS.some((blocker) => blocker.startsWith("a version that is locked in"));
  assert.equal(open(ledger, 2, START + 20, 5), isListed);
});

test("with mainnet's versions an unstaking stake cannot open a proposal", () => {
  const openedByUnstaking = (ruleVersions) => {
    const ledger = votingLedger(ruleVersions);
    ledger.stakes.get(id(1)).unstakeRequestedHeight = START + 5;
    return open(ledger, 1, START + 10, 5);
  };
  assert.equal(openedByUnstaking(MAINNET), false);
  assert.equal(openedByUnstaking(undefined), true);
});

test("a mainnet node reports version 4 and cannot be set to signal its genesis version", () => {
  const nodeLedger = votingLedger(MAINNET);
  assert.equal(nodeUpgradeView(nodeLedger, START).runningVersion, 4);
  assert.equal(nodeUpgradeView(votingLedger(), START).runningVersion, 3);
  const fields = digestFieldsForTip({
    snapshot: { nodeLedger, stateRoot: "00".repeat(32), blockRecords: new Map([[START, { hash: "11".repeat(32) }]]) },
    stake: { stakeTxid: id(1) },
    height: START,
    apiUrl: "",
  });
  assert.equal(fields.running_version, 4);
  for (const V of [2, 3, 4, 5]) {
    assert.throws(() => parseUpgradeSignalSetting(`normal:${V}:${RULE_HASH}`, MAINNET), {
      message: `ZSAT_DIGEST_UPGRADE_SIGNAL version ${V} is not an upgrade this software implements`,
    });
  }
});

test("a wallet builds only its own network's rule versions, whatever a node reports", () => {
  const build = (ruleVersion, documents = {}) =>
    payloadRuleVersionForBuild(
      { ruleVersion, upgrade: { status: "CURRENT", quietPeriod: false }, ...documents },
      "MINT",
    );
  setWalletNetwork("mainnet");
  assert.equal(build(4, ruleDocumentsStatusField("mainnet")), 4);
  for (const ruleVersion of [1, 3, 5]) assert.throws(() => build(ruleVersion), { code: "STATUS_RULE_VERSION_MISSING" });
  setWalletNetwork("signet");
  assert.equal(build(3), 3);
  assert.throws(() => build(4), { code: "STATUS_RULE_VERSION_MISSING" });
});

test("a node follows its chain with the versions of the replayed ledger", async () => {
  const failures = async (ruleVersions) => {
    const chain = chainOf(2);
    const spentOutput = { sats: 330, scriptHex: "51" };
    const transaction = cancelTx(4);
    transaction.inputs[0].prevout = spentOutput;
    chain[1].transactions = [...chain[1].transactions, transaction];
    const chainState = await createMarketChainStateForTesting({ config, claimAware: false, verifyMint, ruleVersions });
    const follower = createChainFollower({ chainState, blockSource: blockSourceFor(chain) });
    await follower.sync();
    return follower.read((snapshot) => snapshot.blockRecords.get(1).payloadDecodeFailureCount);
  };
  assert.equal(await failures(undefined), 1);
  // Mainnet's maximum with the test network's genesis version, so the fixture's version 1 MINTs stay valid.
  assert.equal(await failures({ genesisVersion: 1, maxSupportedVersion: 4 }), 0);
});

test("replay gives a ledger without version fields its network's versions", async () => {
  const { nodeLedger } = await replayCancel(4, MAINNET);
  delete nodeLedger.ruleVersions;
  const resumed = await replayMarketBlocksForTesting({
    initialNodeLedger: nodeLedger,
    ruleVersions: MAINNET,
    blocks: [],
  });
  assert.deepEqual(resumed.nodeLedger.ruleVersions, MAINNET);
});

test("a locked proposal at or below the genesis version is no upgrade", () => {
  const status = (ruleVersions) => {
    const ledger = votingLedger(ruleVersions);
    const locked = { id: "normal:4", channel: "normal", version: 4, ruleHash: RULE_HASH, status: "LOCKED_IN" };
    ledger.upgradeVoting.proposals.push({ ...locked, activationHeight: START + 20, windowEndHeight: START + 5 });
    advanceUpgradeVoting(ledger, START + 30, CONTEXT);
    return { required: ledger.upgradeRequired, status: getNodeUpgradeStatus(ledger, START + 30) };
  };
  assert.deepEqual(status(MAINNET), { required: undefined, status: "CURRENT" });
  assert.deepEqual(status(undefined), { required: { V: 4, H: START + 20 }, status: "OUTDATED" });
});

test("the first upgrade after the genesis version waits for no earlier one", () => {
  const plan = (ruleVersions) =>
    planUpgradeSignal({
      nodeLedger: votingLedger(ruleVersions),
      setting: { lane: "normal", V: 5, ruleHash: RULE_HASH },
      height: START + 10,
      ownStakeTxid: id(1),
      mintContext: CONTEXT,
    }).state;
  assert.equal(plan(MAINNET), "opening");
  assert.notEqual(plan(undefined), "opening");
});

test("from rule version 4 a new proposal must name a version above the active one", () => {
  const opens = (ruleVersions, V) => open(votingLedger(ruleVersions), 1, START + 10, V);
  for (const V of [1, 3, 4]) assert.equal(opens(MAINNET, V), false, `version ${V}`);
  assert.equal(opens(MAINNET, 5), true);
  const laterSoftware = { genesisVersion: 5, maxSupportedVersion: 5 };
  assert.equal(opens(laterSoftware, 5), false);
  assert.equal(opens(laterSoftware, 6), true);
  // Versions 1 to 3 keep their openings, so no test-network history changes.
  assert.equal(opens(undefined, 1), true);
  assert.equal(opens({ genesisVersion: 3, maxSupportedVersion: 3 }, 3), true);
});

test("a refused version still withdraws the stake's previous vote", () => {
  const ledger = votingLedger(MAINNET);
  assert.equal(open(ledger, 1, START + 10, 5), true);
  assert.equal(ledger.upgradeVoting.latestSignals.length, 1);
  assert.equal(open(ledger, 1, START + 11, 4), false);
  assert.equal(ledger.upgradeVoting.latestSignals.length, 0);
});
