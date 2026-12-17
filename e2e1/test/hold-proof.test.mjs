import { setWalletNetwork } from "../wallet-api/wallet-network.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { poseidonFieldHash } from "../../packages/zsat-core/src/rules/note-primitives.mjs";
import { deriveMintNotes } from "../../packages/zsat-core/src/rules/mint-notes.mjs";
import { deriveMarketNote } from "../../packages/zsat-core/src/rules/market-note.mjs";
import {
  buildChatSnapshotTree,
  chatPkHash,
  chatSnapshotPath,
} from "../../packages/zsat-core/src/rules/chat-snapshot.mjs";
import {
  buildChatNullifierLeaves,
  buildChatNullifierTree,
  findChatNullifierLowLeaf,
} from "../../packages/zsat-core/src/rules/chat-nullifier-tree.mjs";
import {
  deriveTransferNullifier,
  deriveTransferOutputRhosForInputs,
} from "../../packages/zsat-core/src/rules/transfer-rho.mjs";
import { buildHoldProofInput, holdPublicSignals } from "../src/hold-proof-input.mjs";
import { createHoldProof, verifyHoldProof } from "../src/hold-proof.mjs";
import { createHoldProofInBrowser } from "../src/proofs-browser.mjs";

const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
// Test-only note secrets.
const ownerSecret = 424242n;
const otherSecret = 515151n;
const ownerPk = await poseidonFieldHash([ownerSecret]);
const groupId = 7001n;
const epoch = 3n;
const chatKey = await chatPkHash("79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798");

// Validator-made notes: a MINT buyer note (credits 5, Poseidon5) and a BUY market note (Poseidon5),
// plus a salted transfer-format note (Poseidon6) and a note owned by someone else.
const mintNotes = await deriveMintNotes({
  record: { requestedShares: 2, buyerPk: ownerPk.toString(), referral: { referrerPk: "0" } },
  txid: "11".repeat(32),
  allocatedShares: 2,
  mintSoldAtomic: 0n,
  config,
});
const marketNote = await deriveMarketNote({
  txid: "22".repeat(32),
  lotIndex: 0,
  valueAtomic: 300_000_000n,
  ownerPk: ownerPk.toString(),
  domain: config.market.buy_rho_domain,
});
const saltedNote = { valueAtomic: 50_000_000n, credits: 0n, rho: 9_090_909n, s: 777n };
const saltedCommitment = await poseidonFieldHash([0, saltedNote.valueAtomic, 0, ownerPk, saltedNote.rho, saltedNote.s]);
const otherPk = await poseidonFieldHash([otherSecret]);
const otherNote = await deriveMarketNote({
  txid: "33".repeat(32),
  lotIndex: 1,
  valueAtomic: 900_000_000n,
  ownerPk: otherPk.toString(),
  domain: config.market.buy_rho_domain,
});
// Self-transfer: the owner spends refundNote (with a zero-value dummy input) into a salted change note to self.
const refundNote = await deriveMarketNote({
  txid: "44".repeat(32),
  lotIndex: 2,
  valueAtomic: 600_000_000n,
  ownerPk: ownerPk.toString(),
  domain: config.market.refund_rho_domain,
});
const dummySecret = 99n;
const dummyRho = 98n;
const [changeRho] = await deriveTransferOutputRhosForInputs([ownerSecret, dummySecret], [refundNote.rho, dummyRho]);
const changeNote = { valueAtomic: 600_000_000n, credits: 0n, rho: BigInt(changeRho), s: 4_444n };
const changeCommitment = await poseidonFieldHash([0, changeNote.valueAtomic, 0, ownerPk, changeNote.rho, changeNote.s]);
const refundSpendNf = BigInt(await deriveTransferNullifier(ownerSecret, refundNote.rho));
const dummySpendNf = BigInt(await deriveTransferNullifier(dummySecret, dummyRho));

const filler = await poseidonFieldHash([123]);
const commitments = [
  filler,
  BigInt(mintNotes.buyer.commitment),
  BigInt(marketNote.commitment),
  saltedCommitment,
  BigInt(otherNote.commitment),
  BigInt(refundNote.commitment),
  changeCommitment,
];
const tree = await buildChatSnapshotTree(commitments);
// Spends in chain order: two unrelated nullifiers, then the self-transfer's two input nullifiers.
const spentNullifiers = [await poseidonFieldHash([501]), await poseidonFieldHash([502]), refundSpendNf, dummySpendNf];
const nullifierTree = await buildChatNullifierTree(spentNullifiers);
const emptyNullifierTree = await buildChatNullifierTree([]);

