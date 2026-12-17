import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { buildPoseidon } from "circomlibjs";
import {
  createListingChangeInBrowser,
  createListingProofInBrowser,
  createStakeProofInBrowser,
  createTransferProofInBrowser,
} from "../src/proofs-browser.mjs";
import { PROOF_ARTIFACT_MISMATCH } from "../src/proof-artifacts-browser.mjs";
import { setWalletNetwork } from "../wallet-api/wallet-network.mjs";
import { PROOF_ARTIFACTS } from "../../packages/zsat-core/src/params/proof-artifacts.mjs";
import { deriveTransferNullifier } from "../../packages/zsat-core/src/rules/transfer-rho.mjs";
import { deriveMarketNote } from "../../packages/zsat-core/src/rules/market-note.mjs";
import { BUY_RHO_DOMAIN } from "../../packages/zsat-core/src/params/consensus.mjs";
import { verifyListingProof, verifyStakeProof, verifyTransferProof } from "../src/market-proof-verifier.mjs";
import { tryDecryptCommittedNote } from "../src/note-scan-primitives.mjs";
import {
  deriveViewSecretFromSeed,
  deriveWalletIdentitySpendSecret,
} from "../src/market-key-derivation-primitives-browser.mjs";
import { deriveViewPublicKey } from "../src/exp2/note-encryption.mjs";
import { decodeCanonicalBinaryPayload } from "../src/market-payload.mjs";
import { prepareTransferQuoteRequest } from "../src/wallet-browser.mjs";

const poseidon = await buildPoseidon();
const P = (...values) => poseidon.F.toObject(poseidon(values.map(BigInt))).toString();
const buildFile = (path) => new URL(`../build/${path}`, import.meta.url);
setWalletNetwork("regtest");

const transferFiles = {
  wasm: new Uint8Array(
    await readFile(buildFile("transfer2x2-referral/transfer2x2-referral_js/transfer2x2-referral.wasm")),
  ),
  zkey: new Uint8Array(await readFile(buildFile("transfer2x2-referral/transfer2x2-referral-local-test.zkey"))),
  verificationKey: JSON.parse(await readFile(buildFile("transfer2x2-referral/verification_key.json"), "utf8")),
};

const SEED_A = "a1".repeat(32);
const SEED_B = "b2".repeat(32);

async function walletAddress(seedHex) {
  const { spendSecret } = await deriveWalletIdentitySpendSecret({ seedHex });
  const viewSecretHex = deriveViewSecretFromSeed({ seedHex, keyIndex: 0 });
  return {
    spendSecret,
    viewSecretHex,
    address: {
      ownerPk: P(spendSecret),
      viewPkHex: Buffer.from(deriveViewPublicKey(Buffer.from(viewSecretHex, "hex"))).toString("hex"),
    },
  };
}

function note(spendSecret, valueAtomic, credits, rho, s) {
  const ownerPk = P(spendSecret);
  return { ownerPk, valueAtomic, credits, rho, s, commitment: P(0, valueAtomic, credits, ownerPk, rho, s) };
}

// The formal path: the node decodes the published payload and verifies its proof against the pinned key.
async function verifyFormally(result) {
  const payload = decodeCanonicalBinaryPayload(Buffer.from(result.payloadHex, "hex"), "TRANSFER");
  return verifyTransferProof({
    network: "regtest",
    payload,
    verificationKeyPath: buildFile("transfer2x2-referral/verification_key.json"),
  });
}

