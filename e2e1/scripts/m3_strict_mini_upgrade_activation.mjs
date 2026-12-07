import { readFile, writeFile } from "node:fs/promises";
import { regtestRuleState } from "./lib/regtest-rule-state.mjs";
import { join } from "node:path";
import { pubSchnorr } from "@scure/btc-signer/utils.js";
import { buildDigest, buildUnstake, setWalletNetwork } from "../wallet-api/index.mjs";
import { signNodeDigest, signNodeUnstake } from "../src/node-signatures.mjs";
import { createValidatedTestConfiguration } from "../../packages/zsat-core/src/testing/test-configuration.mjs";
import { PAYLOAD_RULE_VERSION } from "../../packages/zsat-core/src/encoding/payload-envelope.mjs";
import { MARKET_CARRIER_COMMIT_SATS } from "../../packages/zsat-core/src/params/consensus.mjs";
import { buildDraftWithFeeChange } from "./lib/build-draft-with-fee-change.mjs";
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
const reportPath = join(fixtureDir, "step-3-report.json");
const testParams = (await import("./m3-strict-mini-test-parameters.mjs")).M3_STRICT_MINI_TEST_PARAMETERS;
const config = JSON.parse(await readFile(configPath, "utf8"));
setWalletNetwork(config.protocol.network);
config.mint.lock_duration_blocks = testParams.lockDurationBlocks;
const testConfiguration = createValidatedTestConfiguration(config);
let infrastructureFailure = false;

