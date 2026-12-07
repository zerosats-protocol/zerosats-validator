// State proofs against state root v2 (ENCODING.md "State proofs"). A node answers with the 18 group roots and, per
// requested item, either a sparse-tree inclusion or exclusion proof or the whole content of a small content group.
// The same module builds the response (node) and verifies it (wallet), so both sides share one format.
import { Bytes } from "../encoding/bytes.mjs";
import { deserializeState, serializeState } from "./state-root.mjs";
import {
  STATE_PROOF_CONTENT_GROUPS,
  contentGroupRootFromBytes,
  getStateRootV2GroupNames,
  isSparseStateGroup,
  proveSparseStateKey,
  sparseGroupRootFromProof,
  stateRootV2FromGroupRoots,
} from "./state-root-v2.mjs";

export const STATE_PROOF_VERSION = 1;
export const STATE_PROOF_MAX_ITEMS = 32;
// A content group is requested as "<group>:*".
export const STATE_PROOF_CONTENT_KEY = "*";
const SIBLING_LEVELS = 256;
const BITMAP_BYTES = SIBLING_LEVELS / 8;
const HEX_32 = /^[0-9a-f]{64}$/;
const HEX_BYTES = /^(?:[0-9a-f]{2})*$/;

export class StateProofRequestError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/**
 * Parses request items written as "<group>:<canonical JSON key>" (or "<group>:*" for a content group) into
 * [{ group, key }]. Throws StateProofRequestError with STATE_PROOF_TOO_MANY_ITEMS, STATE_PROOF_UNKNOWN_GROUP or
 * STATE_PROOF_BAD_KEY.
 */
export function parseStateProofItems(texts) {
  if (!Array.isArray(texts) || texts.length < 1) {
    throw new StateProofRequestError("STATE_PROOF_BAD_KEY", "at least one item is required");
  }
  if (texts.length > STATE_PROOF_MAX_ITEMS) {
    throw new StateProofRequestError(
      "STATE_PROOF_TOO_MANY_ITEMS",
      `a state proof covers at most ${STATE_PROOF_MAX_ITEMS} items`,
    );
  }
  return texts.map((text) => {
    const separator = String(text).indexOf(":");
    const group = separator < 0 ? String(text) : String(text).slice(0, separator);
    const keyText = separator < 0 ? "" : String(text).slice(separator + 1);
    if (STATE_PROOF_CONTENT_GROUPS.includes(group)) {
      if (keyText !== STATE_PROOF_CONTENT_KEY) {
        throw new StateProofRequestError("STATE_PROOF_BAD_KEY", `content group ${group} is requested as ${group}:*`);
      }
      return { group, key: null };
    }
    if (!isSparseStateGroup(group)) {
      throw new StateProofRequestError("STATE_PROOF_UNKNOWN_GROUP", `state proof group ${group} is not provable`);
    }
    let key;
    try {
      key = JSON.parse(keyText);
      serializeState(key);
    } catch {
      throw new StateProofRequestError("STATE_PROOF_BAD_KEY", `state proof key for ${group} is not canonical JSON`);
    }
    if (key === null || typeof key === "boolean" || (typeof key === "object" && !Array.isArray(key))) {
      throw new StateProofRequestError(
        "STATE_PROOF_BAD_KEY",
        `state proof key for ${group} must be a string, number or array`,
      );
    }
    return { group, key };
  });
}

/** The request item text for a sparse key or a content group, the inverse of parseStateProofItems. */
export function stateProofItemText(group, key = null) {
  return STATE_PROOF_CONTENT_GROUPS.includes(group)
    ? `${group}:${STATE_PROOF_CONTENT_KEY}`
    : `${group}:${JSON.stringify(key)}`;
}

function encodeSiblingBitmap(levels) {
  const bitmap = new Uint8Array(BITMAP_BYTES);
  for (const level of levels) bitmap[level >> 3] |= 1 << (level & 7);
  return Bytes.from(bitmap).toString("hex");
}

function decodeSiblingBitmap(hex) {
  if (typeof hex !== "string" || !HEX_32.test(hex)) throw new RangeError("siblingBitmap must be 64 hex characters");
  const bitmap = Bytes.from(hex, "hex");
  const levels = [];
  for (let level = 0; level < SIBLING_LEVELS; level += 1) {
    if ((bitmap[level >> 3] >> (level & 7)) & 1) levels.push(level);
  }
  return levels;
}

/**
 * Builds a state proof response at the node's tip. `cache` is the live state-root cache whose sparse trees and
 * `groupRoots` produced `stateRoot`; `contentFor(group)` returns the content of "upgrade" or "scalars".
 */
