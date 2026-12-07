import { compareCodePoints } from "../encoding/canonical-order.mjs";
import { buildVoucherSettlementRecord } from "../rules/voucher-settlement-list.mjs";
import {
  voucherSettlementEventsAtHeight,
  voucherSettlementSnapshotHeight,
} from "../rules/voucher-settlement-schedule.mjs";
import { markNodeLedgerStateKeyDirty } from "./state-root-v2-cache.mjs";

// M5 voucher settlement sealing (logs/m5-impl-design.md "块末处理顺序", "Fable 复核后的补充"; ENCODING.md
// "M5 voucher settlement sealing"). Runs at the end of a block, after every transaction and the other end-of-block
// steps. Every write marks its state key dirty first, so block undo restores it on a reorg; a key is marked only when
// its value actually changes.
const CANONICAL_DECIMAL = /^(?:0|[1-9][0-9]*)$/;

function counterValue(stake, field) {
  const value = stake[field];
  if (typeof value !== "string" || !CANONICAL_DECIMAL.test(value)) {
    throw new TypeError(`stake ${stake.stakeTxid} ${field} must be a canonical decimal string`);
  }
  return BigInt(value);
}

// Stake order is fixed by stakeTxid so the writes never depend on Map insertion order.
function stakesInTxidOrder(nodeLedger) {
  return [...nodeLedger.stakes.values()].sort((left, right) => compareCodePoints(left.stakeTxid, right.stakeTxid));
}

// At T_k every stake record, valid or not and unstaked or not, snapshots its credited vouchers.
function snapshotVoucherCounters(nodeLedger) {
  for (const stake of stakesInTxidOrder(nodeLedger)) {
    const owed = counterValue(stake, "vouchersOwed");
    if (counterValue(stake, "vouchersSnapshot") === owed) continue;
    markNodeLedgerStateKeyDirty(nodeLedger, "stakes", stake.stakeTxid);
    stake.vouchersSnapshot = owed.toString();
  }
}

// At S_k each stake's newly matured vouchers (snapshot - settled) enter the period record and become settled,
// including vouchers of an excluded script, which are never paid.
function sealVoucherSettlementPeriod(nodeLedger, period, sealHeight, snapshotHeight) {
  if (nodeLedger.voucherSettlements.has(period)) throw new Error(`settlement period ${period} is already sealed`);
  const stakeDeltas = [];
  for (const stake of stakesInTxidOrder(nodeLedger)) {
    const snapshot = counterValue(stake, "vouchersSnapshot");
    const settled = counterValue(stake, "vouchersSettled");
    if (snapshot < settled) throw new Error(`stake ${stake.stakeTxid} settled more vouchers than its snapshot`);
    if (snapshot === settled) continue;
    markNodeLedgerStateKeyDirty(nodeLedger, "stakes", stake.stakeTxid);
    stake.vouchersSettled = snapshot.toString();
    stakeDeltas.push({
      stakeTxid: stake.stakeTxid,
      scriptHex: stake.nodePayoutScriptHex,
      vouchers: snapshot - settled,
    });
  }
  const record = buildVoucherSettlementRecord({ period, sealHeight, snapshotHeight, stakeDeltas });
  markNodeLedgerStateKeyDirty(nodeLedger, "voucher-settlements", period);
  nodeLedger.voucherSettlements.set(period, record);
  return record;
}

// Applies the settlement snapshot or seal that falls on `height` (at most one: T_k and S_k are 5 blocks apart and
// periods are 1,008 blocks long). Heights below S_1 - 5 (including all heights below M) do nothing.
export function applyVoucherSettlementBlockEnd(nodeLedger, { height, mintStartHeight }) {
  const { snapshotPeriod, sealPeriod } = voucherSettlementEventsAtHeight(mintStartHeight, height);
  if (snapshotPeriod !== null) snapshotVoucherCounters(nodeLedger);
  if (sealPeriod === null) return { snapshotPeriod, sealPeriod, record: null };
  // A ledger restored from a checkpoint older than the voucher-settlements group starts with no sealed periods.
  nodeLedger.voucherSettlements ??= new Map();
  const snapshotHeight = voucherSettlementSnapshotHeight(mintStartHeight, sealPeriod);
  const record = sealVoucherSettlementPeriod(nodeLedger, sealPeriod, height, snapshotHeight);
  return { snapshotPeriod, sealPeriod, record };
}
