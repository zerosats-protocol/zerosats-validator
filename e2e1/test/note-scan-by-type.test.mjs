import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  computeNullifier,
  deriveVoucherBuyOneTimeKeyFromSeed,
  initialScanStart,
  isOwnStake,
  scanNotesForViewKeys,
} from "../src/market-settlement-browser.mjs";
import { getPoseidon } from "../../packages/zsat-core/src/rules/note-primitives.mjs";
import { deriveMarketNote } from "../../packages/zsat-core/src/rules/market-note.mjs";
import { UNSTAKE_RHO_DOMAIN } from "../../packages/zsat-core/src/params/consensus.mjs";
import { h2TestSecret } from "../scripts/helpers/h2-test-secrets.mjs";
import {
  deriveOperationalViewSecretFromSeed,
  deriveViewSecretFromSeed,
  deriveRefundSpendSecretFromSeed,
} from "../src/market-key-derivation-primitives-browser.mjs";
import {
  collectReportNotes,
  loadM4NoteScanFixture,
  summarizeNoteSpendCounts,
} from "./helpers/m4-note-scan-fixture.mjs";
const TEST_VIEW_SEED_HEX = "08e2c3".padEnd(64, "0");

test("real replay /notes/scan view discovers every recognized M4 commitment", async () => {
  const { report, replay, blocks, events, leaves, nullifiers, blockRecord, apiView } = await loadM4NoteScanFixture();
  assert.equal(replay.stateRoot, report.marketReplayStateRoot);
  const seedHex = Buffer.from(h2TestSecret(50)).toString("hex");
  const reportNotes = collectReportNotes(report);
  const initialStart = await initialScanStart("regtest");
  assert.deepEqual(initialStart, {
    height: -1,
    leafCount: 0,
    noteRoot: "21443572485391568159800782191812935835534334817699172242223315142338162256601",
  });
  const scan = await scanNotesForViewKeys({
    blocks: apiView.blocks,
    viewKeys: [],
    seedHex,
    expectedStart: initialStart,
  });
  await assert.rejects(scanNotesForViewKeys({ blocks: apiView.blocks, viewKeys: [], seedHex }), {
    code: "NOTE_SCAN_PAGE_DISCONTINUITY",
  });
  const skippedStartBlock = structuredClone(apiView.blocks[0]);
  skippedStartBlock.height += 1;
  await assert.rejects(
    scanNotesForViewKeys({ blocks: [skippedStartBlock], viewKeys: [], seedHex, expectedStart: initialStart }),
    { code: "NOTE_SCAN_PAGE_DISCONTINUITY" },
  );
  await assert.rejects(initialScanStart("mainnet"), { code: "MINT_START_HEIGHT_NOT_FROZEN" });
  assert.equal(scan.identificationSource, "single-node");
  assert.equal(scan.rootSource, "single-node");
  const finalBlock = apiView.blocks.at(-1);
  assert.deepEqual(scan.scanEnd, {
    height: finalBlock.height,
    leafCount: finalBlock.firstLeafIndex + finalBlock.leafCount,
    noteRoot: finalBlock.noteRoot,
  });
  const pageStartBlock = apiView.blocks[0];
  const pageBlocks = apiView.blocks.slice(1, 3);
  const continuedPage = await scanNotesForViewKeys({
    blocks: pageBlocks,
    viewKeys: [],
    ownerPk: "1",
    expectedStart: {
      height: pageStartBlock.height,
      leafCount: pageStartBlock.firstLeafIndex + pageStartBlock.leafCount,
      noteRoot: pageStartBlock.noteRoot,
    },
  });
  const pageEndBlock = pageBlocks.at(-1);
  assert.deepEqual(continuedPage.scanEnd, {
    height: pageEndBlock.height,
    leafCount: pageEndBlock.firstLeafIndex + pageEndBlock.leafCount,
    noteRoot: pageEndBlock.noteRoot,
  });
  const peerBlocks = structuredClone(apiView.blocks);
  const multiNodeScan = await scanNotesForViewKeys({
    blocks: apiView.blocks,
    agreedNodeScans: [peerBlocks],
    viewKeys: [],
    seedHex,
    expectedStart: initialStart,
  });
  assert.equal(multiNodeScan.identificationSource, "multi-node");
  assert.equal(multiNodeScan.rootSource, "agreed");
  assert.deepEqual(multiNodeScan.notes, scan.notes);
  const conflictingPeerBlocks = structuredClone(apiView.blocks);
  const commitmentBlock = conflictingPeerBlocks.find((block) => block.newCommitments.length > 0);
  commitmentBlock.newCommitments[0].sourceData = { altered: "1" };
  await assert.rejects(
    scanNotesForViewKeys({
      blocks: apiView.blocks,
      agreedNodeScans: [conflictingPeerBlocks],
      viewKeys: [],
      seedHex,
      expectedStart: initialStart,
    }),
    { code: "NOTE_SCAN_IDENTIFICATION_MISMATCH" },
  );
  assert.equal(scan.unrecognizedCommitmentCount, 0);
  assert.equal(scan.notes.length, 45);
  assert.deepEqual(
    report.stakes.map((stake) => ({
      txid: String(stake.txid),
      type: "STAKE",
      commitment: String(stake.changeCommitment),
      value: String(stake.changeNote.value),
    })),
    [
      {
        txid: "5ae143d0795522b79b0368ba50f02e28e4b0c7d208562461d91c6f3269340e72",
        type: "STAKE",
        commitment: "8500232968563818552427948747177515724051501087785028527002894797960056073589",
        value: "2600000000000",
      },
      {
        txid: "04bf76343b5f19e464424ee20aacc8cfee70ed266a78787f1a2f66593a48ca44",
        type: "STAKE",
        commitment: "12770376675059135401356699026756411335390093496394058335696599156983214219128",
        value: "2600000000000",
      },
      {
        txid: "b6570e0b471a663ca9286b3951ee91dbdb17ff72766094350442ab2ac6f44e3c",
        type: "STAKE",
        commitment: "49942145679777680759045801417933384624842070803379377924653051733456057622",
        value: "2600000000000",
      },
      {
        txid: "c8dbbe48e497d02b1a737d95415f5b6a313ff1e34dbe603b69c37f2f963c058f",
        type: "STAKE",
        commitment: "20327250326330153053741894233408231475039687208417902042999022280703149881217",
        value: "2600000000000",
      },
    ],
  );
  const sourceTypeFor = (note) =>
    blockRecord.newCommitments.find((entry) => entry.commitment === String(note.commitment))?.type;
  const claimEvidence = scan.notes.find((note) => sourceTypeFor(note) === "CLAIM");
  assert.ok(claimEvidence, "M4 CLAIM note must be scanned");
  assert.deepEqual(
    {
      txid: claimEvidence.txid,
      type: sourceTypeFor(claimEvidence),
      commitment: String(claimEvidence.commitment),
      value: String(claimEvidence.value),
    },
    {
      txid: "50866b77cb310ae69e43d536d194bcc830b42b440c288f2e458be57ca27c4b98",
      type: "CLAIM",
      commitment: "7066429802893021329382829945297427159709851125046071394422062599615377231867",
      value: "72000000000000",
    },
  );
  const buyEvidence = scan.notes.find((note) => sourceTypeFor(note) === "BUY");
  assert.ok(buyEvidence, "M4 BUY note must be scanned");
  const buySource = blockRecord.newCommitments.find((entry) => entry.commitment === String(buyEvidence.commitment));
  assert.deepEqual(
    {
      buyerPk: buySource.sourceData.buyerPk,
      valueAtomic: buySource.sourceData.valueAtomic,
    },
    {
      buyerPk: String(buyEvidence.ownerPk),
      valueAtomic: String(buyEvidence.value),
    },
  );
  assert.match(buySource.sourceData.buyerKeyIndex, /^(0|[1-9][0-9]*)$/);
  // Display metadata: the node adds the LIST unit price; the scanned note carries it with the bound listing and lot.
  assert.equal(buySource.sourceData.unitPriceSats, "8");
  assert.deepEqual(
    { listingTxid: buyEvidence.listingTxid, lotIndex: buyEvidence.lotIndex, unitPriceSats: buyEvidence.unitPriceSats },
    {
      listingTxid: "ef084852f7e2aab86f007df08fb5f22d65f53c9c618c33ce8f5c237ae9d82c6d",
      lotIndex: 0,
      unitPriceSats: "8",
    },
  );
  assert.deepEqual(
    {
      txid: buyEvidence.txid,
      type: sourceTypeFor(buyEvidence),
      commitment: String(buyEvidence.commitment),
      value: String(buyEvidence.value),
    },
    {
      txid: "7ea8bbbe4e60120d925ae3ceda7e9e25a4e73a6c19f9d1b3af5edd028959774b",
      type: "BUY",
      commitment: "21640344789302092074858987104336625826035819927738248146366119992590996897142",
      value: "1500000000000",
    },
  );
  const listingEvidence = report.marketOperations.listings[0];
  const ownerNoteByNullifier = new Map();
  for (const reportNote of reportNotes) {
    if (reportNote.spendSecret === undefined || reportNote.rho === undefined) continue;
    const nullifier = await computeNullifier(reportNote, String(reportNote.spendSecret));
    ownerNoteByNullifier.set(nullifier, reportNote);
  }
  const listingEvent = events.find((event) => String(event.txid) === String(listingEvidence.txid));
  assert.ok(listingEvent, "M4 LIST replay event must exist");
  const listingOwnerNote = (listingEvent.nullifiers ?? [])
    .map((nullifier) => ownerNoteByNullifier.get(String(nullifier)))
    .find(Boolean);
  assert.ok(listingOwnerNote, "M4 LIST input owner must have a deterministic fixture key");
  const listingViewKeyIndex = 100;
  const listingScan = await scanNotesForViewKeys({
    blocks: apiView.blocks,
    viewKeys: [
      {
        index: listingViewKeyIndex,
        secretHex: deriveOperationalViewSecretFromSeed({
          seedHex: TEST_VIEW_SEED_HEX,
          keyIndex: listingViewKeyIndex,
          purpose: "M4 LIST change evidence",
        }),
        ownerPk: String(listingOwnerNote.ownerPk),
        spendSecret: String(listingOwnerNote.spendSecret),
      },
    ],
    ownerPk: String(listingOwnerNote.ownerPk),
    expectedStart: initialStart,
  });
  assert.equal(listingScan.unrecognizedCommitmentCount, 0);
  const listingNote = listingScan.notes.find(
    (note) => String(note.commitment) === String(listingEvidence.changeCommitment),
  );
  assert.ok(listingNote, "M4 LIST change note must be scanned");
  assert.deepEqual(
    {
      txid: listingNote.txid,
      type: sourceTypeFor(listingNote),
      commitment: String(listingNote.commitment),
      value: String(listingNote.value),
    },
    {
      txid: "f22fd45b9c33b52c9ede1d5589ef0681e44da5f63c8bbb9d2e95ff98bd0555b2",
      type: "LIST",
      commitment: "238185246113021686941318244709394111522683569733269363011408924691319278228",
      value: "0",
    },
  );
  const refundListing = report.marketOperations.listings.find((listing) => listing.label === "low-price-burn");
  const cancelEvidence = report.marketOperations.cancels.find((cancel) => cancel.label === "low-price-burn");
  assert.ok(refundListing && cancelEvidence, "M4 CANCEL refund fixture must exist");
  const refundViewKeyIndex = 103;
  const refundScan = await scanNotesForViewKeys({
    blocks: apiView.blocks,
    viewKeys: [
      {
        index: refundViewKeyIndex,
        secretHex: deriveOperationalViewSecretFromSeed({
          seedHex: TEST_VIEW_SEED_HEX,
          keyIndex: refundViewKeyIndex,
          purpose: "M4 CANCEL refund evidence",
        }),
      },
    ],
    refundPublicKeys: [String(refundListing.sellerRefundPk)],
    spendKeys: [
      {
        ownerPk: String(refundListing.sellerRefundPk),
        spendSecret: String(refundListing.sellerRefundSpendSecret),
      },
    ],
    expectedStart: initialStart,
  });
  assert.equal(refundScan.unrecognizedCommitmentCount, 0);
  const refundNote = refundScan.notes.find(
    (note) => String(note.commitment) === String(cancelEvidence.refundedNote.commitment),
  );
  assert.ok(refundNote, "M4 CANCEL refund note must be scanned");
  const refundSource = blockRecord.newCommitments.find((entry) => entry.commitment === String(refundNote.commitment));
  const refundBlock = apiView.blocks.find((block) =>
    block.newCommitments.some((entry) => entry.commitment === String(refundNote.commitment)),
  );
  const isolatedRefundScan = await scanNotesForViewKeys({
    blocks: [refundBlock],
    expectedStart: {
      height: refundBlock.height - 1,
      leafCount: refundBlock.firstLeafIndex,
      noteRoot: refundBlock.previousNoteRoot,
    },
    viewKeys: [
      {
        index: refundViewKeyIndex,
        secretHex: deriveOperationalViewSecretFromSeed({
          seedHex: TEST_VIEW_SEED_HEX,
          keyIndex: refundViewKeyIndex,
          purpose: "M4 isolated CANCEL refund evidence",
        }),
      },
    ],
    refundPublicKeys: [String(refundListing.sellerRefundPk)],
    spendKeys: [
      {
        ownerPk: String(refundListing.sellerRefundPk),
        spendSecret: String(refundListing.sellerRefundSpendSecret),
      },
    ],
  });
  assert.equal(isolatedRefundScan.unrecognizedCommitmentCount, 0);
  assert.equal(
    String(isolatedRefundScan.notes.find((note) => String(note.commitment) === String(refundNote.commitment))?.value),
    String(refundNote.value),
  );
  assert.deepEqual(
    {
      txid: refundNote.txid,
      type: refundSource.type,
      commitment: String(refundNote.commitment),
      value: String(refundNote.value),
    },
    {
      txid: "c1580bf82b941056f5c81ad7b2e1cd5ec7c458b29bff4fc5e6153aa8622cf0f3",
      type: "REFUND",
      commitment: "16084187989273156923571797524051719715000311141172270144495046403184146063711",
      value: "2039999999999",
    },
  );

  const unstakeEvidence = report.coverage.unstake;
  const unstakeStake = report.stakes.find((stake) => String(stake.txid) === String(unstakeEvidence.stakeTxid));
  const unstakeOwnerPk = String(unstakeStake.unstakeRefundPk);
  // The STAKE proof derives the UNSTAKE refund key from the test view seed at one of its first key indexes.
  const poseidonForRefund = await getPoseidon();
  let unstakeOpening = null;
  for (let keyIndex = 1; keyIndex <= 256 && unstakeOpening === null; keyIndex += 1) {
    const { refundSpendSecret } = await deriveRefundSpendSecretFromSeed({ seedHex: TEST_VIEW_SEED_HEX, keyIndex });
    if (String(poseidonForRefund([refundSpendSecret])) === unstakeOwnerPk) {
      unstakeOpening = { spendSecret: refundSpendSecret };
    }
  }
  assert.ok(unstakeOpening, "M4 UNSTAKE release owner must have a seed-derived refund key");
  const unstakeScan = await scanNotesForViewKeys({
    blocks: apiView.blocks,
    viewKeys: [],
    ownerPk: unstakeOwnerPk,
    spendKeys: [
      {
        ownerPk: unstakeOwnerPk,
        spendSecret: String(unstakeOpening.spendSecret),
      },
    ],
    expectedStart: initialStart,
  });
  assert.equal(unstakeScan.unrecognizedCommitmentCount, 0);
  const unstakeSource = blockRecord.newCommitments.find((entry) => entry.type === "UNSTAKE_RELEASE");
  const unstakeNote = unstakeScan.notes.find((note) => String(note.commitment) === unstakeSource.commitment);
  assert.ok(unstakeNote, "M4 UNSTAKE_RELEASE note must be scanned");
  assert.deepEqual(unstakeSource.sourceData, {
    unstakeRefundPk: unstakeOwnerPk,
    stakeAtomic: String(unstakeStake.stakeAtomic),
  });
  assert.equal(unstakeNote.spent, true);
  assert.deepEqual(
    {
      txid: unstakeNote.txid,
      type: unstakeSource.type,
      commitment: String(unstakeNote.commitment),
      value: String(unstakeNote.value),
    },
    {
      txid: "c8dbbe48e497d02b1a737d95415f5b6a313ff1e34dbe603b69c37f2f963c058f",
      type: "UNSTAKE_RELEASE",
      commitment: "18022868841348917459938954011264163655340643969800195590119604438348063361189",
      value: "10000000000000",
    },
  );
  const voucherSeedHex = createHash("sha256")
    .update("ZSAT-M4-VOUCHER-WALLET-SEED-v1\0")
    .update(TEST_VIEW_SEED_HEX, "hex")
    .digest("hex");
  const voucherKeys = await Promise.all(
    [0, 1].map((keyIndex) => deriveVoucherBuyOneTimeKeyFromSeed({ seedHex: voucherSeedHex, keyIndex })),
  );
  const voucherTxids = new Set(report.coverage.voucherBuys.map((voucher) => String(voucher.txid).toLowerCase()));
  const voucherBlock = {
    ...blockRecord,
    newCommitments: blockRecord.newCommitments.filter((entry) => entry.type === "VOUCHER_BUY"),
    payloads: blockRecord.payloads.filter((payload) => voucherTxids.has(payload.txid)),
    refunds: [],
    mints: [],
    claims: [],
  };
  const voucherScan = await scanNotesForViewKeys({
    requireCommittedRoots: false,
    blocks: [voucherBlock],
    viewKeys: Array.from({ length: 512 }, (_, index) => ({
      index: index + 1,
      secretHex: deriveViewSecretFromSeed({
        seedHex: voucherSeedHex,
        keyIndex: index + 1,
      }),
    })),
    spendKeys: voucherKeys.map((key) => ({
      ownerPk: String(key.buyerPk),
      spendSecret: String(key.buyerSpendSecret),
    })),
  });
  assert.equal(voucherScan.unrecognizedCommitmentCount, 0);
  assert.equal(voucherScan.notes.length, 2);
  for (const voucher of report.coverage.voucherBuys) {
    const note = voucherScan.notes.find((scanned) => scanned.txid === String(voucher.txid));
    assert.ok(note, `M4 VOUCHER_BUY ${voucher.payout} note must be scanned`);
    assert.equal(String(note.value), "0");
    assert.equal(note.spent, false);
  }
  const coldVoucherNote = voucherScan.notes.find((note) => note.txid === report.coverage.voucherBuys[0].txid);
  assert.ok(coldVoucherNote, "M4 cold VOUCHER_BUY note must be scanned");
  assert.deepEqual(
    {
      txid: coldVoucherNote.txid,
      type: blockRecord.newCommitments.find((entry) => entry.commitment === String(coldVoucherNote.commitment)).type,
      commitment: String(coldVoucherNote.commitment),
      value: String(coldVoucherNote.value),
    },
    {
      txid: "89524b8aff0f198304ea544633f294b22b1c66b3d11317e4a5c1fc9df2d7954f",
      type: "VOUCHER_BUY",
      commitment: "3127996582792590133400440961157328467861535207423978127697921503787484981517",
      value: "0",
    },
  );
  const expectedStakeChangeCommitments = report.stakes.map((stake) => String(stake.changeCommitment));
  const scannedStakeChanges = scan.notes.filter((note) =>
    expectedStakeChangeCommitments.includes(String(note.commitment)),
  );
  assert.equal(scannedStakeChanges.length, 0);

  const stakeChangeScans = [];
  for (const stake of report.stakes) {
    // The change returns to the owner of the STAKE's input note; the UNSTAKE refund key is a separate seed-derived key.
    const stakeNullifiers = new Set((stake.nullifiers ?? []).map(String));
    let ownerOpening = null;
    for (const candidate of reportNotes) {
      if (candidate.spendSecret === undefined || candidate.rho === undefined) continue;
      if (stakeNullifiers.has(String(await computeNullifier(candidate, String(candidate.spendSecret))))) {
        ownerOpening = candidate;
        break;
      }
    }
    assert.ok(ownerOpening, `STAKE change owner ${stake.index} must have a fixture spend key`);
    const ownerPk = String(ownerOpening.ownerPk);
    const viewKeyIndex = Number(stake.index) * 2 + 1;
    const viewSecretHex = deriveOperationalViewSecretFromSeed({
      seedHex: TEST_VIEW_SEED_HEX,
      keyIndex: viewKeyIndex,
      purpose: "M4 STAKE change evidence",
    });
    const stakeScan = await scanNotesForViewKeys({
      blocks: apiView.blocks,
      viewKeys: [
        {
          index: viewKeyIndex,
          secretHex: viewSecretHex,
          ownerPk,
          spendSecret: String(ownerOpening.spendSecret),
        },
      ],
      ownerPk,
      expectedStart: initialStart,
    });
    assert.equal(stakeScan.unrecognizedCommitmentCount, 0);
    stakeChangeScans.push(stakeScan);
    const note = stakeScan.notes.find((scanned) => String(scanned.commitment) === String(stake.changeCommitment));
    assert.ok(note, `STAKE change ${stake.index} must be scanned`);
    assert.equal(String(note.value), "2600000000000");
    assert.equal(note.spent, false);
    const source = blockRecord.newCommitments.find((entry) => entry.commitment === String(stake.changeCommitment));
    assert.deepEqual(
      { txid: source.txid, type: source.type, commitment: source.commitment },
      {
        txid: String(stake.txid),
        type: "STAKE",
        commitment: String(stake.changeCommitment),
      },
    );
  }
  const recognizedTypeCounts = Object.groupBy(blockRecord.newCommitments, (entry) => entry.type);
  assert.deepEqual(
    Object.fromEntries(Object.entries(recognizedTypeCounts).map(([type, entries]) => [type, entries.length])),
    {
      BUY: 34,
      CLAIM: 41,
      LIST: 68,
      REFUND: 3,
      STAKE: 8,
      TRANSFER: 190,
      UNSTAKE_RELEASE: 1,
      VOUCHER_BUY: 2,
    },
  );
  for (const scannedNote of scan.notes) {
    const source = blockRecord.newCommitments.find((entry) => entry.commitment === scannedNote.commitment);
    assert.ok(source, `commitment ${scannedNote.commitment} must be in the node view`);
    assert.equal(leaves.includes(scannedNote.commitment), true);
    assert.equal(
      scannedNote.spent,
      nullifiers.some((nullifier) => nullifier === scannedNote.nullifier),
    );
  }
  const transferEvidence = report.marketOperations.setupTransfers[0];
  const transferScan = await scanNotesForViewKeys({
    blocks: apiView.blocks,
    viewKeys: [
      {
        index: 1,
        secretHex: "ab".repeat(32),
        ownerPk: String(transferEvidence.outputNote.ownerPk),
        spendSecret: String(transferEvidence.recipientSpendSecret),
      },
    ],
    ownerPk: String(transferEvidence.outputNote.ownerPk),
    expectedStart: initialStart,
  });
  assert.equal(transferScan.unrecognizedCommitmentCount, 0);
  const transferNote = transferScan.notes.find(
    (note) => String(note.commitment) === String(transferEvidence.outputNote.commitment),
  );
  assert.ok(transferNote, "M4 setup TRANSFER output must be scanned");
  assert.deepEqual(
    {
      txid: transferNote.txid,
      type: blockRecord.newCommitments.find((entry) => entry.commitment === transferNote.commitment).type,
      commitment: transferNote.commitment,
      value: transferNote.value,
    },
    {
      txid: "14149f8686704a716ac544aa32baf3e13d8f9932373be41026ffc517bbfcc63c",
      type: "TRANSFER",
      commitment: "4786638909578094299213289077098186583259525866969208443426517957435143620375",
      value: "2039999999999",
    },
  );
  const scannedTypeCounts = Object.groupBy(scan.notes, (note) => {
    return blockRecord.newCommitments.find((entry) => entry.commitment === note.commitment).type;
  });
  assert.deepEqual(
    Object.fromEntries(Object.entries(scannedTypeCounts).map(([type, entries]) => [type, entries.length])),
    { BUY: 4, CLAIM: 41 },
  );
  assert.equal(stakeChangeScans.length, 4);
  const evidenceNotesByType = {
    BUY: scan.notes.filter((note) => sourceTypeFor(note) === "BUY"),
    CLAIM: scan.notes.filter((note) => sourceTypeFor(note) === "CLAIM"),
    LIST: [listingNote],
    REFUND: [refundNote],
    STAKE: stakeChangeScans.flatMap((result) =>
      result.notes.filter((note) => expectedStakeChangeCommitments.includes(String(note.commitment))),
    ),
    TRANSFER: [transferNote],
    UNSTAKE_RELEASE: [unstakeNote],
    VOUCHER_BUY: voucherScan.notes,
  };
  const spendSummary = summarizeNoteSpendCounts(evidenceNotesByType);
  assert.deepEqual(spendSummary, {
    BUY: { recognized: 4, spent: 2, unspent: 2 },
    CLAIM: { recognized: 41, spent: 37, unspent: 4 },
    LIST: { recognized: 1, spent: 0, unspent: 1 },
    REFUND: { recognized: 1, spent: 1, unspent: 0 },
    STAKE: { recognized: 4, spent: 0, unspent: 4 },
    TRANSFER: { recognized: 1, spent: 1, unspent: 0 },
    UNSTAKE_RELEASE: { recognized: 1, spent: 1, unspent: 0 },
    VOUCHER_BUY: { recognized: 2, spent: 0, unspent: 2 },
  });
});