test("a browser TRANSFER spends two real notes to B's address; B finds it by seed alone and spends it", async () => {
  const a = await walletAddress(SEED_A);
  const b = await walletAddress(SEED_B);
  const first = note(a.spendSecret, "60000000000000", "3", "1001", "77");
  const second = note(a.spendSecret, "50000000000000", "2", "1002", "78");
  const leaves = ["11", first.commitment, "12", second.commitment];
  const extraOutputs = [{ sats: 500, scriptHex: `0014${"ab".repeat(20)}` }];
  const firstInputs = [
    { note: first, spendSecret: a.spendSecret },
    { note: second, spendSecret: a.spendSecret },
  ];
  const quote = await prepareTransferQuoteRequest({ inputs: firstInputs, extraOutputs });
  const sent = await createTransferProofInBrowser({
    inputs: firstInputs,
    leafCommitments: leaves,
    extraOutputs,
    recipient: b.address,
    transferValueAtomic: "100000000000000",
    seedHex: SEED_A,
    changeViewKeyIndex: 1,
    ...transferFiles,
  });
  assert.equal(quote.operation, "TRANSFER");
  assert.deepEqual(quote.nullifiers, sent.nullifiers);
  assert.deepEqual(quote.outputs, sent.outputs);
  assert.deepEqual(quote.outputs, [
    { sats: 240, scriptHex: "51024e73" },
    { sats: 500, scriptHex: `0014${"ab".repeat(20)}` },
  ]);
  assert.deepEqual(Object.keys(quote), ["operation", "nullifiers", "outputs"]);
  // Both inputs are real: two nullifiers of A's notes, the outputs sum to their total.
  assert.deepEqual(sent.nullifiers, [
    (await deriveTransferNullifier(a.spendSecret, "1001")).toString(),
    (await deriveTransferNullifier(a.spendSecret, "1002")).toString(),
  ]);
  assert.deepEqual(sent.valueOut, ["100000000000000", "10000000000000"]);
  assert.deepEqual(sent.creditsOut, ["0", "5"]);
  assert.deepEqual(sent.ownerPkOut, [b.address.ownerPk, first.ownerPk]);
  assert.equal(sent.publicSignals[2], sent.outputNotes[0].commitment);
  assert.equal(sent.recipientOutputIndex, 0);
  assert.equal((await verifyFormally(sent)).valid, true);

  // B, holding only its seed, recognizes the note with its address view key.
  const received = await tryDecryptCommittedNote({
    poseidon,
    viewSecret: Uint8Array.from(Buffer.from(b.viewSecretHex, "hex")),
    ciphertext: Uint8Array.from(Buffer.from(sent.ciphertextsHex[0], "hex")),
    ownerPk: b.address.ownerPk,
    commitment: sent.outputNotes[0].commitment,
    rho: sent.outputNotes[0].rho,
  });
  assert.equal(received.value ?? received.valueAtomic, "100000000000000");
  const bNote = {
    ownerPk: b.address.ownerPk,
    valueAtomic: "100000000000000",
    credits: "0",
    rho: sent.outputNotes[0].rho,
    s: sent.outputNotes[0].s,
    commitment: sent.outputNotes[0].commitment,
  };
  const secondInputs = [{ note: bNote, spendSecret: b.spendSecret }];
  const secondQuote = await prepareTransferQuoteRequest({ inputs: secondInputs, extraOutputs });
  const spentByB = await createTransferProofInBrowser({
    inputs: secondInputs,
    leafCommitments: [...leaves, ...sent.outputCommitments],
    extraOutputs,
    seedHex: SEED_B,
    changeViewKeyIndex: 1,
    ...transferFiles,
  });
  assert.deepEqual(secondQuote.nullifiers, spentByB.nullifiers);
  assert.deepEqual(secondQuote.outputs, spentByB.outputs);
  assert.deepEqual(secondQuote.outputs, quote.outputs);
  assert.equal(secondQuote.nullifiers.length, 2);
  assert.deepEqual(spentByB.valueOut, ["100000000000000", "0"]);
  assert.equal((await verifyFormally(spentByB)).valid, true);
  assert.equal(spentByB.nullifiers[0], (await deriveTransferNullifier(b.spendSecret, bNote.rho)).toString());
});

test("a TRANSFER pays its credit from a note that holds no ZSAT", async () => {
  // What selectNotes plans for a wallet whose vouchers sit in a voucher-only note (signet 2026-11-20).
  const a = await walletAddress(SEED_A);
  const b = await walletAddress(SEED_B);
  const zsatNote = note(a.spendSecret, "5000000000000", "0", "2001", "81");
  const voucherNote = note(a.spendSecret, "0", "3", "2002", "82");
  const sent = await createTransferProofInBrowser({
    inputs: [
      { note: zsatNote, spendSecret: a.spendSecret },
      { note: voucherNote, spendSecret: a.spendSecret },
    ],
    leafCommitments: ["21", zsatNote.commitment, "22", voucherNote.commitment],
    recipient: b.address,
    transferValueAtomic: "100000000000",
    creditsSpent: 1,
    relayNodePayoutScriptHex: `5120${"cd".repeat(32)}`,
    seedHex: SEED_A,
    changeViewKeyIndex: 1,
    ...transferFiles,
  });
  assert.deepEqual(sent.nullifiers, [
    (await deriveTransferNullifier(a.spendSecret, "2001")).toString(),
    (await deriveTransferNullifier(a.spendSecret, "2002")).toString(),
  ]);
  // 1,000 ZSAT to B; the change keeps the other 49,000 ZSAT and the two vouchers left after paying one.
  assert.deepEqual(sent.valueOut, ["100000000000", "4900000000000"]);
  assert.deepEqual(sent.creditsOut, ["0", "2"]);
  assert.equal((await verifyFormally(sent)).valid, true);
});

