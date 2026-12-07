import test from "node:test";
import assert from "node:assert/strict";
import { getPoseidon } from "../../packages/zsat-core/src/rules/note-primitives.mjs";
import { createKnownNoteSpendProof } from "../src/transfer-proof.mjs";
import {
  createMarketLedger,
  registerMarketListing,
  settleMarketAnchorSpend,
  refundLot,
  createRefundRecognition,
  scanRefundNote,
  scanRefundNoteFromSeed,
  deriveMarketNote,
  deriveBuyerOneTimeKey,
  scanBuyerNoteFromSeed,
  recoverBuyerNotesFromChain,
} from "../src/market-settlement.mjs";
import {
  createListingPayload,
  decodeMarketPayload,
  createMultiListingBuyPayload,
  createRandomBuyerKeyIndex,
} from "../src/market-payload.mjs";
import { buyerKeyIndexWasUsed, chooseUnusedBuyerKeyIndex } from "../src/buyer-index-wallet.mjs";
import { BUY_RHO_DOMAIN } from "../../packages/zsat-core/src/params/consensus.mjs";

const config = {
  protocol: { asset_id: 0 },
  market: {
    refund_rho_domain: "6508617716810206805",
    buy_rho_domain: String(BUY_RHO_DOMAIN),
  },
};

test("S3 buyer one-time key is reproducible from seed and key index and changes by index", async () => {
  const seedHex = "42".repeat(32);
  const keyIndex = "18446744073709551615";
  const first = await deriveBuyerOneTimeKey({ seedHex, keyIndex });
  const recovered = await deriveBuyerOneTimeKey({ seedHex, keyIndex });
  const next = await deriveBuyerOneTimeKey({
    seedHex,
    keyIndex: "18446744073709551614",
  });
  assert.equal(first.buyerPk, recovered.buyerPk);
  assert.equal(first.buyerSpendSecret, recovered.buyerSpendSecret);
  assert.notEqual(first.buyerPk, next.buyerPk);
  const note = await deriveMarketNote({
    txid: "aa".repeat(32),
    lotIndex: 3,
    listingTxid: "bb".repeat(32),
    valueAtomic: "100000000000",
    ownerPk: first.buyerPk,
    domain: config.market.buy_rho_domain,
  });
  const scan = await scanBuyerNoteFromSeed({
    seedHex,
    buyerKeyIndex: keyIndex,
    buyerPk: first.buyerPk,
    lotIndex: 3,
    listingTxid: "bb".repeat(32),
    spendingTxid: "aa".repeat(32),
    valueAtomic: "100000000000",
    commitment: note.commitment,
    config,
  });
  assert.equal(scan.ok, true, scan.reason);
});

test("wallet buyer index generation redraws used candidates and returns u64 indexes", () => {
  const used = new Set(["7"]);
  const candidates = [7n, 0xffffffffffffffffn];
  const generated = chooseUnusedBuyerKeyIndex(() => candidates.shift(), used);
  assert.equal(generated, "18446744073709551615");
  assert.deepEqual([...used], ["7", "18446744073709551615"]);
});

