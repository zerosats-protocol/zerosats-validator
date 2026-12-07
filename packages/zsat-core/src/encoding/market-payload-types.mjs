import {
  BN254_SCALAR_MODULUS,
  MAX_BUY_LOTS,
  MAX_CLAIM_OWNERS,
  MAX_CLAIM_RECORDS,
  MAX_LIST_LOTS,
  MAX_VOUCHERS_PER_BUY,
} from "../params/consensus.mjs";
import { isAllowedPayoutScriptHex } from "./script-validation.mjs";
import { NOTE_CIPHERTEXT_HEX_LENGTH } from "./note-ciphertext.mjs";
import { validateListingShareTableAtomic } from "./listing-share-table.mjs";

const META = ["type", "version", "envelopeHex", "hbody"];
const LISTING_PROOF_KEYS = ["proof", "nullifiers", "outputCommitments"];
const TYPE_SCHEMAS = Object.freeze({
  LIST: {
    required: [
      ...META,
      "shareTableAtomic",
      "sharePricesSats",
      "unitPriceSats",
      "lotGrossPricesSats",
      "refHeight",
      "burnsAtomic",
      "sellerBurnAtomic",
      "vPubOutAtomic",
      "buyerLotValuesAtomic",
      "shareTableHash",
      "anchorOutputIndexes",
      "sellerRefundPk",
      "sellerRefundViewPkHex",
      "sellerRecognitionCiphertextHex",
      "rulesVersion",
    ],
    optional: ["noteRoot", "changeCiphertextHex", "listingProof", "relayNodePayoutScriptHex", "creditsSpent"],
  },
  BUY: {
    required: [
      "type",
      "version",
      "envelopeHex",
      "hbody",
      "anchors",
      "buyerPk",
      "buyerKeyIndex",
      "referrerPk",
      "rulesVersion",
      "buyerPaidOutputIndexes",
      "referrerOutputIndex",
      "nodeFeeOutputIndexes",
      "fixedNodeFeeOutputIndex",
    ],
    optional: ["referrerScriptHex", "noReferrerOutputIndex"],
  },
  CANCEL: {
    required: [...META, "listingTxid", "lotIndexes"],
    optional: [],
  },
  STAKE: {
    required: [
      ...META,
      "stakeAtomic",
      "nodePayoutScriptHex",
      "nodeSignPk",
      "unstakeRefundPk",
      "unstakeRefundViewPkHex",
      "unstakeRecognitionCiphertextHex",
      "noteRoot",
      "changeCiphertextHex",
      "vPubOutAtomic",
    ],
    optional: ["stakeProof"],
  },
  DIGEST: {
    required: [...META, "stakeTxid", "height", "digestVersion", "running_version", "signal", "state_root", "sig"],
    optional: ["apiUrl"],
  },
  UNSTAKE: {
    required: [...META, "stakeTxid", "sig"],
    optional: [],
  },
  VOUCHER_BUY: {
    required: [
      ...META,
      "count",
      "paymentSats",
      "paymentOutputIndex",
      "buyerPk",
      "buyerViewPkHex",
      "buyerCiphertextHex",
    ],
    optional: [],
  },
  TRANSFER: {
    required: ["type", "version", "root", "creditsSpent", "hbody", "envelopeHex", "ciphertextsHex", "proof"],
    optional: ["publicSignals", "nullifiers", "outputCommitments", "relayNodePayoutScriptHex"],
    conditional(record) {
      return Array.isArray(record.publicSignals) ? ["publicSignals"] : ["nullifiers", "outputCommitments"];
    },
  },
  CLAIM: {
    required: ["type", "version", "records", "proofs", "ticket", "fees"],
    optional: ["referrerPayoutScriptHex", "payoutSeq"],
  },
});

const NESTED_SCHEMAS = Object.freeze({
  anchors: {
    required: ["listingTxid", "lotIndex", "sellerOutputIndex", "nodeFeeOutputIndex", "anchorRefundOutputIndex"],
  },
  listingProof: { required: LISTING_PROOF_KEYS },
  stakeProof: { required: LISTING_PROOF_KEYS },
  signal: { required: ["V", "H", "rule_hash"] },
  records: { required: ["recordId"] },
  proofs: { required: ["ownerId", "proof"] },
  ticket: { required: ["ownerPk", "buyerKeyIndex"], optional: ["commitment"] },
  fees: { required: ["feeSats", "feeOutputIndex"] },
});

