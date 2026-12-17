import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { createValidatedTestConfiguration } from "../../../packages/zsat-core/src/testing/test-configuration.mjs";
import { replayMarketBlocksWithTestConfiguration } from "../../../packages/zsat-core/src/testing/market-replay.mjs";
import { verifyMintTransactionForTesting } from "../../../packages/zsat-core/src/testing/mint-verifier.mjs";
import { extractMarketBlocks } from "../../src/market-chain-replay.mjs";
import { claimOwnerProofVerifierFor } from "../../src/claim-owner-proof.mjs";
import {
  validateListingTerms,
  validateMultiListingBuyPayment,
  verifyListingProof,
  verifyStakeProof,
  verifyTransferProof,
} from "../../src/market-listing-verifier.mjs";
import { buildCommitmentSources } from "../../node-api/chain-follower.mjs";
import { notesScanView } from "../../node-api/views.mjs";
import { NOTE_TREE_DEPTH } from "../../../packages/zsat-core/src/params/consensus.mjs";
import { appendNoteTreeLeaves, noteTreeFrontierRoot } from "../../../packages/zsat-core/src/rules/note-tree.mjs";
import { ruleVersionsFor } from "../../../packages/zsat-core/src/params/rule-versions.mjs";

const defaultFixtureDirectory = resolve("fixtures/m4-one-fifth-v28");

export function collectReportNotes(value, notes = []) {
  if (Array.isArray(value)) {
    value.forEach((entry) => collectReportNotes(entry, notes));
  } else if (value !== null && typeof value === "object") {
    if (value.commitment !== undefined && value.ownerPk !== undefined) notes.push(value);
    Object.values(value).forEach((entry) => collectReportNotes(entry, notes));
  }
  return notes;
}

export function summarizeNoteSpendCounts(notesByType) {
  return Object.fromEntries(
    Object.entries(notesByType).map(([type, notes]) => [
      type,
      {
        recognized: notes.length,
        spent: notes.filter((note) => note.spent === true).length,
        unspent: notes.filter((note) => note.spent === false).length,
      },
    ]),
  );
}

export async function readM4Fixture(fixtureDirectory = defaultFixtureDirectory) {
  const config = JSON.parse(await readFile(`${fixtureDirectory}/config-mini.json`, "utf8"));
  const report = JSON.parse(await readFile(`${fixtureDirectory}/mini-chain-report.json`, "utf8"));
  const fileNames = (await readdir(fixtureDirectory)).filter((name) => /^chain-[0-9]{6}\.bin$/.test(name)).sort();
  const blocks = extractMarketBlocks(
    fileNames.map((name, height) => ({
      height,
      path: `${fixtureDirectory}/${name}`,
    })),
    config.protocol.bitcoin_regtest_genesis_hash,
  );
  return { config, report, blocks };
}

// The proof and rule callbacks the M4 v28 fixture replays with (claim-aware, test configuration). Shared with the
// scan-pages fixture, which follows the same chain through the node's chain follower.
export function m4ReplayCallbacks(config, testConfiguration) {
  const verificationKeyPath = resolve("build/transfer2x2-referral/verification_key.json");
  return {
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
      return terms.valid
        ? verifyListingProof({
            payload: context.payload,
            config,
            verificationKeyPath,
          })
        : terms;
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
  };
}

async function replayM4Blocks({ config, blocks }) {
  const testConfiguration = createValidatedTestConfiguration(config);
  const stateRootGroupRootsByHeight = new Map();
  const replay = await replayMarketBlocksWithTestConfiguration(
    {
      blocks,
      config,
      onStateRoot: (row) => stateRootGroupRootsByHeight.set(row.height, row.stateRootGroupRoots),
      ...m4ReplayCallbacks(config, testConfiguration),
    },
    testConfiguration,
  );
  return { ...replay, stateRootGroupRootsByHeight };
}