test("canonical BUY uses v3 S1+S3 with a random u64 index and seed-only chain recovery", async () => {
  const seedHex = "43".repeat(32);
  const buyerKeyIndex = createRandomBuyerKeyIndex();
  assert.ok(BigInt(buyerKeyIndex) >= 0n && BigInt(buyerKeyIndex) <= 0xffffffffffffffffn);
  const key = await deriveBuyerOneTimeKey({ seedHex, keyIndex: buyerKeyIndex });
  const listingTxid = "bc".repeat(32),
    spendingTxid = "cd".repeat(32);
  const note = await deriveMarketNote({
    txid: spendingTxid,
    listingTxid,
    lotIndex: 2,
    valueAtomic: "100000000000",
    ownerPk: key.buyerPk,
    domain: config.market.buy_rho_domain,
  });
  const buy = createMultiListingBuyPayload({
    anchors: [
      {
        listingTxid,
        lotIndex: 2,
        sellerOutputIndex: 0,
        nodeFeeOutputIndex: 1,
        anchorRefundOutputIndex: 2,
      },
    ],
    outputs: [],
    buyerPk: key.buyerPk,
    buyerKeyIndex,
    buyerPaidOutputIndexes: [],
    nodeFeeOutputIndexes: [1],
    fixedNodeFeeOutputIndex: 1,
  });
  assert.equal(buy.payload[7], 4); // envelope type id; codec marker follows at byte 8
  assert.equal(buy.encodingVersion, 3);
  assert.equal(decodeMarketPayload(buy.payload).buyerKeyIndex, buyerKeyIndex);
  assert.equal(decodeMarketPayload(buy.payload).anchors.length, 1);
  const recovered = await recoverBuyerNotesFromChain({
    seedHex,
    records: [
      {
        ...decodeMarketPayload(buy.payload),
        spendingTxid,
        anchors: [
          {
            listingTxid,
            lotIndex: 2,
            valueAtomic: "100000000000",
            noteCommitment: note.commitment,
          },
        ],
      },
    ],
    config,
  });
  assert.equal(recovered.notes.length, 1);
  assert.equal(recovered.notes[0].commitment, note.commitment);
  assert.equal(buyerKeyIndexWasUsed(buyerKeyIndex), true);
});

test("chain recovery rejects a repeated BUY key index explicitly", async () => {
  const key = await deriveBuyerOneTimeKey({
    seedHex: "42".repeat(32),
    keyIndex: 7,
  });
  const record = {
    buyerKeyIndex: "7",
    buyerPk: key.buyerPk,
    spendingTxid: "aa".repeat(32),
    anchors: [],
  };
  await assert.rejects(
    recoverBuyerNotesFromChain({
      seedHex: "42".repeat(32),
      records: [record, record],
      config,
    }),
    /duplicate buyerKeyIndex/,
  );
});

test("same random index for another wallet does not associate its public key", async () => {
  const index = 7,
    seedHex = "42".repeat(32);
  const own = await deriveBuyerOneTimeKey({ seedHex, keyIndex: index });
  const other = await deriveBuyerOneTimeKey({
    seedHex: "45".repeat(32),
    keyIndex: index,
  });
  const records = [
    {
      buyerKeyIndex: index,
      buyerPk: other.buyerPk,
      spendingTxid: "aa".repeat(32),
      anchors: [],
    },
    {
      buyerKeyIndex: index,
      buyerPk: own.buyerPk,
      spendingTxid: "bb".repeat(32),
      anchors: [],
    },
  ];
  const recovered = await recoverBuyerNotesFromChain({
    seedHex,
    records,
    config,
  });
  assert.deepEqual(recovered.notes, []);
  assert.notEqual(own.buyerPk, other.buyerPk);
});

async function newListing() {
  const terms = await createRefundRecognition({
    spendSecret: "987654321",
    seedHex: "11".repeat(32),
    viewKeyIndex: 1,
  });
  const listing = registerMarketListing(createMarketLedger(), {
    listingTxid: "11".repeat(32),
    lots: Array.from({ length: 8 }, (_, lotIndex) => ({
      valueAtomic: "100000000000",
      anchorOutpoint: { txid: "11".repeat(32), vout: lotIndex },
    })),
    sellerRefundPk: terms.sellerRefundPk,
    sellerRefundViewPkHex: terms.sellerRefundViewPkHex,
    sellerRecognitionCiphertextHex: terms.ciphertextHex,
  });
  return { ledger: listing.ledger, listing: listing.listing, terms };
}

