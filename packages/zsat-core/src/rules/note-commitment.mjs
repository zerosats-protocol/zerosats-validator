import { BN254_SCALAR_MODULUS } from "../params/consensus.mjs";

export async function computeNoteCommitment(note, ownerPk, hashFields) {
  if (typeof hashFields !== "function") throw new TypeError("note commitment hash function is required");
  const salt = BigInt(note.s ?? 0);
  const fields = [note.assetId, note.value ?? note.valueAtomic, note.credits, ownerPk, note.rho].map(BigInt);
  if (salt !== 0n) fields.push(salt);
  for (const field of fields) {
    if (field < 0n || field >= BN254_SCALAR_MODULUS) throw new RangeError("note commitment field is noncanonical");
  }
  return String(await hashFields(fields));
}
