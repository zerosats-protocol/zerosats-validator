const STANDARD_SCRIPT_HEX = /^(?:[0-9a-f]{2}){22,100}$/i;
const TAPROOT_SCRIPT_HEX = /^5120[0-9a-f]{64}$/i;
const MAX_TAPSCRIPT_SCRIPT_BYTES = 10_000; // BIP342 limits serialized tapscript size to 10,000 bytes.

export const ALLOWED_PAYOUT_SCRIPT_TYPES = Object.freeze({
  P2WPKH: /^0014[0-9a-f]{40}$/i,
  P2WSH: /^0020[0-9a-f]{64}$/i,
  P2TR: /^5120[0-9a-f]{64}$/i,
});

export function isAllowedPayoutScriptHex(value) {
  return (
    typeof value === "string" &&
    Object.values(ALLOWED_PAYOUT_SCRIPT_TYPES).some((scriptPattern) => scriptPattern.test(value))
  );
}

export function isStandardScriptHex(value) {
  return typeof value === "string" && STANDARD_SCRIPT_HEX.test(value);
}

export function isTaprootScriptHex(value) {
  return typeof value === "string" && TAPROOT_SCRIPT_HEX.test(value);
}

function witnessBytes(witness) {
  if (!Array.isArray(witness)) return null;
  const decoded = [];
  for (const item of witness) {
    if (typeof item !== "string" || item.length % 2 !== 0 || !/^(?:[0-9a-f]{2})*$/i.test(item)) return null;
    decoded.push(Uint8Array.from(item.match(/.{2}/g)?.map((byte) => Number.parseInt(byte, 16)) ?? []));
  }
  return decoded;
}

function startsWithProtocolPayload(bytes) {
  return bytes.length >= 4 && bytes[0] === 0x5a && bytes[1] === 0x53 && bytes[2] === 0x41 && bytes[3] === 0x54;
}

function inlineCarrierPayload(script) {
  if (script.length < 37 || script[0] !== 32 || script[33] !== 0xac || script[34] !== 0x00 || script[35] !== 0x63)
    return null;
  const chunks = [];
  let cursor = 36;
  while (cursor < script.length) {
    const opcode = script[cursor++];
    if (opcode === 0x68) return cursor === script.length ? concat(chunks) : null;
    let size;
    if (opcode >= 1 && opcode <= 75) size = opcode;
    else if (opcode === 0x4c && cursor < script.length) size = script[cursor++];
    else if (opcode === 0x4d && cursor + 2 <= script.length) {
      size = script[cursor] | (script[cursor + 1] << 8);
      cursor += 2;
    } else return null;
    if (size > 520 || cursor + size > script.length) return null;
    chunks.push(script.slice(cursor, cursor + size));
    cursor += size;
  }
  return null;
}

function decodeHex(value, expectedBytes) {
  if (typeof value !== "string" || value.length !== expectedBytes * 2 || !/^(?:[0-9a-f]{2})+$/i.test(value)) {
    return null;
  }
  return Uint8Array.from(value.match(/.{2}/g), (byte) => Number.parseInt(byte, 16));
}

/** True when a tapscript is the inline ZSAT carrier shape and its CHECKSIG key matches. */
export function isCarrierLeafForPubkey(tapLeafScriptHex, xOnlyPubkeyHex) {
  if (typeof tapLeafScriptHex !== "string" || tapLeafScriptHex.length % 2 !== 0) return false;
  if (tapLeafScriptHex.length > MAX_TAPSCRIPT_SCRIPT_BYTES * 2) return false;
  if (!/^(?:[0-9a-f]{2})+$/i.test(tapLeafScriptHex)) return false;
  const expectedPubkey = decodeHex(xOnlyPubkeyHex, 32);
  if (!expectedPubkey) return false;
  const script = Uint8Array.from(tapLeafScriptHex.match(/.{2}/g), (byte) => Number.parseInt(byte, 16));
  if (script.length < 37 || script[0] !== 32 || script[33] !== 0xac) return false;
  for (let index = 0; index < expectedPubkey.length; index += 1) {
    if (script[index + 1] !== expectedPubkey[index]) return false;
  }
  const payload = inlineCarrierPayload(script);
  return Boolean(payload && startsWithProtocolPayload(payload));
}

function concat(chunks) {
  const length = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

const TAPROOT_LEAF_VERSION = 0xc0;
const MAX_TAPROOT_CONTROL_DEPTH = 128;

// A BIP341 control block for leaf version 0xc0: first byte & 0xfe == 0xc0, length 33 + 32k with 0 <= k <= 128.
export function isTaprootControlBlock(item) {
  if (!(item instanceof Uint8Array)) return false;
  const depthBytes = item.length - 33;
  return (
    depthBytes >= 0 &&
    depthBytes % 32 === 0 &&
    depthBytes / 32 <= MAX_TAPROOT_CONTROL_DEPTH &&
    (item[0] & 0xfe) === TAPROOT_LEAF_VERSION
  );
}

// The block extractor is the consensus reference (Fable review 2026-11-02): it reads the leaf script from the
// second-to-last witness item and does not skip an annex. An input with a BIP341 annex therefore has no inline carrier
// here either; a protocol payload in that annex makes the extractor reject the whole transaction. No consensus path
// calls this: replay uses the extractor's carrier_input_index. It is the JS cross-check the shared vectors hold to the
// extractor's answers, with the segwit v1 prevout rule added.
// The payload an input's witness carries in an inline carrier leaf (control block last, leaf script second to last), or
// null. Raw witness items as Uint8Array; the relay reads the payload header from it (relay-rule-gate.mjs).
export function inlineCarrierPayloadOfWitness(stack) {
  if (!Array.isArray(stack) || stack.length < 2 || !isTaprootControlBlock(stack.at(-1))) return null;
  const payload = inlineCarrierPayload(stack.at(-2));
  return payload && startsWithProtocolPayload(payload) ? payload : null;
}

export function isZsatCarrierInput(input, prevout) {
  // ENCODING.md requires the carrier witness to spend a segwit v1 output before it can identify the payer.
  if (!isTaprootScriptHex(prevout?.scriptHex)) return false;
  const stack = witnessBytes(input?.witness);
  // The last item must be a control block: only a leaf executed as tapscript binds the payload to its signer's key.
  if (!stack || stack.length < 2 || !isTaprootControlBlock(stack.at(-1))) return false;
  const inlinePayload = inlineCarrierPayload(stack.at(-2));
  return Boolean(inlinePayload && startsWithProtocolPayload(inlinePayload));
}
