// The seller payout a LIST anchor presignature must pay. One rule for the wallet that builds the presignature PSBT,
// the node that relays it and the buyer that checks it: V2's per-lot split, the same one BUY validation uses.
import { NODE_FEE_BPS, REFERRER_FEE_BPS } from "../params/consensus.mjs";
import { splitLotGross } from "./market-policy.mjs";
import { lotAmountSats } from "./price-ticks.mjs";

/** The lot's seller payout at its listed price: its gross minus the referral and node shares, each rounded down. */
export function lotSellerPresignSats(unitPriceSats, valueAtomic) {
  return splitLotGross(lotAmountSats(unitPriceSats, valueAtomic), {
    referrerFeeBps: REFERRER_FEE_BPS,
    nodeFeeBps: NODE_FEE_BPS,
  }).sellerSats;
}