test("M4 replay scan rejects tampered leaves against the committed note root", async () => {
  const { apiView } = await loadM4NoteScanFixture();
  const seedHex = Buffer.from(h2TestSecret(50)).toString("hex");
  const committedBlock = apiView.blocks.find((block) => block.leaves.length > 0);
  const corruptions = [
    { label: "deleted leaf", apply: (block) => block.leaves.splice(0, 1) },
    { label: "additional leaf", apply: (block) => block.leaves.push("1") },
    {
      label: "changed record commitment",
      apply: (block) => {
        block.newCommitments[0].commitment = "1";
      },
    },
    {
      label: "changed leaf commitment",
      apply: (block) => {
        block.leaves[0] = "1";
      },
    },
    {
      label: "changed state root sibling",
      apply: (block) => {
        block.stateRootGroupRoots.price = "00".repeat(32);
      },
    },
  ];
  for (const corruption of corruptions) {
    const changedBlock = structuredClone(committedBlock);
    corruption.apply(changedBlock);
    await assert.rejects(
      scanNotesForViewKeys({
        blocks: [changedBlock],
        viewKeys: [],
        seedHex,
        expectedStart: {
          height: committedBlock.height - 1,
          leafCount: committedBlock.firstLeafIndex,
          noteRoot: committedBlock.previousNoteRoot,
        },
      }),
      { code: "NOTE_SCAN_ROOT_MISMATCH" },
      corruption.label,
    );
  }
});