test("refund recognition is recovered by scanning only the seed-derived viewing key index", async () => {
  const { ledger, listing } = await newListing();
  const spendingTxid = "23".repeat(32);
  const expected = await refundLot(ledger, listing.id, 0, spendingTxid, "CANCEL", config);
  const recovered = await scanRefundNoteFromSeed({
    seedHex: "11".repeat(32),
    firstViewKeyIndex: 1,
    lastViewKeyIndex: 2,
    listing,
    lotIndex: 0,
    spendingTxid,
    commitment: expected.note.commitment,
    config,
  });
  assert.equal(recovered.ok, true, recovered.reason);
  assert.equal(recovered.viewKeyIndex, 1);
  assert.equal(recovered.note.ownerPk, expected.note.ownerPk);
  assert.equal(recovered.note.commitment, expected.note.commitment);
});

test("LIST refund identities use distinct seed-derived spend and view keys", async () => {
  const seedHex = "62".repeat(32);
  const first = await createRefundRecognition({ seedHex, viewKeyIndex: 3 });
  const second = await createRefundRecognition({ seedHex, viewKeyIndex: 4 });
  const poseidon = await getPoseidon();
  const inputOwnerPk = poseidon.F.toObject(poseidon([456n])).toString();
  assert.notEqual(first.sellerRefundPk, second.sellerRefundPk);
  assert.notEqual(first.sellerRefundViewPkHex, second.sellerRefundViewPkHex);
  assert.notEqual(first.sellerRefundPk, inputOwnerPk);
  assert.notEqual(second.sellerRefundPk, inputOwnerPk);
  for (const [terms, viewKeyIndex, listingTxid] of [
    [first, 3, "36".repeat(32)],
    [second, 4, "46".repeat(32)],
  ]) {
    const registered = registerMarketListing(createMarketLedger(), {
      listingTxid,
      lots: [{ valueAtomic: "100000000000", anchorOutpoint: { txid: listingTxid, vout: 0 } }],
      sellerRefundPk: terms.sellerRefundPk,
      sellerRefundViewPkHex: terms.sellerRefundViewPkHex,
      sellerRecognitionCiphertextHex: terms.ciphertextHex,
    });
    const listing = registered.listing;
    const spendingTxid = `${viewKeyIndex + 1}`.repeat(64);
    const expected = await refundLot(registered.ledger, listing.id, 0, spendingTxid, "CANCEL", config);
    const recovered = await scanRefundNoteFromSeed({
      seedHex,
      firstViewKeyIndex: viewKeyIndex,
      lastViewKeyIndex: viewKeyIndex,
      listing,
      lotIndex: 0,
      spendingTxid,
      commitment: expected.note.commitment,
      config,
    });
    assert.equal(recovered.ok, true, recovered.reason);
    assert.equal(recovered.viewKeyIndex, viewKeyIndex);
    assert.equal(recovered.note.ownerPk, terms.sellerRefundPk);
    assert.equal(recovered.note.commitment, expected.note.commitment);
  }
});

test("refund recognition refuses a missing seed-derived view key index", async () => {
  await assert.rejects(createRefundRecognition({ spendSecret: "456", seedHex: "11".repeat(32) }), {
    name: "RangeError",
    message: "seedHex and a seed-derived refund viewKeyIndex are required",
  });
});

