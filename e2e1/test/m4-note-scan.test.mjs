import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { createValidatedTestConfiguration } from "../../packages/zsat-core/src/testing/test-configuration.mjs";
import { replayMarketBlocksWithTestConfiguration } from "../../packages/zsat-core/src/testing/market-replay.mjs";
import { verifyMintTransactionForTesting } from "../../packages/zsat-core/src/testing/mint-verifier.mjs";
import { extractMarketBlocks } from "../src/market-chain-replay.mjs";
import { claimOwnerProofVerifierFor } from "../src/claim-owner-proof.mjs";
import {
  validateListingTerms,
  validateMultiListingBuyPayment,
  verifyListingProof,
  verifyStakeProof,
  verifyTransferProof,
} from "../src/market-listing-verifier.mjs";
import { computeNullifier, scanNotesForViewKeys } from "../src/market-settlement-browser.mjs";
import { buildCommitmentSources } from "../node-api/chain-follower.mjs";
import { h2TestSecret } from "../scripts/helpers/h2-test-secrets.mjs";
import { deriveBuyerOneTimeKeyFromSeed } from "../src/market-settlement-browser.mjs";
import { ruleVersionsFor } from "../../packages/zsat-core/src/params/rule-versions.mjs";

const fixtureDirectory = resolve("fixtures/m4-one-fifth-v28");

function collectReportNotes(value, path = "$", notes = []) {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => collectReportNotes(entry, `${path}[${index}]`, notes));
  } else if (value !== null && typeof value === "object") {
    if (value.commitment !== undefined && value.ownerPk !== undefined) {
      notes.push({ path, ...value });
    }
    for (const [key, entry] of Object.entries(value)) {
      collectReportNotes(entry, `${path}.${key}`, notes);
    }
  }
  return notes;
}

