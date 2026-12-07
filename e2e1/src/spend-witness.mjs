// Circuit inputs for transfer2x2-referral (TRANSFER, LIST and STAKE), shared by the Node provers and the browser
// provers. Pure: no Buffer, no node:* imports, no file access; callers load keys and proving files themselves.
import { BN254_SCALAR_MODULUS, NOTE_TREE_DEPTH } from "../../packages/zsat-core/src/params/consensus.mjs";
import { getPoseidon } from "../../packages/zsat-core/src/rules/note-primitives.mjs";
import {
  deriveTransferDummyInput,
  deriveTransferNullifier,
  deriveTransferOutputRhosForInputs,
} from "../../packages/zsat-core/src/rules/transfer-rho.mjs";
import { computeNoteCommitment } from "./exp2/note-encryption.mjs";
import { getRandomBytesHex } from "./random-bytes.mjs";
import { walletNoteTreePath } from "./wallet-note-tree.mjs";

const ZERO_PATH = Object.freeze(Array(NOTE_TREE_DEPTH).fill("0"));

const poseidonHashString = (poseidon, ...values) => poseidon.F.toObject(poseidon(values.map(BigInt))).toString();

/** A 32-byte X25519 view public key from hex: the one check every statement uses for change and refund keys. */
export function viewPublicKeyFromHex(viewPkHex, label) {
  if (typeof viewPkHex !== "string" || !/^[0-9a-f]{64}$/i.test(viewPkHex)) {
    throw new TypeError(`${label} must be a 32-byte X25519 public key in hex`);
  }
  return Uint8Array.from(viewPkHex.toLowerCase().match(/.{2}/g), (byte) => Number.parseInt(byte, 16));
}

/** An owner key as a canonical decimal field element in 1..p-1 (a note owned by 0 or by p could never be spent). */
export function canonicalOwnerPk(ownerPk, label) {
  if (typeof ownerPk !== "string" || !/^[1-9][0-9]*$/.test(ownerPk) || BigInt(ownerPk) >= BN254_SCALAR_MODULUS) {
    throw new RangeError(`${label} must be a canonical non-zero field element in decimal`);
  }
  return ownerPk;
}

/** A uniformly random non-zero field element (N3: output salts are never 0). */
export function randomNonzeroField() {
  return ((BigInt(`0x${getRandomBytesHex(30)}`) % (BN254_SCALAR_MODULUS - 1n)) + 1n).toString();
}

/** Paths from several leaves to the root of the depth-32 unified note tree in one pass (empty leaves are 0). */
export function merklePathsForLeaves(poseidon, leafCommitments, leafIndexes) {
  let nodes = leafCommitments.map(String);
  const indexes = [...leafIndexes];
  let zero = "0";
  const paths = indexes.map(() => ({ pathElements: [], pathIndices: [] }));
  for (let level = 0; level < NOTE_TREE_DEPTH; level++) {
    for (const [position, index] of indexes.entries()) {
      paths[position].pathElements.push(nodes[index ^ 1] ?? zero);
      paths[position].pathIndices.push(String(index & 1));
      // consensus-math-allow: halves a Merkle proof index, not an amount.
      indexes[position] = Math.floor(index / 2);
    }
    const next = [];
    for (let i = 0; i < nodes.length; i += 2) next.push(poseidonHashString(poseidon, nodes[i], nodes[i + 1] ?? zero));
    nodes = next.length ? next : [zero];
    zero = poseidonHashString(poseidon, zero, zero);
  }
  return paths.map((path) => ({ root: nodes[0], ...path }));
}

/** Path from one leaf to the root of the depth-32 unified note tree. */
export function merklePathForLeaf(poseidon, leafCommitments, leafIndex) {
  return merklePathsForLeaves(poseidon, leafCommitments, [leafIndex])[0];
}

/**
 * The two circuit inputs for one or two real notes. Each real input brings its own spend secret; with one real note
 * the second input is the wallet's deterministic zero-value padding note. Two inputs naming the same note, or giving
 * the same nullifier, are refused.
 */