const mintOpening = {
  sk: ownerSecret,
  valueAtomic: mintNotes.buyer.value,
  credits: mintNotes.buyer.credits,
  rho: mintNotes.buyer.rho,
  s: 0n,
  leafIndex: 1,
};
const marketOpening = {
  sk: ownerSecret,
  valueAtomic: marketNote.valueAtomic,
  credits: 0n,
  rho: marketNote.rho,
  s: 0n,
  leafIndex: 2,
};
const saltedOpening = { sk: ownerSecret, ...saltedNote, leafIndex: 3 };
const refundOpening = {
  sk: ownerSecret,
  valueAtomic: refundNote.valueAtomic,
  credits: 0n,
  rho: refundNote.rho,
  s: 0n,
  leafIndex: 5,
};
const changeOpening = { sk: ownerSecret, ...changeNote, leafIndex: 6 };
const heldAtomic = BigInt(mintNotes.buyer.value) + BigInt(marketNote.valueAtomic) + saltedNote.valueAtomic;

async function prove(notes, threshold, overrides = {}) {
  const { circuitInput, groupNf } = await buildHoldProofInput({
    tree,
    nullifierTree,
    notes,
    groupId,
    epoch,
    threshold,
    chatPkHash: chatKey,
  });
  return createHoldProof({ circuitInput: { ...circuitInput, ...overrides } }).then((proof) => ({ proof, groupNf }));
}

function statement(groupNf, threshold, overrides = {}) {
  return {
    root: tree.root,
    nfRoot: nullifierTree.root,
    groupId,
    epoch,
    threshold,
    groupNf,
    chatPkHash: chatKey,
    ...overrides,
  };
}

// Circuit input for one note whose slot-0 low leaf is forced to nullifier-tree leaf lowLeafIndex. The JS builder
// refuses spent notes, so the input is built against an empty tree and then pointed at the real one.
async function inputWithLowLeaf(opening, lowLeafIndex) {
  const { circuitInput } = await buildHoldProofInput({
    tree,
    nullifierTree: emptyNullifierTree,
    notes: [opening],
    groupId,
    epoch,
    threshold: 1n,
    chatPkHash: chatKey,
  });
  const leaf = nullifierTree.nullifierLeaves[lowLeafIndex];
  const { pathElements, pathIndices } = chatSnapshotPath(nullifierTree, lowLeafIndex);
  const replaceFirst = (column, value) => [value, ...column.slice(1)];
  return {
    ...circuitInput,
    nfRoot: String(nullifierTree.root),
    lowValue: replaceFirst(circuitInput.lowValue, String(leaf.value)),
    lowNextIndex: replaceFirst(circuitInput.lowNextIndex, String(leaf.nextIndex)),
    lowNextValue: replaceFirst(circuitInput.lowNextValue, String(leaf.nextValue)),
    nfPathElements: replaceFirst(circuitInput.nfPathElements, pathElements.map(String)),
    nfPathIndices: replaceFirst(circuitInput.nfPathIndices, pathIndices.map(String)),
  };
}

function leafIndexWithValue(value) {
  return nullifierTree.nullifierLeaves.findIndex((leaf) => leaf.value === value);
}

test("validator notes in both commitment formats produce a verifying hold proof", async () => {
  assert.equal(mintNotes.buyer.credits, 5);
  assert.equal(heldAtomic, 1_800_350_000_000n);
  const { proof, groupNf } = await prove([mintOpening, marketOpening, saltedOpening], heldAtomic);
  assert.deepEqual(proof.publicSignals, holdPublicSignals(statement(groupNf, heldAtomic)));
  assert.equal(proof.publicSignals.length, 11);
  assert.equal(groupNf[3], 0n);
  assert.equal(
    await verifyHoldProof({ network: "regtest", statement: statement(groupNf, heldAtomic), proof: proof.proof }),
    true,
  );
  // The proof is bound to every public input.
  assert.equal(
    await verifyHoldProof({ network: "regtest", statement: statement(groupNf, heldAtomic - 1n), proof: proof.proof }),
    false,
  );
  assert.equal(
    await verifyHoldProof({
      network: "regtest",
      statement: statement(groupNf, heldAtomic, { epoch: 4n }),
      proof: proof.proof,
    }),
    false,
  );
});