test("a BUY note owned by the wallet identity key is spent with the identity secret", async () => {
  // Frontends up to 019860b sent the identity public key as buyerPk; the resulting note must stay spendable.
  const a = await walletAddress(SEED_A);
  const buyNote = await deriveMarketNote({
    txid: "bd".repeat(32),
    listingTxid: "be".repeat(32),
    lotIndex: 1,
    valueAtomic: "250000000000",
    ownerPk: a.address.ownerPk,
    domain: BUY_RHO_DOMAIN,
  });
  const spent = await createTransferProofInBrowser({
    inputs: [{ note: buyNote, spendSecret: a.spendSecret }],
    leafCommitments: ["11", buyNote.commitment],
    seedHex: SEED_A,
    changeViewKeyIndex: 1,
    ...transferFiles,
  });
  assert.equal(spent.nullifiers[0], (await deriveTransferNullifier(a.spendSecret, buyNote.rho)).toString());
  assert.deepEqual(spent.valueOut, ["250000000000", "0"]);
  assert.equal((await verifyFormally(spent)).valid, true);
});

test("the browser TRANSFER takes only the recipient's address, never its secrets", async () => {
  const a = await walletAddress(SEED_A);
  const input = note(a.spendSecret, "1000", "0", "2001", "5");
  await assert.rejects(
    createTransferProofInBrowser({
      inputs: [{ note: input, spendSecret: a.spendSecret }],
      leafCommitments: [input.commitment],
      recipient: { spendSecret: "54321", viewSecretHex: "11".repeat(32) },
      transferValueAtomic: "1000",
      seedHex: SEED_A,
      changeViewKeyIndex: 1,
      ...transferFiles,
    }),
    /recipient must be the \{ ownerPk, viewPkHex \} of its ZSAT address/,
  );
});

test("the same note given twice is refused before proving", async () => {
  const a = await walletAddress(SEED_A);
  const input = note(a.spendSecret, "1000", "0", "3001", "5");
  await assert.rejects(
    prepareTransferQuoteRequest({
      inputs: [
        { note: input, spendSecret: a.spendSecret },
        { note: input, spendSecret: a.spendSecret },
      ],
    }),
    /the two spend inputs are the same note/,
  );
  await assert.rejects(
    prepareTransferQuoteRequest({ inputs: [{ note: input, spendSecret: "123" }] }),
    /input 0 spend key does not control it/,
  );
  await assert.rejects(
    prepareTransferQuoteRequest({ inputs: [{ note: { ...input, valueAtomic: "1001" }, spendSecret: a.spendSecret }] }),
    /input 0 commitment does not match its fields/,
  );
  await assert.rejects(
    createTransferProofInBrowser({
      inputs: [
        { note: input, spendSecret: a.spendSecret },
        { note: input, spendSecret: a.spendSecret },
      ],
      leafCommitments: [input.commitment],
      seedHex: SEED_A,
      changeViewKeyIndex: 1,
      ...transferFiles,
    }),
    /the two spend inputs are the same note/,
  );
});

test("a zkey or wasm differing by one byte from its pinned SHA-256 is refused, naming the file", async () => {
  const a = await walletAddress(SEED_A);
  const input = note(a.spendSecret, "1000", "0", "4001", "5");
  const tamperedZkey = transferFiles.zkey.slice();
  tamperedZkey[tamperedZkey.length - 1] ^= 1;
  const args = {
    inputs: [{ note: input, spendSecret: a.spendSecret }],
    leafCommitments: [input.commitment],
    seedHex: SEED_A,
    changeViewKeyIndex: 1,
    ...transferFiles,
  };
  await assert.rejects(createTransferProofInBrowser({ ...args, zkey: tamperedZkey }), {
    code: PROOF_ARTIFACT_MISMATCH,
    kind: "zkey",
    file: "transfer2x2-referral-local-test.zkey",
  });
  const tamperedWasm = transferFiles.wasm.slice();
  tamperedWasm[100] ^= 1;
  await assert.rejects(createTransferProofInBrowser({ ...args, wasm: tamperedWasm }), {
    code: PROOF_ARTIFACT_MISMATCH,
    kind: "wasm",
  });
});

