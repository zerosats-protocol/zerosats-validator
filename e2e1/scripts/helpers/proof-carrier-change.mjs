// Wallet change for a proof-carrier transaction whose outputs are bound into its payload (TRANSFER, DIGEST). The
// change comes from the wallet's own planFunding (fee, dust and the construction fee limit), never from a hand-written
// formula.
import { carrierWitnessBytes as estimateCarrierWitnessBytes } from "../../wallet-api/proof-carrier.mjs";
import { MARKET_CARRIER_COMMIT_SATS } from "../../../packages/zsat-core/src/params/consensus.mjs";
import { planFunding } from "../../wallet-api/index.mjs";
import { estimateWitnessBytes } from "../../wallet-api/psbt.mjs";
import { payloadCarrier } from "../../wallet-api/shared.mjs";
import { bytesHex } from "../../src/market-payload-browser.mjs";

/**
 * `prove(extraOutputs)` returns a proof whose outputs are the marker followed by `extraOutputs`. Returns the final
 * proof, with the planned wallet change (if any) as its extra outputs. The carrier value is the wallet's own
 * MARKET_CARRIER_COMMIT_SATS, as in the reveal assembleProofCarrier builds; pass the same feeRateSatVb to
 * buildTransfer.
 */
/** A placeholder change output for sizing a payload before its change amount is known. */
export function sizingChangeOutput(changeScriptHex) {
  return { sats: "294", scriptHex: changeScriptHex };
}

/**
 * The outputs of a proof-carrier transaction whose payload is `payloadHex`: the marker, then the wallet change the
 * wallet's planFunding leaves after the fee at `feeRateSatVb` (none when it would be dust).
 */
export function plannedCarrierOutputs({
  payloadHex,
  fundingUtxo,
  marker,
  carrierSigningPubKeyHex,
  changeScriptHex,
  feeRateSatVb,
  network,
}) {
  const fundingWitness = { scriptHex: fundingUtxo.scriptHex, amountSats: fundingUtxo.amountSats };
  const carrier = payloadCarrier(payloadHex, carrierSigningPubKeyHex);
  const carrierWitnessBytes = estimateCarrierWitnessBytes(carrier, payloadHex);
  const planned = planFunding({
    fundingUtxos: [],
    requiredInputs: [
      {
        txid: fundingUtxo.txid,
        index: fundingUtxo.index,
        witnessUtxo: fundingWitness,
        estimatedWitnessBytes: estimateWitnessBytes({ ...fundingUtxo, witnessUtxo: fundingWitness }),
      },
      {
        txid: "00".repeat(32),
        index: 0,
        witnessUtxo: { scriptHex: bytesHex(carrier.script), amountSats: MARKET_CARRIER_COMMIT_SATS.toString() },
        estimatedWitnessBytes: carrierWitnessBytes,
      },
    ],
    outputs: [{ amountSats: String(marker.sats), scriptHex: marker.scriptHex }],
    changeScriptHex,
    feeRateSatVb,
    network,
  });
  return planned.outputs.map((output) => ({ sats: output.amountSats, scriptHex: output.scriptHex }));
}

/**
 * `prove(extraOutputs)` returns a proof whose outputs are the marker followed by `extraOutputs`. Proves once for the
 * payload size, plans the change for it, and proves the final outputs, checking that the payload size and the
 * marker-plus-change outputs held. The carrier value is the wallet's own MARKET_CARRIER_COMMIT_SATS, as in the reveal
 * assembleProofCarrier builds; pass the same feeRateSatVb to buildTransfer.
 */
export async function proveWithPlannedChange({ prove, marker, ...planning }) {
  // The first proof already carries a change output, so its payload has the final size.
  const initialProof = await prove([sizingChangeOutput(planning.changeScriptHex)]);
  const plannedExtraOutputs = plannedCarrierOutputs({ payloadHex: initialProof.payloadHex, marker, ...planning }).slice(
    1,
  );
  const finalProof = await prove(plannedExtraOutputs);
  if (finalProof.payloadHex.length !== initialProof.payloadHex.length)
    throw new Error("proof payload length changed between the planning and the final proof");
  const [markerOutput] = finalProof.outputs;
  if (
    finalProof.outputs.length !== 1 + plannedExtraOutputs.length ||
    String(markerOutput.sats) !== String(marker.sats) ||
    markerOutput.scriptHex.toLowerCase() !== marker.scriptHex.toLowerCase()
  )
    throw new Error("proof outputs are not the marker followed by the planned wallet change");
  return finalProof;
}
