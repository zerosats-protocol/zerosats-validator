import { PAYLOAD_TYPES as TYPES, RESERVED_PAYLOAD_TYPES } from "./payload-envelope.mjs";
const isReserved = (type) => RESERVED_PAYLOAD_TYPES.includes(type);
export { TYPES as ENVELOPE_TYPES };

export function encodeEnvelope({ type, version = 1, assetId = 0, memoHash = new Uint8Array(32) }) {
  if (!Number.isInteger(type) || type < 0 || type > 255) throw new RangeError("type must fit u8");
  if (!Number.isInteger(version) || version < 0 || version > 255) throw new RangeError("version must fit u8");
  if (!Number.isInteger(assetId) || assetId < 0 || assetId > 0xffffffff) throw new RangeError("assetId must fit u32");
  const memo = Uint8Array.from(memoHash);
  if (memo.length !== 32) throw new RangeError("memoHash must be 32 bytes");
  const out = new Uint8Array(38);
  out[0] = type;
  out[1] = version;
  new DataView(out.buffer).setUint32(2, assetId, true);
  out.set(memo, 6);
  return out;
}

export function parseEnvelope(input) {
  try {
    const bytes = Uint8Array.from(input);
    if (bytes.length !== 38) return { kind: "malformed" };
    const type = bytes[0],
      version = bytes[1],
      assetId = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(2, true);
    const memoHash = bytes.slice(6);
    if (version !== 1) return { kind: "ignored", reason: "unsupported_version", type, version };
    if (!Object.values(TYPES).includes(type)) return { kind: "ignored", reason: "unknown_type", type, version };
    if (isReserved(type))
      return {
        kind: "ignored",
        reason: "reserved_type",
        type,
        version,
        assetId,
        memoHash,
      };
    return { kind: "active", type, version, assetId, memoHash };
  } catch {
    return { kind: "malformed" };
  }
}

// PAY/DEPLOY and unknown future envelopes are forward-compatible no-ops.
export function applyEnvelope(state, input) {
  // This compatibility hook intentionally treats every envelope as a no-op.
  parseEnvelope(input);
  return state;
}
