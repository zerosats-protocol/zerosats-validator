import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, concatBytes, hexToBytes } from "@noble/hashes/utils.js";
import { bitcoinAddressToScriptHex } from "../../packages/zsat-core/src/encoding/bitcoin-address.mjs";
import { compactSignatureBytes, compactSignatureRs } from "./market-key-derivation-primitives-browser.mjs";

// The wallet's root secret is its ECDSA signature of the derivation text. On these networks the signature must be one
// by the connected account's own key and is brought to its low-S form; elsewhere a mismatch is only reported and the
// signature is used as it came, so every existing wallet keeps its keys.
export const ACCOUNT_CHECKED_NETWORKS = Object.freeze(["mainnet", "rehearsal"]);

const SIGNED_MESSAGE_MAGIC = new TextEncoder().encode("\x18Bitcoin Signed Message:\n");

// The digest a Bitcoin wallet signs for a message: double SHA-256 over the magic, the length and the text.
function signedMessageHash(message) {
  const text = new TextEncoder().encode(message);
  if (text.length >= 253) throw new RangeError("a derivation message must be shorter than 253 bytes");
  return sha256(sha256(concatBytes(SIGNED_MESSAGE_MAGIC, Uint8Array.of(text.length), text)));
}

// BIP-341 key path without a script tree: the x coordinate of P + H_TapTweak(P)·G, P with even y.
function taprootOutputKeyHex(publicKey) {
  const internal = publicKey.subarray(1);
  const tweak = BigInt(`0x${bytesToHex(schnorr.utils.taggedHash("TapTweak", internal))}`);
  if (tweak >= secp256k1.Point.Fn.ORDER) throw new RangeError("TapTweak is out of range");
  const point = schnorr.utils.lift_x(BigInt(`0x${bytesToHex(internal)}`));
  return point.add(secp256k1.Point.BASE.multiply(tweak)).toAffine().x.toString(16).padStart(64, "0");
}

/** Whether the account's 33-byte public key is the one behind its Taproot address: null, or the reason it is not. */
export function derivationAccountError(account, network) {
  if (typeof account?.publicKeyHex !== "string" || !/^0[23][0-9a-f]{64}$/i.test(account.publicKeyHex)) {
    return "WALLET_PUBLIC_KEY_UNAVAILABLE";
  }
  try {
    const script = bitcoinAddressToScriptHex(account.address, network);
    return script === `5120${taprootOutputKeyHex(hexToBytes(account.publicKeyHex))}`
      ? null
      : "WALLET_PUBLIC_KEY_NOT_FOR_ADDRESS";
  } catch {
    return "WALLET_PUBLIC_KEY_NOT_FOR_ADDRESS";
  }
}

/**
 * The low-S form of a compact signature. (r, s) and (r, n - s) are both valid for one key and text, so without this two
 * wallets, or two versions of one, could open different ZSAT wallets. Bytes that are no signature are returned as they
 * came: isSignatureByAccount refuses them.
 */
export function lowSSignature(signature) {
  const bytes = Uint8Array.from(compactSignatureBytes(signature));
  const order = secp256k1.Point.Fn.ORDER;
  const s = BigInt(`0x${bytesToHex(bytes.subarray(33))}`);
  if (s <= order / 2n || s >= order) return bytes;
  bytes.set(hexToBytes((order - s).toString(16).padStart(64, "0")), 33);
  // Negating s flips the recovery id's parity bit; the header is not part of the seed.
  bytes[0] = ((bytes[0] - 27) ^ 1) + 27;
  return bytes;
}

/** Whether `signature` (BIP-137, 65 bytes) is the account key's ECDSA signature of `message`. */
export function isSignatureByAccount({ message, signature, publicKeyHex }) {
  try {
    // verify refuses r or s outside [1, n - 1].
    return secp256k1.verify(compactSignatureRs(signature), signedMessageHash(message), hexToBytes(publicKeyHex), {
      prehash: false,
      lowS: false,
    });
  } catch {
    return false;
  }
}