async function buildPublicBlockRecord({ blocks, replay }) {
  const events = replay.events.filter((event) => event.accepted === true);
  const transactions = blocks.flatMap((block) => block.transactions);
  const refunds = replay.ledger.refundLedger.map((refund) => ({
    listingTxid: String(refund.listingId).toLowerCase(),
    lotIndex: refund.lotIndex,
    spendingTxid: String(refund.spendingTxid).toLowerCase(),
    commitment: String(refund.commitment),
  }));
  const sources = buildCommitmentSources(
    events,
    refunds,
    transactions,
    replay.nodeLedger.stakes,
    replay.ledger.listings,
    { maxRuleVersion: ruleVersionsFor("regtest").maxSupportedVersion },
  );
  const leaves = replay.ledger.noteCommitments.map(String);
  const payloads = blocks.flatMap((block) =>
    block.transactions.flatMap((transaction) => {
      const payloadHex = transaction.marketPayloadHex ?? transaction.zsat_payload_hex;
      return typeof payloadHex === "string" && payloadHex.length > 0
        ? [
            {
              txid: String(transaction.txid).toLowerCase(),
              payloadHex: payloadHex.toLowerCase(),
            },
          ]
        : [];
    }),
  );
  const nullifiers = events.flatMap((event) => (event.nullifiers ?? []).map(String));
  const mints = mapMintRecords(events);
  const claims = mapClaimRecords(events);
  const blockRecord = {
    height: blocks.at(-1).height,
    firstLeafIndex: 0,
    leafCount: leaves.length,
    leaves,
    newCommitments: leaves.map((commitment, leafIndex) => ({
      leafIndex,
      commitment,
      ...(sources.get(commitment) ?? { txid: null, type: "UNKNOWN" }),
    })),
    payloads,
    refunds,
    nullifiers,
    mints,
    claims,
  };
  const blockHeightByTxid = new Map();
  // UNSTAKE_RELEASE uses the original STAKE txid for rho derivation, but its leaf is appended at release height.
  const releaseHeightByCommitment = new Map(
    events
      .filter((event) => event.type === "UNSTAKE_RELEASE")
      .map((event) => [String(event.noteCommitment), event.height]),
  );
  for (const block of blocks) {
    for (const transaction of block.transactions) {
      blockHeightByTxid.set(String(transaction.txid).toLowerCase(), block.height);
    }
  }
  const recordsByHeight = new Map();
  for (const block of blocks) {
    const blockTransactions = new Set(block.transactions.map((transaction) => String(transaction.txid).toLowerCase()));
    const blockCommitments = [];
    for (let leafIndex = 0; leafIndex < leaves.length; leafIndex += 1) {
      const commitment = leaves[leafIndex];
      const source = sources.get(commitment);
      const sourceHeight =
        releaseHeightByCommitment.get(commitment) ?? blockHeightByTxid.get(String(source?.txid ?? "").toLowerCase());
      if (sourceHeight !== block.height) continue;
      blockCommitments.push({ leafIndex, commitment, ...source });
    }
    const firstLeafIndex = blockCommitments[0]?.leafIndex ?? 0;
    recordsByHeight.set(block.height, {
      height: block.height,
      firstLeafIndex,
      leafCount: blockCommitments.length,
      leaves: blockCommitments.map((entry) => entry.commitment),
      newCommitments: blockCommitments,
      payloads: payloads.filter((entry) => blockTransactions.has(entry.txid)),
      refunds: refunds.filter((entry) => blockTransactions.has(entry.spendingTxid)),
      nullifiers: events
        .filter((event) => event.height === block.height)
        .flatMap((event) => (event.nullifiers ?? []).map(String)),
      mints: mints.filter((entry) => blockTransactions.has(entry.txid)),
      claims: claims.filter((entry) => blockTransactions.has(entry.txid)),
    });
  }
  let frontier = { leafCount: 0, frontier: Array(NOTE_TREE_DEPTH).fill(null) };
  const blockHashByHeight = new Map(
    blocks.map((block) => [block.height, String(block.hash ?? block.blockHash ?? "").toLowerCase()]),
  );
  let previousNoteRoot = String(await noteTreeFrontierRoot(frontier));
  for (const [height, record] of [...recordsByHeight.entries()].sort(([left], [right]) => left - right)) {
    record.firstLeafIndex = frontier.leafCount;
    record.frontier = frontier.frontier.slice();
    record.previousNoteRoot = previousNoteRoot;
    record.leafCount = record.leaves.length;
    record.newCommitments = record.newCommitments.map((entry, offset) => ({
      ...entry,
      leafIndex: frontier.leafCount + offset,
    }));
    if (record.leaves.length > 0) {
      frontier = await appendNoteTreeLeaves(frontier, record.leaves);
      previousNoteRoot = String(await noteTreeFrontierRoot(frontier));
    }
    record.noteRoot = previousNoteRoot;
    const stateRootRow = replay.stateRoots.find((row) => row.height === height);
    record.hash = blockHashByHeight.get(height) || stateRootRow?.blockHash;
    record.stateRoot = stateRootRow?.stateRoot;
    record.stateRootGroupRoots = replay.stateRootGroupRootsByHeight.get(height);
  }
  // B2: a scan page ends at SCAN_PAGE_BYTE_BUDGET and names nextHeight; follow the pages as a wallet does, so the view
  // holds every block of the chain.
  const snapshot = { height: blocks.at(-1).height, blockRecords: recordsByHeight };
  const apiView = { ...notesScanView(snapshot, { fromHeight: blocks[0].height, limit: blocks.length }) };
  while (apiView.nextHeight !== null) {
    const page = notesScanView(snapshot, { fromHeight: apiView.nextHeight, limit: blocks.length });
    apiView.blocks = [...apiView.blocks, ...page.blocks];
    apiView.nextHeight = page.nextHeight;
  }
  return { events, leaves, nullifiers, blockRecord, apiView };
}

function mapMintRecords(events) {
  return events
    .filter((event) => event.type === "MINT" && event.buyerPk !== undefined)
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
}

function mapClaimRecords(events) {
  return events
    .filter((event) => event.type === "CLAIM")
    .map((event) => ({
      txid: String(event.txid).toLowerCase(),
      entitlementIds: [...(event.records ?? [])].map(String),
      ...(event.claimNote ? { note: { ...event.claimNote } } : {}),
    }));
}

export async function loadM4NoteScanFixture({ fixtureDirectory = defaultFixtureDirectory } = {}) {
  const { config, report, blocks } = await readM4Fixture(fixtureDirectory);
  const replay = await replayM4Blocks({ config, blocks });
  const view = await buildPublicBlockRecord({ blocks, replay });
  return { report, blocks, replay, ...view };
}
