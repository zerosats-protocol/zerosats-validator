import { carrierWitnessBytes as estimateCarrierWitnessBytes } from "../wallet-api/proof-carrier.mjs";
import { createKnownNoteStakeProofForTesting } from "../src/testing/stake-proof.mjs";
import { nodeSignPublicKey } from "../src/node-signatures.mjs";
import { planFunding } from "../wallet-api/index.mjs";
import { payloadCarrier } from "../wallet-api/shared.mjs";
import { bytesHex, createStakePayloadBrowser } from "../src/market-payload-browser.mjs";

function createStakeProof(context, outputs) {
  const { note, spendSecret, leafCommitments, stakeAtomic, nodePayoutScriptHex, nodeSecretHex } = context;
  return createKnownNoteStakeProofForTesting({
    note,
    spendSecret,
    leafCommitments,
    request: {
      seedHex: context.testViewSeedHex ?? "08e2d2".padEnd(64, "0"),
      changeViewKeyIndex: context.changeViewKeyIndex ?? 1,
      refundViewKeyIndex: context.refundViewKeyIndex ?? 2,
      stakeAtomic: String(stakeAtomic),
      nodePayoutScriptHex,
      nodeSignPk: nodeSignPublicKey(nodeSecretHex),
      unstakeRefundPk: note.ownerPk,
      outputs,
    },
    configPath: context.configPath,
    wasmPath: context.wasmPath,
    zkeyPath: context.zkeyPath,
    verificationKeyPath: context.verificationKeyPath,
  });
}

async function buildStakeDraft(context, proof, outputs, fundingUtxo, carrierFundingUtxo) {
  const { buildStake, statusView, pubSchnorr, secret } = context;
  return buildStake({
    ...proof,
    outputs,
    fundingUtxos: [fundingUtxo],
    carrierFundingUtxo,
    carrierSigningPubKeyHex: Buffer.from(pubSchnorr(secret(37))).toString("hex"),
    feeRateSatVb: 1,
    statusView,
  });
}

export async function buildAndBroadcastStake(context) {
  const {
    note,
    spendSecret,
    leafCommitments,
    stakeAtomic,
    nodePayoutScriptHex,
    nodeSecretHex,
    config,
    configPath,
    wasmPath,
    zkeyPath,
    verificationKeyPath,
    statusView,
    wallet,
    fundingCoins,
    buildStake,
    prepareStake,
    pubSchnorr,
    secret,
    broadcast,
    label,
  } = context;
  const marker = {
    sats: String(config.market.p2a_marker_sats ?? config.mint.p2a_marker_sats),
    scriptHex: String(config.market.p2a_marker_script ?? config.mint.p2a_marker_script),
  };
  const [fundingUtxo, carrierFundingUtxo] = await fundingCoins(wallet.scriptHex, 2);
  const carrierValue = BigInt(config.market.carrier_commit_sats ?? 50_000);
  const carrierSigningPubKeyHex = Buffer.from(pubSchnorr(secret(37))).toString("hex");
  const planOutputs = (carrierScriptHex, carrierWitnessBytes) => {
    const fundingPlan = planFunding({
      fundingUtxos: [],
      requiredInputs: [
        {
          txid: fundingUtxo.txid,
          index: fundingUtxo.index,
          witnessUtxo: {
            scriptHex: fundingUtxo.scriptHex,
            amountSats: fundingUtxo.amountSats,
          },
          estimatedWitnessBytes: 109,
        },
        {
          txid: "00".repeat(32),
          index: 0,
          witnessUtxo: { scriptHex: carrierScriptHex, amountSats: carrierValue.toString() },
          estimatedWitnessBytes: carrierWitnessBytes,
        },
      ],
      outputs: [marker],
      changeScriptHex: fundingUtxo.scriptHex,
      feeRateSatVb: 1,
      network: config.protocol.network,
    });
    return fundingPlan.outputs.map((output) => ({ sats: output.amountSats, scriptHex: output.scriptHex }));
  };
  const initialOutputs = planOutputs(`5120${carrierSigningPubKeyHex}`, 67);
  const initialProof = await createStakeProof(context, initialOutputs);
  const initialPayload = createStakePayloadBrowser({
    ...initialProof.stake,
    stakeProof: initialProof.stakeProof,
    outputs: initialOutputs,
  });
  const carrier = payloadCarrier(initialPayload.payloadHex, carrierSigningPubKeyHex);
  const carrierWitnessBytes = estimateCarrierWitnessBytes(carrier, initialPayload.payloadHex);
  const outputs = planOutputs(bytesHex(carrier.script), carrierWitnessBytes);
  const proof = await createStakeProof(context, outputs);
  const draft = await buildStakeDraft(context, proof, outputs, fundingUtxo, carrierFundingUtxo);
  const prepared = prepareStake({ stake: proof.stake, outputs });
  if (prepared.hbody !== draft.payload.hbody) throw new Error(`${label} prepared hbody differs from built payload`);
  const mined = await broadcast(draft, label);
  return {
    mined,
    stakeAtomic: String(draft.payload.stakeAtomic),
    outputCommitments: proof.outputCommitments,
  };
}
