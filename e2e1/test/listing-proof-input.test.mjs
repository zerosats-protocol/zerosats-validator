import test from "node:test";
import assert from "node:assert/strict";
import { buildPoseidon } from "circomlibjs";
import { noteCommitmentMatches } from "../src/exp2/note-encryption.mjs";

test("LIST input recognizes a five-field minted note with zero salt", async () => {
  const poseidon = await buildPoseidon();
  const note = { assetId: 0, value: "2000000000000", credits: 5, rho: "789", s: "0" };
  const ownerPk = "456";
  const leaf = poseidon.F.toObject(poseidon([0n, BigInt(note.value), 5n, BigInt(ownerPk), 789n])).toString();
  assert.equal(await noteCommitmentMatches(poseidon, note, ownerPk, leaf), true);
  assert.equal(await noteCommitmentMatches(poseidon, note, "457", leaf), false);
});