const HEX_KEYS = new Set([
  "envelopeHex",
  "sellerRefundViewPkHex",
  "sellerRecognitionCiphertextHex",
  "shareTableHash",
  "changeCiphertextHex",
  "nodePayoutScriptHex",
  "buyerViewPkHex",
  "buyerRecognitionCiphertextHex",
  "buyerCiphertextHex",
  "referrerScriptHex",
  "referrerPayoutScriptHex",
  "relayNodePayoutScriptHex",
  "listingTxid",
  "unstakeRefundViewPkHex",
  "unstakeRecognitionCiphertextHex",
  "nodeSignPk",
  "stakeTxid",
  "state_root",
  "sig",
  "rule_hash",
]);
const STRING_INTEGER_KEYS = new Set([
  "payoutSeq",
  "sellerRefundPk",
  "buyerPk",
  "referrerPk",
  "noteRoot",
  "vPubOutAtomic",
  "burnsAtomic",
  "sellerBurnAtomic",
  "buyerLotValuesAtomic",
  "stakeAtomic",
  "unstakeRefundPk",
  "root",
  "nullifiers",
  "outputCommitments",
  "ownerPk",
  "commitment",
  "ownerId",
  "shareTableAtomic",
  "publicSignals",
  "buyerKeyIndex",
  "paymentSats",
]);
const NUMBER_KEYS = new Set([
  "version",
  "digestVersion",
  "refHeight",
  "rulesVersion",
  "listingHeight",
  "currentPriceTier",
  "sellerOutputIndex",
  "nodeFeeOutputIndex",
  "anchorRefundOutputIndex",
  "buyerPaidOutputIndexes",
  "referrerOutputIndex",
  "noReferrerOutputIndex",
  "nodeFeeOutputIndexes",
  "fixedNodeFeeOutputIndex",
  "anchorOutputIndexes",
  "lotIndexes",
  "lotIndex",
  "unitPriceSats",
  "sharePricesSats",
  "lotGrossPricesSats",
  "priceTierIndices",
  "height",
  "running_version",
  "V",
  "H",
  "creditsSpent",
  "count",
  "feeOutputIndex",
  "paymentOutputIndex",
  "feeSats",
  "anchorRefundOutputIndexes",
]);
const STRING_KEYS = new Set(["recordId", "apiUrl"]);
const MAX_ARRAY_LENGTH = Object.freeze({
  anchors: MAX_BUY_LOTS,
  records: MAX_CLAIM_RECORDS,
  proofs: MAX_CLAIM_OWNERS,
  shareTableAtomic: MAX_LIST_LOTS,
  sharePricesSats: MAX_LIST_LOTS,
  unitPriceSats: MAX_LIST_LOTS,
  lotGrossPricesSats: MAX_LIST_LOTS,
  burnsAtomic: MAX_LIST_LOTS,
  buyerLotValuesAtomic: MAX_LIST_LOTS,
  anchorOutputIndexes: MAX_LIST_LOTS,
  lotIndexes: MAX_BUY_LOTS,
  anchorRefundOutputIndexes: MAX_BUY_LOTS,
  buyerPaidOutputIndexes: 256,
  nodeFeeOutputIndexes: MAX_BUY_LOTS,
  publicSignals: 12,
  nullifiers: 2,
  outputCommitments: 2,
  ciphertextsHex: 8,
});
export { MAX_ARRAY_LENGTH };

function missingFieldMessage(path, key, topLevel) {
  return topLevel ? `${path} payload is missing ${key}` : `${path} is missing required field ${key}`;
}

function assertKeys(value, allowed, required, path, topLevel = false) {
  if (!value || typeof value !== "object" || Array.isArray(value) || value instanceof Uint8Array) {
    throw new TypeError(`${path} must be an object`);
  }
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new TypeError(`${path} has unknown field ${key}`);
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) {
      throw new TypeError(missingFieldMessage(path, key, topLevel));
    }
  }
}

