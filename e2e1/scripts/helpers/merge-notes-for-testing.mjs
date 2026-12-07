import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { getPoseidon } from "../../../packages/zsat-core/src/rules/note-primitives.mjs";
import { groth16 } from "../../src/groth16-browser.mjs";
import { deriveViewPublicKey, encryptNote } from "../../src/exp2/note-encryption.mjs";
import { encodeEnvelope, ENVELOPE_TYPES } from "../../src/exp2/envelope.mjs";
import { computeHbody } from "../../src/exp2/hbody.mjs";
import { encodeMarketPayload } from "../../src/market-payload.mjs";
import { encodeGroth16Proof, validateGroth16PublicInputs, verifyGroth16 } from "../../src/groth16-proof-binary.mjs";
import { deriveTransferOutputRhosForInputs } from "../../../packages/zsat-core/src/rules/transfer-rho.mjs";

const randomField = () => (BigInt(`0x${randomBytes(30).toString("hex")}`) + 1n).toString();

/** Merge two known notes through the existing 2x2 TRANSFER circuit for regtest fixtures. */
export async function mergeKnownNotesForTesting({
  notes,
  spendSecrets,
  leafCommitments,
  configPath,
  wasmPath,
  zkeyPath,
  extraOutputs = [],
}) {
  if (notes.length !== 2 || spendSecrets.length !== 2) {
    throw new TypeError("test note merge requires exactly two notes and spend keys");
  }
  const config = JSON.parse(await readFile(configPath, "utf8"));
  const poseidon = await getPoseidon();
  const hash = (...values) => poseidon.F.toObject(poseidon(values.map(BigInt))).toString();
  const tree = leafCommitments.map(String);
  const paths = notes.map((note) => {
    let index = tree.findIndex((value) => value === String(note.commitment));
    if (index < 0) throw new Error("merge input commitment is absent from note tree");
    let level = tree;
    let zero = "0";
    const pathElements = [];
    const pathIndices = [];
    for (let depth = 0; depth < 32; depth++) {
      pathElements.push(level[index ^ 1] ?? zero);
      pathIndices.push(String(index & 1));
      const next = [];
      for (let offset = 0; offset < level.length; offset += 2) {
        next.push(hash(level[offset], level[offset + 1] ?? zero));
      }
      level = next.length ? next : [zero];
      zero = hash(zero, zero);
      index = Math.floor(index / 2);
    }
    return { pathElements, pathIndices, root: level[0] };
  });
  const root = paths[0].root;
  if (paths.some((path) => path.root !== root)) {
    throw new Error("merge inputs do not share a note-tree root");
  }
  const normalizedNotes = notes.map((note) => ({
    ...note,
    valueAtomic: String(note.valueAtomic ?? note.value),
  }));
  const totalValue = normalizedNotes.reduce((sum, note) => sum + BigInt(note.valueAtomic), 0n);
  const totalCredits = normalizedNotes.reduce((sum, note) => sum + BigInt(note.credits), 0n);
  const dummySecret = randomField();
  // Output rhos are fixed by the circuit from both input nullifiers (audit M1).
  const outputRhos = await deriveTransferOutputRhosForInputs(
    spendSecrets.map(String),
    notes.map((note) => String(note.rho)),
  );
  const outputSalts = [randomField(), randomField()];
  const dummyOwner = hash(dummySecret);
  const owner = String(notes[0].ownerPk);
  const outputOwners = [owner, dummyOwner];
  const outputValues = [totalValue.toString(), "0"];
  const outputCredits = [totalCredits.toString(), "0"];
  const viewSecret = randomBytes(32);
  const dummyViewSecret = randomBytes(32);
  const viewSecrets = [viewSecret, dummyViewSecret];
  const ciphertexts = outputValues.map((value, index) =>
    Buffer.from(
      encryptNote(deriveViewPublicKey(viewSecrets[index]), {
        assetId: 0,
        value,
        credits: outputCredits[index],
        rho: outputRhos[index],
        s: outputSalts[index],
        memoHash: randomBytes(32),
      }),
    ),
  );
  const marker = {
    valueSats: config.transfer.anchor_sats,
    script: Buffer.from(config.mint.p2a_marker_script, "hex"),
  };
  const memoHash = randomBytes(32);
  const envelope = Buffer.from(
    encodeEnvelope({
      type: ENVELOPE_TYPES.TRANSFER,
      version: 1,
      assetId: 0,
      memoHash,
    }),
  );
  // Wallet change after the marker, in the same shape as transfer-proof.mjs binds it.
  const carrierOutputs = [
    marker,
    ...extraOutputs.map((output) => ({ valueSats: output.sats, script: Buffer.from(output.scriptHex, "hex") })),
  ];
  const hbody = computeHbody({
    outputs: carrierOutputs,
    envelope,
    noteCiphertext: Buffer.concat(ciphertexts),
  }).toString();
  const input = {
    root,
    assetId: "0",
    vPubOut: "0",
    creditsSpent: "0",
    listingMode: "0",
    listingAmount: "0",
    hbody,
    valueIn: normalizedNotes.map((note) => String(note.valueAtomic)),
    creditsIn: normalizedNotes.map((note) => String(note.credits)),
    ownerPkIn: normalizedNotes.map((note) => String(note.ownerPk)),
    rhoIn: normalizedNotes.map((note) => String(note.rho)),
    sIn: normalizedNotes.map((note) => String(note.s ?? "0")),
    sk: spendSecrets.map(String),
    pathElements: paths.map((path) => path.pathElements),
    pathIndices: paths.map((path) => path.pathIndices),
    valueOut: outputValues,
    creditsOut: outputCredits,
    ownerPkOut: outputOwners,
    rhoOut: outputRhos,
    sOut: outputSalts,
  };
  for (let index = 0; index < notes.length; index++) {
    if (hash(spendSecrets[index]) !== String(notes[index].ownerPk)) {
      throw new Error(`merge input ${index} spend key does not control its note`);
    }
  }
  const proving = await groth16.fullProve(input, wasmPath, zkeyPath);
  validateGroth16PublicInputs(proving.publicSignals);
  const verificationKey = JSON.parse(
    await readFile(new URL("../../build/transfer2x2-referral/verification_key.json", import.meta.url), "utf8"),
  );
  if (!(await verifyGroth16(verificationKey, proving.publicSignals, proving.proof))) {
    throw new Error("merged-note TRANSFER proof failed local verification");
  }
  const outputCommitments = outputValues.map((value, index) =>
    hash("0", value, outputCredits[index], outputOwners[index], outputRhos[index], outputSalts[index]),
  );
  const payload = {
    type: "TRANSFER",
    version: 1,
    root,
    creditsSpent: 0,
    hbody,
    envelopeHex: envelope.toString("hex"),
    ciphertextsHex: ciphertexts.map((row) => row.toString("hex")),
    publicSignals: proving.publicSignals,
    proof: encodeGroth16Proof(proving.proof),
  };
  const outputNote = {
    assetId: "0",
    valueAtomic: outputValues[0],
    value: outputValues[0],
    credits: outputCredits[0],
    ownerPk: owner,
    rho: outputRhos[0],
    s: outputSalts[0],
    commitment: outputCommitments[0],
    viewSecretHex: viewSecret.toString("hex"),
  };
  return {
    payloadHex: encodeMarketPayload("TRANSFER", payload).toString("hex"),
    outputCommitments,
    nullifiers: proving.publicSignals.slice(0, 2).map(String),
    proofVerified: true,
    hbody,
    creditsSpent: 0,
    outputs: carrierOutputs.map((output) => ({ sats: output.valueSats, scriptHex: output.script.toString("hex") })),
    outputNotes: [outputNote],
    outputNote,
    root,
    valueIn: input.valueIn,
    valueOut: outputValues,
    creditsIn: input.creditsIn,
    creditsOut: outputCredits,
    ownerPk: owner,
  };
}