test("the pinned proving-file digests are the files in build/", async () => {
  const files = {
    transfer2x2Referral: "transfer2x2-referral",
    claimOwner: "claim-owner",
    hold: "hold",
  };
  for (const [circuit, directory] of Object.entries(files)) {
    for (const kind of ["wasm", "zkey"]) {
      const pinned = PROOF_ARTIFACTS[circuit][kind];
      const path =
        kind === "wasm"
          ? `${directory}/${pinned.file.replace(/\.wasm$/, "_js")}/${pinned.file}`
          : `${directory}/${pinned.file}`;
      const bytes = await readFile(buildFile(path));
      assert.equal(bytes.length, pinned.bytes, `${circuit} ${kind} size`);
      assert.equal(createHash("sha256").update(bytes).digest("hex"), pinned.sha256, `${circuit} ${kind} sha256`);
    }
  }
});

test("a browser STAKE of MIN_STAKE from two notes each below it passes the formal STAKE verifier", async () => {
  const a = await walletAddress(SEED_A);
  // 60,000 + 50,000 ZSAT: neither note alone reaches the 100,000 ZSAT minimum.
  const first = note(a.spendSecret, "6000000000000", "1", "5001", "91");
  const second = note(a.spendSecret, "5000000000000", "0", "5002", "92");
  const staked = await createStakeProofInBrowser({
    inputs: [
      { note: first, spendSecret: a.spendSecret },
      { note: second, spendSecret: a.spendSecret },
    ],
    leafCommitments: [first.commitment, second.commitment],
    seedHex: SEED_A,
    stakeAtomic: "10000000000000",
    nodePayoutScriptHex: `5120${"a1".repeat(32)}`,
    nodeSignPk: "b2".repeat(32),
    outputs: [{ scriptHex: "51024e73", sats: 240 }],
    changeViewKeyIndex: 1,
    refundViewKeyIndex: 2,
    ...transferFiles,
  });
  assert.equal(staked.stake.stakeAtomic, "10000000000000");
  assert.equal(staked.changeNote.value, "1000000000000");
  assert.equal(staked.changeNote.credits, "1");
  assert.deepEqual(staked.nullifiers, [
    (await deriveTransferNullifier(a.spendSecret, "5001")).toString(),
    (await deriveTransferNullifier(a.spendSecret, "5002")).toString(),
  ]);
  const verdict = await verifyStakeProof({
    network: "regtest",
    payload: {
      stakeProof: { ...staked.stakeProof, nullifiers: staked.nullifiers, outputCommitments: staked.outputCommitments },
      hbody: staked.hbody,
      noteRoot: staked.root,
      stakeAtomic: staked.stake.stakeAtomic,
      vPubOutAtomic: staked.stake.stakeAtomic,
      changeCiphertextHex: staked.stake.changeCiphertextHex,
    },
    verificationKeyPath: buildFile("transfer2x2-referral/verification_key.json"),
  });
  assert.equal(verdict.valid, true, verdict.reason);
  await assert.rejects(
    createStakeProofInBrowser({
      inputs: [{ note: first, spendSecret: a.spendSecret }],
      leafCommitments: [first.commitment],
      seedHex: SEED_A,
      stakeAtomic: "10000000000000",
      nodePayoutScriptHex: `5120${"a1".repeat(32)}`,
      nodeSignPk: "b2".repeat(32),
      outputs: [{ scriptHex: "51024e73", sats: 240 }],
      changeViewKeyIndex: 1,
      refundViewKeyIndex: 2,
      ...transferFiles,
    }),
    /below minimum or exceeds the input notes/,
  );
});

