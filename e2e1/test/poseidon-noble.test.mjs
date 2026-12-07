import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { buildPoseidon } from "circomlibjs";
import { getPoseidon } from "../../packages/zsat-core/src/rules/note-primitives.mjs";
import { BN254_SCALAR_MODULUS } from "../../packages/zsat-core/src/params/consensus.mjs";

const constantsFile = new URL("../../packages/zsat-core/src/params/poseidon-constants.mjs", import.meta.url);
// The committed constants file; regenerate with scripts/generate-poseidon-constants.mjs and update this pin together.
const POSEIDON_CONSTANTS_SHA256 = "9ccbf61f4545f4e56e031b777a9cc0c87256010b4101106401f224867b4ba81f";

test("the committed Poseidon constants are circomlib's, byte for byte", async () => {
  const digest = createHash("sha256")
    .update(await readFile(constantsFile))
    .digest("hex");
  assert.equal(digest, POSEIDON_CONSTANTS_SHA256);
  // The generator's --check (npm run check:poseidon-constants) confirms the file is what circomlibjs's constants give.
});

test("noble Poseidon equals circomlibjs on 10,000 random inputs, widths 1 to 6, edge values included", async () => {
  const ours = await getPoseidon();
  const reference = await buildPoseidon();
  const referenceHash = (inputs) => reference.F.toObject(reference(inputs));
  const edges = [
    0n,
    1n,
    BN254_SCALAR_MODULUS - 1n,
    BN254_SCALAR_MODULUS,
    BN254_SCALAR_MODULUS + 5n,
    -1n,
    2n ** 256n - 1n,
  ];
  const randomInput = (draw) => {
    if (draw % 17 === 0) return edges[draw % edges.length];
    // Deterministic pseudo-random field-sized values, so a failure names inputs that reproduce it.
    return BigInt(`0x${createHash("sha256").update(`poseidon-equivalence-${draw}`).digest("hex")}`);
  };
  const perWidth = new Map();
  for (let draw = 0; draw < 10_000; draw++) {
    const width = (draw % 6) + 1;
    const inputs = Array.from({ length: width }, (unused, index) => randomInput(draw + index));
    const expected = referenceHash(inputs);
    assert.equal(ours(inputs), expected, `width ${width}: ${inputs.join(",")}`);
    assert.equal(ours.F.toObject(ours(inputs)), expected);
    perWidth.set(width, (perWidth.get(width) ?? 0) + 1);
  }
  assert.deepEqual([...perWidth.keys()].sort(), [1, 2, 3, 4, 5, 6]);
  // A fixed vector, so a change in either implementation shows up as a concrete value.
  assert.equal(ours([1n, 2n]), 7853200120776062878684798364095072458815029376092732009249414926327459813530n);
});

test("noble Poseidon refuses widths circomlib's constants here do not cover", async () => {
  const ours = await getPoseidon();
  assert.throws(() => ours([]), /at least one input/);
  assert.throws(() => ours([1n, 2n, 3n, 4n, 5n, 6n, 7n]), /Poseidon supports 1 to 6 inputs/);
});