function assertValue(key, value, path) {
  if (value === undefined) throw new TypeError(`${path} must not be undefined`);
  if (key === "shareTableAtomic") {
    validateListingShareTableAtomic(value);
    return;
  }
  if (key === "hbody") {
    if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value)) {
      throw new TypeError(`${path} must be a canonical field decimal string`);
    }
    return;
  }
  if (HEX_KEYS.has(key)) {
    if (typeof value !== "string" || !/^(?:[0-9a-f]{2})*$/i.test(value)) {
      throw new TypeError(`${path} must be an even-length hexadecimal string`);
    }
    return;
  }
  if (STRING_INTEGER_KEYS.has(key)) {
    if (Array.isArray(value)) {
      if (value.some((item) => typeof item !== "string" || !/^(0|[1-9][0-9]*)$/.test(item))) {
        throw new TypeError(`${path} must contain canonical decimal strings`);
      }
      return;
    }
    if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value)) {
      throw new TypeError(`${path} must be a canonical decimal string`);
    }
    return;
  }
  if (NUMBER_KEYS.has(key)) {
    if (value === null && key === "referrerOutputIndex") return;
    const values = Array.isArray(value) ? value : [value];
    if (values.some((item) => typeof item !== "number")) {
      throw new TypeError(`${path} must use its canonical numeric representation`);
    }
    if (values.some((item) => !Number.isSafeInteger(item) || item < 0)) {
      throw new TypeError(`${path} must contain nonnegative safe integers`);
    }
    if (["anchorOutputIndexes", "lotIndex", "lotIndexes"].includes(key) && values.some((item) => item > 255)) {
      throw new RangeError(`${path} values must fit u8 (0..255)`);
    }
    return;
  }
  if (STRING_KEYS.has(key)) {
    if (typeof value !== "string") {
      throw new TypeError(`${path} has an invalid string value`);
    }
    return;
  }
  if (key === "proof") {
    const bytes = value instanceof Uint8Array ? value : value?.proof;
    if (!(bytes instanceof Uint8Array) || bytes.length !== 256) {
      throw new TypeError(`${path} must be a 256-byte Groth16 proof`);
    }
    return;
  }
  if (key === "ciphertextsHex") {
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !/^(?:[0-9a-f]{2})+$/i.test(item))) {
      throw new TypeError(`${path} must contain hexadecimal strings`);
    }
    return;
  }
  if (key === "type") {
    if (typeof value !== "string" || !Object.hasOwn(TYPE_SCHEMAS, value)) throw new TypeError(`${path} is unsupported`);
    return;
  }
  throw new TypeError(`${path} has no declared field type`);
}

function validateNested(key, value, path, depth) {
  const schema = NESTED_SCHEMAS[key];
  if (!schema) return;
  if (depth > 4) throw new RangeError(`${path} exceeds maximum nesting depth 4`);
  if (key === "anchors" || key === "records" || key === "proofs") {
    if (!Array.isArray(value)) throw new TypeError(`${path} must be an array`);
    const maximum = MAX_ARRAY_LENGTH[key];
    if (value.length > maximum) throw new RangeError(`${path} exceeds maximum length ${maximum}`);
    for (let index = 0; index < value.length; index += 1) {
      const item = value[index];
      assertKeys(item, schema.required, schema.required, `${path}[${index}]`);
      for (const field of Object.keys(item)) {
        if (field === "proof") {
          const proofBytes = item.proof?.proof ?? item.proof;
          if (!(proofBytes instanceof Uint8Array) || proofBytes.length !== 256) {
            throw new TypeError(`${path}[${index}].proof must be 256-byte binary`);
          }
        } else assertValue(field, item[field], `${path}[${index}].${field}`);
      }
    }
    return;
  }
  assertKeys(value, [...schema.required, ...(schema.optional ?? [])], schema.required, path);
  for (const field of Object.keys(value)) assertValue(field, value[field], `${path}.${field}`);
}

