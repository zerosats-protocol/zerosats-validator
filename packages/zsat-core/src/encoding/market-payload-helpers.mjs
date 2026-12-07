import { Bytes } from "./bytes.mjs";
import { createHash } from "./hash.mjs";
import { ATOMIC_PER_ZSAT, CANONICAL_BUY_ENCODING_VERSION } from "../params/consensus.mjs";
import { ENVELOPE_TYPES, encodeEnvelope, parseEnvelope } from "./envelope.mjs";
import { computeHbody } from "./hbody.mjs";
import { decodeGroth16Proof } from "./proof-binary.mjs";
import { quoteCurrentPriceListingBurn } from "../rules/market-policy.mjs";
import { decodePayloadHeader, encodePayloadHeader, PAYLOAD_PROTOCOL_ID } from "./payload-envelope.mjs";
import { ID_TO_TYPE, encodeBinaryValue, decodeBinaryValue, u16 } from "./market-payload-codec.mjs";
import { fieldBytes } from "./field-bytes.mjs";
import { NOTE_CIPHERTEXT_BYTES } from "./note-ciphertext.mjs";

export { fieldBytes };
export const fixed = (hex, length, label) => {
  const out = Bytes.from(hex, "hex");
  if (out.length !== length) throw new RangeError(`${label} must be ${length} bytes`);
  return out;
};
export const u32le = (value) => {
  const out = Bytes.alloc(4);
  out.writeUInt32LE(value);
  return out;
};
export const u64le = (value) => {
  const out = Bytes.alloc(8);
  out.writeBigUInt64LE(BigInt(value));
  return out;
};
export const i32le = (value) => {
  const out = Bytes.alloc(4);
  out.writeInt32LE(value);
  return out;
};

export function u8Index(value, label = "hbody index") {
  // Reject out-of-byte values before writing so distinct indexes cannot alias in the hbody preimage.
  if (!Number.isInteger(value) || value < 0 || value > 255) throw new RangeError(`${label} must fit u8 (0..255)`);
  return value;
}

export function noteCiphertextFor(record) {
  if (record.type === "VOUCHER_BUY") {
    return Bytes.concat([
      u32le(record.count),
      u64le(record.paymentSats),
      u32le(record.paymentOutputIndex),
      fieldBytes(record.buyerPk),
      fixed(record.buyerViewPkHex, 32, "voucher buyer view public key"),
      fixed(record.buyerCiphertextHex, NOTE_CIPHERTEXT_BYTES, "voucher buyer ciphertext"),
    ]);
  }
  if (record.type === "STAKE")
    return Bytes.concat([
      u64le(record.stakeAtomic),
      fixed(record.nodePayoutScriptHex, Bytes.from(record.nodePayoutScriptHex, "hex").length, "node payout script"),
      fixed(record.nodeSignPk, 32, "nodeSignPk"),
      fieldBytes(record.unstakeRefundPk),
      fixed(record.unstakeRefundViewPkHex, 32, "unstakeRefundViewPk"),
      fixed(record.unstakeRecognitionCiphertextHex, NOTE_CIPHERTEXT_BYTES, "unstake recognition ciphertext"),
      fieldBytes(record.noteRoot),
      fixed(record.changeCiphertextHex, NOTE_CIPHERTEXT_BYTES, "STAKE change ciphertext"),
    ]);
  if (record.type === "DIGEST")
    return Bytes.concat([
      fixed(record.stakeTxid, 32, "stakeTxid"),
      u32le(record.height),
      u16(record.running_version),
      u16(record.signal.V),
      u32le(record.signal.H),
      fixed(record.signal.rule_hash, 32, "DIGEST signal rule_hash"),
      fixed(record.state_root, 32, "state_root"),
      fixed(record.sig, 64, "DIGEST signature"),
    ]);
  if (record.type === "UNSTAKE")
    return Bytes.concat([fixed(record.stakeTxid, 32, "stakeTxid"), fixed(record.sig, 64, "UNSTAKE signature")]);
  if (record.type === "LIST") {
    const anchorOutputIndexes = record.anchorOutputIndexes.map((value) =>
      u8Index(value, "LIST anchorOutputIndexes value"),
    );
    return Bytes.concat([
      fieldBytes(record.sellerRefundPk),
      fixed(record.sellerRefundViewPkHex, 32, "sellerRefundViewPk"),
      fixed(record.sellerRecognitionCiphertextHex, NOTE_CIPHERTEXT_BYTES, "seller recognition ciphertext"),
      fixed(record.shareTableHash, 32, "share table hash"),
      u32le(record.rulesVersion),
      u32le(record.refHeight),
      u64le(record.vPubOutAtomic ?? "0"),
      u32le(record.burnsAtomic?.length ?? 0),
      ...(record.burnsAtomic ?? []).map(u64le),
      ...(record.unitPriceSats ?? []).map(u64le),
      ...(record.lotGrossPricesSats ?? []).map(u64le),
      ...(record.noteRoot === undefined ? [] : [fieldBytes(record.noteRoot)]),
      ...(record.changeCiphertextHex === undefined
        ? []
        : [fixed(record.changeCiphertextHex, NOTE_CIPHERTEXT_BYTES, "LIST change ciphertext")]),
      Bytes.from(anchorOutputIndexes),
    ]);
  }
  if (record.type === "BUY") {
    record.anchors.forEach((anchor, inputIndex) => u8Index(anchor.lotIndex, `BUY anchor ${inputIndex} lotIndex`));
    return Bytes.concat([
      fieldBytes(record.buyerPk),
      u64le(record.buyerKeyIndex),
      fieldBytes(record.referrerPk ?? "0"),
      u32le(record.rulesVersion),
      u32le(record.anchors.length),
      ...record.anchors.flatMap((anchor, inputIndex) => [
        fixed(anchor.listingTxid, 32, `anchor ${inputIndex} listing txid`),
        Bytes.from([anchor.lotIndex]),
        u32le(anchor.sellerOutputIndex),
        u32le(anchor.nodeFeeOutputIndex),
        u32le(anchor.anchorRefundOutputIndex),
      ]),
      u32le(record.buyerPaidOutputIndexes.length),
      ...record.buyerPaidOutputIndexes.map(u32le),
      u32le(
        record.referrerOutputIndex === null || record.referrerOutputIndex === undefined
          ? 0xffffffff
          : record.referrerOutputIndex,
      ),
      u32le(record.noReferrerOutputIndex ?? 0xffffffff),
      u32le(record.nodeFeeOutputIndexes.length),
      ...record.nodeFeeOutputIndexes.map(u32le),
      u32le(record.fixedNodeFeeOutputIndex),
    ]);
  }
  const lotIndexes = record.lotIndexes.map((value) => u8Index(value, "CANCEL lotIndexes value"));
  return Bytes.concat([Bytes.from(record.listingTxid, "hex"), Bytes.from(lotIndexes)]);
}
