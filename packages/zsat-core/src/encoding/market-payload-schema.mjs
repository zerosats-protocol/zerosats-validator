import { Bytes } from "./bytes.mjs";
import { BN254_SCALAR_MODULUS, CANONICAL_BUY_ENCODING_VERSION } from "../params/consensus.mjs";
import { ENVELOPE_TYPES } from "./envelope.mjs";
export const FIELD = BN254_SCALAR_MODULUS;
export { CANONICAL_BUY_ENCODING_VERSION };
export const TYPE_TO_ID = Object.freeze({
  LIST: ENVELOPE_TYPES.LIST,
  BUY: ENVELOPE_TYPES.BUY,
  CANCEL: ENVELOPE_TYPES.CANCEL,
  STAKE: ENVELOPE_TYPES.STAKE,
  DIGEST: ENVELOPE_TYPES.DIGEST,
  UNSTAKE: ENVELOPE_TYPES.UNSTAKE,
  VOUCHER_BUY: ENVELOPE_TYPES.VOUCHER_BUY,
});
export const ID_TO_TYPE = new Map(Object.entries(TYPE_TO_ID).map(([name, id]) => [id, name]));
export const V2_KEYS = [
  "type",
  "version",
  "sellerRefundPk",
  "sellerRefundViewPkHex",
  "sellerRecognitionCiphertextHex",
  "shareTableHash",
  "rulesVersion",
  "listingHeight",
  "currentPriceTier",
  "vPubOutAtomic",
  "burnsAtomic",
  "unitPriceSats",
  "lotGrossPricesSats",
  "noteRoot",
  "changeCiphertextHex",
  "nodePayoutScriptHex",
  "anchorOutputIndexes",
  "listingProof",
  "proof",
  "publicSignals",
  "a",
  "b",
  "c",
  "buyerPk",
  "buyerViewPkHex",
  "buyerRecognitionCiphertextHex",
  "referrerPk",
  "referrerScriptHex",
  "anchors",
  "listingTxid",
  "lotIndex",
  "sellerOutputIndex",
  "nodeFeeOutputIndex",
  "anchorRefundOutputIndex",
  "anchorRefundOutputIndexes",
  "buyerPaidOutputIndexes",
  "referrerOutputIndex",
  "nodeFeeOutputIndexes",
  "fixedNodeFeeOutputIndex",
  "hbody",
  "envelopeHex",
  "shareTableAtomic",
  "priceTierIndices",
  "sellerBurnAtomic",
  "buyerLotValuesAtomic",
  "recentSales",
  "valueAtomic",
  "unitPriceSats",
  "priceSats",
  "pi_a",
  "pi_b",
  "pi_c",
  "zsatCompressed",
  "refHeight",
  "sharePricesSats",
  "noReferrerOutputIndex",
  "stakeAtomic",
  "nodeSignPk",
  "unstakeRefundPk",
  "unstakeRefundViewPkHex",
  "unstakeRecognitionCiphertextHex",
  "stakeProof",
  "running_version",
  "digestVersion",
  "apiUrl",
  "signal",
  "V",
  "H",
  "rule_hash",
  "state_root",
  "sig",
  "stakeTxid",
  "height",
  "lotIndexes",
  "recordId",
  "records",
  "proofs",
  "ticket",
  "ownerPk",
  "buyerKeyIndex",
  "commitment",
  "fees",
  "feeSats",
  "feeOutputIndex",
  "ownerId",
  "root",
  "creditsSpent",
  "ciphertextsHex",
  "ownerPkOut",
  "creditsOut",
  "valueOut",
  "valueIn",
  "creditsIn",
  "nullifiers",
  "outputCommitments",
  "protocol",
  "curve",
  "curveName",
  "referrerPayoutScriptHex",
  "payoutSeq",
  "relayNodePayoutScriptHex",
  "count",
  "paymentSats",
  "buyerCiphertextHex",
  "paymentOutputIndex",
];
export const V2_KEY_IDS = new Map(V2_KEYS.map((key, index) => [key, index]));
export const V2_ID_KEYS = new Map(V2_KEYS.map((key, index) => [index, key]));
export const u16 = (value) => {
  const out = Bytes.alloc(2);
  out.writeUInt16LE(value);
  return out;
};
export const u256le = (value) => {
  let n = BigInt(value);
  if (n < 0n) n = (1n << 256n) + n;
  if (n < 0n || n >= 1n << 256n) throw new RangeError("binary payload integer exceeds 256 bits");
  const out = Bytes.alloc(32);
  for (let i = 0; i < 32; i++) {
    out[i] = Number(n & 255n);
    n >>= 8n;
  }
  return out;
};

