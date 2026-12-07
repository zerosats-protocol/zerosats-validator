import test from "node:test";
import assert from "node:assert/strict";
import { Bytes } from "../../packages/zsat-core/src/encoding/bytes.mjs";
import { computeHbody } from "../../packages/zsat-core/src/encoding/hbody.mjs";
import { createMarketLedger } from "../../packages/zsat-core/src/state/market-ledger.mjs";
import { stateDigest } from "../../packages/zsat-core/src/state/market-state.mjs";
import {
  createNodeLedger,
  registerStakedNode,
  submitStakeDigest,
} from "../../packages/zsat-core/src/state/node-ledger.mjs";
import { processListingTransaction } from "../../packages/zsat-core/src/state/market-replay-listing.mjs";
import { processTransferTransaction } from "../../packages/zsat-core/src/state/market-replay-transfer.mjs";
import {
  associateNodeLedgerRootCache,
  invalidateStateRootV2Cache,
  markNodeLedgerStateKeyDirty,
} from "../../packages/zsat-core/src/state/state-root-v2-cache.mjs";
import { projectStakeForStateRoot } from "../../packages/zsat-core/src/state/state-root-projection.mjs";
import { createListingPayload, decodeMarketPayload } from "../src/market-payload.mjs";
import { NETWORK_MINT_PARAMETERS, UNSTAKE_RHO_DOMAIN } from "../../packages/zsat-core/src/params/consensus.mjs";

const STAKE_ATOMIC = "10000000000000";
const STAKE_HEIGHT = 1;
const PAYOUT_SCRIPT_HEX = `5120${"66".repeat(32)}`;
const STAKE_TXID = "77".repeat(32);
const FRESH_SETTLEMENT_FIELDS = Object.freeze({
  vouchersOwed: "0",
  vouchersSnapshot: "0",
  vouchersSettled: "0",
  vouchersPaid: "0",
});

function settlementFields(stake) {
  return {
    vouchersOwed: stake.vouchersOwed,
    vouchersSnapshot: stake.vouchersSnapshot,
    vouchersSettled: stake.vouchersSettled,
    vouchersPaid: stake.vouchersPaid,
  };
}

function createLedgers() {
  const ledger = createMarketLedger();
  const nodeLedger = createNodeLedger(
    {
      protocol: { network: "regtest" },
      nodes: {
        stake_atomic_zsat: STAKE_ATOMIC,
        unstake_delay_blocks: 2016,
        status_digest_interval_blocks: 144,
        unstake_rho_domain: String(UNSTAKE_RHO_DOMAIN),
      },
      market: { min_valid_nodes_to_open: 10, open_warmup_blocks: 144 },
    },
    {
      testConfiguration: {
        nodes: { minimumStakeAtomic: BigInt(STAKE_ATOMIC) },
        market: { minimumNodes: 10, warmupBlocks: 144 },
        mint: {
          maxShares: NETWORK_MINT_PARAMETERS.regtest.totalShares,
          lockDurationBlocks: NETWORK_MINT_PARAMETERS.regtest.durationBlocks,
        },
      },
    },
  );
  associateNodeLedgerRootCache(ledger, nodeLedger);
  return { ledger, nodeLedger };
}

function registerTestStake(nodeLedger) {
  const stake = registerStakedNode(nodeLedger, {
    stakeTxid: STAKE_TXID,
    stakeAtomic: STAKE_ATOMIC,
    nodePayoutScriptHex: PAYOUT_SCRIPT_HEX,
    nodeSignPk: "65".repeat(32),
    unstakeRefundPk: "3",
    unstakeRefundViewPkHex: "04".repeat(32),
    height: STAKE_HEIGHT,
    proofValid: true,
    ruleVersion: 1,
  });
  submitStakeDigest(nodeLedger, {
    stakeTxid: STAKE_TXID,
    height: STAKE_HEIGHT,
    currentHeight: STAKE_HEIGHT,
    stateRoot: "01".repeat(32),
    signatureValid: true,
    network: "regtest",
  });
  return stake;
}

// The incremental root (dirty stakes keys over the cached tree) must equal a full rebuild from the projected state.
function assertIncrementalRootMatchesFullRoot(ledger, nodeLedger) {
  const incrementalRoot = stateDigest(ledger, nodeLedger).stateRoot;
  invalidateStateRootV2Cache(ledger);
  const fullRoot = stateDigest(ledger, nodeLedger).stateRoot;
  assert.equal(incrementalRoot, fullRoot);
  return fullRoot;
}

async function confirmRelayedTransfer({ ledger, nodeLedger, creditsSpent }) {
  const output = { sats: 0, scriptHex: `5120${"11".repeat(32)}` };
  const envelopeHex = "010203";
  const ciphertextsHex = ["22".repeat(176), "33".repeat(176)];
  const hbody = computeHbody({
    outputs: [{ valueSats: output.sats, script: Bytes.from(output.scriptHex, "hex") }],
    envelope: Bytes.from(envelopeHex, "hex"),
    noteCiphertext: Bytes.concat(ciphertextsHex.map((ciphertext) => Bytes.from(ciphertext, "hex"))),
    relayNodePayoutScriptHex: PAYOUT_SCRIPT_HEX,
  });
  ledger.knownNoteRoots.add("note-root");
  const events = [];
  await processTransferTransaction({
    tx: { txid: "88".repeat(32), outputs: [output] },
    payload: {
      type: "TRANSFER",
      root: "note-root",
      creditsSpent,
      hbody: hbody.toString(),
      envelopeHex,
      ciphertextsHex,
      relayNodePayoutScriptHex: PAYOUT_SCRIPT_HEX,
    },
    block: { height: STAKE_HEIGHT + 1 },
    txIndex: 0,
    config: {},
    ledger,
    nodeLedger,
    verifyTransfer: async () => ({ valid: true, root: "note-root", nullifiers: [], outputCommitments: ["123"] }),
    events,
  });
  return events;
}

