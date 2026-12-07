import { createHash } from "node:crypto";
import { compareCodePoints } from "../../packages/zsat-core/src/encoding/canonical-order.mjs";

export function encodeVoucherMarkerScript(marker) {
  const data = Buffer.from(`ZV1:${JSON.stringify(marker)}`, "utf8");
  const push =
    data.length <= 75
      ? Buffer.from([data.length])
      : data.length <= 255
        ? Buffer.from([0x4c, data.length])
        : Buffer.from([0x4d, data.length & 255, data.length >> 8]);
  return Buffer.concat([Buffer.from([0x6a]), push, data]).toString("hex");
}

function markerFromOutput(output) {
  const bytes = Buffer.from(output.scriptPubKey?.hex ?? "", "hex");
  if (bytes[0] !== 0x6a) return null;
  let i = 1,
    len = bytes[i++];
  if (len === 0x4c) len = bytes[i++];
  else if (len === 0x4d) {
    len = bytes[i] | (bytes[i + 1] << 8);
    i += 2;
  } else if (len > 75) return null;
  const text = bytes.subarray(i, i + len).toString("utf8");
  if (!text.startsWith("ZV1:")) return null;
  try {
    const marker = JSON.parse(text.slice("ZV1:".length));
    if (marker.t === "I")
      return {
        type: "ISSUE",
        batchId: marker.b,
        count: marker.c,
        poolVout: marker.v,
        amountSats: marker.a,
        poolScriptHex: marker.s,
      };
    if (marker.t === "S")
      return {
        type: "SETTLE",
        batchId: marker.b,
        count: marker.c,
        poolChangeVout: marker.i,
        payoutVout: marker.q,
        payoutScriptHex: marker.p,
      };
    return marker;
  } catch {
    return null;
  }
}
function sat(value) {
  const match = /^(0|[1-9][0-9]*)(?:\.([0-9]*))?(?:e([+-]?[0-9]+))?$/i.exec(String(value));
  if (!match) throw new TypeError("Bitcoin amount must be a canonical decimal");
  const fractionText = match[2] ?? "";
  const coefficient = BigInt(`${match[1]}${fractionText}`);
  const satsExponent = BigInt(match[3] ?? "0") - BigInt(fractionText.length) + 8n;
  let amountSats;
  if (satsExponent >= 0n) {
    amountSats = coefficient * 10n ** satsExponent;
  } else {
    const divisor = 10n ** -satsExponent;
    if (coefficient % divisor !== 0n) throw new RangeError("Bitcoin amount contains fractional satoshis");
    amountSats = coefficient / divisor;
  }
  if (amountSats > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("Bitcoin amount exceeds safe satoshis");
  return Number(amountSats);
}
const outAt = (tx, n) => tx.vout?.find((o) => o.n === n);
const amountAt = (tx, n) => {
  const o = outAt(tx, n);
  return o ? sat(o.value) : null;
};
const scriptAt = (tx, n) => outAt(tx, n)?.scriptPubKey?.hex?.toLowerCase() ?? null;

export function replayVoucherBlocks({ blocks, config, poolScriptHex }) {
  if (
    !Array.isArray(blocks) ||
    !Number.isSafeInteger(config?.voucherValueSats) ||
    !Number.isSafeInteger(config?.settlementThreshold)
  )
    throw new TypeError("voucher replay config or blocks are invalid");
  const pool = String(poolScriptHex).toLowerCase(),
    batches = new Map(),
    settlements = [],
    blockRoots = [];
  let previousHeight = -1;
  for (const block of blocks) {
    if (!Number.isSafeInteger(block.height) || block.height <= previousHeight)
      throw new RangeError("voucher blocks must have increasing heights");
    previousHeight = block.height;
    for (const tx of block.tx ?? []) {
      for (const output of tx.vout ?? []) {
        const marker = markerFromOutput(output);
        if (!marker) continue;
        if (marker.type === "ISSUE") {
          if (
            !marker.batchId ||
            batches.has(marker.batchId) ||
            !Number.isSafeInteger(marker.count) ||
            marker.count <= 0
          )
            throw new Error("voucher ISSUE marker is invalid or duplicated");
          if (
            scriptAt(tx, marker.poolVout) !== pool ||
            amountAt(tx, marker.poolVout) !== marker.amountSats ||
            marker.amountSats < marker.count * config.voucherValueSats
          )
            throw new Error("voucher pool funding does not cover issued vouchers");
          if (marker.poolScriptHex && String(marker.poolScriptHex).toLowerCase() !== pool)
            throw new Error("voucher ISSUE pool script mismatch");
          batches.set(marker.batchId, {
            issued: marker.count,
            redeemed: 0,
            remaining: marker.count,
            issuedAtHeight: block.height,
            poolOutpoint: { txid: tx.txid, vout: marker.poolVout },
            poolAmountSats: marker.amountSats,
          });
          continue;
        }
        if (marker.type !== "SETTLE") continue;
        const batch = batches.get(marker.batchId);
        if (!batch) throw new Error("voucher settlement references unknown batch");
        if (batch.remaining === 0) throw new Error("voucher settlement has no remaining vouchers");
        if (!Number.isSafeInteger(marker.count) || marker.count <= 0 || marker.count > batch.remaining)
          throw new Error("voucher settlement count is invalid");
        const matchingInput =
          tx.vin?.findIndex(
            (input) => input.txid === batch.poolOutpoint.txid && input.vout === batch.poolOutpoint.vout,
          ) ?? -1;
        if (matchingInput < 0) throw new Error("voucher settlement did not spend the funded pool outpoint");
        const witness = tx.vin[matchingInput].txinwitness ?? [];
        const signerCount = witness.filter((value) => value !== "").length - 1;
        if (signerCount < config.settlementThreshold) throw new Error("voucher settlement multisig threshold not met");
        const payoutSats = marker.count * config.voucherValueSats;
        if (
          amountAt(tx, marker.payoutVout) !== payoutSats ||
          scriptAt(tx, marker.payoutVout) !== String(marker.payoutScriptHex).toLowerCase()
        )
          throw new Error("voucher settlement payout does not match redeemed amount");
        const remaining = batch.remaining - marker.count;
        let nextOutpoint = null,
          nextAmount = 0;
        if (remaining > 0) {
          nextAmount = amountAt(tx, marker.poolChangeVout);
          if (scriptAt(tx, marker.poolChangeVout) !== pool || nextAmount < remaining * config.voucherValueSats)
            throw new Error("voucher pool change does not cover remaining vouchers");
          nextOutpoint = { txid: tx.txid, vout: marker.poolChangeVout };
        }
        batch.remaining = remaining;
        batch.redeemed += marker.count;
        batch.poolOutpoint = nextOutpoint;
        batch.poolAmountSats = nextAmount;
        settlements.push({
          txid: tx.txid,
          batchId: marker.batchId,
          height: block.height,
          count: marker.count,
          payoutSats,
          signerCount,
        });
      }
    }
    const serial = [...batches]
      .sort(([a], [b]) => compareCodePoints(a, b))
      .map(([id, b]) => [id, b.issued, b.redeemed, b.remaining, b.issuedAtHeight, b.poolOutpoint]);
    blockRoots.push({
      height: block.height,
      stateRoot: createHash("sha256").update(JSON.stringify(serial)).digest("hex"),
    });
  }
  return {
    batches: Object.fromEntries(batches),
    settlements,
    blockRoots,
    stateRoot: blockRoots.at(-1)?.stateRoot ?? createHash("sha256").update("[]").digest("hex"),
  };
}
