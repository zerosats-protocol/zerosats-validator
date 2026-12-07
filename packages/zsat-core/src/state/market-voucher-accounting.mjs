import { getValidMarketNodes } from "./node-ledger.mjs";
import { markLedgerStateKeyDirty } from "./state-root-v2-cache.mjs";

export function accountVoucherCredits({ ledger, nodeLedger, payoutScriptHex, height, creditsSpent }) {
  const credits = BigInt(creditsSpent ?? 0);
  if (credits <= 0n || !nodeLedger) return false;
  const stake = getValidMarketNodes(nodeLedger, height).find(
    (node) => node.nodePayoutScriptHex === String(payoutScriptHex).toLowerCase(),
  );
  if (!stake) return false;
  markLedgerStateKeyDirty(ledger, "stakes", stake.stakeTxid);
  stake.vouchersOwed = (BigInt(stake.vouchersOwed ?? "0") + credits).toString();
  return true;
}