async function confirmRelayedList({ ledger, nodeLedger, creditsSpent }) {
  ledger.knownNoteRoots.add("1");
  ledger.circulatingAtomic = 1_000_000_000_000n;
  ledger.burnedAtomic = 0n;
  ledger.shieldedPoolAtomic = 1_000_000_000_000n;
  const outputs = [{ sats: 330, scriptHex: `5120${"93".repeat(32)}` }];
  const encoded = createListingPayload({
    shareTableAtomic: ["100000000000"],
    sharePricesSats: [120],
    anchorOutputIndexes: [0],
    outputs,
    sellerRefundPk: "123",
    sellerRefundViewPkHex: "94".repeat(32),
    sellerRecognitionCiphertextHex: "95".repeat(176),
    relayNodePayoutScriptHex: PAYOUT_SCRIPT_HEX,
    noteRoot: "1",
    currentPrice: 120,
    creditsSpent,
  });
  const events = [];
  await processListingTransaction({
    tx: { txid: "96".repeat(32), outputs },
    payload: decodeMarketPayload(encoded.payload),
    block: { height: STAKE_HEIGHT + 1 },
    txIndex: 0,
    config: {},
    ledger,
    nodeLedger,
    verifyListing: async () => ({ valid: true, nullifiers: [], outputCommitments: [] }),
    events,
    blockHash: "97".repeat(32),
    listingNodeCandidates: [],
    noNodePayoutScriptHex: `5120${"98".repeat(32)}`,
  });
  return events;
}

test("a freshly registered stake carries the four voucher settlement counters as decimal zero", () => {
  const { nodeLedger } = createLedgers();
  const stake = registerTestStake(nodeLedger);
  assert.deepEqual(settlementFields(stake), FRESH_SETTLEMENT_FIELDS);
  assert.deepEqual(settlementFields(nodeLedger.stakes.get(STAKE_TXID)), FRESH_SETTLEMENT_FIELDS);
});

test("a relayed TRANSFER with credits increments only vouchersOwed", async () => {
  const { ledger, nodeLedger } = createLedgers();
  const stake = registerTestStake(nodeLedger);
  const events = await confirmRelayedTransfer({ ledger, nodeLedger, creditsSpent: 3 });
  assert.equal(events[0].accepted, true, JSON.stringify(events[0]));
  assert.deepEqual(settlementFields(stake), { ...FRESH_SETTLEMENT_FIELDS, vouchersOwed: "3" });
});

test("a relayed LIST with credits increments only vouchersOwed", async () => {
  const { ledger, nodeLedger } = createLedgers();
  const stake = registerTestStake(nodeLedger);
  const events = await confirmRelayedList({ ledger, nodeLedger, creditsSpent: 2 });
  assert.equal(events[0].accepted, true, JSON.stringify(events[0]));
  assert.deepEqual(settlementFields(stake), { ...FRESH_SETTLEMENT_FIELDS, vouchersOwed: "2" });
});

test("full and incremental state roots agree after a STAKE and after a voucher credit", async () => {
  const { ledger, nodeLedger } = createLedgers();
  const emptyRoot = assertIncrementalRootMatchesFullRoot(ledger, nodeLedger);
  registerTestStake(nodeLedger);
  const stakedRoot = assertIncrementalRootMatchesFullRoot(ledger, nodeLedger);
  assert.equal(stakedRoot, "7ce1ff27086a6ac46c4d53d2a712fb4bb63e1e3004370a251bbff098659442d7");
  const events = await confirmRelayedTransfer({ ledger, nodeLedger, creditsSpent: 3 });
  assert.equal(events[0].accepted, true, JSON.stringify(events[0]));
  const creditedRoot = assertIncrementalRootMatchesFullRoot(ledger, nodeLedger);
  assert.notEqual(stakedRoot, emptyRoot);
  assert.notEqual(creditedRoot, stakedRoot);
  const stake = nodeLedger.stakes.get(STAKE_TXID);
  assert.deepEqual(settlementFields(projectStakeForStateRoot(stake)), {
    ...FRESH_SETTLEMENT_FIELDS,
    vouchersOwed: "3",
  });
  // Each later settlement counter is a leaf field on both paths: changing only it moves both roots identically.
  for (const field of ["vouchersSnapshot", "vouchersSettled", "vouchersPaid"]) {
    const rootBefore = stateDigest(ledger, nodeLedger).stateRoot;
    markNodeLedgerStateKeyDirty(nodeLedger, "stakes", STAKE_TXID);
    stake[field] = "1";
    const rootAfter = assertIncrementalRootMatchesFullRoot(ledger, nodeLedger);
    assert.notEqual(rootAfter, rootBefore, field);
  }
});
