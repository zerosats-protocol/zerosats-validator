import { MAX_WALLET_CONSTRUCTION_FEE_SATS } from "../../../packages/zsat-core/src/params/wallet.mjs";
import { feeSatsForVsize } from "../../../packages/zsat-core/src/rules/fee-rate.mjs";
import { estimateTxVsize } from "../../wallet-api/tx-estimates.mjs";

export function buildDraftWithFeeChange({
  buildDraft,
  fundingAmountSats,
  carrierAmountSats,
  markerSats,
  feeRateSatVb,
}) {
  const availableSats = BigInt(fundingAmountSats) + BigInt(carrierAmountSats);
  const fixedOutputSats = BigInt(markerSats);
  // DIGEST and UNSTAKE callers use the two-input, two-output shell; TRANSFER's estimate is conservative for both.
  const provisionalVsize = estimateTxVsize("TRANSFER", { inputCount: 2, outputCount: 2 }).revealVsize;
  const provisionalFeeSats = feeSatsForVsize(feeRateSatVb, provisionalVsize);
  const provisionalChangeSats = availableSats - fixedOutputSats - provisionalFeeSats;
  if (provisionalChangeSats <= 0n) {
    throw new RangeError("funding cannot cover the marker and provisional fee budget");
  }

  const provisionalDraft = buildDraft(provisionalChangeSats.toString());
  const minimumFeeSats = feeSatsForVsize(feeRateSatVb, provisionalDraft.estimatedVsize);
  if (minimumFeeSats > MAX_WALLET_CONSTRUCTION_FEE_SATS) {
    throw new RangeError("reveal fee exceeds the wallet construction limit");
  }
  const changeSats = availableSats - fixedOutputSats - minimumFeeSats;
  if (changeSats <= 0n) throw new RangeError("funding leaves no positive change output");

  const draft = buildDraft(changeSats.toString());
  if (BigInt(draft.feeSats) !== minimumFeeSats) {
    throw new Error("final draft size changed after calculating its fee");
  }
  return { draft, changeSats };
}