try {
  await rpcReady();
  const wallets = await rpc("listwallets");
  if (!wallets.includes("z1-mini")) await rpc("loadwallet", ["z1-mini"]);
  const miner = await walletScript(19);
  setMinerAddress(miner.address);
  const report = JSON.parse(await readFile(reportPath, "utf8"));
  const chain = await snapshot();
  let replayed = await replay(chain.files, config, testConfiguration);
  const existingUnstake = replayed.events.find((row) => row.type === "UNSTAKE" && row.accepted);
  if (!existingUnstake) {
    const stakeRows = [...replayed.nodeLedger.stakes.values()];
    const stake = stakeRows[0];
    const stakeIndex = stakeRows.findIndex((row) => row.stakeTxid === stake.stakeTxid);
    const nodeKeyId = 51 + stakeIndex;
    const [fundingUtxo, carrierFundingUtxo] = await fundingCoins(miner.scriptHex, 2);
    const marker = {
      sats: String(config.market.p2a_marker_sats ?? config.mint.p2a_marker_sats),
      scriptHex: String(config.market.p2a_marker_script ?? config.mint.p2a_marker_script),
    };
    const makeUnstakeDraft = (changeSats) =>
      buildUnstake({
        stakeTxid: stake.stakeTxid,
        sig: signNodeUnstake(stake.stakeTxid, Buffer.from(secret(nodeKeyId)).toString("hex")),
        outputs: [marker, { sats: changeSats, scriptHex: fundingUtxo.scriptHex }],
        fundingUtxos: [fundingUtxo],
        carrierFundingUtxo,
        carrierSigningPubKeyHex: Buffer.from(pubSchnorr(secret(37))).toString("hex"),
        feeRateSatVb: 1,
        statusView: {
          ...regtestRuleState(replayed.nodeLedger, chain.height),
          config,
          nodes: { stakes: replayed.nodeLedger.stakes },
        },
      });
    const { draft } = buildDraftWithFeeChange({
      buildDraft: makeUnstakeDraft,
      fundingAmountSats: BigInt(fundingUtxo.amountSats),
      carrierAmountSats: MARKET_CARRIER_COMMIT_SATS,
      markerSats: BigInt(marker.sats),
      feeRateSatVb: 1,
    });
    const mined = await broadcast(draft, "pre-activation UNSTAKE", [nodeKeyId]);
    const unstakeChain = await snapshot();
    replayed = await replay(unstakeChain.files, config, testConfiguration);
    const accepted = replayed.events.find((row) => row.type === "UNSTAKE" && row.txid === mined.txid);
    if (!accepted?.accepted) throw new Error("pre-activation UNSTAKE was not accepted in replay");
    report.unstakeCoverage = {
      txid: mined.txid,
      stakeTxid: stake.stakeTxid,
      accepted: true,
      height: accepted.height,
      noteUnlockHeight: replayed.nodeLedger.stakes.get(stake.stakeTxid).unlockHeight,
    };
  } else {
    report.unstakeCoverage = { txid: existingUnstake.txid, accepted: true, height: existingUnstake.height };
  }
  if (chain.height < report.normalUpgrade.activationHeight) {
    await mine(report.normalUpgrade.activationHeight - chain.height);
  }
  const activationChain = await snapshot();
  replayed = await replay(activationChain.files, config, testConfiguration);
  const upgradeStatus = replayed.nodeLedger.upgradeStatus;
  if (upgradeStatus !== "OUTDATED") throw new Error(`expected OUTDATED at H, got ${upgradeStatus}`);
  const postActivationDigest = replayed.events.find(
    (row) => row.type === "DIGEST" && row.height > report.normalUpgrade.activationHeight,
  );

  const stake = [...replayed.nodeLedger.stakes.values()][0];
  const stakeIndex = [...replayed.nodeLedger.stakes.values()].findIndex((row) => row.stakeTxid === stake.stakeTxid);
  const nodeKeyId = 51 + stakeIndex;
  const height = activationChain.height;
  const stateRoot = replayed.stateRoots.find((row) => row.height === height)?.stateRoot;
  if (!stateRoot) throw new Error("replay omitted state root at upgrade activation height");
  const fields = {
    stakeTxid: stake.stakeTxid,
    height,
    blockHash: await rpc("getblockhash", [height]),
    stateRoot,
    running_version: 1,
    signal: { V: 0, H: 0, rule_hash: "00".repeat(32) },
  };
  let postActivationTx = postActivationDigest ? { txid: postActivationDigest.txid } : null;
  if (!postActivationDigest) {
    const [fundingUtxo, carrierFundingUtxo] = await fundingCoins(miner.scriptHex, 2);
    const marker = {
      sats: String(config.market.p2a_marker_sats ?? config.mint.p2a_marker_sats),
      scriptHex: String(config.market.p2a_marker_script ?? config.mint.p2a_marker_script),
    };
    const makeDraft = (changeSats) =>
      buildDigest({
        ...fields,
        sig: signNodeDigest(fields, Buffer.from(secret(nodeKeyId)).toString("hex")),
        outputs: [marker, { sats: changeSats, scriptHex: fundingUtxo.scriptHex }],
        fundingUtxos: [fundingUtxo],
        carrierFundingUtxo,
        carrierSigningPubKeyHex: Buffer.from(pubSchnorr(secret(37))).toString("hex"),
        feeRateSatVb: 1,
        statusView: { config },
      });
    const { draft } = buildDraftWithFeeChange({
      buildDraft: makeDraft,
      fundingAmountSats: BigInt(fundingUtxo.amountSats),
      carrierAmountSats: MARKET_CARRIER_COMMIT_SATS,
      markerSats: BigInt(marker.sats),
      feeRateSatVb: 1,
    });
    postActivationTx = await broadcast(draft, "supported v1 DIGEST after H");
  }
  const finalChain = await snapshot();
  const finalReplay = await replay(finalChain.files, config, testConfiguration);
  const postActivationEvent = finalReplay.events.find(
    (row) => row.type === "DIGEST" && row.txid === postActivationTx.txid,
  );
  if (postActivationEvent?.accepted !== true) {
    throw new Error(`supported v1 DIGEST was not accepted after H: ${JSON.stringify(postActivationEvent ?? null)}`);
  }
  report.upgradeActivation = {
    activationHeight: report.normalUpgrade.activationHeight,
    heightReached: activationChain.height,
    upgradeStatusAtH: upgradeStatus,
    protocolRuleVersion: PAYLOAD_RULE_VERSION,
    requiredUpgradeVersion: report.normalUpgrade.requiredVersion,
    txid: postActivationTx.txid,
    accepted: postActivationEvent.accepted,
    behavior: "Supported v1 payloads remain valid after an unknown upgrade; wallet status is OUTDATED.",
    ruleReference: "docs/ENCODING.md, 08a2 unknown-version behavior",
  };
  report.final = {
    height: finalChain.height,
    blockHash: finalChain.blockHash,
    stateRoot: finalReplay.stateRoot,
  };
  report.replay = {
    acceptedEventCount: finalReplay.events.filter((row) => row.accepted).length,
    rejectedEventCount: finalReplay.events.filter((row) => !row.accepted).length,
    rejectionReasons: finalReplay.events
      .filter((row) => !row.accepted)
      .reduce((counts, row) => {
        const reason = row.reason ?? "UNKNOWN";
        counts[reason] = (counts[reason] ?? 0) + 1;
        return counts;
      }, {}),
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