test("a browser LIST from two notes: change and refund identity first, then the proof for hbody", async () => {
  const a = await walletAddress(SEED_A);
  const first = note(a.spendSecret, "300000000", "2", "6001", "93");
  const second = note(a.spendSecret, "200000000", "1", "6002", "94");
  const listingChange = await createListingChangeInBrowser({
    inputs: [
      { note: first, spendSecret: a.spendSecret },
      { note: second, spendSecret: a.spendSecret },
    ],
    leafCommitments: [first.commitment, second.commitment],
    seedHex: SEED_A,
    vPubOutAtomic: "450000000",
    creditsSpent: 1,
    changeViewKeyIndex: 1,
    refundViewKeyIndex: 2,
  });
  assert.equal(listingChange.changeNote.value, "50000000");
  assert.equal(listingChange.changeNote.credits, "2");
  // The refund identity is the seed's refund key, not the notes' owner.
  assert.notEqual(listingChange.sellerRefundPk, first.ownerPk);
  const hbody = "424242424242";
  const listingProof = await createListingProofInBrowser({ listingChange, hbody, ...transferFiles });
  assert.deepEqual(listingProof.nullifiers, [
    (await deriveTransferNullifier(a.spendSecret, "6001")).toString(),
    (await deriveTransferNullifier(a.spendSecret, "6002")).toString(),
  ]);
  const verdict = await verifyListingProof({
    network: "regtest",
    payload: {
      listingProof,
      hbody,
      noteRoot: listingChange.noteRoot,
      vPubOutAtomic: "450000000",
      creditsSpent: 1,
      changeCiphertextHex: listingChange.changeCiphertextHex,
    },
    verificationKeyPath: buildFile("transfer2x2-referral/verification_key.json"),
  });
  assert.equal(verdict.valid, true, verdict.reason);
});

test("./wallet-browser exports every browser prover the declarations name", async () => {
  const walletBrowser = await import("../src/wallet-browser.mjs");
  for (const name of [
    "createTransferProofInBrowser",
    "createStakeProofInBrowser",
    "createListingChangeInBrowser",
    "createListingProofInBrowser",
    "createHoldProofInBrowser",
    "createClaimOwnerProofInBrowser",
    "selectNotes",
  ]) {
    assert.equal(typeof walletBrowser[name], "function", name);
  }
});

test("the LIST witness token holds no secrets and only works in the page that created it", async () => {
  const a = await walletAddress(SEED_A);
  const input = note(a.spendSecret, "300000000", "0", "7001", "95");
  const listingChange = await createListingChangeInBrowser({
    inputs: [{ note: input, spendSecret: a.spendSecret }],
    leafCommitments: [input.commitment],
    seedHex: SEED_A,
    vPubOutAtomic: "100000000",
    changeViewKeyIndex: 1,
    refundViewKeyIndex: 2,
  });
  assert.equal(JSON.stringify(listingChange).includes(a.spendSecret), false);
  assert.deepEqual(Object.keys(listingChange.witness), []);
  await assert.rejects(
    createListingProofInBrowser({ listingChange: { ...listingChange, witness: {} }, hbody: "1", ...transferFiles }),
    /must come from createListingChangeInBrowser/,
  );
});

test("a recipient ownerPk outside 1..p-1 is refused before proving", async () => {
  const a = await walletAddress(SEED_A);
  const input = note(a.spendSecret, "1000", "0", "8001", "5");
  for (const ownerPk of [
    "0",
    "21888242871839275222246405745257275088548364400416034343698204186575808495617",
    "0x01",
  ]) {
    await assert.rejects(
      createTransferProofInBrowser({
        inputs: [{ note: input, spendSecret: a.spendSecret }],
        leafCommitments: [input.commitment],
        recipient: { ownerPk, viewPkHex: "11".repeat(32) },
        transferValueAtomic: "1000",
        seedHex: SEED_A,
        changeViewKeyIndex: 1,
        ...transferFiles,
      }),
      /recipient ownerPk must be a canonical non-zero field element/,
    );
  }
});

test("cached proving files are private copies the caller cannot change afterwards", async () => {
  const { loadPinnedProofArtifact } = await import("../src/proof-artifacts-browser.mjs");
  const callerBytes = transferFiles.zkey.slice();
  const first = await loadPinnedProofArtifact("transfer2x2Referral", "zkey", callerBytes, "regtest");
  callerBytes[0] ^= 1;
  first.data[1] ^= 1;
  const fromCache = await loadPinnedProofArtifact(
    "transfer2x2Referral",
    "zkey",
    "https://cache.invalid/z.zkey",
    "regtest",
  );
  assert.equal(
    createHash("sha256").update(fromCache.data).digest("hex"),
    PROOF_ARTIFACTS.transfer2x2Referral.zkey.sha256,
  );
});

