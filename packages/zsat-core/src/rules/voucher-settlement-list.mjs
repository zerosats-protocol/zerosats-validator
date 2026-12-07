import { Bytes } from "../encoding/bytes.mjs";
import { createHash } from "../encoding/hash.mjs";
import { compareCodePoints } from "../encoding/canonical-order.mjs";
import { isAllowedPayoutScriptHex } from "../encoding/script-validation.mjs";
import {
  VOUCHER_PRICE_SATS,
  VOUCHER_SETTLEMENT_EXCLUDED_REASONS,
  VOUCHER_SETTLEMENT_LIST_DOMAIN,
  VOUCHER_SETTLEMENT_MAX_LIST_ENTRIES,
  VOUCHER_SETTLEMENT_MIN_VOUCHERS,
  VOUCHER_SETTLEMENT_NODE_FEE_SATS,
  VOUCHER_SETTLEMENT_RECORD_VERSION,
} from "../params/consensus.mjs";

// M5 voucher settlement list (logs/m5-impl-design.md "分片与 listHash", "Fable 复核后的补充"; ENCODING.md
// "M5 voucher settlement sealing"). Pure functions: the validator seals a period with them and wallets can recompute
// a part's listHash from its entries.
const U16_MAX = 0xffff;
const U32_MAX = 0xffffffffn;
const U64_MAX = 0xffffffffffffffffn;
const MIN_VOUCHERS = BigInt(VOUCHER_SETTLEMENT_MIN_VOUCHERS);
const LIST_DOMAIN_BYTES = Bytes.from(VOUCHER_SETTLEMENT_LIST_DOMAIN, "utf8");
const LOWER_HEX_BYTES = /^(?:[0-9a-f]{2})+$/;
const STAKE_TXID_HEX = /^[0-9a-f]{64}$/;

function scriptBytes(scriptHex) {
  if (typeof scriptHex !== "string" || !LOWER_HEX_BYTES.test(scriptHex)) {
    throw new TypeError("settlement script must be nonempty lowercase hex");
  }
  return Bytes.from(scriptHex, "hex");
}

// Raw script byte order; on an equal prefix the shorter script comes first.
export function compareSettlementScriptHex(leftHex, rightHex) {
  const left = scriptBytes(leftHex);
  const right = scriptBytes(rightHex);
  // consensus-math-allow: compares two byte-array lengths to bound a byte-by-byte comparison.
  const sharedLength = Math.min(left.length, right.length);
  for (let index = 0; index < sharedLength; index += 1) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1;
  }
  if (left.length === right.length) return 0;
  return left.length < right.length ? -1 : 1;
}

// Payout per entry: N vouchers at the voucher price, minus one node fee for the output.
export function voucherSettlementAmountSats(vouchers) {
  if (typeof vouchers !== "bigint" || vouchers < MIN_VOUCHERS) {
    throw new RangeError("settlement entry needs at least the minimum voucher count");
  }
  return vouchers * VOUCHER_PRICE_SATS - VOUCHER_SETTLEMENT_NODE_FEE_SATS;
}

function u32le(value, label) {
  const number = typeof value === "bigint" ? value : BigInt(value);
  if (number < 0n || number > U32_MAX) throw new RangeError(`${label} must fit u32`);
  const encoded = Bytes.alloc(4);
  encoded.writeUInt32LE(Number(number));
  return encoded;
}

function u64le(value, label) {
  if (typeof value !== "bigint" || value < 0n || value > U64_MAX) throw new RangeError(`${label} must fit u64`);
  const encoded = Bytes.alloc(8);
  encoded.writeBigUInt64LE(value);
  return encoded;
}

function decimalBigInt(value, label) {
  if (typeof value !== "string" || !/^(?:0|[1-9][0-9]*)$/.test(value)) {
    throw new TypeError(`${label} must be a canonical decimal string`);
  }
  return BigInt(value);
}

// Bytes hashed for one part: domain || u32le period || u32le partIndex || u32le count || per entry u16le script
// length || script || u32le vouchers || u64le amountSats. Entries carry decimal-string vouchers and amountSats.
export function encodeVoucherSettlementListPart({ period, partIndex, entries }) {
  if (!Array.isArray(entries) || entries.length > VOUCHER_SETTLEMENT_MAX_LIST_ENTRIES) {
    throw new RangeError("settlement part has too many entries");
  }
  const fields = [LIST_DOMAIN_BYTES, u32le(period, "period"), u32le(partIndex, "partIndex")];
  fields.push(u32le(entries.length, "entry count"));
  for (const entry of entries) {
    const script = scriptBytes(entry.scriptHex);
    if (script.length > U16_MAX) throw new RangeError("settlement script length must fit u16");
    const scriptLength = Bytes.alloc(2);
    scriptLength.writeUInt16LE(script.length);
    fields.push(scriptLength, script);
    fields.push(u32le(decimalBigInt(entry.vouchers, "vouchers"), "vouchers"));
    fields.push(u64le(decimalBigInt(entry.amountSats, "amountSats"), "amountSats"));
  }
  return Bytes.concat(fields);
}

