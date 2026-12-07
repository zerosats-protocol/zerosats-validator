import {
  BN254_SCALAR_MODULUS,
  TRANSFER_DUMMY_INPUT_RHO_DOMAIN,
  TRANSFER_DUMMY_INPUT_SECRET_DOMAIN,
  TRANSFER_NULLIFIER_TAG,
  TRANSFER_RHO_OUT_DOMAIN,
} from "../params/consensus.mjs";
import { canonicalField, poseidonHash } from "./note-primitives.mjs";

// The circuit reduces every input modulo the BN254 scalar field, so the JS mirror does the same for secrets and rhos
// (a 32-byte secret may exceed the modulus) and only rejects negative or non-integer values.
export function toCircuitField(value, label) {
  let field;
  try {
    field = BigInt(value);
  } catch {
    throw new TypeError(`${label} is not an integer`);
  }
  if (field < 0n) throw new RangeError(`${label} must be nonnegative`);
  return field % BN254_SCALAR_MODULUS;
}

// Mirrors the transfer circuit: nf = Poseidon(sk, rho, TRANSFER_NULLIFIER_TAG).
export async function deriveTransferNullifier(spendSecret, rho) {
  return poseidonHash([
    toCircuitField(spendSecret, "spend secret"),
    toCircuitField(rho, "input rho"),
    TRANSFER_NULLIFIER_TAG,
  ]);
}

// The wallet's zero-value padding input must keep one nullifier across its quote and final proof builds.
export async function deriveTransferDummyInput(spendSecret, inputRho, noteSalt) {
  const secret = toCircuitField(spendSecret, "spend secret");
  const rho = toCircuitField(inputRho, "input rho");
  const salt = toCircuitField(noteSalt, "note salt");
  const realNullifier = await deriveTransferNullifier(secret, rho);
  for (let counter = 0n; counter < 256n; counter += 1n) {
    const dummySecret = await poseidonHash([TRANSFER_DUMMY_INPUT_SECRET_DOMAIN, secret, rho, salt, counter]);
    const dummyRho = await poseidonHash([TRANSFER_DUMMY_INPUT_RHO_DOMAIN, secret, rho, salt, counter]);
    if (dummySecret === 0n) continue;
    const dummyNullifier = await deriveTransferNullifier(dummySecret, dummyRho);
    if (dummyNullifier !== realNullifier) return { secret: dummySecret.toString(), rho: dummyRho.toString() };
  }
  throw new Error("could not derive a distinct TRANSFER padding input");
}

// Mirrors the transfer circuit: rhoOut[i] = Poseidon(TRANSFER_RHO_OUT_DOMAIN, nf0, nf1, i) for both outputs.
export async function deriveTransferOutputRhos([nullifier0, nullifier1]) {
  const nf0 = canonicalField(nullifier0, "nullifier 0");
  const nf1 = canonicalField(nullifier1, "nullifier 1");
  return Promise.all([0n, 1n].map((index) => poseidonHash([TRANSFER_RHO_OUT_DOMAIN, nf0, nf1, index])));
}

// Output rhos for a two-input spend, from the same (sk, rho) pairs given to the circuit.
export async function deriveTransferOutputRhosForInputs(spendSecrets, inputRhos) {
  const nullifiers = await Promise.all(
    [0, 1].map((index) => deriveTransferNullifier(spendSecrets[index], inputRhos[index])),
  );
  return deriveTransferOutputRhos(nullifiers);
}

function spendableNoteRank(note) {
  return {
    value: BigInt(canonicalField(note.valueAtomic ?? note.value, "note value")),
    credits: BigInt(canonicalField(note.credits ?? 0, "note credits")),
    commitment: canonicalField(note.commitment, "note commitment"),
  };
}

function outranks(left, right) {
  if (left.value !== right.value) return left.value > right.value;
  if (left.credits !== right.credits) return left.credits > right.credits;
  return left.commitment < right.commitment;
}

// Two notes of one owner with the same rho share a nullifier, so only one can ever be spent. A wallet keeps the note
// with the larger value, then the larger credits, then the smaller commitment; input order does not matter.
// Keys are canonical field values, so hex and decimal spellings of the same ownerPk or rho collide as they should.
export function selectSpendableNotesByRho(notes) {
  const kept = new Map();
  for (const note of notes) {
    const rank = spendableNoteRank(note);
    const key = `${canonicalField(note.ownerPk, "note ownerPk")}:${canonicalField(note.rho, "note rho")}`;
    const current = kept.get(key);
    if (!current || outranks(rank, current.rank)) kept.set(key, { note, rank });
  }
  return [...kept.values()].map(({ note }) => note);
}