test("invalid confirmed BUY refunds seller with deterministic note and records buyer BTC loss", async () => {
  const { ledger, listing, terms } = await newListing();
  const result = await settleMarketAnchorSpend(ledger, {
    listingId: listing.id,
    lotIndex: 0,
    spendingTxid: "22".repeat(32),
    kind: "BUY",
    valid: false,
    buyerPk: "123",
    buyerPaidSats: 127_829,
    config,
    reason: "node fee short by one satoshi",
  });
  assert.equal(result.outcome, "refunded");
  assert.equal(result.note.valueAtomic, "100000000000");
  assert.equal(ledger.invalidSaleLedger[0].buyerPaidSats, 127_829);
  assert.equal(ledger.noteCommitments.length, 1);
  const scan = await scanRefundNote({
    listing,
    terms,
    lotIndex: 0,
    spendingTxid: "22".repeat(32),
    commitment: result.note.commitment,
    config,
  });
  assert.equal(scan.ok, true);
  assert.equal(scan.note.ownerPk, terms.sellerRefundPk);
  const badLot = await scanRefundNote({
    listing,
    terms,
    lotIndex: listing.lots.length,
    spendingTxid: "22".repeat(32),
    commitment: result.note.commitment,
    config,
  });
  assert.deepEqual(badLot, { ok: false, reason: "REFUND_LOT_INDEX_INVALID" });
  const badCommitment = await scanRefundNote({
    listing,
    terms,
    lotIndex: 0,
    spendingTxid: "22".repeat(32),
    commitment: "1",
    config,
  });
  assert.deepEqual(badCommitment, { ok: false, reason: "REFUND_COMMITMENT_MISMATCH" });
});

test("refund rho binds listing identity for same-index lots in one spending transaction", async () => {
  const { ledger, listing: firstListing, terms } = await newListing();
  const secondRegistration = registerMarketListing(ledger, {
    listingTxid: "22".repeat(32),
    lots: Array.from({ length: 8 }, (_, lotIndex) => ({
      valueAtomic: "100000000000",
      anchorOutpoint: { txid: "22".repeat(32), vout: lotIndex },
    })),
    sellerRefundPk: terms.sellerRefundPk,
    sellerRefundViewPkHex: terms.sellerRefundViewPkHex,
    sellerRecognitionCiphertextHex: firstListing.sellerRecognitionCiphertextHex,
  });
  const spendingTxid = "33".repeat(32);
  const firstRefund = await refundLot(ledger, firstListing.id, 0, spendingTxid, "CANCEL", config);
  const secondRefund = await refundLot(ledger, secondRegistration.listing.id, 0, spendingTxid, "CANCEL", config);

  assert.equal(firstRefund.note.ownerPk, secondRefund.note.ownerPk);
  assert.equal(firstRefund.note.valueAtomic, secondRefund.note.valueAtomic);
  assert.notEqual(firstRefund.note.rho, secondRefund.note.rho);
  assert.notEqual(firstRefund.note.commitment, secondRefund.note.commitment);

  const proofOptions = {
    spendSecret: terms.spendSecret,
    seedHex: "42".repeat(32),
    changeViewKeyIndex: 1,
    leafCommitments: ledger.noteCommitments,
    configPath: new URL("../config.json", import.meta.url).pathname,
    wasmPath: new URL(
      "../build/transfer2x2-referral/transfer2x2-referral_js/transfer2x2-referral.wasm",
      import.meta.url,
    ).pathname,
    zkeyPath: new URL("../build/transfer2x2-referral/transfer2x2-referral-local-test.zkey", import.meta.url).pathname,
  };
  const firstSpend = await createKnownNoteSpendProof({ ...proofOptions, note: firstRefund.note });
  const secondSpend = await createKnownNoteSpendProof({ ...proofOptions, note: secondRefund.note });

  assert.equal(firstSpend.proofVerified, true);
  assert.equal(secondSpend.proofVerified, true);
  assert.notEqual(firstSpend.nullifiers[0], secondSpend.nullifiers[0]);
});

test("BUY paid on an upgrade-expired lot records buyer loss before refunding seller", async () => {
  const { ledger, listing } = await newListing();
  listing.lots[0].status = "upgrade_expired";
  const result = await settleMarketAnchorSpend(ledger, {
    listingId: listing.id,
    lotIndex: 0,
    spendingTxid: "23".repeat(32),
    kind: "BUY",
    valid: false,
    buyerPaidSats: 127_829n,
    config,
    reason: "lot expired before BUY",
  });
  assert.equal(result.outcome, "refunded");
  assert.equal(ledger.invalidSaleLedger[0].buyerPaidSats, 127_829);
  assert.equal(listing.lots[0].status, "refunded");
});