test("STAKE records extend refund identity scanning through the 25th UNSTAKE_RELEASE", async () => {
  const poseidon = await getPoseidon();
  const blocks = [];
  let refundPk25;
  for (let keyIndex = 1; keyIndex <= 25; keyIndex += 1) {
    const { refundSpendSecret } = await deriveRefundSpendSecretFromSeed({
      seedHex: TEST_VIEW_SEED_HEX,
      keyIndex,
    });
    const refundPk = String(poseidon([refundSpendSecret]));
    if (keyIndex === 25) refundPk25 = refundPk;
    blocks.push({
      height: keyIndex,
      firstLeafIndex: keyIndex - 1,
      leafCount: 1,
      leaves: [String(keyIndex)],
      newCommitments: [
        {
          leafIndex: keyIndex - 1,
          commitment: String(keyIndex),
          txid: keyIndex.toString(16).padStart(64, "0"),
          type: "STAKE",
          sourceData: { unstakeRefundPk: refundPk },
        },
      ],
    });
  }
  const txid = "ab".repeat(32);
  const stakeAtomic = "100000000000";
  const release = await deriveMarketNote({
    txid,
    lotIndex: 0,
    valueAtomic: stakeAtomic,
    ownerPk: refundPk25,
    domain: UNSTAKE_RHO_DOMAIN,
  });
  blocks.push({
    height: 26,
    firstLeafIndex: 25,
    leafCount: 1,
    leaves: [release.commitment],
    newCommitments: [
      {
        leafIndex: 25,
        commitment: release.commitment,
        txid,
        type: "UNSTAKE_RELEASE",
        sourceData: { unstakeRefundPk: refundPk25, stakeAtomic },
      },
    ],
  });
  const scan = await scanNotesForViewKeys({
    requireCommittedRoots: false,
    blocks,
    viewKeys: [],
    seedHex: TEST_VIEW_SEED_HEX,
  });
  assert.equal(scan.notes.at(-1).commitment, release.commitment);
  assert.equal(scan.notes.at(-1).kind, "UNSTAKE");
  assert.equal(scan.lastRefundKeyIndex, 45);
  assert.equal(
    await isOwnStake(
      { unstakeRefundPk: refundPk25 },
      {
        seedHex: TEST_VIEW_SEED_HEX,
        lastRefundKeyIndex: scan.lastRefundKeyIndex,
      },
    ),
    true,
  );
});