test("indexed nullifier tree links spends in value order behind the (0, 0, 0) sentinel", () => {
  const leaves = nullifierTree.nullifierLeaves;
  assert.equal(leaves.length, 5);
  assert.deepEqual(
    leaves.slice(1).map(({ value }) => value),
    spentNullifiers,
  );
  const sorted = [...spentNullifiers].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  let cursor = leaves[0];
  const walked = [];
  while (cursor.nextValue !== 0n) {
    walked.push(cursor.nextValue);
    cursor = leaves[Number(cursor.nextIndex)];
  }
  assert.deepEqual(walked, sorted);
  assert.equal(findChatNullifierLowLeaf(leaves, refundSpendNf), null);
  assert.throws(
    () => buildChatNullifierLeaves([spentNullifiers[0], spentNullifiers[0]]),
    /spent nullifier 1 is a duplicate/,
  );
  assert.throws(() => buildChatNullifierLeaves([0n]), /spent nullifier 0 must be nonzero/);
});

test("a self-transferred note cannot be counted again through its spent original", async () => {
  await assert.rejects(prove([refundOpening], 1n), /already spent at the snapshot height/);
  // The change note is unspent and proves.
  const { proof, groupNf } = await prove([changeOpening], changeNote.valueAtomic);
  assert.equal(
    await verifyHoldProof({
      network: "regtest",
      statement: statement(groupNf, changeNote.valueAtomic),
      proof: proof.proof,
    }),
    true,
  );
  // Forcing the spent original through its predecessor leaf fails the upper bound in the circuit.
  const predecessor = nullifierTree.nullifierLeaves.findIndex((leaf) => leaf.nextValue === refundSpendNf);
  await assert.rejects(
    createHoldProof({ circuitInput: await inputWithLowLeaf(refundOpening, predecessor) }),
    /Assert Failed/,
  );
  // Both together would double count the same coins.
  await assert.rejects(prove([refundOpening, changeOpening], 1n), /already spent at the snapshot height/);
});

test("hold proof rejects spendNf equal to the low leaf value", async () => {
  const ownLeaf = leafIndexWithValue(refundSpendNf);
  assert.equal(ownLeaf, 3);
  await assert.rejects(
    createHoldProof({ circuitInput: await inputWithLowLeaf(refundOpening, ownLeaf) }),
    /Assert Failed/,
  );
});

test("hold proof rejects a wrong low leaf for an unspent note", async () => {
  const marketSpendNf = BigInt(await deriveTransferNullifier(ownerSecret, marketNote.rho));
  const correct = findChatNullifierLowLeaf(nullifierTree.nullifierLeaves, marketSpendNf).leafIndex;
  const proved = await createHoldProof({ circuitInput: await inputWithLowLeaf(marketOpening, correct) });
  assert.equal(proved.publicSignals.length, 11);
  for (let wrong = 0; wrong < nullifierTree.nullifierLeaves.length; wrong++) {
    if (wrong === correct) continue;
    await assert.rejects(
      createHoldProof({ circuitInput: await inputWithLowLeaf(marketOpening, wrong) }),
      /Assert Failed/,
      `low leaf ${wrong}`,
    );
  }
  // The correct low leaf against a different nullifier root fails membership.
  const wrongRoot = { ...(await inputWithLowLeaf(marketOpening, correct)), nfRoot: String(emptyNullifierTree.root) };
  await assert.rejects(createHoldProof({ circuitInput: wrongRoot }), /Assert Failed/);
});

test("hold proof rejects the same note twice", async () => {
  await assert.rejects(prove([marketOpening, marketOpening], 1n), /Assert Failed/);
});

test("hold proof rejects a sum below the threshold", async () => {
  await assert.rejects(prove([marketOpening], BigInt(marketNote.valueAtomic) + 1n), /Assert Failed/);
  const { proof, groupNf } = await prove([marketOpening], BigInt(marketNote.valueAtomic));
  assert.equal(
    await verifyHoldProof({
      network: "regtest",
      statement: statement(groupNf, marketNote.valueAtomic),
      proof: proof.proof,
    }),
    true,
  );
});

