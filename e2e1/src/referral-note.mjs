import { BN254_SCALAR_MODULUS } from "../../packages/zsat-core/src/params/consensus.mjs";
const FIELD = BN254_SCALAR_MODULUS;
import { getRandomBytes, getRandomBytesHex } from "./random-bytes.mjs";
import { decryptNote, deriveViewPublicKey, encryptNote } from "./exp2/note-encryption.mjs";

import { getPoseidon } from "../../packages/zsat-core/src/rules/note-primitives.mjs";
import { computeNoteCommitment } from "../../packages/zsat-core/src/rules/note-commitment.mjs";
import { poseidonHash } from "../../packages/zsat-core/src/rules/note-primitives.mjs";
const field = (n) => {
  const v = BigInt(n);
  if (v < 0n || v >= FIELD) throw new RangeError("referral note field is noncanonical");
  return v.toString();
};
const poseidonValue = (p, xs) => p.F.toObject(p(xs.map(BigInt))).toString();

export async function buildReferralNote({
  assetId = 0,
  shares,
  rewardAtomicPerShare,
  referrerViewSecretKey,
  referrerPk,
  rewardRho = BigInt(`0x${getRandomBytesHex(30)}`).toString(),
  memoHash = getRandomBytes(32),
}) {
  if (!Number.isSafeInteger(shares) || shares < 1) throw new RangeError("shares must be a positive integer");
  const pk = field(referrerPk),
    rho = field(rewardRho);
  const value = (BigInt(shares) * BigInt(rewardAtomicPerShare)).toString();
  const note = { assetId, value, credits: "0", rho, s: "0", memoHash: Buffer.from(memoHash) };
  if (note.memoHash.length !== 32) throw new RangeError("memoHash must be 32 bytes");
  const ciphertext = Buffer.from(encryptNote(deriveViewPublicKey(referrerViewSecretKey), note));
  if (ciphertext.length !== 176) throw new Error(`unexpected referral ciphertext length ${ciphertext.length}`);
  const poseidon = await getPoseidon();
  const commitment = await computeNoteCommitment(note, pk, poseidonHash);
  return {
    record: { assetId, value, credits: "0", ownerPk: pk, rho, s: "0", memoHash: Buffer.from(memoHash), commitment },
    ciphertext,
  };
}

export async function scanReferralNote(viewSecretKey, ciphertext, expectedCommitment, expected = {}) {
  try {
    const note = decryptNote(viewSecretKey, ciphertext);
    if (note.credits !== "0" || note.s !== "0") return { ok: false, reason: "not a referral reward note" };
    if (expected.value !== undefined && BigInt(note.value) !== BigInt(expected.value))
      return { ok: false, reason: "reward value mismatch" };
    const poseidon = await getPoseidon();
    const commitment = await computeNoteCommitment(note, expected.referrerPk, poseidonHash);
    if (BigInt(commitment) !== BigInt(expectedCommitment)) return { ok: false, reason: "reward commitment mismatch" };
    return { ok: true, note, commitment };
  } catch (error) {
    return { ok: false, reason: `cannot decrypt referral note: ${error.message}` };
  }
}

export function referrerSpendPublicKey(spendSecretKey) {
  const secret = field(spendSecretKey);
  return getPoseidon().then((poseidon) => poseidonValue(poseidon, [secret]));
}