export function validateMarketPayloadShape(type, record) {
  const schema = TYPE_SCHEMAS[type];
  if (!schema) throw new TypeError(`unsupported formal market payload type ${type}`);
  const allowed = [...schema.required, ...schema.optional];
  // Signet reset rule (ENCODING.md 2026-11-12): the seller no longer chooses a node; replay assigns one.
  if (type === "LIST" && record && Object.hasOwn(record, "nodePayoutScriptHex"))
    throw new TypeError("LIST must not carry nodePayoutScriptHex; the market node is assigned when the LIST confirms");
  assertKeys(record, allowed, schema.required, type, true);
  if (record.type !== type) throw new TypeError(`${type}.type must equal ${type}`);
  const validVersion = type === "CLAIM" ? [2, 3].includes(record.version) : record.version === 1;
  if (!validVersion) throw new TypeError(`${type}.version is unsupported`);
  for (const key of Object.keys(record)) {
    if (Object.hasOwn(NESTED_SCHEMAS, key)) {
      validateNested(key, record[key], `${type}.${key}`, 1);
      continue;
    }
    assertValue(key, record[key], `${type}.${key}`);
    if (
      MAX_ARRAY_LENGTH[key] !== undefined &&
      Array.isArray(record[key]) &&
      record[key].length > MAX_ARRAY_LENGTH[key]
    ) {
      throw new RangeError(`${type}.${key} exceeds maximum length ${MAX_ARRAY_LENGTH[key]}`);
    }
    validateNested(key, record[key], `${type}.${key}`, 1);
  }
  if (type === "BUY") {
    if (!Array.isArray(record.anchors) || record.anchors.length < 1 || record.anchors.length > MAX_BUY_LOTS)
      throw new RangeError(`BUY must contain 1 to ${MAX_BUY_LOTS} anchors`);
  }
  if (type === "VOUCHER_BUY") {
    if (record.count < 1 || record.count > MAX_VOUCHERS_PER_BUY) {
      throw new RangeError(`VOUCHER_BUY.count must be between 1 and ${MAX_VOUCHERS_PER_BUY}`);
    }
    if (record.paymentOutputIndex > 0xffffffff) {
      throw new RangeError("VOUCHER_BUY.paymentOutputIndex must fit u32");
    }
    if (BigInt(record.buyerPk) <= 0n || BigInt(record.buyerPk) >= BN254_SCALAR_MODULUS) {
      throw new RangeError("VOUCHER_BUY.buyerPk must be a nonzero canonical field element");
    }
    if (record.buyerViewPkHex.length !== 64) {
      throw new RangeError("VOUCHER_BUY.buyerViewPkHex must be exactly 32 bytes");
    }
    if (record.buyerCiphertextHex.length !== NOTE_CIPHERTEXT_HEX_LENGTH) {
      throw new RangeError("VOUCHER_BUY.buyerCiphertextHex must be exactly 176 bytes");
    }
  }
  if (type === "TRANSFER" && Array.isArray(record.publicSignals)) {
    if (record.publicSignals.length !== 4)
      throw new RangeError("TRANSFER.publicSignals must contain exactly 4 field elements");
  }
  if ((type === "TRANSFER" || type === "LIST") && record.relayNodePayoutScriptHex !== undefined) {
    if (!isAllowedPayoutScriptHex(record.relayNodePayoutScriptHex))
      throw new TypeError(`${type} relay node payout script is not standard canonical hex`);
  }
  // Vouchers a LIST or TRANSFER spends are credited to its relay node; without one they would be consumed and
  // credited to nobody (ENCODING.md §M5 relay voucher crediting).
  const spendsCredits = BigInt(record.creditsSpent ?? 0) > 0n;
  if ((type === "LIST" || type === "TRANSFER") && spendsCredits && record.relayNodePayoutScriptHex === undefined)
    throw new TypeError(`${type} spends voucher credits without a relay node`);
  const conditional = schema.conditional?.(record) ?? [];
  for (const key of conditional) {
    if (!Object.hasOwn(record, key)) throw new TypeError(missingFieldMessage(type, key, true));
  }
  return record;
}

export const MARKET_PAYLOAD_MAX_BYTES = 65_536;
