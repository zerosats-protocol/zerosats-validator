import * as noteCommitment from "../../../packages/zsat-core/src/rules/note-commitment.mjs";
import { x25519 } from "@noble/curves/ed25519.js";
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";

const INFO = new TextEncoder().encode("ZSAT-NOTE-v1");
const te = new TextEncoder();
const computeSharedNoteCommitment = noteCommitment.computeNoteCommitment;
const u32le = (n) => {
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new RangeError("u32 out of range");
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, true);
  return b;
};
const u64le = (n) => {
  const v = BigInt(n);
  if (v < 0n || v > 0xffffffffffffffffn) throw new RangeError("u64 out of range");
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, v, true);
  return b;
};
const field32le = (n) => {
  let x = BigInt(n);
  if (x < 0n || x >= 1n << 256n) throw new RangeError("field encoding out of range");
  const b = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    b[i] = Number(x & 255n);
    x >>= 8n;
  }
  return b;
};
const read32le = (b) => {
  let x = 0n;
  for (let i = 31; i >= 0; i--) x = (x << 8n) | BigInt(b[i]);
  return x.toString();
};
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
const random = (n) => {
  const b = new Uint8Array(n);
  globalThis.crypto.getRandomValues(b);
  return b;
};

export function deriveViewPublicKey(secretKey) {
  return x25519.getPublicKey(Uint8Array.from(secretKey));
}

function serializeNote(note) {
  const memo = Uint8Array.from(note.memoHash);
  if (memo.length !== 32) throw new RangeError("memoHash must be 32 bytes");
  return concat(
    u32le(note.assetId),
    u64le(note.value),
    u64le(note.credits),
    field32le(note.rho),
    field32le(note.s),
    memo,
  );
}
function parseNote(data) {
  if (data.length !== 116) throw new Error("invalid note plaintext length");
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    assetId: view.getUint32(0, true),
    value: view.getBigUint64(4, true).toString(),
    credits: view.getBigUint64(12, true).toString(),
    rho: read32le(data.slice(20, 52)),
    s: read32le(data.slice(52, 84)),
    memoHash: data.slice(84, 116),
  };
}
function deriveKey(shared, ephemeral, recipient) {
  return hkdf(sha256, shared, concat(ephemeral, recipient), INFO, 32);
}

// Encoding: ephemeral X25519 key (32) || nonce (12) || ChaCha20-Poly1305 ciphertext+tag.
export function encryptNote(recipientPublicKey, note, { ephemeralSecret = random(32), nonce = random(12) } = {}) {
  const recipient = Uint8Array.from(recipientPublicKey),
    secret = Uint8Array.from(ephemeralSecret),
    n = Uint8Array.from(nonce);
  if (recipient.length !== 32 || secret.length !== 32 || n.length !== 12)
    throw new RangeError("invalid X25519 key or nonce size");
  const ephemeral = x25519.getPublicKey(secret),
    shared = x25519.getSharedSecret(secret, recipient);
  const key = deriveKey(shared, ephemeral, recipient),
    aad = concat(INFO, ephemeral, recipient);
  const ciphertext = chacha20poly1305(key, n, aad).encrypt(serializeNote(note));
  return concat(ephemeral, n, ciphertext);
}

export function decryptNote(recipientSecretKey, encoded) {
  const data = Uint8Array.from(encoded);
  if (data.length < 60) throw new Error("encrypted note is truncated");
  const ephemeral = data.slice(0, 32),
    nonce = data.slice(32, 44),
    ciphertext = data.slice(44);
  if (ephemeral.every((byte) => byte === 0)) throw new NoteAuthenticationError();
  const recipient = deriveViewPublicKey(recipientSecretKey);
  let shared;
  try {
    shared = x25519.getSharedSecret(Uint8Array.from(recipientSecretKey), ephemeral);
  } catch {
    // An ephemeral key with no shared secret (low order or all zero) comes from chain bytes anyone can post: the note
    // is simply not decryptable by this key, the same outcome as a failed authentication tag.
    throw new NoteAuthenticationError();
  }
  const key = deriveKey(shared, ephemeral, recipient),
    aad = concat(INFO, ephemeral, recipient);
  let plaintext;
  try {
    plaintext = chacha20poly1305(key, nonce, aad).decrypt(ciphertext);
  } catch (error) {
    if (error instanceof Error && error.message === "invalid tag") {
      throw new NoteAuthenticationError();
    }
    throw error;
  }
  return parseNote(plaintext);
}

export class NoteAuthenticationError extends Error {
  constructor() {
    super("encrypted note authentication failed");
    this.name = "NoteAuthenticationError";
  }
}

export function computeNoteCommitment(poseidon, note, ownerPk) {
  return computeSharedNoteCommitment(note, ownerPk, (fields) => poseidon.F.toObject(poseidon(fields)));
}

export async function noteCommitmentMatches(poseidon, note, ownerPk, commitment) {
  const actual = await computeNoteCommitment(poseidon, note, ownerPk);
  return actual === BigInt(commitment).toString();
}

export const encryptedNoteOverheadBytes = 44; // epk + nonce; AEAD tag adds 16 bytes to plaintext
