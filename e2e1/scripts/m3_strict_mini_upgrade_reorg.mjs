import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pubSchnorr } from "@scure/btc-signer/utils.js";
import { buildDigest, setWalletNetwork } from "../wallet-api/index.mjs";
import { signNodeDigest } from "../src/node-signatures.mjs";
import { createValidatedTestConfiguration } from "../../packages/zsat-core/src/testing/test-configuration.mjs";
import { MARKET_CARRIER_COMMIT_SATS } from "../../packages/zsat-core/src/params/consensus.mjs";
import { buildDraftWithFeeChange } from "./lib/build-draft-with-fee-change.mjs";
import {
  NORMAL_ACTIVATION_DELAY,
  NORMAL_SIGNAL_BLOCKS,
  PROPOSAL_FAILURE_COOLDOWN_BLOCKS,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import * as support from "./m3_strict_mini_claim_stake_support.mjs";

const {
  fixtureDir,
  configPath,
  rpc,
  rpcReady,
  walletScript,
  fundingCoins,
  broadcast,
  snapshot,
  replay,
  mine,
  setMinerAddress,
  secret,
  shutdown,
  debugTail,
} = support;
const testParams = (await import("./m3-strict-mini-test-parameters.mjs")).M3_STRICT_MINI_TEST_PARAMETERS;
const config = JSON.parse(await readFile(configPath, "utf8"));
setWalletNetwork(config.protocol.network);
config.mint.lock_duration_blocks = testParams.lockDurationBlocks;
const testConfiguration = createValidatedTestConfiguration(config);
const reportPath = join(fixtureDir, "step-3-report.json");
const normalSignalHorizon = NORMAL_SIGNAL_BLOCKS + NORMAL_ACTIVATION_DELAY;
let infrastructureFailure = false;

async function digest(stake, signal, label) {
  const chain = await snapshot();
  const replayed = await replay(chain.files, config, testConfiguration);
  const height = chain.height;
  const stateRoot = replayed.stateRoots.find((row) => row.height === height)?.stateRoot;
  if (!stateRoot) throw new Error(`replay omitted root at DIGEST height ${height}`);
  const owner = await walletScript(19);
  const [fundingUtxo, carrierFundingUtxo] = await fundingCoins(owner.scriptHex, 2);
  const nodeIndex = nodeStakes.findIndex((row) => row.stakeTxid === stake.stakeTxid);
  if (nodeIndex < 0 || nodeIndex > 2) throw new Error("DIGEST stake has no test signing key mapping");
  const nodeKey = 51 + nodeIndex;
  const fields = {
    stakeTxid: stake.stakeTxid,
    height,
    blockHash: await rpc("getblockhash", [height]),
    stateRoot,
    running_version: 1,
    signal,
  };
  const marker = {
    sats: String(config.market.p2a_marker_sats ?? config.mint.p2a_marker_sats),
    scriptHex: String(config.market.p2a_marker_script ?? config.mint.p2a_marker_script),
  };
  const outputs = (changeSats) => [marker, { sats: changeSats, scriptHex: fundingUtxo.scriptHex }];
  const makeDraft = (draftOutputs) =>
    buildDigest({
      ...fields,
      sig: signNodeDigest(fields, Buffer.from(secret(nodeKey)).toString("hex")),
      outputs: draftOutputs,
      fundingUtxos: [fundingUtxo],
      carrierFundingUtxo,
      carrierSigningPubKeyHex: Buffer.from(pubSchnorr(secret(37))).toString("hex"),
      feeRateSatVb: 1,
      statusView: { config },
    });
  const { draft } = buildDraftWithFeeChange({
    buildDraft: (changeSats) => makeDraft(outputs(changeSats)),
    fundingAmountSats: BigInt(fundingUtxo.amountSats),
    carrierAmountSats: MARKET_CARRIER_COMMIT_SATS,
    markerSats: BigInt(marker.sats),
    feeRateSatVb: 1,
  });
  const mined = await broadcast(draft, label);
  return { ...mined, stakeTxid: stake.stakeTxid, signal, stateRoot, height };
}

async function reorgScenario(label, forkHeight, replacementBlocks) {
  const originalHash = await rpc("getblockhash", [forkHeight]);
  const oldTip = await rpc("getblockcount");
  const oldTipHash = await rpc("getblockhash", [oldTip]);
  const before = await snapshot();
  const beforeReplay = await replay(before.files, config, testConfiguration);
  await rpc("invalidateblock", [originalHash]);
  await mine(replacementBlocks);
  const alternate = await snapshot();
  const alternateReplay = await replay(alternate.files, config, testConfiguration);
  const alternateHashes = [];
  for (let height = forkHeight; height <= forkHeight + replacementBlocks - 1; height++) {
    alternateHashes.push(await rpc("getblockhash", [height]));
  }
  for (const hash of alternateHashes.reverse()) await rpc("invalidateblock", [hash]);
  await rpc("reconsiderblock", [originalHash]);
  const restoredTip = await rpc("getblockcount");
  if (restoredTip !== oldTip || (await rpc("getblockhash", [oldTip])) !== oldTipHash) {
    throw new Error(`${label}: Bitcoin Core did not restore the original branch`);
  }
  const restored = await snapshot();
  const restoredReplay = await replay(restored.files, config, testConfiguration);
  if (restoredReplay.stateRoot !== beforeReplay.stateRoot) throw new Error(`${label}: restored root differs`);
  return {
    label,
    commonAncestorHeight: forkHeight - 1,
    reorgDepthBlocks: replacementBlocks,
    originalBlockHash: originalHash,
    alternateTipHeight: alternate.height,
    alternateTipHash: alternate.blockHash,
    originalRoot: beforeReplay.stateRoot,
    alternateRoot: alternateReplay.stateRoot,
    restoredRoot: restoredReplay.stateRoot,
    restoredBranchMatchesReplay: restoredReplay.stateRoot === beforeReplay.stateRoot,
  };
}

let nodeStakes = [];
try {
  await rpcReady();
  const loadedWallets = await rpc("listwallets");
  if (!loadedWallets.includes("z1-mini")) await rpc("loadwallet", ["z1-mini"]);
  const opened = await walletScript(19);
  setMinerAddress(opened.address);
  const start = JSON.parse(await readFile(join(fixtureDir, "step-2c-checkpoint.json"), "utf8"));
  if ((await rpc("getblockhash", [start.height])) !== start.blockHash) {
    throw new Error("step-2c checkpoint does not match the active regtest chain");
  }
  const initialSnapshot = await snapshot();
  const initialReplay = await replay(initialSnapshot.files, config, testConfiguration);
  nodeStakes = [...initialReplay.nodeLedger.stakes.values()];
  if (nodeStakes.length < 3) throw new Error(`need three active stakes, found ${nodeStakes.length}`);

  const reorgs = [];
  reorgs.push(await reorgScenario("depth-3-tip", initialSnapshot.height - 2, 3));
  const priceDecrease = JSON.parse(await readFile(join(fixtureDir, "step-2c-report.json"), "utf8")).priceChanges
    .decrease;
  const priceDecreaseTxid = priceDecrease.txid ?? priceDecrease.txids?.at(-1);
  const priceEvent = initialReplay.events.find((row) => row.txid === priceDecreaseTxid);
  if (!priceEvent?.accepted) throw new Error("price decrease event is absent from canonical replay");
  const priceReorg = await reorgScenario("price-decrease-boundary", priceEvent.height, 3);
  priceReorg.priceAdjustment = {
    triggerTxid: priceEvent.txid,
    adjustmentHeight: priceDecrease.event.height,
    removedWithInvalidatedDescendantBranch: priceDecrease.event.height > priceReorg.commonAncestorHeight,
  };
  if (!priceReorg.priceAdjustment.removedWithInvalidatedDescendantBranch) {
    throw new Error("price-decrease reorg did not cross the recorded adjustment height");
  }
  reorgs.push(priceReorg);

  const ruleHashFailed = "a1".repeat(32);
  const failedStartHeight = (await rpc("getblockcount")) + 2;
  const failedSignal = {
    V: 2,
    H: failedStartHeight + normalSignalHorizon,
    rule_hash: ruleHashFailed,
  };
  const failedProposal = await digest(nodeStakes[0], failedSignal, "upgrade failed proposal");
  await mine(1_007);
  let current = await snapshot();
  let currentReplay = await replay(current.files, config, testConfiguration);
  const failed = currentReplay.nodeLedger.upgradeVoting.proposals.find((row) => row.ruleHash === ruleHashFailed);
  if (failed?.status !== "FAILED") throw new Error(`proposal did not fail: ${failed?.status ?? "missing"}`);
  const failedHeight = failed.closedHeight;
  const retryHeight = failedHeight + PROPOSAL_FAILURE_COOLDOWN_BLOCKS;
  const cooldownSignal = {
    V: 3,
    H: retryHeight + normalSignalHorizon,
    rule_hash: "b2".repeat(32),
  };
  await mine(retryHeight - (await rpc("getblockcount")) - 3);
  const cooldownAttempt = await digest(nodeStakes[0], cooldownSignal, "DIGEST during proposal cooldown");
  current = await snapshot();
  currentReplay = await replay(current.files, config, testConfiguration);
  const duringCooldown = currentReplay.nodeLedger.upgradeVoting.proposals.find(
    (row) => row.ruleHash === cooldownSignal.rule_hash,
  );
  if (duringCooldown) throw new Error("cooldown DIGEST unexpectedly initiated a proposal");

  const successfulStartHeight = (await rpc("getblockcount")) + 2;
  const successfulSignal = { ...cooldownSignal, H: successfulStartHeight + normalSignalHorizon };
  const successfulDigests = [];
  for (const stake of nodeStakes.slice(0, 3)) {
    successfulDigests.push(await digest(stake, successfulSignal, "DIGEST successful normal proposal"));
  }
  await mine(1_005);
  current = await snapshot();
  currentReplay = await replay(current.files, config, testConfiguration);
  const locked = currentReplay.nodeLedger.upgradeVoting.proposals.find(
    (row) => row.ruleHash === successfulSignal.rule_hash,
  );
  if (locked?.status !== "LOCKED_IN") {
    throw new Error(`normal proposal did not lock: ${locked?.status ?? "missing"}`);
  }
  const report = {
    step: 3,
    network: "regtest",
    datadir: support.datadir,
    acceptedTransactions: [failedProposal, cooldownAttempt, ...successfulDigests].map(({ txid }) => txid),
    proposalFailure: { txid: failedProposal.txid, status: failed.status, closedHeight: failedHeight },
    cooldown: {
      blocks: PROPOSAL_FAILURE_COOLDOWN_BLOCKS,
      digestTxid: cooldownAttempt.txid,
      txAccepted: true,
      proposalCreated: false,
      resumesAtHeight: retryHeight,
    },
    normalUpgrade: {
      digestTxids: successfulDigests.map(({ txid }) => txid),
      status: locked.status,
      requiredVersion: locked.version,
      activationHeight: locked.activationHeight,
    },
    reorgs,
    final: { height: current.height, blockHash: current.blockHash, stateRoot: currentReplay.stateRoot },
    replay: {
      acceptedEventCount: currentReplay.events.filter((row) => row.accepted).length,
      rejectedEventCount: currentReplay.events.filter((row) => !row.accepted).length,
      rejectionReasons: currentReplay.events
        .filter((row) => !row.accepted)
        .reduce((counts, row) => {
          const reason = row.reason ?? "UNKNOWN";
          counts[reason] = (counts[reason] ?? 0) + 1;
          return counts;
        }, {}),
    },
    testWindowParameters:
      "Upgrade voting and cooldown use formal 1,008-block consensus constants; test config has no override.",
  };
  await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n");
} catch (error) {
  if (error?.name === "InfrastructureError") {
    infrastructureFailure = true;
    process.stderr.write(`${String(error)}\n${await debugTail()}\n`);
  }
  throw error;
} finally {
  await shutdown(infrastructureFailure);
}