export function buildStateProofResponse({ cache, height, blockHash, stateRoot, items, contentFor }) {
  const groupRoots = { ...cache.groupRoots };
  const proofItems = items.map(({ group, key }) => {
    if (STATE_PROOF_CONTENT_GROUPS.includes(group)) {
      return { group, contentHex: Bytes.from(serializeState(contentFor(group))).toString("hex") };
    }
    const proof = proveSparseStateKey(cache, group, key);
    return {
      group,
      keyHex: proof.keyBytes.toString("hex"),
      present: proof.present,
      valueHex: proof.present ? proof.valueBytes.toString("hex") : null,
      siblingBitmap: encodeSiblingBitmap(proof.siblings.map(({ level }) => level)),
      siblings: proof.siblings.map(({ hash }) => hash.toString("hex")),
    };
  });
  return { version: STATE_PROOF_VERSION, height, blockHash, stateRoot, groupRoots, items: proofItems };
}

function hexBytes(value, label) {
  if (typeof value !== "string" || !HEX_BYTES.test(value)) throw new RangeError(`${label} must be lowercase hex`);
  return Bytes.from(value, "hex");
}

function verifyItem(item, groupRoots) {
  if (!item || typeof item !== "object") throw new RangeError("state proof item must be an object");
  const { group } = item;
  if (STATE_PROOF_CONTENT_GROUPS.includes(group)) {
    const contentBytes = hexBytes(item.contentHex, "contentHex");
    const content = deserializeState(contentBytes);
    if (contentGroupRootFromBytes(group, contentBytes).toString("hex") !== groupRoots[group]) {
      return { mismatch: true };
    }
    return { item: { group, content } };
  }
  if (!isSparseStateGroup(group)) throw new RangeError(`state proof group ${group} is not provable`);
  const keyBytes = hexBytes(item.keyHex, "keyHex");
  const key = deserializeState(keyBytes);
  if (typeof item.present !== "boolean") throw new RangeError("state proof present must be a boolean");
  let valueBytes = null;
  let value = null;
  if (item.present) {
    valueBytes = hexBytes(item.valueHex, "valueHex");
    value = deserializeState(valueBytes);
  } else if (item.valueHex !== null) {
    throw new RangeError("an exclusion proof carries valueHex null");
  }
  const levels = decodeSiblingBitmap(item.siblingBitmap);
  if (!Array.isArray(item.siblings) || item.siblings.length !== levels.length) {
    throw new RangeError("state proof siblings do not match siblingBitmap");
  }
  const siblings = levels.map((level, index) => {
    const hex = item.siblings[index];
    if (typeof hex !== "string" || !HEX_32.test(hex)) throw new RangeError("state proof sibling must be 32 bytes");
    return { level, hash: Bytes.from(hex, "hex") };
  });
  const root = sparseGroupRootFromProof(group, keyBytes, valueBytes, siblings);
  if (root.toString("hex") !== groupRoots[group]) return { mismatch: true };
  return { item: { group, key, present: item.present, value } };
}

/**
 * Verifies a state proof response. Each item is rehashed to its group root and the 18 group roots to the state root.
 * Returns { ok: true, height, blockHash, stateRoot, items } with decoded keys, values and contents (BigInt where the
 * state holds BigInt), or { ok: false, code } with STATE_PROOF_MALFORMED, STATE_PROOF_GROUP_ROOT_MISMATCH or
 * STATE_PROOF_ROOT_MISMATCH. The caller still compares height, blockHash and stateRoot with a source it trusts.
 */
export function verifyStateProof(response) {
  try {
    if (!response || typeof response !== "object" || response.version !== STATE_PROOF_VERSION) {
      return { ok: false, code: "STATE_PROOF_MALFORMED" };
    }
    const { height, blockHash, stateRoot, groupRoots, items } = response;
    if (
      !Number.isSafeInteger(height) ||
      height < 0 ||
      typeof blockHash !== "string" ||
      !HEX_32.test(blockHash) ||
      typeof stateRoot !== "string" ||
      !HEX_32.test(stateRoot) ||
      !groupRoots ||
      typeof groupRoots !== "object" ||
      !Array.isArray(items) ||
      items.length < 1 ||
      items.length > STATE_PROOF_MAX_ITEMS
    ) {
      return { ok: false, code: "STATE_PROOF_MALFORMED" };
    }
    const names = getStateRootV2GroupNames();
    const knownRoots = Object.create(null);
    for (const name of names) {
      if (!Object.hasOwn(groupRoots, name) || typeof groupRoots[name] !== "string" || !HEX_32.test(groupRoots[name])) {
        return { ok: false, code: "STATE_PROOF_MALFORMED" };
      }
      knownRoots[name] = groupRoots[name];
    }
    if (Object.keys(groupRoots).length !== names.length) return { ok: false, code: "STATE_PROOF_MALFORMED" };
    if (stateRootV2FromGroupRoots(knownRoots) !== stateRoot) return { ok: false, code: "STATE_PROOF_ROOT_MISMATCH" };
    const verifiedItems = [];
    for (const item of items) {
      const result = verifyItem(item, knownRoots);
      if (result.mismatch) return { ok: false, code: "STATE_PROOF_GROUP_ROOT_MISMATCH" };
      verifiedItems.push(result.item);
    }
    return { ok: true, height, blockHash, stateRoot, items: verifiedItems };
  } catch (error) {
    if (error instanceof RangeError || error instanceof TypeError) return { ok: false, code: "STATE_PROOF_MALFORMED" };
    throw error;
  }
}