test("hold proof rejects a wrong snapshot root", async () => {
  await assert.rejects(prove([marketOpening], 1n, { root: String(tree.root + 1n) }), /Assert Failed/);
  const { proof, groupNf } = await prove([marketOpening], 1n);
  assert.equal(
    await verifyHoldProof({
      network: "regtest",
      statement: statement(groupNf, 1n, { root: tree.root + 1n }),
      proof: proof.proof,
    }),
    false,
  );
});

test("hold proof rejects a wrong spend secret", async () => {
  await assert.rejects(prove([{ ...marketOpening, sk: otherSecret }], 1n), /Assert Failed/);
  // The other owner's note cannot be claimed with this owner's secret either.
  const stolen = {
    sk: ownerSecret,
    valueAtomic: otherNote.valueAtomic,
    credits: 0n,
    rho: otherNote.rho,
    leafIndex: 4,
  };
  await assert.rejects(prove([stolen], 1n), /Assert Failed/);
});

test("hold proof is bound to the chat key hash", async () => {
  const { proof, groupNf } = await prove([marketOpening], 1n);
  // Malformed proof bytes and statements are invalid, not relay errors.
  const garbage = new Uint8Array(256).fill(0xff);
  assert.equal(await verifyHoldProof({ network: "regtest", statement: statement(groupNf, 1n), proof: garbage }), false);
  assert.equal(
    await verifyHoldProof({ network: "regtest", statement: statement(groupNf, "x"), proof: proof.proof }),
    false,
  );
  const wrongKey = await chatPkHash("c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5");
  assert.equal(
    await verifyHoldProof({
      network: "regtest",
      statement: statement(groupNf, 1n, { chatPkHash: wrongKey }),
      proof: proof.proof,
    }),
    false,
  );
});

test("hold proof only counts ZSAT notes", async () => {
  const nonZsatCommitment = await poseidonFieldHash([1, 400_000_000n, 0, ownerPk, 31_337n]);
  const mixedTree = await buildChatSnapshotTree([...commitments, nonZsatCommitment]);
  const { circuitInput } = await buildHoldProofInput({
    tree: mixedTree,
    nullifierTree,
    notes: [{ sk: ownerSecret, valueAtomic: 400_000_000n, credits: 0n, rho: 31_337n, leafIndex: 5 }],
    groupId,
    epoch,
    threshold: 1n,
    chatPkHash: chatKey,
  });
  await assert.rejects(createHoldProof({ circuitInput }), /Assert Failed/);
  await assert.rejects(createHoldProof({ circuitInput: { ...circuitInput, assetId: "1" } }), /Assert Failed/);
});

test("the browser hold prover checks the pinned files and its proof passes the relay verifier", async () => {
  setWalletNetwork("regtest");
  const holdBuild = new URL("../build/hold/", import.meta.url);
  const files = {
    wasm: new Uint8Array(await readFile(new URL("hold_js/hold.wasm", holdBuild))),
    zkey: new Uint8Array(await readFile(new URL("hold-local-test.zkey", holdBuild))),
    verificationKey: JSON.parse(await readFile(new URL("verification_key.json", holdBuild), "utf8")),
  };
  const { circuitInput, groupNf } = await buildHoldProofInput({
    tree,
    nullifierTree,
    notes: [changeOpening],
    groupId,
    epoch,
    threshold: changeNote.valueAtomic,
    chatPkHash: chatKey,
  });
  const proof = await createHoldProofInBrowser({ circuitInput, ...files });
  assert.deepEqual(proof.publicSignals, holdPublicSignals(statement(groupNf, changeNote.valueAtomic)).map(String));
  assert.equal(
    await verifyHoldProof({
      network: "regtest",
      statement: statement(groupNf, changeNote.valueAtomic),
      proof: proof.proof,
    }),
    true,
  );
  const tampered = files.zkey.slice();
  tampered[0] ^= 1;
  await assert.rejects(createHoldProofInBrowser({ circuitInput, ...files, zkey: tampered }), {
    code: "PROOF_ARTIFACT_MISMATCH",
    file: "hold-local-test.zkey",
  });
});
