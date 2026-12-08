// A body v5 MINT with outputs the test chooses (regtest-slow only). The wallet builder (wallet-api/mint.mjs) only
// makes MINTs consensus accepts with the referral it resolves; the regtest cases also need self-referrals, payments to
// the wrong script, wrong treasury amounts and a request past the sellout. This assembles commit and reveal exactly as
// the builder does (payload carrier, funding plan, payload re-encoded until the planned outputs stop changing).
import { Transaction } from "@scure/btc-signer";
import { MARKET_CARRIER_COMMIT_SATS } from "../../../packages/zsat-core/src/params/consensus.mjs";
import { protocolDestinations } from "../../../packages/zsat-core/src/rules/protocol-destinations.mjs";
import { createMintPayloadV5Browser } from "../../src/mint-payload-browser.mjs";
import { bytesHex } from "../../src/market-payload-browser.mjs";
import { buildPlannedPsbt, commitChangeInput, planFunding } from "../../wallet-api/funding.mjs";
import { normalizeFundingUtxo, payloadCarrier } from "../../wallet-api/shared.mjs";

/** The protocol outputs every MINT pays, with the treasury amount the test chooses. */
export function mintProtocolOutputs(config, treasurySats) {
  const destinations = protocolDestinations(config.protocol.network);
  return [
    { sats: Number(config.mint.p2a_marker_sats), scriptHex: destinations.p2aScriptHex },
    { sats: Number(treasurySats), scriptHex: destinations.treasuryScriptHex },
    {
      sats: Number(BigInt(config.mint.voucher_count_per_mint) * BigInt(config.mint.voucher_price_sats)),
      scriptHex: destinations.voucherPayoutScriptHex,
    },
  ];
}

/**
 * payOutputs: every output but the change, in order (mintProtocolOutputs plus any extra). Returns commit and reveal
 * PSBTs in the builder's draft shape, with the outputs the payload's hbody commits to.
 */
export async function craftMintDraft({
  config,
  requestedShares,
  paymentSats,
  referrerPk = "0",
  buyerSpendSecret,
  payOutputs,
  fundingUtxos,
  carrierFundingUtxo,
  carrierSigningPubKeyHex,
  changeScriptHex = null,
  feeRateSatVb = 1,
}) {
  const funding = fundingUtxos.map((item, index) => normalizeFundingUtxo(item, `fundingUtxos[${index}]`));
  const carrierFunding = normalizeFundingUtxo(carrierFundingUtxo, "carrierFundingUtxo");
  const change = changeScriptHex ?? carrierFunding.witnessUtxo.scriptHex;
  let outputs = payOutputs;
  let mint;
  let carrier;
  let commit;
  let commitTx;
  let carrierInput;
  let revealPlan;
  for (let attempt = 0; ; attempt += 1) {
    mint = await createMintPayloadV5Browser({
      requestedShares,
      outputs,
      config,
      paymentSats,
      referrerPk: String(referrerPk),
      buyerSpendSecret,
    });
    carrier = payloadCarrier(mint.payloadHex, carrierSigningPubKeyHex);
    commit = planFunding({
      fundingUtxos: [carrierFunding],
      outputs: [{ scriptHex: bytesHex(carrier.script), amountSats: MARKET_CARRIER_COMMIT_SATS.toString() }],
      changeScriptHex: carrierFunding.witnessUtxo.scriptHex,
      feeRateSatVb,
      network: config.protocol.network,
    });
    commitTx = Transaction.fromPSBT(Uint8Array.from(globalThis.atob(commit.psbt), (c) => c.charCodeAt(0)));
    commitChangeInput(commit, commitTx, "crafted MINT commit");
    carrierInput = {
      txid: commitTx.id,
      index: 0,
      witnessUtxo: { scriptHex: bytesHex(carrier.script), amountSats: MARKET_CARRIER_COMMIT_SATS.toString() },
      tapInternalKey: carrier.tapInternalKey,
      tapMerkleRoot: carrier.tapMerkleRoot,
      tapLeafScript: carrier.tapLeafScript,
      estimatedWitnessBytes: carrier.leaves[0].script.length + carrier.leaves[0].controlBlock.length + 75,
    };
    revealPlan = planFunding({
      requiredInputs: [carrierInput],
      outputs: payOutputs.map((row) => ({ scriptHex: row.scriptHex, amountSats: String(row.sats) })),
      changeScriptHex: change,
      feeRateSatVb,
      network: config.protocol.network,
      fundingUtxos: funding,
    });
    const planned = revealPlan.outputs.map((row) => ({ sats: Number(row.amountSats), scriptHex: row.scriptHex }));
    if (JSON.stringify(planned) === JSON.stringify(outputs)) break;
    outputs = planned;
    if (attempt === 2) throw new Error("crafted MINT funding plan did not converge");
  }
  const reveal = buildPlannedPsbt({
    inputs: [...revealPlan.inputs.slice(1), carrierInput],
    outputs: outputs.map((row) => ({ scriptHex: row.scriptHex, amountSats: String(row.sats) })),
    feeRateSatVb,
    network: config.protocol.network,
  });
  return {
    commitPsbt: commit.psbt,
    revealPsbt: reveal.psbt,
    outputs,
    payloadHex: mint.payloadHex,
    buyerPk: mint.buyerPk,
  };
}
