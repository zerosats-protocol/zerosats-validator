import { REFUND_RHO_DOMAIN } from "../src/consensus-params.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { getPoseidon } from "../../packages/zsat-core/src/rules/note-primitives.mjs";
import { computeNoteCommitment, decryptNote, deriveViewPublicKey, encryptNote } from "../src/exp2/note-encryption.mjs";
import {
  computeNullifier,
  applySpentNullifiers,
  applyClaimedEntitlements,
  deriveMintOneTimeKeyFromSeed,
  deriveBuyerOneTimeKeyFromSeed,
  scanNotesForViewKeys,
} from "../src/market-settlement-browser.mjs";
import { scanEncryptedNoteFromSeed } from "../src/seed-note-scanning.mjs";
import { decryptNoteFields } from "../src/note-scan-primitives.mjs";
import { scanEntry } from "../src/note-scan-entry.mjs";
import {
  deriveOperationalViewSecretFromSeed,
  deriveRefundSpendSecretFromSeed,
} from "../src/market-key-derivation-primitives-browser.mjs";
import { VIEW_KEY_PURPOSES } from "../src/view-key-purposes.mjs";
import { deriveWalletIdentitySpendSecret } from "../src/market-key-derivation-primitives-browser.mjs";
import { createRefundRecognition, scanRefundNoteFromSeed } from "../src/market-settlement.mjs";
import { deriveMarketNote } from "../../packages/zsat-core/src/rules/market-note.mjs";
import { BUY_RHO_DOMAIN } from "../../packages/zsat-core/src/params/consensus.mjs";
import { deriveTransferNullifier } from "../../packages/zsat-core/src/rules/transfer-rho.mjs";
import { deriveClaimNote } from "../../packages/zsat-core/src/rules/claim-verifier.mjs";
import {
  ATOMIC_PER_ZSAT,
  MAX_REFUND_KEY_SCAN_RANGE,
  MAX_VIEW_KEY_SCAN_RANGE,
  UNSTAKE_RHO_DOMAIN,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { deriveVoucherBuyRho } from "../../packages/zsat-core/src/rules/voucher-buy.mjs";
import {
  createListingPayloadBrowser,
  createMultiListingBuyPayloadBrowser,
  createStakePayloadBrowser,
  createVoucherBuyPayloadBrowser,
  encodeCanonicalBinaryPayloadBrowser,
} from "../src/market-payload-browser.mjs";
import { readFile } from "node:fs/promises";

const SEED_FIXTURE = "11".repeat(32);
const OWNER_PK = "1234567";
const REFUND_PK = "7654321";
const NONCE = new Uint8Array(12).fill(9);

test("scanning one unfamiliar ciphertext decrypts once per view key regardless of owner candidates", async () => {
  const encrypted = await encryptedFixture({ keyIndex: 30, ownerPk: OWNER_PK, value: 12, ephemeralByte: 17 });
  let decryptCount = 0;
  const viewKeys = Array.from({ length: 22 }, (_, index) => ({
    index: index + 1,
    secretHex: deriveOperationalViewSecretFromSeed({
      seedHex: SEED_FIXTURE,
      keyIndex: index + 1,
      purpose: "unfamiliar scan test",
    }),
  }));
  const result = await scanEntry({
    entry: { ciphertextHex: encrypted.ciphertextHex, commitment: encrypted.commitment, txid: "ab".repeat(32) },
    viewKeys,
    ownerPk: OWNER_PK,
    controlledOwnerPks: new Set(Array.from({ length: 20 }, (_, index) => String(1000 + index))),
    changeViewKeyIndexes: [],
    poseidon: await getPoseidon(),
    decryptFields: async (input) => {
      decryptCount += 1;
      return decryptNoteFields(input);
    },
    voucherBuyRho: deriveVoucherBuyRho,
  });
  assert.equal(result, null);
  assert.equal(decryptCount, 22);
});

async function encryptedFixture({ keyIndex, ownerPk, value, ephemeralByte, purpose = "scan test" }) {
  const viewSecretHex = deriveOperationalViewSecretFromSeed({
    seedHex: SEED_FIXTURE,
    keyIndex,
    purpose,
  });
  const viewSecret = hexToBytes(viewSecretHex);
  const note = {
    assetId: 0,
    value: String(value),
    credits: "4",
    rho: String(100 + keyIndex),
    s: String(200 + keyIndex),
    memoHash: new Uint8Array(32),
  };
  const ciphertext = encryptNote(deriveViewPublicKey(viewSecret), note, {
    ephemeralSecret: new Uint8Array(32).fill(ephemeralByte),
    nonce: NONCE,
  });
  const commitment = await computeNoteCommitment(await getPoseidon(), note, ownerPk);
  return {
    viewSecretHex,
    ciphertextHex: bytesToHex(ciphertext),
    commitment,
    note,
  };
}

test("seed-only scanning decrypts change notes created with every supported purpose", async () => {
  const purposes = [
    "TRANSFER change note",
    "referral TRANSFER change note",
    "STAKE change note",
    "LIST or STAKE change note",
  ];
  const changeOwnerPk = String(await (await getPoseidon())([987654n]));

  for (const [purposeIndex, purpose] of purposes.entries()) {
    const keyIndex = MAX_REFUND_KEY_SCAN_RANGE + purposeIndex + 1;
    const viewSecretHex = deriveOperationalViewSecretFromSeed({
      seedHex: SEED_FIXTURE,
      keyIndex,
      purpose,
    });
    const note = {
      assetId: 0,
      value: String(100n + BigInt(purposeIndex)),
      credits: "0",
      rho: String(500 + purposeIndex),
      s: String(700 + purposeIndex),
      memoHash: new Uint8Array(32),
    };
    const ciphertextHex = bytesToHex(
      encryptNote(deriveViewPublicKey(hexToBytes(viewSecretHex)), note, {
        ephemeralSecret: new Uint8Array(32).fill(21 + purposeIndex),
        nonce: NONCE,
      }),
    );
    const commitment = await computeNoteCommitment(await getPoseidon(), note, changeOwnerPk);
    const scan = await scanNotesForViewKeys({
      requireCommittedRoots: false,
      blocks: [
        {
          height: 10 + purposeIndex,
          notes: [
            {
              ciphertextHex,
              commitment,
              ownerPk: changeOwnerPk,
              txid: "cc".repeat(32),
            },
          ],
        },
      ],
      viewKeys: [],
      seedHex: SEED_FIXTURE,
      changeOwnerPk,
      changeViewKeyIndexes: [keyIndex],
    });

    assert.equal(scan.notes.length, 1, `${purpose} note must decrypt`);
    assert.equal(scan.notes[0].value, note.value);
    assert.equal(scan.notes[0].change, true);
  }
});

test("seed-only change scanning rejects indexes beyond the supported scan bound", async () => {
  await assert.rejects(
    scanNotesForViewKeys({
      requireCommittedRoots: false,
      blocks: [],
      viewKeys: [],
      seedHex: SEED_FIXTURE,
      changeViewKeyIndexes: Array(MAX_VIEW_KEY_SCAN_RANGE + 1).fill(1),
    }),
    { name: "RangeError" },
  );
});

test("Node and browser scanning share trial-decrypt results and continue past malformed chain notes", async () => {
  assert.equal(
    await computeNullifier({ rho: "123" }, "57"),
    "6705273701988711146868013033756553908708893135436164569028515887787801053847",
  );
  const changeOwnerPk = String(await (await getPoseidon())(["987654"]));
  const change = await encryptedFixture({
    keyIndex: 1,
    ownerPk: changeOwnerPk,
    value: 90,
    ephemeralByte: 3,
  });
  const refund = await encryptedFixture({
    keyIndex: 2,
    ownerPk: REFUND_PK,
    value: 40,
    ephemeralByte: 4,
  });
  const foreign = await encryptedFixture({
    keyIndex: 3,
    ownerPk: OWNER_PK,
    value: 55,
    ephemeralByte: 5,
  });
  const blocks = [
    {
      height: 10,
      nullifiers: [await computeNullifier(change.note, "987654")],
      notes: [
        { ...change, ownerPk: "zz", kind: "TRANSFER", txid: "ff".repeat(32) },
        {
          ciphertextHex: "00".repeat(176),
          commitment: change.commitment,
          ownerPk: OWNER_PK,
          kind: "TRANSFER_CHANGE",
        },
        {
          ciphertextHex: "00".repeat(175),
          commitment: change.commitment,
          ownerPk: OWNER_PK,
          kind: "TRANSFER_CHANGE",
        },
        { ...foreign, ownerPk: OWNER_PK, kind: "TRANSFER" },
        {
          ...change,
          ownerPk: changeOwnerPk,
          kind: "TRANSFER_CHANGE",
          txid: "AA".repeat(32),
        },
        {
          ...change,
          ownerPk: changeOwnerPk,
          kind: "TRANSFER_CHANGE",
          txid: "AA".repeat(32),
        },
        {
          ...refund,
          ownerPk: REFUND_PK,
          kind: "REFUND",
          txid: "bb".repeat(32),
        },
      ],
    },
    {
      height: 11,
      firstLeafIndex: 4,
      leafCount: 1,
      leaves: [foreign.commitment],
      newCommitments: [
        {
          leafIndex: 4,
          commitment: foreign.commitment,
          txid: "aa".repeat(32),
          type: "STAKE",
        },
      ],
      payloads: [{ txid: "aa".repeat(32), payloadHex: "" }],
    },
  ];
  const viewKeys = [
    {
      index: 1,
      secretHex: change.viewSecretHex,
      ownerPk: changeOwnerPk,
      spendSecret: "987654",
    },
    { index: 2, secretHex: refund.viewSecretHex },
  ];
  const scanResult = await scanNotesForViewKeys({
    requireCommittedRoots: false,
    blocks,
    viewKeys,
    ownerPk: changeOwnerPk,
    refundPublicKeys: [REFUND_PK],
    refundRhoDomain: JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8")).market
      .refund_rho_domain,
  });
  const browserNotes = scanResult.notes;
  assert.equal(browserNotes[0].spent, true);
  assert.deepEqual(
    browserNotes.map(({ commitment, viewKeyIndex, value, credits, change: isChange, refund: isRefund, height }) => ({
      commitment,
      viewKeyIndex,
      value,
      credits,
      change: isChange,
      refund: isRefund,
      height,
    })),
    [
      {
        commitment: change.commitment,
        viewKeyIndex: 1,
        value: "90",
        credits: "4",
        change: false,
        refund: false,
        height: 10,
      },
      {
        commitment: refund.commitment,
        viewKeyIndex: 2,
        value: "40",
        credits: "4",
        change: false,
        refund: true,
        height: 10,
      },
    ],
  );
  const nodeChange = await scanEncryptedNoteFromSeed({
    seedHex: SEED_FIXTURE,
    firstViewKeyIndex: 1,
    lastViewKeyIndex: 1,
    ciphertextHex: change.ciphertextHex,
    ownerPk: changeOwnerPk,
    commitment: change.commitment,
  });
  assert.equal(browserNotes[0].commitment, nodeChange.note.commitment);
  assert.equal(browserNotes[0].value, nodeChange.note.value);
  assert.equal(browserNotes[0].credits, nodeChange.note.credits);
  assert.equal(browserNotes[0].viewKeyIndex, nodeChange.viewKeyIndex);
  assert.equal(browserNotes.length, 2);
  assert.equal(scanResult.unrecognizedCommitmentCount, 1);
  assert.deepEqual(scanResult.unrecognizedCommitmentLeafIndexes, [4]);
  const markedChange = await scanNotesForViewKeys({
    requireCommittedRoots: false,
    blocks: [
      {
        height: 10,
        notes: [{ ...change, ownerPk: changeOwnerPk, txid: "aa".repeat(32) }],
      },
    ],
    viewKeys: [{ index: 1, secretHex: change.viewSecretHex }],
    ownerPk: changeOwnerPk,
    changeOwnerPk,
    changeViewKeyIndexes: [1],
  });
  assert.equal(markedChange.notes[0].change, true);
});

test("VOUCHER_BUY commitments are discovered by walking the new leaf records", async () => {
  const txid = "ba".repeat(32);
  const viewSecretHex = deriveOperationalViewSecretFromSeed({
    seedHex: SEED_FIXTURE,
    keyIndex: 17,
    purpose: "scan test",
  });
  const viewSecret = hexToBytes(viewSecretHex);
  const rho = await deriveVoucherBuyRho(txid, 0);
  const note = {
    assetId: 0,
    value: "0",
    credits: "5",
    rho,
    s: "0",
    memoHash: new Uint8Array(32),
  };
  const commitment = await computeNoteCommitment(await getPoseidon(), note, OWNER_PK);
  const ciphertext = encryptNote(deriveViewPublicKey(viewSecret), note, {
    ephemeralSecret: new Uint8Array(32).fill(17),
    nonce: NONCE,
  });
  const outputs = [{ sats: "25000", scriptHex: "51" }];
  const payload = createVoucherBuyPayloadBrowser({
    count: 5,
    paymentSats: "25000",
    paymentOutputIndex: 0,
    buyerPk: OWNER_PK,
    buyerViewPkHex: bytesToHex(deriveViewPublicKey(viewSecret)),
    buyerCiphertextHex: bytesToHex(ciphertext),
    outputs,
  });
  const result = await scanNotesForViewKeys({
    requireCommittedRoots: false,
    blocks: [
      {
        height: 42,
        payloads: [{ txid, payloadHex: payload.payloadHex }],
        firstLeafIndex: 0,
        leafCount: 1,
        leaves: [commitment],
        newCommitments: [{ leafIndex: 0, commitment, txid, type: "VOUCHER_BUY" }],
      },
    ],
    viewKeys: [{ index: 17, secretHex: viewSecretHex }],
    ownerPk: OWNER_PK,
  });
  assert.equal(result.notes.length, 1);
  assert.equal(result.notes[0].commitment, commitment);
  assert.equal(result.notes[0].value, "0");
  assert.equal(result.notes[0].credits, "5");
  assert.equal(result.unrecognizedCommitmentCount, 0);
});

test("new commitment records suppress orphaned transfer payload outputs", async () => {
  const goldenVectors = JSON.parse(
    await readFile(new URL("../fixtures/encoding-v1/golden-vectors.json", import.meta.url), "utf8"),
  );
  const transferVector = goldenVectors.find((vector) => vector.type === "TRANSFER");
  const txid = "be".repeat(32);
  const output = await encryptedFixture({
    keyIndex: 21,
    ownerPk: OWNER_PK,
    value: 7,
    ephemeralByte: 21,
  });
  const payloadHex = bytesToHex(
    encodeCanonicalBinaryPayloadBrowser("TRANSFER", {
      type: "TRANSFER",
      version: 1,
      root: "1",
      creditsSpent: 0,
      hbody: "1",
      envelopeHex: transferVector.input.envelopeHex,
      ciphertextsHex: [output.ciphertextHex],
      proof: hexToBytes(transferVector.input.proof),
      nullifiers: [],
      outputCommitments: [output.commitment],
    }),
  );
  const result = await scanNotesForViewKeys({
    requireCommittedRoots: false,
    blocks: [
      {
        height: 44,
        payloads: [{ txid, payloadHex }],
        firstLeafIndex: 0,
        leafCount: 0,
        leaves: [],
        newCommitments: [],
      },
    ],
    viewKeys: [{ index: 21, secretHex: output.viewSecretHex }],
    ownerPk: OWNER_PK,
  });

  assert.deepEqual(result.notes, []);
});

test("scanner rejects recognized commitments absent from the block leaf range", async () => {
  const note = await encryptedFixture({
    keyIndex: 22,
    ownerPk: OWNER_PK,
    value: 12,
    ephemeralByte: 22,
  });
  const result = await scanNotesForViewKeys({
    requireCommittedRoots: false,
    blocks: [
      {
        height: 45,
        firstLeafIndex: 8,
        leafCount: 1,
        leaves: ["123"],
        newCommitments: [
          {
            leafIndex: 8,
            commitment: note.commitment,
            ciphertextHex: note.ciphertextHex,
            txid: "c1".repeat(32),
            type: "TRANSFER",
          },
        ],
      },
    ],
    viewKeys: [{ index: 22, secretHex: note.viewSecretHex }],
    ownerPk: OWNER_PK,
  });
  assert.deepEqual(result.notes, []);
});

test("BUY commitments are derived from the buyer key and public lot data", async () => {
  const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
  const txid = "bb".repeat(32);
  const listingTxid = "bc".repeat(32);
  const lotIndex = 2;
  const valueAtomic = "100000000000";
  const buyerKeyIndex = 7;
  const buyerKey = await deriveBuyerOneTimeKeyFromSeed({
    seedHex: SEED_FIXTURE,
    keyIndex: buyerKeyIndex,
  });
  const listingPayload = createListingPayloadBrowser({
    shareTableAtomic: [valueAtomic, valueAtomic, valueAtomic],
    sharePricesSats: [100000, 100000, 100000],
    currentPrice: 100000,
    outputs: [{ sats: 330, scriptHex: `0014${"11".repeat(20)}` }],
    sellerRefundPk: REFUND_PK,
    sellerRefundViewPkHex: "12".repeat(32),
    sellerRecognitionCiphertextHex: "34".repeat(176),
    rulesVersion: 1,
  });
  const derivedNote = await deriveMarketNote({
    txid,
    listingTxid,
    lotIndex,
    valueAtomic,
    ownerPk: buyerKey.buyerPk,
    domain: config.market.buy_rho_domain,
  });
  const payload = createMultiListingBuyPayloadBrowser({
    anchors: [
      {
        listingTxid,
        lotIndex,
        sellerOutputIndex: 0,
        nodeFeeOutputIndex: 1,
        anchorRefundOutputIndex: 2,
      },
    ],
    outputs: [],
    buyerPk: buyerKey.buyerPk,
    buyerKeyIndex: String(buyerKeyIndex),
    buyerPaidOutputIndexes: [],
    nodeFeeOutputIndexes: [1],
    fixedNodeFeeOutputIndex: 1,
  });
  const identity = await deriveWalletIdentitySpendSecret({
    seedHex: SEED_FIXTURE,
  });
  const identityOwnerPk = String(await (await getPoseidon())([identity.spendSecret]));
  const result = await scanNotesForViewKeys({
    requireCommittedRoots: false,
    blocks: [
      {
        height: 1,
        firstLeafIndex: 0,
        leafCount: 0,
        leaves: [],
        payloads: [{ txid: listingTxid, payloadHex: listingPayload.payloadHex }],
        newCommitments: [],
      },
      {
        height: 43,
        firstLeafIndex: 0,
        leafCount: 1,
        leaves: [derivedNote.commitment],
        payloads: [{ txid, payloadHex: bytesToHex(payload.payload) }],
        newCommitments: [
          {
            leafIndex: 0,
            commitment: derivedNote.commitment,
            txid,
            type: "BUY",
            sourceData: {
              listingTxid,
              lotIndex,
              buyerPk: buyerKey.buyerPk,
              buyerKeyIndex: String(buyerKeyIndex),
              valueAtomic,
              unitPriceSats: "120",
            },
          },
        ],
      },
    ],
    viewKeys: [],
    ownerPk: identityOwnerPk,
    seedHex: SEED_FIXTURE,
  });
  assert.equal(result.notes.length, 1);
  assert.equal(result.notes[0].commitment, derivedNote.commitment);
  assert.equal(result.notes[0].value, valueAtomic);
  assert.equal(result.notes[0].ownerPk, buyerKey.buyerPk);
  // The index of the one-time key the scan derived the owner from, for deriving the spend key again.
  assert.equal(result.notes[0].buyerKeyIndex, String(buyerKeyIndex));
  // Display metadata: the bought lot (bound by the commitment) and the node's unit price (untrusted).
  assert.equal(result.notes[0].listingTxid, listingTxid);
  assert.equal(result.notes[0].lotIndex, lotIndex);
  assert.equal(result.notes[0].unitPriceSats, "120");
  // A malformed price is dropped; the note is still recognized from its commitment.
  const malformedPrice = await scanNotesForViewKeys({
    requireCommittedRoots: false,
    blocks: [
      {
        height: 43,
        firstLeafIndex: 0,
        leafCount: 1,
        leaves: [derivedNote.commitment],
        newCommitments: [
          {
            leafIndex: 0,
            commitment: derivedNote.commitment,
            txid,
            type: "BUY",
            sourceData: {
              listingTxid,
              lotIndex,
              buyerPk: buyerKey.buyerPk,
              buyerKeyIndex: String(buyerKeyIndex),
              valueAtomic,
              unitPriceSats: "12x",
            },
          },
        ],
      },
    ],
    viewKeys: [],
    seedHex: SEED_FIXTURE,
  });
  assert.equal(malformedPrice.notes.length, 1);
  assert.equal(malformedPrice.notes[0].commitment, derivedNote.commitment);
  assert.equal(Object.hasOwn(malformedPrice.notes[0], "unitPriceSats"), false);
  // A node that appends a second record for the same commitment with a key index of its choosing cannot change the
  // index reported for the note: that record's index does not derive the owner, so it recognizes nothing.
  const record = (index) => ({
    leafIndex: 0,
    commitment: derivedNote.commitment,
    txid,
    type: "BUY",
    sourceData: { listingTxid, lotIndex, buyerPk: buyerKey.buyerPk, buyerKeyIndex: index, valueAtomic },
  });
  const forgedIndex = await scanNotesForViewKeys({
    requireCommittedRoots: false,
    blocks: [
      {
        height: 43,
        firstLeafIndex: 0,
        leafCount: 1,
        leaves: [derivedNote.commitment],
        newCommitments: [record(String(buyerKeyIndex)), record("18446744073709551615"), record("7")],
      },
    ],
    viewKeys: [],
    seedHex: SEED_FIXTURE,
  });
  assert.ok(forgedIndex.notes.length >= 1);
  for (const note of forgedIndex.notes) assert.equal(note.buyerKeyIndex, String(buyerKeyIndex));
  assert.equal(result.unrecognizedCommitmentCount, 0);
  const forgedResult = await scanNotesForViewKeys({
    requireCommittedRoots: false,
    blocks: [
      {
        height: 43,
        firstLeafIndex: 0,
        leafCount: 1,
        leaves: [derivedNote.commitment],
        newCommitments: [
          {
            leafIndex: 0,
            commitment: derivedNote.commitment,
            txid,
            type: "BUY",
            sourceData: {
              listingTxid,
              lotIndex,
              buyerPk: buyerKey.buyerPk,
              buyerKeyIndex: String(buyerKeyIndex),
              valueAtomic: "100000000001",
            },
          },
        ],
      },
    ],
    viewKeys: [],
    seedHex: SEED_FIXTURE,
  });
  assert.deepEqual(forgedResult.notes, []);
  assert.equal(forgedResult.unrecognizedCommitmentCount, 0);
});

test("a BUY whose buyerPk is the wallet identity key is recognized only by its recomputed commitment", async () => {
  const txid = "bd".repeat(32);
  const listingTxid = "be".repeat(32);
  const lotIndex = 1;
  const valueAtomic = "250000000000";
  const buyerKeyIndex = "9";
  const identity = await deriveWalletIdentitySpendSecret({ seedHex: SEED_FIXTURE });
  const identityOwnerPk = String(await (await getPoseidon())([identity.spendSecret]));
  const identityNote = await deriveMarketNote({
    txid,
    listingTxid,
    lotIndex,
    valueAtomic,
    ownerPk: identityOwnerPk,
    domain: BUY_RHO_DOMAIN,
  });
  const buyBlock = (sourceData, commitment = identityNote.commitment) => ({
    height: 44,
    firstLeafIndex: 0,
    leafCount: 1,
    leaves: [commitment],
    newCommitments: [{ leafIndex: 0, commitment, txid, type: "BUY", sourceData }],
  });
  const identitySource = { listingTxid, lotIndex, buyerPk: identityOwnerPk, buyerKeyIndex, valueAtomic };
  const scan = (sourceData, extra = {}) =>
    scanNotesForViewKeys({ requireCommittedRoots: false, blocks: [buyBlock(sourceData)], viewKeys: [], ...extra });

  const recognized = await scan(identitySource, { ownerPk: identityOwnerPk, seedHex: SEED_FIXTURE });
  assert.equal(recognized.notes.length, 1);
  assert.equal(recognized.notes[0].commitment, identityNote.commitment);
  assert.equal(recognized.notes[0].ownerPk, identityOwnerPk);
  assert.equal(recognized.notes[0].value, valueAtomic);
  assert.equal(recognized.notes[0].kind, "BUY");
  // The identity key owns this note; the record's key index does not derive it and is not reported.
  assert.equal(recognized.notes[0].buyerKeyIndex, undefined);
  assert.equal(recognized.unrecognizedCommitmentCount, 0);
  // The spend key is the identity secret, so the nullifier is the ordinary TRANSFER nullifier of that key.
  assert.equal(
    String(await computeNullifier(recognized.notes[0], identity.spendSecret)),
    String(await deriveTransferNullifier(identity.spendSecret, identityNote.rho)),
  );

  // A node that changes the value cannot make the identity key claim a different commitment.
  const forgedValue = await scan(
    { ...identitySource, valueAtomic: "250000000001" },
    {
      ownerPk: identityOwnerPk,
      seedHex: SEED_FIXTURE,
    },
  );
  assert.deepEqual(forgedValue.notes, []);
  // Another wallet's identity key is never treated as this wallet's.
  const otherOwner = await scan(
    { ...identitySource, buyerPk: OWNER_PK },
    { ownerPk: identityOwnerPk, seedHex: SEED_FIXTURE },
  );
  assert.deepEqual(otherOwner.notes, []);
  // Without the seed-verified identity, the fallback is not used.
  const withoutOwner = await scan(identitySource, { seedHex: SEED_FIXTURE });
  assert.deepEqual(withoutOwner.notes, []);
  const withoutSeed = await scan(identitySource, { ownerPk: identityOwnerPk });
  assert.deepEqual(withoutSeed.notes, []);
});

test("UNSTAKE_RELEASE uses source facts when STAKE is outside the release block", async () => {
  const txid = "bd".repeat(32);
  const stakeAtomic = "100000000000";
  const returnedNote = await deriveMarketNote({
    txid,
    lotIndex: 0,
    valueAtomic: stakeAtomic,
    ownerPk: OWNER_PK,
    domain: UNSTAKE_RHO_DOMAIN,
  });
  const stakePayload = createStakePayloadBrowser({
    stakeAtomic,
    nodePayoutScriptHex: `5120${"a1".repeat(32)}`,
    nodeSignPk: "b2".repeat(32),
    unstakeRefundPk: OWNER_PK,
    unstakeRefundViewPkHex: "c3".repeat(32),
    unstakeRecognitionCiphertextHex: "d4".repeat(176),
    noteRoot: "1",
    changeCiphertextHex: "e5".repeat(176),
    outputs: [],
  });
  const result = await scanNotesForViewKeys({
    requireCommittedRoots: false,
    blocks: [
      {
        height: 1,
        firstLeafIndex: 0,
        leafCount: 0,
        leaves: [],
        payloads: [{ txid, payloadHex: stakePayload.payloadHex }],
        newCommitments: [],
      },
      {
        height: 2017,
        firstLeafIndex: 0,
        leafCount: 1,
        leaves: [returnedNote.commitment],
        payloads: [],
        newCommitments: [
          {
            leafIndex: 0,
            commitment: returnedNote.commitment,
            txid,
            type: "UNSTAKE_RELEASE",
            sourceData: { unstakeRefundPk: OWNER_PK, stakeAtomic },
          },
        ],
      },
    ],
    viewKeys: [],
    ownerPk: OWNER_PK,
  });
  assert.equal(result.notes.length, 1);
  assert.equal(result.notes[0].commitment, returnedNote.commitment);
  assert.equal(result.notes[0].value, stakeAtomic);
  assert.equal(result.notes[0].ownerPk, OWNER_PK);
  assert.equal(result.unrecognizedCommitmentCount, 0);
});

test("malformed recognition fields leave commitments unrecognized", async (t) => {
  const cases = [
    { name: "short ciphertext", type: "TRANSFER", ciphertextHex: "aa" },
    { name: "uppercase ciphertext", type: "TRANSFER", ciphertextHex: "AA".repeat(176) },
    { name: "non-hex ciphertext", type: "TRANSFER", ciphertextHex: `${"aa".repeat(175)}gg` },
    {
      name: "malformed BUY source data",
      type: "BUY",
      sourceData: {
        buyerPk: OWNER_PK,
        buyerKeyIndex: "01",
        lotIndex: 0,
        listingTxid: "cd".repeat(32),
        valueAtomic: "100",
      },
    },
    {
      name: "malformed UNSTAKE_RELEASE source data",
      type: "UNSTAKE_RELEASE",
      sourceData: { unstakeRefundPk: OWNER_PK, stakeAtomic: "1e3" },
    },
    {
      name: "CLAIM commitment mismatch",
      type: "CLAIM",
      txid: "ce".repeat(32),
      claims: [{ txid: "ce".repeat(32), note: { commitment: "999" } }],
    },
    {
      name: "CLAIM txid mismatch",
      type: "CLAIM",
      txid: "ce".repeat(32),
      claims: [{ txid: "cf".repeat(32), note: { commitment: "123" } }],
    },
  ];

  for (const [caseIndex, recognitionCase] of cases.entries()) {
    await t.test(recognitionCase.name, async () => {
      const commitment = String(123 + caseIndex);
      const block = {
        height: 70,
        firstLeafIndex: 0,
        leafCount: 1,
        leaves: [commitment],
        newCommitments: [
          {
            leafIndex: 0,
            commitment,
            txid: recognitionCase.txid ?? "d0".repeat(32),
            type: recognitionCase.type,
            ...(recognitionCase.ciphertextHex ? { ciphertextHex: recognitionCase.ciphertextHex } : {}),
            ...(recognitionCase.sourceData ? { sourceData: recognitionCase.sourceData } : {}),
          },
        ],
        ...(recognitionCase.claims ? { claims: recognitionCase.claims } : {}),
      };
      const result = await scanNotesForViewKeys({
        requireCommittedRoots: false,
        blocks: [block],
        viewKeys: [],
        ownerPk: OWNER_PK,
      });
      assert.deepEqual(result.notes, []);
      assert.equal(result.unrecognizedCommitmentCount, 1);
    });
  }
});

test("STAKE output 1 recognition placeholder is not a wallet note or unrecognized commitment", async () => {
  const commitment = "987654321";
  const result = await scanNotesForViewKeys({
    requireCommittedRoots: false,
    blocks: [
      {
        height: 71,
        firstLeafIndex: 0,
        leafCount: 1,
        leaves: [commitment],
        newCommitments: [
          {
            leafIndex: 0,
            commitment,
            txid: "d1".repeat(32),
            type: "STAKE",
            ciphertextHex: "ab".repeat(176),
          },
        ],
      },
    ],
    viewKeys: [],
    ownerPk: OWNER_PK,
  });

  assert.deepEqual(result.notes, []);
  assert.equal(
    result.notes.some((note) => note.commitment === commitment),
    false,
  );
  const visibleValueAtomic = result.notes
    .filter((note) => note.commitment === commitment)
    .reduce((total, note) => total + BigInt(note.value), 0n);
  assert.equal(visibleValueAtomic, 0n);
  assert.equal(result.unrecognizedCommitmentCount, 0);
});

async function createStakeRecognitionFixture() {
  const refundKeyIndex = 4;
  const refundViewSecretHex = deriveOperationalViewSecretFromSeed({
    seedHex: SEED_FIXTURE,
    keyIndex: refundKeyIndex,
    purpose: VIEW_KEY_PURPOSES.stakeRefundRecognition,
  });
  const recognitionNote = {
    assetId: 0,
    value: "0",
    credits: "0",
    rho: "0",
    s: "0",
    memoHash: new Uint8Array(32),
  };
  const unstakeRecognitionCiphertextHex = bytesToHex(
    encryptNote(deriveViewPublicKey(hexToBytes(refundViewSecretHex)), recognitionNote, {
      ephemeralSecret: new Uint8Array(32).fill(31),
      nonce: new Uint8Array(12).fill(17),
    }),
  );
  const decryptedRecognitionNote = decryptNote(
    hexToBytes(refundViewSecretHex),
    hexToBytes(unstakeRecognitionCiphertextHex),
  );

  const stakeOutputNote = {
    ...recognitionNote,
    rho: "91",
    s: "92",
  };
  const poseidon = await getPoseidon();
  const leafCommitment = await computeNoteCommitment(poseidon, stakeOutputNote, OWNER_PK);
  const recognitionCommitment = await computeNoteCommitment(poseidon, recognitionNote, OWNER_PK);

  return {
    refundKeyIndex,
    refundViewSecretHex,
    unstakeRecognitionCiphertextHex,
    decryptedRecognitionNote,
    leafCommitment,
    recognitionCommitment,
  };
}

test("STAKE output 1 decrypts with its refund view key but its note commitment differs from the leaf", async () => {
  const {
    refundKeyIndex,
    refundViewSecretHex,
    unstakeRecognitionCiphertextHex,
    decryptedRecognitionNote,
    leafCommitment,
    recognitionCommitment,
  } = await createStakeRecognitionFixture();
  assert.equal(decryptedRecognitionNote.value, "0");
  assert.equal(decryptedRecognitionNote.credits, "0");
  assert.equal(decryptedRecognitionNote.rho, "0");
  assert.equal(decryptedRecognitionNote.s, "0");
  assert.notEqual(recognitionCommitment, leafCommitment);

  const result = await scanNotesForViewKeys({
    requireCommittedRoots: false,
    blocks: [
      {
        height: 72,
        firstLeafIndex: 0,
        leafCount: 1,
        leaves: [leafCommitment],
        newCommitments: [
          {
            leafIndex: 0,
            commitment: leafCommitment,
            txid: "d2".repeat(32),
            type: "STAKE",
            ciphertextHex: unstakeRecognitionCiphertextHex,
          },
        ],
      },
    ],
    viewKeys: [{ index: refundKeyIndex, secretHex: refundViewSecretHex }],
    ownerPk: OWNER_PK,
  });

  assert.equal(result.notes.length, 0);
  assert.equal(result.unrecognizedCommitmentCount, 0);
});

test("200,000 ZSAT MINT followed by a 100,000 ZSAT STAKE scans 100,000 ZSAT change", async () => {
  const { spendSecret } = await deriveWalletIdentitySpendSecret({
    seedHex: SEED_FIXTURE,
  });
  const ownerPk = String(await (await getPoseidon())([BigInt(spendSecret)]));
  const mintedAmountAtomic = 200_000n * ATOMIC_PER_ZSAT;
  const stakeAmountAtomic = 100_000n * ATOMIC_PER_ZSAT;
  const mint = await encryptedFixture({
    keyIndex: 18,
    ownerPk,
    value: mintedAmountAtomic,
    ephemeralByte: 18,
  });
  const changeViewKeyIndex = MAX_REFUND_KEY_SCAN_RANGE + 1;
  const change = await encryptedFixture({
    keyIndex: changeViewKeyIndex,
    ownerPk,
    value: mintedAmountAtomic - stakeAmountAtomic,
    ephemeralByte: 19,
    purpose: "STAKE change note",
  });
  const stakeTxid = "be".repeat(32);
  const payload = createStakePayloadBrowser({
    stakeAtomic: stakeAmountAtomic.toString(),
    nodePayoutScriptHex: `5120${"a1".repeat(32)}`,
    nodeSignPk: "b2".repeat(32),
    unstakeRefundPk: ownerPk,
    unstakeRefundViewPkHex: "c3".repeat(32),
    unstakeRecognitionCiphertextHex: "d4".repeat(176),
    noteRoot: "1",
    changeCiphertextHex: change.ciphertextHex,
    outputs: [],
  });
  const result = await scanNotesForViewKeys({
    requireCommittedRoots: false,
    blocks: [
      {
        height: 44,
        notes: [{ ...mint, ownerPk, txid: "bf".repeat(32), type: "MINT" }],
      },
      {
        height: 45,
        firstLeafIndex: 1,
        leafCount: 1,
        leaves: [change.commitment],
        nullifiers: [await computeNullifier(mint.note, spendSecret)],
        payloads: [{ txid: stakeTxid, payloadHex: payload.payloadHex }],
        newCommitments: [
          {
            leafIndex: 1,
            commitment: change.commitment,
            txid: stakeTxid,
            type: "STAKE",
          },
        ],
      },
    ],
    viewKeys: [{ index: 18, secretHex: mint.viewSecretHex, ownerPk, spendSecret }],
    ownerPk,
    changeOwnerPk: ownerPk,
    seedHex: SEED_FIXTURE,
    changeViewKeyIndexes: [changeViewKeyIndex],
    spendKeys: [{ ownerPk, spendSecret }],
  });
  assert.equal(result.notes.length, 2);
  assert.equal(result.notes[0].commitment, mint.commitment);
  assert.equal(result.notes[0].spent, true);
  assert.equal(result.notes[1].commitment, change.commitment);
  assert.equal(result.notes[1].spent, false);
  const availableZsat = result.notes
    .filter((entry) => entry.spent === false)
    .reduce((total, entry) => total + BigInt(entry.value), 0n);
  assert.equal(availableZsat, 100_000n * ATOMIC_PER_ZSAT);
  assert.equal(availableZsat / ATOMIC_PER_ZSAT, 100_000n);
  assert.equal(result.unrecognizedCommitmentCount, 0);
});

test("refund metadata recovers LIST refunds across pages without a refund TRANSFER payload", async () => {
  const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
  const goldenVectors = JSON.parse(
    await readFile(new URL("../fixtures/encoding-v1/golden-vectors.json", import.meta.url), "utf8"),
  );
  const transferProofHex = goldenVectors.find((vector) => vector.type === "TRANSFER").input.proof;
  const transferEnvelopeHex = goldenVectors.find((vector) => vector.type === "TRANSFER").input.envelopeHex;
  const listingTxid = "ab".repeat(32);
  const changeSpendingTxid = "cd".repeat(32);
  const refundSpendingTxid = "de".repeat(32);
  const change = await encryptedFixture({
    keyIndex: 1,
    ownerPk: OWNER_PK,
    value: 90,
    ephemeralByte: 3,
  });
  const refundTerms = await createRefundRecognition({
    seedHex: SEED_FIXTURE,
    viewKeyIndex: 2,
  });
  const refundViewSecret = hexToBytes(refundTerms.viewSecretHex);
  const refundNote = await deriveMarketNote({
    txid: refundSpendingTxid,
    lotIndex: 0,
    valueAtomic: "700000000",
    ownerPk: refundTerms.sellerRefundPk,
    domain: config.market.refund_rho_domain,
    listingTxid,
  });
  const foreign = await encryptedFixture({
    keyIndex: 3,
    ownerPk: OWNER_PK,
    value: 55,
    ephemeralByte: 5,
  });
  const listing = createListingPayloadBrowser({
    shareTableAtomic: ["700000000"],
    sharePricesSats: [100000],
    currentPrice: 100000,
    outputs: [{ sats: 330, scriptHex: `0014${"11".repeat(20)}` }],
    sellerRefundPk: refundTerms.sellerRefundPk,
    sellerRefundViewPkHex: refundTerms.sellerRefundViewPkHex,
    sellerRecognitionCiphertextHex: refundTerms.ciphertextHex,
    changeCiphertextHex: change.ciphertextHex,
    listingProof: {
      proof: hexToBytes(transferProofHex),
      nullifiers: [],
      outputCommitments: [change.commitment],
    },
    rulesVersion: 1,
  });
  const changeTransferPayloadHex = bytesToHex(
    encodeCanonicalBinaryPayloadBrowser("TRANSFER", {
      type: "TRANSFER",
      version: 1,
      root: "1",
      creditsSpent: 0,
      hbody: "1",
      envelopeHex: transferEnvelopeHex,
      ciphertextsHex: ["00".repeat(176), change.ciphertextHex],
      proof: hexToBytes(transferProofHex),
      nullifiers: ["1", "2"],
      outputCommitments: ["1", change.commitment],
    }),
  );
  const listingBlock = [
    {
      height: 100,
      firstLeafIndex: 0,
      leafCount: 2,
      leaves: ["1", change.commitment],
      newCommitments: [
        {
          leafIndex: 1,
          commitment: change.commitment,
          txid: listingTxid,
          type: "LIST",
        },
      ],
      payloads: [
        { txid: listingTxid, txIndex: 0, payloadHex: listing.payloadHex },
        { txid: "01".repeat(32), txIndex: 1, payloadHex: "00" },
        {
          txid: changeSpendingTxid,
          txIndex: 2,
          payloadHex: changeTransferPayloadHex,
        },
      ],
    },
  ];
  const firstPage = await scanNotesForViewKeys({
    requireCommittedRoots: false,
    blocks: listingBlock,
    ownerPk: OWNER_PK,
    refundPublicKeys: [refundTerms.sellerRefundPk],
    refundRhoDomain: config.market.refund_rho_domain,
    viewKeys: [
      { index: 1, secretHex: change.viewSecretHex },
      { index: 2, secretHex: refundTerms.viewSecretHex },
    ],
  });
  assert.deepEqual(
    firstPage.notes.map(({ commitment }) => commitment),
    [change.commitment],
  );
  assert.equal(firstPage.listings.length, 1);
  assert.equal(firstPage.unrecognizedCommitmentCount, 0);
  const secondPage = await scanNotesForViewKeys({
    requireCommittedRoots: false,
    blocks: [
      {
        height: 250,
        firstLeafIndex: 2,
        leafCount: 1,
        leaves: [refundNote.commitment],
        newCommitments: [
          {
            leafIndex: 2,
            commitment: refundNote.commitment,
            txid: refundSpendingTxid,
            type: "REFUND",
            sourceData: {
              listingTxid,
              lotIndex: 0,
              sellerRefundPk: String(refundTerms.sellerRefundPk),
              sellerRefundViewPkHex: refundTerms.sellerRefundViewPkHex,
              sellerRecognitionCiphertextHex: refundTerms.ciphertextHex,
              shareTableAtomic: ["700000000"],
            },
          },
        ],
        refunds: [
          {
            listingTxid,
            lotIndex: 0,
            spendingTxid: refundSpendingTxid,
            commitment: refundNote.commitment,
          },
        ],
        nullifiers: [
          await computeNullifier(
            refundNote,
            (
              await deriveRefundSpendSecretFromSeed({
                seedHex: SEED_FIXTURE,
                keyIndex: 2,
              })
            ).refundSpendSecret,
          ),
        ],
      },
    ],
    ownerPk: OWNER_PK,
    knownListings: firstPage.listings.map((listing) => ({
      ...listing,
      viewKeyIndex: 3,
    })),
    refundRhoDomain: config.market.refund_rho_domain,
    viewKeys: [
      { index: 1, secretHex: change.viewSecretHex },
      { index: 2, secretHex: refundTerms.viewSecretHex },
      { index: 3, secretHex: refundTerms.viewSecretHex },
    ],
  });
  assert.equal(secondPage.unrecognizedCommitmentCount, 0);
  const browserNotes = [...firstPage.notes, ...secondPage.notes];
  assert.equal(secondPage.listings[0].viewKeyIndex, 3);
  assert.deepEqual(
    browserNotes.map(({ commitment, value, viewKeyIndex, change: isChange, refund: isRefund, height, txid }) => ({
      commitment,
      value,
      viewKeyIndex,
      change: isChange,
      refund: isRefund,
      height,
      txid,
    })),
    [
      {
        commitment: change.commitment,
        value: "90",
        viewKeyIndex: 1,
        change: false,
        refund: false,
        height: 100,
        txid: listingTxid,
      },
      {
        commitment: refundNote.commitment,
        value: "700000000",
        viewKeyIndex: 3,
        change: false,
        refund: true,
        height: 250,
        txid: refundSpendingTxid,
      },
    ],
  );
  const nodeChange = await scanEncryptedNoteFromSeed({
    seedHex: SEED_FIXTURE,
    firstViewKeyIndex: 1,
    lastViewKeyIndex: 1,
    ciphertextHex: change.ciphertextHex,
    ownerPk: OWNER_PK,
    commitment: change.commitment,
  });
  const nodeRefund = await scanRefundNoteFromSeed({
    seedHex: SEED_FIXTURE,
    firstViewKeyIndex: 2,
    lastViewKeyIndex: 2,
    listing: {
      ...listing,
      id: listingTxid,
      lots: [{ valueAtomic: "700000000" }],
    },
    lotIndex: 0,
    spendingTxid: refundSpendingTxid,
    commitment: refundNote.commitment,
    config,
  });
  assert.equal(nodeRefund.ok, true);
  assert.deepEqual(
    browserNotes.map(({ commitment }) => commitment),
    [nodeChange.note.commitment, nodeRefund.note.commitment],
  );
  assert.deepEqual(
    browserNotes.map(({ viewKeyIndex, value, credits }) => [viewKeyIndex, value, credits]),
    [
      [nodeChange.viewKeyIndex, nodeChange.note.value, nodeChange.note.credits],
      [3, nodeRefund.note.valueAtomic, nodeRefund.note.credits],
    ],
  );
  const seedOnly = await scanNotesForViewKeys({
    requireCommittedRoots: false,
    blocks: [
      ...listingBlock,
      {
        height: 250,
        refunds: [
          {
            listingTxid,
            lotIndex: 0,
            spendingTxid: refundSpendingTxid,
            commitment: refundNote.commitment,
          },
        ],
        nullifiers: [
          await computeNullifier(
            refundNote,
            (
              await deriveRefundSpendSecretFromSeed({
                seedHex: SEED_FIXTURE,
                keyIndex: 2,
              })
            ).refundSpendSecret,
          ),
        ],
      },
    ],
    seedHex: SEED_FIXTURE,
    viewKeys: [],
    refundRhoDomain: config.market.refund_rho_domain,
  });
  assert.deepEqual(
    seedOnly.notes.map(({ commitment }) => commitment),
    [refundNote.commitment],
  );
  assert.equal(seedOnly.notes[0].spent, true);
  assert.deepEqual(seedOnly.warnings, [{ txid: "01".repeat(32), reason: "PAYLOAD_DECODE_FAILED" }]);

  const fabricatedRefund = await scanNotesForViewKeys({
    requireCommittedRoots: false,
    blocks: [
      ...listingBlock,
      {
        height: 250,
        firstLeafIndex: 4,
        leafCount: 1,
        leaves: ["123"],
        newCommitments: [
          {
            leafIndex: 4,
            commitment: "123",
            txid: refundSpendingTxid,
            type: "REFUND",
          },
        ],
        refunds: [
          {
            listingTxid,
            lotIndex: 0,
            spendingTxid: refundSpendingTxid,
            commitment: refundNote.commitment,
          },
        ],
      },
    ],
    knownListings: firstPage.listings,
    refundRhoDomain: config.market.refund_rho_domain,
    viewKeys: [{ index: 2, secretHex: refundTerms.viewSecretHex }],
  });
  assert.deepEqual(fabricatedRefund.notes, []);
});

test("seed refund identities are found with a gap limit, not a fixed window", async () => {
  const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
  const listingAt = async (keyIndex) => {
    const terms = await createRefundRecognition({
      seedHex: SEED_FIXTURE,
      viewKeyIndex: keyIndex,
    });
    const listing = createListingPayloadBrowser({
      shareTableAtomic: ["700000000"],
      sharePricesSats: [100000],
      currentPrice: 100000,
      outputs: [{ sats: 330, scriptHex: `0014${"11".repeat(20)}` }],
      sellerRefundPk: terms.sellerRefundPk,
      sellerRefundViewPkHex: terms.sellerRefundViewPkHex,
      sellerRecognitionCiphertextHex: terms.ciphertextHex,
      rulesVersion: 1,
    });
    return {
      txid: keyIndex.toString(16).padStart(64, "0"),
      txIndex: keyIndex,
      payloadHex: listing.payloadHex,
    };
  };
  // Identity 10 is inside the first window and extends it to 30, which reaches 25; 50 is more than 20 past 25.
  const blocks = [
    { height: 100, payloads: [await listingAt(10)] },
    { height: 101, payloads: [await listingAt(25)] },
    { height: 102, payloads: [await listingAt(50)] },
  ];
  const result = await scanNotesForViewKeys({
    requireCommittedRoots: false,
    blocks,
    viewKeys: [],
    seedHex: SEED_FIXTURE,
    refundRhoDomain: config.market.refund_rho_domain,
  });
  assert.deepEqual(
    result.listings.map((listing) => listing.viewKeyIndex),
    [10, 25],
  );
});

test("malformed node fields are skipped; the refund domain is the consensus constant", async () => {
  const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
  const skipped = await scanNotesForViewKeys({
    requireCommittedRoots: false,
    blocks: [
      {
        height: 1,
        refunds: [null, 5, { listingTxid: 7 }],
        notes: "not an array",
        mints: [null],
        claims: [null],
      },
      { height: 2, refunds: {}, notes: [null], mints: {}, claims: "invalid" },
    ],
    viewKeys: [],
    seedHex: SEED_FIXTURE,
    refundRhoDomain: config.market.refund_rho_domain,
  });
  assert.deepEqual(skipped, {
    notes: [],
    listings: [],
    pendingEntitlements: [],
    warnings: [],
    nextMintKeyIndex: 0,
    spentNullifiers: [],
    identificationSource: "single-node",
    rootSource: "single-node",
    lastRefundKeyIndex: 20,
  });
  assert.deepEqual(
    await scanNotesForViewKeys({
      requireCommittedRoots: false,
      blocks: [],
      viewKeys: [],
      seedHex: SEED_FIXTURE,
    }),
    {
      notes: [],
      listings: [],
      pendingEntitlements: [],
      warnings: [],
      nextMintKeyIndex: 0,
      spentNullifiers: [],
      lastRefundKeyIndex: 20,
    },
  );
  assert.equal(REFUND_RHO_DOMAIN.toString(), config.market.refund_rho_domain);
  await assert.rejects(
    scanNotesForViewKeys({
      requireCommittedRoots: false,
      blocks: [],
      viewKeys: [],
      seedHex: SEED_FIXTURE,
      refundRhoDomain: "6508617716810206804",
    }),
    /refundRhoDomain differs from the consensus REFUND_RHO_DOMAIN/,
  );
});

test("seed recovery returns unclaimed MINT entitlements and filters claims", async () => {
  const firstMintKey = await deriveMintOneTimeKeyFromSeed({
    seedHex: SEED_FIXTURE,
    keyIndex: 0,
  });
  const secondMintKey = await deriveMintOneTimeKeyFromSeed({
    seedHex: SEED_FIXTURE,
    keyIndex: 1,
  });
  const result = await scanNotesForViewKeys({
    requireCommittedRoots: false,
    blocks: [
      {
        height: 20,
        mints: [
          {
            txid: "11".repeat(32),
            buyerPk: firstMintKey.buyerPk,
            shares: "2",
            allocatedAtomic: "200000000",
            entitlementIds: ["record-claimed"],
          },
          {
            txid: "22".repeat(32),
            buyerPk: secondMintKey.buyerPk,
            shares: "3",
            allocatedAtomic: "300000000",
            entitlementIds: ["record-pending"],
          },
        ],
        claims: [{ txid: "33".repeat(32), entitlementIds: ["record-claimed"] }],
      },
    ],
    viewKeys: [],
    seedHex: SEED_FIXTURE,
  });
  assert.deepEqual(result.pendingEntitlements, [
    {
      txid: "22".repeat(32),
      buyerPk: secondMintKey.buyerPk,
      shares: "3",
      allocatedAtomic: "300000000",
      entitlementIds: ["record-pending"],
      mintKeyIndex: 1,
    },
  ]);
});

test("caller merges MINT, CLAIM note, and spend across three scan windows", async () => {
  const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
  const mintKey = await deriveMintOneTimeKeyFromSeed({
    seedHex: SEED_FIXTURE,
    keyIndex: 0,
  });
  const buyerKey = await deriveBuyerOneTimeKeyFromSeed({
    seedHex: SEED_FIXTURE,
    keyIndex: 7,
  });
  const mintTxid = "a1".repeat(32);
  const claimTxid = "a2".repeat(32);
  const claimRow = {
    valueAtomic: "700",
    credits: 3,
    oneTimeOwnerPk: buyerKey.buyerPk,
  };
  const derivedNote = await deriveClaimNote({
    txid: claimTxid,
    sequence: 0,
    row: claimRow,
    config,
  });
  const note = {
    assetId: config.protocol.asset_id,
    buyerKeyIndex: "7",
    commitment: derivedNote.commitment,
    credits: "3",
    ownerPk: buyerKey.buyerPk,
    rho: derivedNote.rho,
    valueAtomic: "700",
  };
  const identity = await deriveWalletIdentitySpendSecret({
    seedHex: SEED_FIXTURE,
  });
  const identityOwnerPk = String(await (await getPoseidon())([identity.spendSecret]));
  const common = {
    seedHex: SEED_FIXTURE,
    ownerPk: identityOwnerPk,
    viewKeys: [],
  };
  const firstWindow = await scanNotesForViewKeys({
    requireCommittedRoots: false,
    ...common,
    blocks: [
      {
        height: 30,
        mints: [
          {
            txid: mintTxid,
            buyerPk: mintKey.buyerPk,
            shares: "1",
            allocatedAtomic: "100",
            entitlementIds: ["buyer-pending"],
          },
        ],
      },
    ],
    nextMintKeyIndex: 0,
  });
  assert.equal(firstWindow.nextMintKeyIndex, 1);
  assert.equal(firstWindow.pendingEntitlements.length, 1);

  const secondWindow = await scanNotesForViewKeys({
    requireCommittedRoots: false,
    ...common,
    blocks: [
      {
        height: 31,
        claims: [{ txid: claimTxid, entitlementIds: ["buyer-pending"], note }],
      },
    ],
    nextMintKeyIndex: firstWindow.nextMintKeyIndex,
    claimedEntitlementIds: firstWindow.claimedEntitlementIds ?? [],
  });
  assert.equal(secondWindow.nextMintKeyIndex, 1);
  assert.equal(secondWindow.notes.length, 1);
  assert.equal(secondWindow.notes[0].spent, false);
  assert.equal(secondWindow.notes[0].value, "700");
  assert.deepEqual(secondWindow.pendingEntitlements, []);
  // The first window's pending entry is cleared by the second window's claim when the caller merges them.
  assert.deepEqual(applyClaimedEntitlements(firstWindow.pendingEntitlements, secondWindow.claimedEntitlementIds), []);
  assert.ok(secondWindow.notes[0].nullifier);

  const thirdWindow = await scanNotesForViewKeys({
    requireCommittedRoots: false,
    ...common,
    blocks: [{ height: 32, nullifiers: [secondWindow.notes[0].nullifier] }],
    nextMintKeyIndex: secondWindow.nextMintKeyIndex,
    claimedEntitlementIds: secondWindow.claimedEntitlementIds,
  });
  assert.deepEqual(thirdWindow.spentNullifiers, [secondWindow.notes[0].nullifier]);
  const mergedNotes = applySpentNullifiers(secondWindow.notes, thirdWindow.spentNullifiers);
  assert.equal(mergedNotes[0].spent, true);
  const balanceAtomic = mergedNotes
    .filter((entry) => entry.spent === false)
    .reduce((sum, entry) => sum + BigInt(entry.value), 0n);
  assert.equal(balanceAtomic, 0n);
});

test("seed recovery derives the identity spend secret and marks its spent notes", async () => {
  const { spendSecret } = await deriveWalletIdentitySpendSecret({
    seedHex: SEED_FIXTURE,
  });
  const ownerPk = String(await (await getPoseidon())([spendSecret]));
  const spentNote = await encryptedFixture({
    keyIndex: 1,
    ownerPk,
    value: 75,
    ephemeralByte: 6,
  });
  const unspentNote = await encryptedFixture({
    keyIndex: 2,
    ownerPk,
    value: 25,
    ephemeralByte: 7,
  });
  const firstMintKey = await deriveMintOneTimeKeyFromSeed({
    seedHex: SEED_FIXTURE,
    keyIndex: 0,
  });
  const secondMintKey = await deriveMintOneTimeKeyFromSeed({
    seedHex: SEED_FIXTURE,
    keyIndex: 1,
  });
  const scanParams = {
    requireCommittedRoots: false,
    blocks: [
      {
        height: 21,
        nullifiers: [await computeNullifier(spentNote.note, spendSecret)],
        notes: [
          {
            ...spentNote,
            ownerPk,
            kind: "TRANSFER_CHANGE",
            txid: "44".repeat(32),
          },
          {
            ...unspentNote,
            ownerPk,
            kind: "TRANSFER_CHANGE",
            txid: "45".repeat(32),
          },
        ],
        mints: [
          {
            txid: "46".repeat(32),
            buyerPk: firstMintKey.buyerPk,
            shares: "1",
            entitlementIds: ["claimed"],
          },
          {
            txid: "47".repeat(32),
            buyerPk: secondMintKey.buyerPk,
            shares: "2",
            entitlementIds: ["pending"],
          },
        ],
        claims: [{ txid: "48".repeat(32), entitlementIds: ["claimed"] }],
      },
    ],
    viewKeys: [
      { index: 1, secretHex: spentNote.viewSecretHex },
      { index: 2, secretHex: unspentNote.viewSecretHex },
    ],
    ownerPk,
    seedHex: SEED_FIXTURE,
  };
  const result = await scanNotesForViewKeys(scanParams);
  assert.equal(result.notes.length, 2);
  assert.equal(result.notes[0].ownerPk, ownerPk);
  assert.equal(result.notes[0].value, "75");
  assert.equal(result.notes[0].spent, true);
  assert.equal(result.notes[1].value, "25");
  assert.equal(result.notes[1].spent, false);
  const balanceAtomic = result.notes
    .filter((note) => note.spent === false)
    .reduce((total, note) => total + BigInt(note.value), 0n);
  const privacyVoucherCount = result.notes
    .filter((note) => note.spent === false)
    .reduce((total, note) => total + BigInt(note.credits), 0n);
  assert.equal(balanceAtomic, 25n);
  assert.equal(privacyVoucherCount, 4n);
  assert.deepEqual(result.pendingEntitlements, [
    {
      txid: "47".repeat(32),
      buyerPk: secondMintKey.buyerPk,
      shares: "2",
      entitlementIds: ["pending"],
      mintKeyIndex: 1,
    },
  ]);
  const repeatedResult = await scanNotesForViewKeys(scanParams);
  assert.equal(JSON.stringify(result), JSON.stringify(repeatedResult));
});

test("invalid spend secrets are rejected and notes remain unknown", async () => {
  const noteFixture = await encryptedFixture({
    keyIndex: 8,
    ownerPk: OWNER_PK,
    value: 19,
    ephemeralByte: 8,
  });
  const result = await scanNotesForViewKeys({
    requireCommittedRoots: false,
    blocks: [
      {
        height: 22,
        notes: [{ ...noteFixture, ownerPk: OWNER_PK, txid: "88".repeat(32) }],
      },
    ],
    viewKeys: [{ index: 8, secretHex: noteFixture.viewSecretHex }],
    ownerPk: OWNER_PK,
    spendKeys: [{ ownerPk: OWNER_PK, spendSecret: "not-a-field-element" }],
  });
  assert.equal(result.notes.length, 1);
  assert.equal(result.notes[0].spent, "unknown");
  assert.deepEqual(result.warnings, [
    { reason: "SPEND_KEY_INVALID" },
    { commitment: noteFixture.commitment, reason: "SPEND_SECRET_UNAVAILABLE" },
  ]);
});

test("invalid supplied keys cannot replace a verified seed identity spend key", async () => {
  const { spendSecret } = await deriveWalletIdentitySpendSecret({
    seedHex: SEED_FIXTURE,
  });
  const ownerPk = String(await (await getPoseidon())([spendSecret]));
  const noteFixture = await encryptedFixture({
    keyIndex: 11,
    ownerPk,
    value: 31,
    ephemeralByte: 11,
  });
  const result = await scanNotesForViewKeys({
    requireCommittedRoots: false,
    blocks: [
      {
        height: 25,
        nullifiers: [await computeNullifier(noteFixture.note, spendSecret)],
        notes: [{ ...noteFixture, ownerPk, txid: "93".repeat(32) }],
      },
    ],
    viewKeys: [
      {
        index: 11,
        secretHex: noteFixture.viewSecretHex,
        ownerPk,
        spendSecret: "1",
      },
    ],
    spendKeys: [{ ownerPk, spendSecret: "2" }],
    ownerPk,
    seedHex: SEED_FIXTURE,
  });
  assert.equal(result.notes[0].spent, true);
  assert.deepEqual(result.warnings, [{ reason: "SPEND_KEY_OWNER_MISMATCH" }, { reason: "SPEND_KEY_OWNER_MISMATCH" }]);
});

test("LIST and STAKE nullifiers mark their owned notes spent", async () => {
  const spendSecret = "987654";
  const ownerPk = String(await (await getPoseidon())([spendSecret]));
  const listNote = await encryptedFixture({
    keyIndex: 9,
    ownerPk,
    value: 20,
    ephemeralByte: 9,
  });
  const stakeNote = await encryptedFixture({
    keyIndex: 10,
    ownerPk,
    value: 30,
    ephemeralByte: 10,
  });
  const result = await scanNotesForViewKeys({
    requireCommittedRoots: false,
    blocks: [
      {
        height: 24,
        nullifiers: [
          await computeNullifier(listNote.note, spendSecret),
          await computeNullifier(stakeNote.note, spendSecret),
        ],
        notes: [
          { ...listNote, ownerPk, txid: "91".repeat(32) },
          { ...stakeNote, ownerPk, txid: "92".repeat(32) },
        ],
      },
    ],
    viewKeys: [
      { index: 9, secretHex: listNote.viewSecretHex },
      { index: 10, secretHex: stakeNote.viewSecretHex },
    ],
    ownerPk,
    spendKeys: [{ ownerPk, spendSecret }],
  });
  assert.deepEqual(
    result.notes.map((note) => note.spent),
    [true, true],
  );
});

test("seed identity must match the explicitly supplied owner", async () => {
  await assert.rejects(
    scanNotesForViewKeys({
      requireCommittedRoots: false,
      blocks: [],
      viewKeys: [],
      seedHex: SEED_FIXTURE,
      ownerPk: "1",
    }),
    /ownerPk does not match seed identity/,
  );
});

test("MINT claim filtering is owner-specific and can continue at a later key index", async () => {
  const ownerIdentity = await deriveWalletIdentitySpendSecret({
    seedHex: SEED_FIXTURE,
  });
  const ownerPk = String(await (await getPoseidon())([ownerIdentity.spendSecret]));
  const laterMintKey = await deriveMintOneTimeKeyFromSeed({
    seedHex: SEED_FIXTURE,
    keyIndex: 25,
  });
  const result = await scanNotesForViewKeys({
    requireCommittedRoots: false,
    blocks: [
      {
        height: 23,
        mints: [
          {
            txid: "89".repeat(32),
            buyerPk: laterMintKey.buyerPk,
            rewardOwnerPk: ownerPk,
            rewardRole: "node",
            rewardValueAtomic: "12345",
            rewardCredits: "2",
            shares: "2",
            allocatedAtomic: "200000000000",
            stage: 1,
            totalPriceSats: "20000",
            entitlementIds: ["buyer-entitlement", "referral-entitlement"],
          },
        ],
        claims: [{ txid: "90".repeat(32), entitlementIds: ["buyer-entitlement"] }],
      },
    ],
    viewKeys: [],
    seedHex: SEED_FIXTURE,
    ownerPk,
    nextMintKeyIndex: 25,
    claimedEntitlementIds: [],
  });
  assert.deepEqual(result.pendingEntitlements, [
    {
      txid: "89".repeat(32),
      rewardRole: "node",
      ownerPk,
      valueAtomic: "12345",
      credits: "2",
      entitlementIds: ["referral-entitlement"],
    },
  ]);
});

// LIST, TRANSFER and STAKE change all carry the first input's owner, so change marking follows wallet-controlled owners
// for every type; a note found under a view key outside changeViewKeyIndexes, or under no wallet owner, is not change.
test("change marking follows wallet-controlled owners for LIST, TRANSFER and STAKE alike", async () => {
  const { scanEntry } = await import("../src/note-scan-entry.mjs");
  const oneTimeOwnerPk = "777";
  const scanAs = ({ type, viewKeyIndex, controlledOwnerPks }) =>
    scanEntry({
      entry: { type, txid: "ab".repeat(32), commitment: "999", ciphertextHex: "00".repeat(176) },
      viewKeys: [{ index: viewKeyIndex, secretHex: "11".repeat(32) }],
      ownerPk: "101",
      changeOwnerPk: "101",
      changeViewKeyIndexes: [3],
      controlledOwnerPks,
      poseidon: null,
      decryptFields: () => ({ value: "5", credits: "0", rho: "1", s: "2" }),
      matchOwner: ({ note, ownerPk }) => (ownerPk === oneTimeOwnerPk ? { ...note, ownerPk, commitment: "999" } : null),
    });
  for (const type of ["LIST", "TRANSFER", "STAKE"]) {
    const ownChange = await scanAs({ type, viewKeyIndex: 3, controlledOwnerPks: new Set([oneTimeOwnerPk]) });
    assert.equal(ownChange.change, true, `${type} change under a controlled one-time owner`);
    const notChangeKey = await scanAs({ type, viewKeyIndex: 4, controlledOwnerPks: new Set([oneTimeOwnerPk]) });
    assert.equal(notChangeKey.change, false, `${type} note under a non-change view key`);
    const othersChange = await scanAs({ type, viewKeyIndex: 3, controlledOwnerPks: new Set() });
    assert.equal(othersChange, null, `${type} change of an owner the wallet does not control`);
  }
});

test("committed scan roots are required by default and explicit page cursors are checked", async () => {
  await assert.rejects(
    scanNotesForViewKeys({ blocks: [], viewKeys: [], ownerPk: OWNER_PK, requireCommittedRoots: null }),
    /requireCommittedRoots must be boolean/,
  );
  await assert.rejects(
    scanNotesForViewKeys({ blocks: [{ height: 10 }, { height: 11 }], viewKeys: [], ownerPk: OWNER_PK }),
    { code: "NOTE_SCAN_PAGE_DISCONTINUITY" },
  );
  const block = { height: 11, firstLeafIndex: 4, leafCount: 0, leaves: [], previousNoteRoot: "7" };
  for (const expectedStart of [
    { height: 9, leafCount: 4, noteRoot: "7" },
    { height: 10, leafCount: 3, noteRoot: "7" },
    { height: 10, leafCount: 4, noteRoot: "8" },
  ]) {
    await assert.rejects(
      scanNotesForViewKeys({
        blocks: [block],
        viewKeys: [],
        ownerPk: OWNER_PK,
        requireCommittedRoots: false,
        expectedStart,
      }),
      { code: "NOTE_SCAN_PAGE_DISCONTINUITY" },
    );
  }
  await assert.rejects(
    scanNotesForViewKeys({
      blocks: [
        {
          ...block,
          noteRoot: "5",
          hash: "ab".repeat(32),
          stateRoot: "cd".repeat(32),
          stateRootGroupRoots: {},
          frontier: Array(32).fill(null),
        },
      ],
      viewKeys: [],
      ownerPk: OWNER_PK,
    }),
    { code: "NOTE_SCAN_PAGE_DISCONTINUITY" },
  );
});

// A node may not skip blocks by raising its first block, even when the skipped blocks added no leaves: a wallet holding
// a cursor expects exactly the next height, so leafCount and noteRoot matching is not enough.
test("a page that starts above the wallet's cursor is refused even with matching leaf count and root", async () => {
  const raisedBlock = { height: 105, firstLeafIndex: 4, leafCount: 0, leaves: [], previousNoteRoot: "7" };
  await assert.rejects(
    scanNotesForViewKeys({
      blocks: [raisedBlock],
      viewKeys: [],
      ownerPk: OWNER_PK,
      requireCommittedRoots: false,
      expectedStart: { height: 100, leafCount: 4, noteRoot: "7" },
    }),
    { code: "NOTE_SCAN_PAGE_DISCONTINUITY", message: "note scan page does not continue expected start" },
  );
});
