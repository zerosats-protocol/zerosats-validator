import { BN254_SCALAR_MODULUS } from "../params/consensus.mjs";
import { assertDistinctNullifiers } from "./nullifiers.mjs";

function checkCiphertext(hex, reason) {
  if (typeof hex !== "string" || !/^(?:[0-9a-f]{2}){176}$/i.test(hex)) {
    throw new Error(reason);
  }
}

function parseSignals(signals, type) {
  if (!Array.isArray(signals) || signals.length !== 12) {
    throw new Error(`${type} public signals are malformed`);
  }
  return signals.map(BigInt);
}

function checkHbody(values, payload, type) {
  const expectedAnchor = BigInt(payload.hbody) ** 2n % BN254_SCALAR_MODULUS;
  if (values[4] !== expectedAnchor || values[11] !== BigInt(payload.hbody)) {
    throw new Error(`${type} proof hbody mismatch`);
  }
}

export function validateListingProofStatement({ payload, signals }) {
  const values = parseSignals(signals, "LIST");
  assertDistinctNullifiers("LIST", values.slice(0, 2));
  checkHbody(values, payload, "LIST");
  if (values[5] !== BigInt(payload.noteRoot)) {
    throw new Error("LIST proof note root mismatch");
  }
  if (values[6] !== 0n) throw new Error("LIST proof asset id mismatch");
  if (values[7] !== BigInt(payload.vPubOutAtomic)) {
    throw new Error("LIST proof vPub mismatch");
  }
  if (values[8] !== BigInt(payload.creditsSpent ?? 0)) {
    throw new Error("LIST proof credits-spent statement mismatch");
  }
  if (values[9] !== 1n || values[10] !== BigInt(payload.vPubOutAtomic)) {
    throw new Error("LIST proof listing-mode statement mismatch");
  }
  checkCiphertext(payload.changeCiphertextHex, "LIST change ciphertext is missing or malformed");

  return {
    nullifiers: values.slice(0, 2).map(String),
    outputCommitments: values.slice(2, 4).map(String),
    changeCommitment: String(values[2]),
    dummyCommitment: String(values[3]),
    noteRoot: String(values[5]),
    publicBurnAtomic: String(values[7]),
  };
}

export function validateStakeProofStatement({ payload, signals }) {
  const values = parseSignals(signals, "STAKE");
  assertDistinctNullifiers("STAKE", values.slice(0, 2));
  checkHbody(values, payload, "STAKE");
  if (values[5] !== BigInt(payload.noteRoot)) {
    throw new Error("STAKE proof note root mismatch");
  }
  if (values[6] !== 0n || values[7] !== BigInt(payload.stakeAtomic)) {
    throw new Error("STAKE proof asset or vPub mismatch");
  }
  if (values[8] !== 0n || values[9] !== 1n || values[10] !== BigInt(payload.stakeAtomic)) {
    throw new Error("STAKE proof mode statement mismatch");
  }
  if (payload.vPubOutAtomic !== undefined && BigInt(payload.vPubOutAtomic) !== BigInt(payload.stakeAtomic)) {
    throw new Error("STAKE vPubOutAtomic does not match the proven stake amount");
  }
  checkCiphertext(payload.changeCiphertextHex, "STAKE change ciphertext is missing or malformed");

  return {
    nullifiers: values.slice(0, 2).map(String),
    outputCommitments: values.slice(2, 4).map(String),
    noteRoot: String(values[5]),
  };
}

export function validateTransferProofStatement({ payload, signals }) {
  const values = parseSignals(signals, "TRANSFER");
  assertDistinctNullifiers("TRANSFER", values.slice(0, 2));
  checkHbody(values, payload, "TRANSFER");
  if (values[5] !== BigInt(payload.root)) {
    throw new Error("TRANSFER proof root mismatch");
  }
  if (values[6] !== 0n || values[7] !== 0n) {
    throw new Error("ordinary TRANSFER must have asset id and vPub equal to zero");
  }
  if (values[8] !== BigInt(payload.creditsSpent) || values[9] !== 0n || values[10] !== 0n) {
    throw new Error("TRANSFER public policy signals mismatch");
  }
  if (!Array.isArray(payload.ciphertextsHex) || payload.ciphertextsHex.length !== 2) {
    throw new Error("TRANSFER output ciphertexts are malformed");
  }
  payload.ciphertextsHex.forEach((ciphertext) =>
    checkCiphertext(ciphertext, "TRANSFER output ciphertexts are malformed"),
  );

  return {
    root: String(values[5]),
    nullifiers: values.slice(0, 2).map(String),
    outputCommitments: values.slice(2, 4).map(String),
  };
}