test("CANCEL and anchor spends without a legal BUY use the same one-time refund path", async () => {
  for (const kind of ["CANCEL", "UNKNOWN"]) {
    const { ledger, listing } = await newListing();
    const r = await settleMarketAnchorSpend(ledger, {
      listingId: listing.id,
      lotIndex: 0,
      spendingTxid: `${kind === "CANCEL" ? "33" : "44"}`.repeat(32),
      kind,
      valid: false,
      config,
      reason: "no valid BUY payload",
    });
    assert.equal(r.outcome, "refunded");
    assert.equal(ledger.noteCommitments.length, 1);
  }
});

test("a lot cannot be both sold and refunded or refunded twice", async () => {
  const { ledger, listing } = await newListing();
  const bought = await settleMarketAnchorSpend(ledger, {
    listingId: listing.id,
    lotIndex: 0,
    spendingTxid: "55".repeat(32),
    kind: "BUY",
    valid: true,
    buyerPk: "123",
    buyerPaidSats: 127_830,
    config,
  });
  assert.equal(bought.outcome, "sold");
  const laterRefund = await refundLot(ledger, listing.id, 0, "66".repeat(32), "CANCEL", config);
  assert.equal(laterRefund.accepted, false);
  assert.equal(ledger.noteCommitments.length, 1);

  const other = await newListing();
  await refundLot(other.ledger, other.listing.id, 0, "77".repeat(32), "CANCEL", config);
  const duplicate = await refundLot(other.ledger, other.listing.id, 0, "88".repeat(32), "INVALID_BUY", config);
  assert.equal(duplicate.accepted, false);
  assert.equal(other.ledger.noteCommitments.length, 1);
});

test("valid BUY derives buyer note with BUY domain and no seller refund", async () => {
  const { ledger, listing } = await newListing();
  const result = await settleMarketAnchorSpend(ledger, {
    listingId: listing.id,
    lotIndex: 0,
    spendingTxid: "99".repeat(32),
    kind: "BUY",
    valid: true,
    buyerPk: "123",
    buyerPaidSats: 127_830,
    config,
  });
  assert.equal(result.outcome, "sold");
  assert.equal(result.note.ownerPk, "123");
  assert.equal(ledger.refundLedger.length, 0);
  assert.equal(ledger.noteCommitments.length, 1);
});

test("multi-listing buyer notes derive distinct stable rho values from listing outpoints", async () => {
  const base = {
    txid: "ab".repeat(32),
    lotIndex: 0,
    valueAtomic: "100000000000",
    ownerPk: "123",
    domain: config.market.buy_rho_domain,
  };
  const first = await deriveMarketNote({
    ...base,
    listingTxid: "11".repeat(32),
  });
  const second = await deriveMarketNote({
    ...base,
    listingTxid: "22".repeat(32),
  });
  const repeat = await deriveMarketNote({
    ...base,
    listingTxid: "11".repeat(32),
  });
  assert.notEqual(first.rho, second.rho);
  assert.equal(first.commitment, repeat.commitment);
});

test("notes for LIST lot indexes 8 through 19 remain derivable", async () => {
  const note = await deriveMarketNote({
    txid: "bc".repeat(32),
    listingTxid: "de".repeat(32),
    lotIndex: 19,
    valueAtomic: "700000000",
    ownerPk: "123",
    domain: config.market.buy_rho_domain,
  });
  assert.equal(note.assetId, 0);
  assert.equal(note.ownerPk, "123");
});