export function voucherSettlementListHash(part) {
  return createHash("sha256").update(encodeVoucherSettlementListPart(part)).digest("hex");
}

function assertStakeDelta(delta) {
  if (typeof delta?.stakeTxid !== "string" || !STAKE_TXID_HEX.test(delta.stakeTxid)) {
    throw new TypeError("settlement stake txid must be 32-byte lowercase hex");
  }
  if (typeof delta.vouchers !== "bigint" || delta.vouchers < 1n) {
    throw new RangeError("settlement stake delta must be a positive bigint");
  }
  scriptBytes(delta.scriptHex);
}

// Sums each script's new vouchers; the per-stake details are sorted by stakeTxid. The Map only groups: every output
// array is sorted below by an explicit key, never by Map insertion order.
function groupDeltasByScript(stakeDeltas) {
  const byScript = new Map();
  for (const delta of stakeDeltas) {
    assertStakeDelta(delta);
    let group = byScript.get(delta.scriptHex);
    if (!group) {
      group = { scriptHex: delta.scriptHex, vouchers: 0n, stakes: [] };
      byScript.set(delta.scriptHex, group);
    }
    group.vouchers += delta.vouchers;
    group.stakes.push({
      stakeTxid: delta.stakeTxid,
      vouchers: delta.vouchers.toString(),
    });
  }
  const groups = [...byScript.values()];
  for (const group of groups) {
    group.stakes.sort((left, right) => compareCodePoints(left.stakeTxid, right.stakeTxid));
  }
  return groups.sort((left, right) => compareSettlementScriptHex(left.scriptHex, right.scriptHex));
}

function exclusionReason(group) {
  if (!isAllowedPayoutScriptHex(group.scriptHex)) return VOUCHER_SETTLEMENT_EXCLUDED_REASONS.PAYOUT_SCRIPT_NOT_ALLOWED;
  if (group.vouchers > U32_MAX) return VOUCHER_SETTLEMENT_EXCLUDED_REASONS.VOUCHER_COUNT_EXCEEDS_U32;
  return null;
}

function splitIntoParts(period, entries) {
  const parts = [];
  for (let start = 0; start < entries.length; start += VOUCHER_SETTLEMENT_MAX_LIST_ENTRIES) {
    const partIndex = parts.length;
    const partEntries = entries.slice(start, start + VOUCHER_SETTLEMENT_MAX_LIST_ENTRIES);
    parts.push({
      partIndex,
      listHash: voucherSettlementListHash({
        period,
        partIndex,
        entries: partEntries,
      }),
      entries: partEntries,
      paid: false,
      paidTxid: null,
      paidHeight: null,
    });
  }
  return parts;
}

// The sealed record of period k. stakeDeltas lists each stake's newly matured vouchers (bigint >= 1).
export function buildVoucherSettlementRecord({ period, sealHeight, snapshotHeight, stakeDeltas }) {
  if (!Number.isSafeInteger(period) || period < 1) throw new RangeError("settlement period must be an integer >= 1");
  u32le(period, "period");
  if (!Array.isArray(stakeDeltas)) throw new TypeError("settlement stake deltas must be an array");
  const entries = [];
  const excluded = [];
  for (const group of groupDeltasByScript(stakeDeltas)) {
    if (group.vouchers < MIN_VOUCHERS) continue;
    const reason = exclusionReason(group);
    if (reason !== null) {
      excluded.push({
        scriptHex: group.scriptHex,
        vouchers: group.vouchers.toString(),
        reason,
      });
      continue;
    }
    entries.push({
      scriptHex: group.scriptHex,
      vouchers: group.vouchers.toString(),
      amountSats: voucherSettlementAmountSats(group.vouchers).toString(),
      stakes: group.stakes,
    });
  }
  return {
    version: VOUCHER_SETTLEMENT_RECORD_VERSION,
    period,
    sealHeight,
    snapshotHeight,
    parts: splitIntoParts(period, entries),
    excluded,
  };
}
