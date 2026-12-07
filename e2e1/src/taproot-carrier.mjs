import { schnorr } from "@noble/curves/secp256k1.js";
import {
  isCarrierLeafForPubkey,
  isTaprootControlBlock,
} from "../../packages/zsat-core/src/encoding/script-validation.mjs";
import { TAPROOT_NUMS_KEY } from "./consensus-params.mjs";

export { TAPROOT_NUMS_KEY, isCarrierLeafForPubkey };

function decodeHex(value, byteLength) {
  if (typeof value !== "string" || value.length !== byteLength * 2 || !/^(?:[0-9a-f]{2})+$/i.test(value)) {
    return null;
  }
  return Uint8Array.from(value.match(/.{2}/g), (byte) => Number.parseInt(byte, 16));
}

function bytesToBigInt(bytes) {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  return value;
}

function compactSize(value) {
  if (value < 253) return Uint8Array.of(value);
  if (value <= 0xffff) return Uint8Array.of(0xfd, value & 0xff, value >>> 8);
  if (value <= 0xffffffff) {
    return Uint8Array.of(0xfe, value, value >>> 8, value >>> 16, value >>> 24);
  }
  throw new RangeError("tapleaf script exceeds CompactSize encoding range");
}

function compareBytes(left, right) {
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return 0;
}

function taprootMerkleRoot(leafScript, controlBlock) {
  const leafVersion = controlBlock[0] & 0xfe;
  let root = schnorr.utils.taggedHash(
    "TapLeaf",
    Uint8Array.of(leafVersion),
    compactSize(leafScript.length),
    leafScript,
  );
  for (let offset = 33; offset < controlBlock.length; offset += 32) {
    const sibling = controlBlock.slice(offset, offset + 32);
    const [left, right] = compareBytes(root, sibling) < 0 ? [root, sibling] : [sibling, root];
    root = schnorr.utils.taggedHash("TapBranch", left, right);
  }
  return root;
}

/** Check the NUMS internal key and BIP341 output key commitment for an inline carrier leaf. */
export function isNumsCarrierSpend(controlBlockHex, tapLeafScriptHex, outputKeyHex) {
  if (typeof tapLeafScriptHex !== "string" || tapLeafScriptHex.length < 74 || tapLeafScriptHex.length % 2 !== 0) {
    return false;
  }
  const controlBlock =
    typeof controlBlockHex === "string" && controlBlockHex.length % 2 === 0
      ? decodeHex(controlBlockHex, controlBlockHex.length / 2)
      : null;
  const outputKey = decodeHex(outputKeyHex, 32);
  if (!controlBlock || !outputKey || !isTaprootControlBlock(controlBlock)) return false;
  const internalKey = controlBlock.slice(1, 33);
  if (Array.from(internalKey, (byte) => byte.toString(16).padStart(2, "0")).join("") !== TAPROOT_NUMS_KEY) return false;
  if (!isCarrierLeafForPubkey(tapLeafScriptHex, tapLeafScriptHex.slice(2, 66))) return false;
  const leafScript = decodeHex(tapLeafScriptHex, tapLeafScriptHex.length / 2);
  if (!leafScript) return false;

  try {
    const merkleRoot = taprootMerkleRoot(leafScript, controlBlock);
    const tweak = bytesToBigInt(schnorr.utils.taggedHash("TapTweak", internalKey, merkleRoot));
    if (tweak >= schnorr.Point.Fn.ORDER) return false;
    const internalPoint = schnorr.utils.lift_x(bytesToBigInt(internalKey));
    const outputPoint = internalPoint.add(schnorr.Point.BASE.multiply(tweak));
    if (outputPoint.is0()) return false;
    const outputBytes = schnorr.utils.pointToBytes(outputPoint);
    const parity = outputPoint.toAffine().y & 1n;
    if (parity !== BigInt(controlBlock[0] & 1)) return false;
    return outputBytes.every((byte, index) => byte === outputKey[index]);
  } catch {
    return false;
  }
}