test("LIST hbody binds refund public keys, recognition ciphertext, lot table, and rule version", async () => {
  const terms = await createRefundRecognition({
    spendSecret: "111",
    seedHex: "22".repeat(32),
    viewKeyIndex: 1,
  });
  const fields = {
    shareTableAtomic: Array(8).fill("100000000000"),
    sharePricesSats: Array(8).fill(100),
    currentPrice: 100,
    outputs: [{ sats: 330, scriptHex: "0014" + "ab".repeat(20) }],
    sellerRefundPk: terms.sellerRefundPk,
    sellerRefundViewPkHex: terms.sellerRefundViewPkHex,
    sellerRecognitionCiphertextHex: terms.ciphertextHex,
    rulesVersion: 1,
  };
  const a = createListingPayload(fields);
  const decoded = decodeMarketPayload(a.payload);
  assert.equal(decoded.type, "LIST");
  assert.equal(decoded.shareTableHash.length, 64);
  assert.equal(decoded.hbody, a.hbody);
  const b = createListingPayload({ ...fields, sellerRefundPk: "112" });
  const c = createListingPayload({ ...fields, rulesVersion: 2 });
  const d = createListingPayload({
    ...fields,
    sellerRecognitionCiphertextHex: terms.ciphertextHex.replace(/^./, terms.ciphertextHex[0] === "0" ? "1" : "0"),
  });
  const e = createListingPayload({ ...fields, refHeight: 6 });
  assert.notEqual(a.hbody, b.hbody);
  assert.notEqual(a.hbody, c.hbody);
  assert.notEqual(a.hbody, d.hbody);
  assert.notEqual(a.hbody, e.hbody);
});

test("market ledger registers a 20-lot LIST and rejects a 21-lot LIST", async () => {
  const terms = await createRefundRecognition({
    spendSecret: "13579",
    seedHex: "23".repeat(32),
    viewKeyIndex: 1,
  });
  const make = (count) =>
    registerMarketListing(createMarketLedger(), {
      listingTxid: (count === 20 ? "a1" : "a2").repeat(32),
      lots: Array.from({ length: count }, (_, lotIndex) => ({
        valueAtomic: "700000000",
        anchorOutpoint: {
          txid: (count === 20 ? "a1" : "a2").repeat(32),
          vout: lotIndex,
        },
      })),
      sellerRefundPk: terms.sellerRefundPk,
      sellerRefundViewPkHex: terms.sellerRefundViewPkHex,
      sellerRecognitionCiphertextHex: terms.ciphertextHex,
    });
  assert.equal(make(20).listing.lots.length, 20);
  assert.throws(() => make(21), /1 to 20/);
});

test("LIST payload commits seller burn in vPub and leaves buyers the full lot values", async () => {
  const terms = await createRefundRecognition({
    spendSecret: "222",
    seedHex: "44".repeat(32),
    viewKeyIndex: 1,
  });
  const listing = createListingPayload({
    shareTableAtomic: Array(8).fill("100000000000000"),
    sharePricesSats: Array(8).fill(180),
    refHeight: 0,
    currentPrice: 225,
    outputs: [{ sats: 330, scriptHex: "0014" + "cd".repeat(20) }],
    sellerRefundPk: terms.sellerRefundPk,
    sellerRefundViewPkHex: terms.sellerRefundViewPkHex,
    sellerRecognitionCiphertextHex: terms.ciphertextHex,
  });
  assert.equal(listing.sellerBurnAtomic, "160000000000000");
  assert.equal(listing.vPubOutAtomic, "960000000000000");
  assert.deepEqual(listing.buyerLotValuesAtomic, Array(8).fill("100000000000000"));
  assert.equal(decodeMarketPayload(listing.payload).vPubOutAtomic, "960000000000000");
  assert.equal(decodeMarketPayload(listing.payload).sellerBurnAtomic, "160000000000000");
});