test("a browser TRANSFER takes its Merkle path from the wallet's local note tree", async () => {
  const { appendWalletNoteTreeBlock, createWalletNoteTree } = await import("../src/wallet-note-tree.mjs");
  const { computeNoteTreeRoot } = await import("../../packages/zsat-core/src/rules/note-tree.mjs");
  const a = await walletAddress(SEED_A);
  const own = note(a.spendSecret, "5000", "0", "9001", "33");
  const others = ["71", "72", "73"];
  const tree = createWalletNoteTree();
  const leaves = [others[0], own.commitment, others[1], others[2]];
  await appendWalletNoteTreeBlock(
    tree,
    {
      height: 1,
      firstLeafIndex: 0,
      leafCount: 2,
      leaves: leaves.slice(0, 2),
      noteRoot: await computeNoteTreeRoot(leaves.slice(0, 2)),
    },
    { track: new Set([own.commitment]) },
  );
  await appendWalletNoteTreeBlock(tree, {
    height: 2,
    firstLeafIndex: 2,
    leafCount: 2,
    leaves: leaves.slice(2),
    noteRoot: await computeNoteTreeRoot(leaves),
  });
  const sent = await createTransferProofInBrowser({
    inputs: [{ note: own, spendSecret: a.spendSecret }],
    noteTree: tree,
    seedHex: SEED_A,
    changeViewKeyIndex: 1,
    ...transferFiles,
  });
  assert.equal(sent.root, await computeNoteTreeRoot(leaves));
  assert.equal((await verifyFormally(sent)).valid, true);
});

// The STAKE minimum follows the wallet's network: signet takes 1,000 ZSAT, mainnet and regtest 100,000 ZSAT.
test("a browser STAKE uses the signet minimum on signet and the regtest minimum on regtest", async () => {
  const a = await walletAddress(SEED_A);
  const thousandZsat = "100000000000";
  const funding = note(a.spendSecret, "200000000000", "0", "7001", "94");
  const stakeOptions = (stakeAtomic) => ({
    inputs: [{ note: funding, spendSecret: a.spendSecret }],
    leafCommitments: [funding.commitment],
    seedHex: SEED_A,
    stakeAtomic,
    nodePayoutScriptHex: `5120${"a1".repeat(32)}`,
    nodeSignPk: "b2".repeat(32),
    outputs: [{ scriptHex: "51024e73", sats: 240 }],
    changeViewKeyIndex: 1,
    refundViewKeyIndex: 2,
    ...transferFiles,
  });
  try {
    setWalletNetwork("signet");
    await assert.rejects(createStakeProofInBrowser(stakeOptions("99900000000")), /below minimum/);
    const staked = await createStakeProofInBrowser(stakeOptions(thousandZsat));
    assert.equal(staked.stake.stakeAtomic, thousandZsat);
    assert.equal(staked.changeNote.value, "100000000000");
    setWalletNetwork("regtest");
    await assert.rejects(createStakeProofInBrowser(stakeOptions(thousandZsat)), /below minimum/);
  } finally {
    setWalletNetwork("regtest");
  }
});

test("STAKE statement minimum boundaries for signet: 999 refused, 1,000 and 100,000 ZSAT accepted", async () => {
  const { buildStakeStatement } = await import("../src/stake-statement.mjs");
  const { NETWORK_MARKET_PARAMETERS } = await import("../../packages/zsat-core/src/params/consensus.mjs");
  const { x25519 } = await import("@noble/curves/ed25519.js");
  const signetMinimum = NETWORK_MARKET_PARAMETERS.signet.minimumStakeAtomic;
  assert.equal(signetMinimum, 100000000000n);
  const viewPkHex = Buffer.from(x25519.getPublicKey(new Uint8Array(32).fill(7))).toString("hex");
  const prepared = {
    totalValueAtomic: 10000000000000n,
    totalCredits: 0n,
    outputRhos: ["11", "12"],
    ownerPk: "13",
    secondInputOwnerPk: "14",
    root: "15",
    circuitInputs: {},
  };
  const build = (stakeAtomic) =>
    buildStakeStatement({
      prepared,
      stakeAtomic,
      minimumStakeAtomic: signetMinimum,
      changeViewPkHex: viewPkHex,
      refundViewPkHex: viewPkHex,
      unstakeRefundPk: "16",
      nodePayoutScriptHex: `5120${"a1".repeat(32)}`,
      nodeSignPk: "b2".repeat(32),
      outputs: [{ scriptHex: "51024e73", sats: 240 }],
    });
  assert.throws(() => build("99900000000"), /below minimum or exceeds the input notes/);
  assert.equal(build("100000000000").stake.stakeAtomic, "100000000000");
  assert.equal(build("10000000000000").stake.stakeAtomic, "10000000000000");
});
