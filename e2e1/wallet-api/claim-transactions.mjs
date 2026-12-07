import { Transaction } from "@scure/btc-signer";
import { bytesHex } from "../src/market-payload-browser.mjs";
import { buildPlannedPsbt, planFunding } from "./funding.mjs";
import { walletNetworkSetting } from "./wallet-network.mjs";

function claimCarrierInput(carrier, carrierValueSats, txid) {
  return {
    txid,
    index: 0,
    witnessUtxo: { scriptHex: bytesHex(carrier.script), amountSats: carrierValueSats },
    tapInternalKey: carrier.tapInternalKey,
    tapMerkleRoot: carrier.tapMerkleRoot,
    tapLeafScript: carrier.tapLeafScript,
    estimatedWitnessBytes: 65 + carrier.leaves[0].script.length + carrier.leaves[0].controlBlock.length + 8,
  };
}

export function buildClaimCarrierTransactions({
  carrier,
  funding,
  carrierValueSats,
  p2aScriptHex,
  p2aValueSats,
  feeRateSatVb,
  dustThresholdSats,
  includePsbt,
}) {
  const carrierInput = claimCarrierInput(carrier, carrierValueSats, "00".repeat(32));
  const network = walletNetworkSetting();
  const commitPlan = planFunding({
    fundingUtxos: [funding],
    outputs: [{ scriptHex: bytesHex(carrier.script), amountSats: carrierValueSats }],
    changeScriptHex: funding.witnessUtxo.scriptHex,
    feeRateSatVb,
    network,
  });
  const revealPlan = planFunding({
    fundingUtxos: [],
    requiredInputs: [carrierInput],
    outputs: [{ scriptHex: p2aScriptHex, amountSats: p2aValueSats }],
    changeScriptHex: funding.witnessUtxo.scriptHex,
    feeRateSatVb,
    network,
  });
  const revealVsize = revealPlan.estimatedVsize;
  const commitVsize = commitPlan.estimatedVsize;
  const revealFeeSats = BigInt(revealPlan.feeSats);
  const commitFeeSats = BigInt(commitPlan.feeSats);
  const revealChangeSats = BigInt(revealPlan.changeSats);
  const commitChangeSats = BigInt(commitPlan.changeSats);
  if (revealChangeSats < BigInt(dustThresholdSats)) throw new RangeError("CLAIM carrier fee plan has dust change");
  if (commitChangeSats < BigInt(dustThresholdSats)) throw new RangeError("CLAIM commit fee plan has dust change");
  const result = {
    revealVsize,
    commitVsize,
    revealFeeSats: revealFeeSats.toString(),
    commitFeeSats: commitFeeSats.toString(),
    revealChangeSats: revealChangeSats.toString(),
    commitChangeSats: commitChangeSats.toString(),
  };
  if (!includePsbt) return result;
  const commit = buildPlannedPsbt({
    inputs: [funding],
    outputs: commitPlan.outputs,
    feeRateSatVb,
    network,
  });
  const commitTx = Transaction.fromPSBT(Uint8Array.from(globalThis.atob(commit.psbt), (char) => char.charCodeAt(0)));
  const reveal = buildPlannedPsbt({
    inputs: [claimCarrierInput(carrier, carrierValueSats, commitTx.id)],
    outputs: revealPlan.outputs,
    feeRateSatVb,
    network,
  });
  if (reveal.estimatedVsize !== revealVsize || BigInt(reveal.feeSats) !== revealFeeSats)
    throw new Error("CLAIM reveal PSBT size or fee differs from its carrier estimate");
  const revealTx = Transaction.fromPSBT(Uint8Array.from(globalThis.atob(reveal.psbt), (char) => char.charCodeAt(0)));
  return { ...result, commitPsbt: commit.psbt, revealPsbt: reveal.psbt, revealTxid: revealTx.id };
}