export async function transferInputSlots(inputs, suppliedPoseidon) {
  if (!Array.isArray(inputs) || inputs.length < 1 || inputs.length > 2) {
    throw new RangeError("a spend takes one or two real input notes");
  }
  const poseidon = suppliedPoseidon ?? (await getPoseidon());
  const real = [];
  for (const [position, { note, spendSecret }] of inputs.entries()) {
    const label = `input ${position}`;
    if (!note || spendSecret === undefined || spendSecret === null) throw new TypeError(`${label} needs note and key`);
    const secret = String(spendSecret);
    const ownerPk = String(note.ownerPk);
    if (poseidonHashString(poseidon, secret) !== ownerPk) throw new Error(`${label} spend key does not control it`);
    const valueAtomic = String(note.valueAtomic ?? note.value);
    const salt = String(note.s ?? "0");
    const expected = await computeNoteCommitment(
      poseidon,
      { assetId: "0", value: valueAtomic, credits: String(note.credits), rho: String(note.rho), s: salt },
      ownerPk,
    );
    if (expected !== String(note.commitment)) throw new Error(`${label} commitment does not match its fields`);
    const nullifier = await deriveTransferNullifier(secret, String(note.rho));
    real.push({
      secret,
      ownerPk,
      valueAtomic,
      credits: String(note.credits),
      rho: String(note.rho),
      s: salt,
      commitment: expected,
      nullifier,
    });
  }
  if (real.length === 2 && (real[0].commitment === real[1].commitment || real[0].nullifier === real[1].nullifier)) {
    throw new Error("the two spend inputs are the same note");
  }
  const slots = [...real];
  if (slots.length === 1) {
    const padding = await deriveTransferDummyInput(real[0].secret, real[0].rho, real[0].s);
    slots.push({
      secret: padding.secret,
      ownerPk: poseidonHashString(poseidon, padding.secret),
      valueAtomic: "0",
      credits: "0",
      rho: padding.rho,
      s: "0",
      pathElements: ZERO_PATH,
      pathIndices: ZERO_PATH,
      nullifier: await deriveTransferNullifier(padding.secret, padding.rho),
    });
  }
  return { real, slots, nullifiers: slots.map((slot) => slot.nullifier.toString()) };
}

/** Adds unified-tree paths to validated spend slots before building the circuit witness. */
export async function prepareSpendInputs({ inputs, leafCommitments, noteTree }) {
  // A wallet in node mode passes its local note tree (wallet-note-tree.mjs); fixtures pass every leaf.
  if (noteTree === undefined && (!Array.isArray(leafCommitments) || leafCommitments.length === 0)) {
    throw new TypeError("a spend requires the wallet's note tree or the unified note tree leaves");
  }
  const poseidon = await getPoseidon();
  const { real, slots } = await transferInputSlots(inputs, poseidon);
  const leafIndexes = real.map((input, position) => {
    if (noteTree !== undefined) return null;
    const leafIndex = leafCommitments.findIndex((leaf) => String(leaf) === input.commitment);
    if (leafIndex < 0) throw new Error(`input ${position} commitment is absent from the unified tree`);
    return leafIndex;
  });
  const paths =
    noteTree === undefined
      ? merklePathsForLeaves(poseidon, leafCommitments, leafIndexes)
      : await Promise.all(real.map((input) => walletNoteTreePath(noteTree, input.commitment)));
  if (paths.some((path) => path.root !== paths[0].root)) throw new Error("spend inputs prove different note roots");
  real.forEach((input, position) => Object.assign(input, paths[position]));
  const root = paths[0].root;
  const outputRhos = await deriveTransferOutputRhosForInputs(
    slots.map((slot) => slot.secret),
    slots.map((slot) => slot.rho),
  );
  return {
    poseidon,
    root,
    realInputCount: real.length,
    totalValueAtomic: real.reduce((sum, input) => sum + BigInt(input.valueAtomic), 0n),
    totalCredits: real.reduce((sum, input) => sum + BigInt(input.credits), 0n),
    // The owner of the first real note; change returns to it.
    ownerPk: real[0].ownerPk,
    // Owner of a zero-value second output: the padding key with one real input, the second note's owner with two.
    secondInputOwnerPk: slots[1].ownerPk,
    outputRhos,
    circuitInputs: {
      root,
      valueIn: slots.map((slot) => slot.valueAtomic),
      creditsIn: slots.map((slot) => slot.credits),
      ownerPkIn: slots.map((slot) => slot.ownerPk),
      rhoIn: slots.map((slot) => slot.rho),
      sIn: slots.map((slot) => slot.s),
      sk: slots.map((slot) => slot.secret),
      pathElements: slots.map((slot) => [...slot.pathElements]),
      pathIndices: slots.map((slot) => [...slot.pathIndices]),
    },
  };
}

/** Output commitments for the circuit's two output notes. */
export async function spendOutputCommitments(prepared, outputs) {
  return Promise.all(
    outputs.map((output, index) =>
      computeNoteCommitment(
        prepared.poseidon,
        {
          assetId: "0",
          value: output.valueAtomic,
          credits: output.credits,
          rho: prepared.outputRhos[index],
          s: output.s,
        },
        output.ownerPk,
      ),
    ),
  );
}