export const FIELD_VALUE_KEYS = new Set([
  "sellerRefundPk",
  "buyerPk",
  "referrerPk",
  "noteRoot",
  "hbody",
  "publicSignals",
  "proof",
  "pi_a",
  "pi_b",
  "pi_c",
  "unstakeRefundPk",
  "ownerPk",
  "commitment",
  "root",
  "ownerId",
  "nullifiers",
  "outputCommitments",
]);
export const U64_VALUE_KEYS = new Set([
  "vPubOutAtomic",
  "stakeAtomic",
  "burnsAtomic",
  "unitPriceSats",
  "lotGrossPricesSats",
  "shareTableAtomic",
  "sellerBurnAtomic",
  "buyerLotValuesAtomic",
  "valueAtomic",
  "priceSats",
  "feeSats",
  "paymentSats",
  "buyerKeyIndex",
]);
export const U32_VALUE_KEYS = new Set([
  "rulesVersion",
  "listingHeight",
  "currentPriceTier",
  "refHeight",
  "version",
  "creditsSpent",
  "count",
  "H",
  "height",
  "feeOutputIndex",
  "paymentOutputIndex",
]);
export const U16_VALUE_KEYS = new Set(["running_version", "digestVersion", "V"]);
export const INDEX_VALUE_KEYS = new Set([
  "anchorOutputIndexes",
  "lotIndex",
  "lotIndexes",
  "sellerOutputIndex",
  "nodeFeeOutputIndex",
  "anchorRefundOutputIndex",
  "buyerPaidOutputIndexes",
  "referrerOutputIndex",
  "nodeFeeOutputIndexes",
  "fixedNodeFeeOutputIndex",
  "noReferrerOutputIndex",
]);
export const HEX_VALUE_KEYS = new Set([
  "sellerRefundViewPkHex",
  "sellerRecognitionCiphertextHex",
  "shareTableHash",
  "changeCiphertextHex",
  "nodePayoutScriptHex",
  "buyerViewPkHex",
  "buyerCiphertextHex",
  "buyerRecognitionCiphertextHex",
  "referrerScriptHex",
  "referrerPayoutScriptHex",
  "relayNodePayoutScriptHex",
  "listingTxid",
  "pi_a",
  "pi_b",
  "pi_c",
  "nodeSignPk",
  "unstakeRefundViewPkHex",
  "unstakeRecognitionCiphertextHex",
  "stakeTxid",
  "state_root",
  "sig",
  "rule_hash",
  "ciphertextsHex",
  "zsatCompressed",
]);
export const NUMBER_VALUE_KEYS = new Set([
  ...U32_VALUE_KEYS,
  ...U16_VALUE_KEYS,
  ...INDEX_VALUE_KEYS,
  "unitPriceSats",
  "lotGrossPricesSats",
  "feeSats",
]);
export const STRING_INTEGER_KEYS = new Set(
  [...U64_VALUE_KEYS].filter((key) => !["unitPriceSats", "lotGrossPricesSats", "feeSats"].includes(key)),
);
export const binaryWidth = (key) =>
  FIELD_VALUE_KEYS.has(key)
    ? 32
    : U64_VALUE_KEYS.has(key)
      ? 8
      : U32_VALUE_KEYS.has(key)
        ? 4
        : U16_VALUE_KEYS.has(key)
          ? 2
          : INDEX_VALUE_KEYS.has(key)
            ? 4
            : 8;
export const signedInRange = (n, width) => n >= -(1n << BigInt(width * 8 - 1)) && n < 1n << BigInt(width * 8 - 1);
export const isUnsignedKey = (key) =>
  U64_VALUE_KEYS.has(key) || U32_VALUE_KEYS.has(key) || U16_VALUE_KEYS.has(key) || INDEX_VALUE_KEYS.has(key);
export const unsignedInRange = (n, width) => n >= 0n && n < 1n << BigInt(width * 8);
