import { Bytes } from "./bytes.mjs";
import { createHash } from "./hash.mjs";
import { BN254_SCALAR_MODULUS, ATOMIC_PER_ZSAT, CANONICAL_BUY_ENCODING_VERSION } from "../params/consensus.mjs";
import { ENVELOPE_TYPES, encodeEnvelope, parseEnvelope } from "./envelope.mjs";
import { computeHbody } from "./hbody.mjs";
import { decodeGroth16Proof } from "./proof-binary.mjs";
import { quoteCurrentPriceListingBurn } from "../rules/market-policy.mjs";
import { decodePayloadHeader, encodePayloadHeader, PAYLOAD_PROTOCOL_ID } from "./payload-envelope.mjs";
import { isAllowedPayoutScriptHex } from "./script-validation.mjs";
import {
  TYPE_TO_ID,
  ID_TO_TYPE,
  encodeBinaryValue,
  decodeBinaryValue,
  encodeMarketPayload,
  u16,
} from "./market-payload-codec.mjs";
import * as helpers from "./market-payload-helpers.mjs";
const { fieldBytes, fixed, u32le, u64le, i32le, noteCiphertextFor } = helpers;
export function createStakePayload({
  stakeAtomic,
  nodePayoutScriptHex,
  nodeSignPk,
  unstakeRefundPk,
  unstakeRefundViewPkHex,
  unstakeRecognitionCiphertextHex,
  noteRoot,
  changeCiphertextHex,
  stakeProof,
  outputs,
}) {
  const stake = BigInt(stakeAtomic);
  if (stake <= 0n || stake > 0xffffffffffffffffn) throw new RangeError("stakeAtomic must be a positive u64");
  if (!isAllowedPayoutScriptHex(nodePayoutScriptHex))
    throw new TypeError("nodePayoutScriptHex must be a standard-length script in hex");
  const fields = {
    stakeAtomic: stake.toString(),
    nodePayoutScriptHex: nodePayoutScriptHex.toLowerCase(),
    nodeSignPk: nodeSignPk.toLowerCase(),
    unstakeRefundPk: String(unstakeRefundPk),
    unstakeRefundViewPkHex: unstakeRefundViewPkHex.toLowerCase(),
    unstakeRecognitionCiphertextHex: unstakeRecognitionCiphertextHex.toLowerCase(),
    noteRoot: String(noteRoot),
    changeCiphertextHex: changeCiphertextHex.toLowerCase(),
    ...(stakeProof ? { stakeProof } : {}),
  };
  const envelope = Bytes.from(encodeEnvelope({ type: ENVELOPE_TYPES.STAKE, version: 1, assetId: 0 }));
  const hbody = computeMarketPayloadHbody({
    type: "STAKE",
    fields,
    outputs,
    envelope,
  });
  const record = {
    type: "STAKE",
    version: 1,
    ...fields,
    envelopeHex: envelope.toString("hex"),
    hbody,
    vPubOutAtomic: stake.toString(),
  };
  return {
    ...record,
    payload: encodeMarketPayload("STAKE", record, { compactRecord: true }),
    payloadHex: encodeMarketPayload("STAKE", record, { compactRecord: true }).toString("hex"),
  };
}

export function createDigestPayload({
  stakeTxid,
  height,
  stateRoot,
  sig,
  digestVersion = 4,
  apiUrl = "",
  running_version = 1,
  signal = {},
  outputs,
}) {
  if (!Number.isSafeInteger(height) || height < 0 || height > 0xffffffff)
    throw new RangeError("DIGEST height must fit u32");
  if (!Number.isInteger(running_version) || running_version < 0 || running_version > 0xffff)
    throw new RangeError("DIGEST running_version must fit u16");
  if (digestVersion !== 4) throw new RangeError("DIGEST digestVersion must be 4");
  if (typeof apiUrl !== "string" || apiUrl.length > 120 || /[^\x00-\x7f]/.test(apiUrl))
    throw new TypeError("DIGEST apiUrl must be at most 120 ASCII bytes");
  const rule_hash = String(signal.rule_hash ?? "00".repeat(32)).toLowerCase();
  if (
    !Number.isInteger(signal.V ?? 0) ||
    (signal.V ?? 0) < 0 ||
    (signal.V ?? 0) > 0xffff ||
    !Number.isInteger(signal.H ?? 0) ||
    (signal.H ?? 0) < 0 ||
    (signal.H ?? 0) > 0xffffffff ||
    !/^(?:[0-9a-f]{2}){32}$/.test(rule_hash)
  )
    throw new RangeError("DIGEST signal has invalid V, H or rule_hash");
  const fields = {
    stakeTxid: stakeTxid.toLowerCase(),
    height,
    digestVersion,
    apiUrl,
    running_version,
    signal: { V: signal.V ?? 0, H: signal.H ?? 0, rule_hash },
    state_root: stateRoot.toLowerCase(),
    sig: sig.toLowerCase(),
  };
  const envelope = Bytes.from(encodeEnvelope({ type: ENVELOPE_TYPES.DIGEST, version: 1, assetId: 0 }));
  const hbody = computeMarketPayloadHbody({
    type: "DIGEST",
    fields,
    outputs,
    envelope,
  });
  const record = {
    type: "DIGEST",
    version: 1,
    ...fields,
    envelopeHex: envelope.toString("hex"),
    hbody,
  };
  return {
    ...record,
    payload: encodeMarketPayload("DIGEST", record, { compactRecord: true }),
    payloadHex: encodeMarketPayload("DIGEST", record, { compactRecord: true }).toString("hex"),
  };
}

export function createUnstakePayload({ stakeTxid, sig, outputs }) {
  const fields = { stakeTxid: stakeTxid.toLowerCase(), sig: sig.toLowerCase() };
  const envelope = Bytes.from(encodeEnvelope({ type: ENVELOPE_TYPES.UNSTAKE, version: 1, assetId: 0 }));
  const hbody = computeMarketPayloadHbody({
    type: "UNSTAKE",
    fields,
    outputs,
    envelope,
  });
  const record = {
    type: "UNSTAKE",
    version: 1,
    ...fields,
    envelopeHex: envelope.toString("hex"),
    hbody,
  };
  return {
    ...record,
    payload: encodeMarketPayload("UNSTAKE", record, { compactRecord: true }),
    payloadHex: encodeMarketPayload("UNSTAKE", record, { compactRecord: true }).toString("hex"),
  };
}

export function computeMarketPayloadHbody({ type, fields, outputs, envelope }) {
  const record = { type, ...fields };
  return computeHbody({
    outputs: outputs.map((x) => ({
      valueSats: x.sats,
      script: Bytes.from(x.scriptHex, "hex"),
    })),
    envelope,
    noteCiphertext: noteCiphertextFor(record),
    // Only LIST and TRANSFER schemas allow this field; LIST binds it exactly like TRANSFER (ENCODING.md LIST relay).
    ...(fields.relayNodePayoutScriptHex === undefined
      ? {}
      : { relayNodePayoutScriptHex: fields.relayNodePayoutScriptHex }),
  }).toString();
}