test("LIST payload commits a reference height and rounds gross price using sats per ZSAT", async () => {
  const terms = await createRefundRecognition({
    spendSecret: "555",
    seedHex: "77".repeat(32),
    viewKeyIndex: 1,
  });
  const listing = createListingPayload({
    shareTableAtomic: ["100000000000"],
    sharePricesSats: [140_000],
    refHeight: 120,
    currentPrice: 120,
    outputs: [{ sats: 330, scriptHex: "0014" + "ab".repeat(20) }],
    sellerRefundPk: terms.sellerRefundPk,
    sellerRefundViewPkHex: terms.sellerRefundViewPkHex,
    sellerRecognitionCiphertextHex: terms.ciphertextHex,
  });
  const decoded = decodeMarketPayload(listing.payload);
  assert.equal(decoded.refHeight, 120);
  assert.equal(decoded.listingHeight, undefined);
  assert.equal(decoded.lotGrossPricesSats[0], 140_000_000);
});

test("LIST payload rejects a lot whose BTC value is below 100000 sats", async () => {
  const terms = await createRefundRecognition({
    spendSecret: "333",
    seedHex: "55".repeat(32),
    viewKeyIndex: 1,
  });
  assert.throws(
    () =>
      createListingPayload({
        shareTableAtomic: Array(8).fill("99999000"),
        sharePricesSats: Array(8).fill(120),
        currentPrice: 120,
        outputs: [{ sats: 330, scriptHex: "0014" + "ef".repeat(20) }],
        sellerRefundPk: terms.sellerRefundPk,
        sellerRefundViewPkHex: terms.sellerRefundViewPkHex,
        sellerRecognitionCiphertextHex: terms.ciphertextHex,
      }),
    /minimum lot price/,
  );
});

test("LIST payload can create the specified three lots with three unique anchor indexes", async () => {
  const terms = await createRefundRecognition({
    spendSecret: "444",
    seedHex: "66".repeat(32),
    viewKeyIndex: 1,
  });
  const listing = createListingPayload({
    shareTableAtomic: Array(3).fill("100000000000"),
    sharePricesSats: Array(3).fill(100_000),
    currentPrice: 120,
    anchorOutputIndexes: [1, 2, 3],
    outputs: Array.from({ length: 4 }, (_, i) => ({
      sats: i === 0 ? 240 : 330,
      scriptHex: i === 0 ? "51024e73" : "0014" + "ab".repeat(20),
    })),
    sellerRefundPk: terms.sellerRefundPk,
    sellerRefundViewPkHex: terms.sellerRefundViewPkHex,
    sellerRecognitionCiphertextHex: terms.ciphertextHex,
  });
  assert.equal(listing.shareTableAtomic.length, 3);
  assert.deepEqual(listing.anchorOutputIndexes, [1, 2, 3]);
  assert.equal(decodeMarketPayload(listing.payload).sharePricesSats.length, 3);
});

test("buyer scans valid canonical BUY note using its random u64 index and BUY domain", async () => {
  const { ledger, listing } = await newListing();
  const seedHex = "32".repeat(32);
  const buyerKeyIndex = createRandomBuyerKeyIndex();
  const keys = await deriveBuyerOneTimeKey({
    seedHex,
    keyIndex: buyerKeyIndex,
  });
  const spent = await settleMarketAnchorSpend(ledger, {
    listingId: listing.id,
    lotIndex: 0,
    spendingTxid: "aa".repeat(32),
    kind: "BUY",
    valid: true,
    buyerPk: keys.buyerPk,
    buyerNoteListingTxid: listing.id,
    buyerPaidSats: 127_830,
    config,
  });
  const scan = await scanBuyerNoteFromSeed({
    seedHex,
    buyerKeyIndex,
    buyerPk: keys.buyerPk,
    lotIndex: 0,
    listingTxid: listing.id,
    spendingTxid: "aa".repeat(32),
    valueAtomic: listing.lots[0].valueAtomic,
    commitment: spent.note.commitment,
    config,
  });
  assert.equal(scan.ok, true);
  assert.equal(scan.note.ownerPk, keys.buyerPk);
});

test("LIST payload construction requires explicit current price and per-lot prices", () => {
  assert.throws(() => createListingPayload({}), /sharePricesSats is required/);
  assert.throws(() => createListingPayload({ sharePricesSats: [] }), /currentPrice is required/);
});
