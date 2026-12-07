import { Bytes } from "./bytes.mjs";
import { createHash } from "./hash.mjs";
import {
  BN254_SCALAR_MODULUS,
  MAX_BUYER_KEY_INDEX,
  MAX_CLAIM_RECORDS,
  assertSupportedNetwork,
} from "../params/consensus.mjs";
const FIELD = BN254_SCALAR_MODULUS;

import { encodeMarketPayload, decodeCanonicalBinaryPayload } from "./market-payload-codec.mjs";
import { compareCodePoints } from "./canonical-order.mjs";
import { isAllowedPayoutScriptHex } from "./script-validation.mjs";

const canonical = (value) => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
      .join(",")}}`;
  return JSON.stringify(value);
};

export function isRegistrationOnlyClaim(payload) {
  return (
    Array.isArray(payload?.records) &&
    payload.records.length === 0 &&
    payload.referrerPayoutScriptHex !== undefined &&
    payload.referrerPayoutScriptHex !== null
  );
}

function validateReferrerPayoutScript(payload) {
  if (
    payload.referrerPayoutScriptHex !== undefined &&
    !isAllowedPayoutScriptHex(String(payload.referrerPayoutScriptHex))
  ) {
    throw new TypeError("CLAIM referrer payout script must be standard-length hex");
  }
}

// C5: a v3 statement names its network, so an owner proof made for one network can never be replayed on another.
function claimDomain(network) {
  assertSupportedNetwork(network, "CLAIM v3 payload hash requires the network name (mainnet, signet or regtest)");
  return `ZSAT-CLAIM-v3:${network}`;
}

export function computeClaimPayloadHash(payload, { network, expectedPayoutSeq } = {}) {
  if (payload?.type !== "CLAIM" || payload.version !== 3 || !Array.isArray(payload.records) || !payload.ticket)
    throw new TypeError("invalid CLAIM payload");
  const records = payload.records
    .map((row) => {
      if (row?.recordId === undefined || row.recordId === null || String(row.recordId) === "")
        throw new TypeError("CLAIM record missing recordId");
      if (Object.keys(row).some((key) => key !== "recordId"))
        throw new TypeError(`CLAIM v${payload.version} records may contain only recordId`);
      return { recordId: String(row.recordId) };
    })
    .sort((a, b) => compareCodePoints(a.recordId, b.recordId));
  const ticket = payload.ticket;
  let buyerKeyIndex;
  try {
    buyerKeyIndex = BigInt(ticket.buyerKeyIndex);
  } catch {
    throw new TypeError("CLAIM merged ticket fields are invalid");
  }
  if (
    ticket.ownerPk === undefined ||
    buyerKeyIndex < 0n ||
    buyerKeyIndex > MAX_BUYER_KEY_INDEX ||
    Object.keys(ticket).some((key) => key !== "ownerPk" && key !== "buyerKeyIndex")
  )
    throw new TypeError("CLAIM merged ticket fields are invalid");
  const fees = payload.fees;
  let feeSats;
  try {
    feeSats = BigInt(fees?.feeSats);
  } catch {
    throw new TypeError("CLAIM fee fields are invalid");
  }
  if (
    !fees ||
    feeSats < 0n ||
    feeSats > BigInt(Number.MAX_SAFE_INTEGER) ||
    !Number.isSafeInteger(Number(fees.feeOutputIndex)) ||
    Number(fees.feeOutputIndex) < 0
  )
    throw new TypeError("CLAIM fee fields are invalid");
  validateReferrerPayoutScript(payload);
  let payoutSeq = null;
  if (payload.referrerPayoutScriptHex !== undefined) {
    let parsedPayoutSeq;
    try {
      parsedPayoutSeq = BigInt(payload.payoutSeq ?? 0);
    } catch {
      throw new TypeError("CLAIM payoutSeq is required when registering a referrer payout script");
    }
    if (parsedPayoutSeq < 0n || parsedPayoutSeq > 0xffffffffffffffffn) {
      throw new RangeError("CLAIM payoutSeq must fit u64");
    }
    payoutSeq = parsedPayoutSeq.toString();
    if (expectedPayoutSeq !== undefined && payoutSeq !== BigInt(expectedPayoutSeq ?? 0).toString()) {
      throw new TypeError("CLAIM payoutSeq does not match the current referrer sequence");
    }
  } else if (Object.hasOwn(payload, "payoutSeq")) {
    throw new TypeError("CLAIM payoutSeq requires referrerPayoutScriptHex");
  }
  const statement = {
    domain: claimDomain(network),
    records,
    ticket: {
      ownerPk: String(ticket.ownerPk),
      buyerKeyIndex: buyerKeyIndex.toString(),
    },
    fees: {
      // CLAIM v3 hashes feeSats as a JSON number; this is the canonical serialization boundary.
      feeSats: Number(feeSats),
      feeOutputIndex: Number(fees.feeOutputIndex),
    },
    ...(payload.referrerPayoutScriptHex === undefined
      ? {}
      : {
          referrerPayoutScriptHex: String(payload.referrerPayoutScriptHex).toLowerCase(),
          ...(payoutSeq === null ? {} : { payoutSeq }),
        }),
  };
  const digest = createHash("sha256").update(canonical(statement)).digest();
  return (BigInt(`0x${digest.toString("hex")}`) % FIELD).toString();
}

export function encodeClaimPayload(payload) {
  if (
    payload?.type !== "CLAIM" ||
    payload.version !== 3 ||
    !Array.isArray(payload.records) ||
    !Array.isArray(payload.proofs) ||
    !payload.ticket
  )
    throw new TypeError("invalid CLAIM payload");
  const registrationOnly = isRegistrationOnlyClaim(payload);
  if ((!registrationOnly && payload.records.length < 1) || payload.records.length > MAX_CLAIM_RECORDS)
    throw new RangeError(`CLAIM must contain 1 to ${MAX_CLAIM_RECORDS} records, or be registration-only`);
  if (registrationOnly && payload.proofs.length !== 1)
    throw new RangeError("registration-only CLAIM must contain exactly one owner proof");
  validateReferrerPayoutScript(payload);
  if (payload.referrerPayoutScriptHex !== undefined && payload.payoutSeq === undefined) {
    throw new TypeError("CLAIM payoutSeq is required with a referrer payout script");
  }
  return encodeMarketPayload("CLAIM", payload);
}

export function decodeClaimPayload(bytes) {
  const data = Bytes.from(bytes);
  const parsed = decodeCanonicalBinaryPayload(data, "CLAIM");
  if (
    parsed.type !== "CLAIM" ||
    parsed.version !== 3 ||
    !Array.isArray(parsed.records) ||
    !Array.isArray(parsed.proofs) ||
    !parsed.ticket
  )
    throw new TypeError("invalid CLAIM payload body");
  const registrationOnly = isRegistrationOnlyClaim(parsed);
  if ((!registrationOnly && parsed.records.length < 1) || parsed.records.length > MAX_CLAIM_RECORDS)
    throw new RangeError(`CLAIM must contain 1 to ${MAX_CLAIM_RECORDS} records, or be registration-only`);
  if (registrationOnly && parsed.proofs.length !== 1)
    throw new RangeError("registration-only CLAIM must contain exactly one owner proof");
  validateReferrerPayoutScript(parsed);
  if (parsed.referrerPayoutScriptHex !== undefined && parsed.payoutSeq === undefined) {
    throw new TypeError("CLAIM payoutSeq is required with a referrer payout script");
  }
  if (parsed.version === 3 && Object.hasOwn(parsed.ticket, "commitment")) {
    throw new TypeError("CLAIM v3 ticket must not contain commitment");
  }
  return parsed;
}
