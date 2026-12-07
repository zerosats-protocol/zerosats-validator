import { markLedgerStateKeyDirty } from "./state-root-v2-cache.mjs";
import { minLotPriceSatsForRuleVersion } from "../params/consensus.mjs";

export function recordReferrerQualification({ ledger, ownerPk, qualification, payerBindingKey = null }) {
  const owner = String(ownerPk);
  const existing = ledger.referrers.get(owner);
  if (existing?.eligible) return false;
  markLedgerStateKeyDirty(ledger, "referrers", owner);
  ledger.referrers.set(owner, {
    ...(existing ?? { payoutScriptHex: null }),
    eligible: true,
    qualification: {
      ...qualification,
      payerBindingKey: payerBindingKey ?? qualification.payerBindingKey ?? null,
    },
  });
  return true;
}

// The qualifying minimum follows the minimum lot price of `ruleVersion`, the version active at the BUY's height
// (project decision), so an upgrade never revokes a qualification recorded before it.
export function qualifyReferrerFromBuy({ ledger, buyerPk, txid, grossSats, payerBindingKey, ruleVersion }) {
  const amountSats = BigInt(grossSats);
  if (amountSats < minLotPriceSatsForRuleVersion(ruleVersion)) return false;
  return recordReferrerQualification({
    ledger,
    ownerPk: buyerPk,
    qualification: {
      type: "BUY",
      txid: String(txid).toLowerCase(),
      grossSats: amountSats.toString(),
    },
    payerBindingKey,
  });
}