test("M4 v28 replay root is stable and every new commitment has a scanner method", async () => {
  const config = JSON.parse(await readFile(`${fixtureDirectory}/config-mini.json`, "utf8"));
  const report = JSON.parse(await readFile(`${fixtureDirectory}/mini-chain-report.json`, "utf8"));
  const allReportNotes = collectReportNotes(report);
  const canonicalReportNotes = allReportNotes.filter((note) => !note.path.startsWith("$.reorgs["));
  const fileNames = (await readdir(fixtureDirectory)).filter((name) => /^chain-[0-9]{6}\.bin$/.test(name)).sort();
  const blockFiles = fileNames.map((name, height) => ({
    height,
    path: `${fixtureDirectory}/${name}`,
  }));
  const blocks = extractMarketBlocks(blockFiles, config.protocol.bitcoin_regtest_genesis_hash);
  const testConfiguration = createValidatedTestConfiguration(config);
  const verificationKeyPath = resolve("build/transfer2x2-referral/verification_key.json");
  const replay = await replayMarketBlocksWithTestConfiguration(
    {
      blocks,
      config,
      claimAware: true,
      verifyClaimOwnerProof: claimOwnerProofVerifierFor("regtest"),
      verifyMint: async (context) =>
        verifyMintTransactionForTesting(
          {
            payload: Buffer.from(context.tx.zsat_payload_hex ?? context.tx.marketPayloadHex, "hex"),
            outputs: context.tx.outputs,
            config,
            mintedShares: context.mintedShares,
            mintSoldAtomic: context.mintSoldAtomic,
            txid: context.tx.txid,
            decodedPayload: context.payload,
            referralRewardOwnerPk: context.referralRewardOwnerPk,
          },
          testConfiguration,
        ),
      verifyStake: async (context) =>
        verifyStakeProof({ network: "regtest", payload: context.payload, verificationKeyPath }),
      verifyTransfer: async (context) =>
        verifyTransferProof({ network: "regtest", payload: context.payload, verificationKeyPath }),
      verifyListing: async (context) => {
        const terms = validateListingTerms({
          payload: context.payload,
          outputs: context.tx.outputs,
          config,
          listingHeight: context.block.height,
          allowedRefHeights: context.allowedRefHeights,
          priceAtRefHeight: context.priceAtRefHeight,
          ruleVersion: context.ruleVersion,
        });
        return terms.valid ? verifyListingProof({ payload: context.payload, config, verificationKeyPath }) : terms;
      },
      verifyMultiBuy: async (context) =>
        validateMultiListingBuyPayment({
          payload: context.payload,
          tx: context.tx,
          listings: context.listings,
          config,
          referralContext: context.referralContext,
          grossSats: context.grossSats,
        }),
    },
    testConfiguration,
  );

  assert.equal(replay.stateRoot, report.marketReplayStateRoot);

  const publicEvents = replay.events.map(({ outputCommitments, ...event }) => event);
  const transactions = blocks.flatMap((block) => block.transactions);
  const sources = buildCommitmentSources(
    publicEvents.filter((event) => event.accepted === true),
    replay.ledger.refundLedger,
    transactions,
    replay.nodeLedger.stakes,
    replay.ledger.listings,
    { maxRuleVersion: ruleVersionsFor("regtest").maxSupportedVersion },
  );
  const leaves = replay.ledger.noteCommitments.map(String);
  const newCommitments = leaves.map((commitment, leafIndex) => ({
    leafIndex,
    commitment,
    ...(sources.get(commitment) ?? { txid: null, type: "UNKNOWN" }),
  }));
  const payloads = blocks.flatMap((block) =>
    block.transactions.flatMap((transaction) => {
      const payloadHex = transaction.marketPayloadHex ?? transaction.zsat_payload_hex;
      return typeof payloadHex === "string" && payloadHex.length > 0
        ? [{ txid: String(transaction.txid).toLowerCase(), payloadHex: payloadHex.toLowerCase() }]
        : [];
    }),
  );
  const nullifiers = replay.events
    .filter((event) => event.accepted === true)
    .flatMap((event) => (event.nullifiers ?? []).map(String));
  const mints = replay.events
    .filter((event) => event.type === "MINT" && event.accepted === true && event.buyerPk !== undefined)
    .map((event) => ({
      txid: String(event.txid).toLowerCase(),
      buyerPk: String(event.buyerPk),
      rewardOwnerPk: event.rewardOwnerPk == null ? null : String(event.rewardOwnerPk),
      rewardRole: event.rewardRole ?? null,
      rewardValueAtomic: event.rewardValueAtomic == null ? null : String(event.rewardValueAtomic),
      rewardCredits: event.rewardCredits == null ? null : String(event.rewardCredits),
      shares: String(event.mintedShares),
      stage: event.stage,
      totalPriceSats: String(event.totalPriceSats),
      allocatedAtomic: String(event.allocatedAtomic),
      entitlementIds: [...(event.entitlementIds ?? [])].map(String),
    }));
  const claims = replay.events
    .filter((event) => event.type === "CLAIM" && event.accepted === true)
    .map((event) => ({
      txid: String(event.txid).toLowerCase(),
      entitlementIds: [...(event.records ?? [])].map(String),
      ...(event.claimNote ? { note: { ...event.claimNote } } : {}),
    }));
  const refunds = replay.ledger.refundLedger.map((refund) => ({
    listingTxid: String(refund.listingId).toLowerCase(),
    lotIndex: refund.lotIndex,
    spendingTxid: String(refund.spendingTxid).toLowerCase(),
    commitment: String(refund.commitment),
  }));
  const seedHex = Buffer.from(h2TestSecret(50)).toString("hex");
  const reportNoteByCommitment = new Map(canonicalReportNotes.map((note) => [String(note.commitment), note]));
  const buyerKeyIndexByOwner = new Map();
  for (let keyIndex = 10_000; keyIndex < 11_000; keyIndex += 1) {
    const buyerKey = await deriveBuyerOneTimeKeyFromSeed({ seedHex, keyIndex });
    buyerKeyIndexByOwner.set(String(buyerKey.buyerPk), keyIndex);
  }
  const claimsWithKeyIndexes = claims.map((claim) => {
    const reportNote = reportNoteByCommitment.get(String(claim.note?.commitment));
    const buyerKeyIndex = reportNote ? buyerKeyIndexByOwner.get(String(reportNote.ownerPk)) : undefined;
    return claim.note && buyerKeyIndex !== undefined ? { ...claim, note: { ...claim.note, buyerKeyIndex } } : claim;
  });
  const txHeight = new Map();
  for (const block of blocks) {
    for (const transaction of block.transactions) {
      txHeight.set(String(transaction.txid).toLowerCase(), block.height);
    }
  }
  // Release leaves use their stake txid for rho derivation while landing at the later release height.
  const releaseHeight = new Map(
    publicEvents
      .filter((event) => event.type === "UNSTAKE_RELEASE" && event.accepted === true)
      .map((event) => [String(event.noteCommitment), event.height]),
  );
  const scanBlocks = blocks.map((block) => {
    const txids = new Set(block.transactions.map((transaction) => String(transaction.txid).toLowerCase()));
    const blockCommitments = newCommitments.filter((entry) => {
      const sourceHeight = releaseHeight.get(entry.commitment) ?? txHeight.get(String(entry.txid ?? "").toLowerCase());
      return sourceHeight === block.height;
    });
    const firstLeafIndex = blockCommitments[0]?.leafIndex ?? 0;
    return {
      height: block.height,
      firstLeafIndex,
      leafCount: blockCommitments.length,
      leaves: blockCommitments.map((entry) => entry.commitment),
      newCommitments: blockCommitments,
      payloads: payloads.filter((entry) => txids.has(entry.txid)),
      nullifiers: replay.events
        .filter((event) => event.accepted === true && event.height === block.height)
        .flatMap((event) => (event.nullifiers ?? []).map(String)),
      mints: mints.filter((entry) => txids.has(entry.txid)),
      claims: claimsWithKeyIndexes.filter((entry) => txids.has(entry.txid)),
      refunds: refunds.filter((entry) => txids.has(entry.spendingTxid)),
    };
  });
  const scan = await scanNotesForViewKeys({
    requireCommittedRoots: false,
    blocks: scanBlocks,
    viewKeys: [],
    seedHex,
  });

  assert.equal(newCommitments.length, replay.ledger.noteCommitments.length);
  assert.equal(scanBlocks.flatMap((block) => block.newCommitments).length, replay.ledger.noteCommitments.length);
  assert.equal(scan.unrecognizedCommitmentCount, 0);
  const spentNullifiers = new Set(nullifiers);
  const scannedByCommitment = new Map(scan.notes.map((note) => [String(note.commitment), note]));
  const reorgReportNotes = allReportNotes.filter((note) => note.path.startsWith("$.reorgs["));
  assert.equal(reorgReportNotes.length, 2);
  for (const note of reorgReportNotes) {
    // The fixture's outputNote is branch B's accepted replacement output, not branch A's invalidated output.
    assert.equal(leaves.includes(String(note.commitment)), true, `${note.path} replacement note must be canonical`);
    const reorg = report.reorgs[Number(note.path.match(/\[(\d+)\]/)?.[1])];
    assert.equal(
      transactions.some((transaction) => transaction.txid === reorg.branchATxid),
      false,
    );
    assert.equal(
      transactions.some((transaction) => transaction.txid === reorg.branchBTxid),
      true,
    );
  }
  const reproducibleClaimNotes = canonicalReportNotes.filter(
    (note) => note.path.startsWith("$.claimBatches[") && buyerKeyIndexByOwner.has(String(note.ownerPk)),
  );
  for (const expectedNote of reproducibleClaimNotes) {
    const scannedNote = scannedByCommitment.get(String(expectedNote.commitment));
    assert.ok(scannedNote, `${expectedNote.path} should be found using the generated test seed`);
    assert.equal(String(scannedNote.value), String(expectedNote.valueAtomic), expectedNote.path);
    const expectedNullifier = await computeNullifier(expectedNote, expectedNote.spendSecret);
    assert.equal(scannedNote.spent, spentNullifiers.has(expectedNullifier), expectedNote.path);
  }

  assert.equal(allReportNotes.length, 22);
  assert.equal(canonicalReportNotes.length, 20);
  assert.equal(canonicalReportNotes.filter((note) => note.spendSecret !== undefined).length, 15);
  assert.equal(canonicalReportNotes.filter((note) => note.spendSecret === undefined).length, 5);
  const replayCommitments = new Set(leaves);
  const spentReportNotePaths = [];
  const unspentReportNotePaths = [];
  for (const note of canonicalReportNotes) {
    assert.equal(replayCommitments.has(String(note.commitment)), true, note.path);
    if (note.spendSecret === undefined) continue;
    const nullifier = await computeNullifier(note, note.spendSecret);
    if (spentNullifiers.has(nullifier)) {
      spentReportNotePaths.push(note.path);
    } else {
      unspentReportNotePaths.push(note.path);
    }
  }
  assert.deepEqual(spentReportNotePaths, [
    "$.claimBatches[0]",
    "$.claimBatches[1]",
    "$.claimBatches[4]",
    "$.claimBatches[5]",
    "$.claimBatches[6]",
    "$.claimBatches[7]",
    "$.claimBatches[8]",
    "$.claimBatches[9]",
    "$.claimBatches[10]",
    "$.claimBatches[11]",
    "$.claimBatches[14]",
    "$.coverage.referrerGraceBuys.insideGrace.buyerNote",
    "$.coverage.referrerGraceBuys.outsideGrace.buyerNote",
  ]);
  assert.deepEqual(unspentReportNotePaths, ["$.claimBatches[2]", "$.claimBatches[3]"]);
});
