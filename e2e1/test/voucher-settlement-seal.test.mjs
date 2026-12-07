import test from "node:test";
import assert from "node:assert/strict";
import {
  buildVoucherSettlementRecord,
  compareSettlementScriptHex,
  encodeVoucherSettlementListPart,
  voucherSettlementAmountSats,
  voucherSettlementListHash,
} from "../../packages/zsat-core/src/rules/voucher-settlement-list.mjs";
import { createMarketLedger } from "../../packages/zsat-core/src/state/market-ledger.mjs";
import { stateDigest } from "../../packages/zsat-core/src/state/market-state.mjs";
import {
  completeMaturedUnstakes,
  createNodeLedger,
  registerStakedNode,
  requestNodeUnstake,
  submitStakeDigest,
} from "../../packages/zsat-core/src/state/node-ledger.mjs";
import { accountVoucherCredits } from "../../packages/zsat-core/src/state/market-voucher-accounting.mjs";
import { applyVoucherSettlementBlockEnd } from "../../packages/zsat-core/src/state/voucher-settlement-seal.mjs";
import { replayMarketBlocksWithTestConfiguration } from "../../packages/zsat-core/src/testing/market-replay.mjs";
import { createMarketChainStateForTesting } from "../../packages/zsat-core/src/testing/market-chain-state.mjs";
import { createValidatedTestConfiguration } from "../../packages/zsat-core/src/testing/test-configuration.mjs";
import config from "../config.json" with { type: "json" };
import { hashSparseMapV2 } from "../../packages/zsat-core/src/state/state-root-v2.mjs";
import {
  associateNodeLedgerRootCache,
  invalidateStateRootV2Cache,
  markNodeLedgerStateKeyDirty,
  stateRootV2CacheFor,
} from "../../packages/zsat-core/src/state/state-root-v2-cache.mjs";
import {
  beginMarketBlockUndoScope,
  finishMarketBlockUndo,
  restoreMarketUndoRecord,
} from "../../packages/zsat-core/src/state/market-undo.mjs";
import {
  NETWORK_MINT_PARAMETERS,
  UNSTAKE_RHO_DOMAIN,
  VOUCHER_SETTLEMENT_EXCLUDED_REASONS,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { replayMarketBlocks } from "../../packages/zsat-core/src/state/market-replay.mjs";
import { createMarketChainState } from "../../packages/zsat-core/src/state/market-chain-state.mjs";
import signetConfig from "../config.signet.json" with { type: "json" };

const P2WPKH_11 = `0014${"11".repeat(20)}`;
const P2TR_22 = `5120${"22".repeat(32)}`;
const P2TR_33 = `5120${"33".repeat(32)}`;

function txid(byteHex) {
  return byteHex.repeat(32);
}

const STAKE_ATOMIC = "10000000000000";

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

// The incremental root (dirty keys over the cached trees) must equal a full rebuild from the projected state.
function assertIncrementalRootMatchesFullRoot(ledger, nodeLedger) {
  const incrementalRoot = stateDigest(ledger, nodeLedger).stateRoot;
  invalidateStateRootV2Cache(ledger);
  const fullRoot = stateDigest(ledger, nodeLedger).stateRoot;
  assert.equal(incrementalRoot, fullRoot);
  return fullRoot;
}

function groupRoot(ledger, group) {
  return stateRootV2CacheFor(ledger).groupRoots[group];
}

// ---- List encoding and record building (rules/voucher-settlement-list.mjs) ----

test("a two-entry part has a pinned encoding and listHash", () => {
  const part = {
    period: 2,
    partIndex: 0,
    entries: [
      { scriptHex: P2WPKH_11, vouchers: "3", amountSats: "14700" },
      { scriptHex: P2TR_22, vouchers: "1", amountSats: "4700" },
    ],
  };
  assert.equal(
    encodeVoucherSettlementListPart(part).toString("hex"),
    // domain || u32le period 2 || u32le part 0 || u32le count 2
    "5a5341542d564f55434845522d534554544c454d454e542d4c4953542d763100020000000000000002000000" +
      // u16le 22 || P2WPKH script || u32le 3 || u64le 14,700
      "160000141111111111111111111111111111111111111111030000006c39000000000000" +
      // u16le 34 || P2TR script || u32le 1 || u64le 4,700
      "220051202222222222222222222222222222222222222222222222222222222222222222010000005c12000000000000",
  );
  assert.equal(voucherSettlementListHash(part), "e88093cdcc28db131e5fc19bca4aad7cef41da92e6b650a21df8061722e717a9");
});

test("entry amount is N x 5000 - 300 sats and N below one is refused", () => {
  assert.equal(voucherSettlementAmountSats(1n), 4_700n);
  assert.equal(voucherSettlementAmountSats(7n), 34_700n);
  assert.throws(() => voucherSettlementAmountSats(0n), RangeError);
});

test("script order is raw byte order with the shorter script first on an equal prefix", () => {
  assert.equal(compareSettlementScriptHex("0014aa", "0014ab"), -1);
  assert.equal(compareSettlementScriptHex("0014", "0014aa"), -1);
  assert.equal(compareSettlementScriptHex("0014aa", "0014"), 1);
  assert.equal(compareSettlementScriptHex("5120", "5120"), 0);
  assert.equal(compareSettlementScriptHex(P2TR_22, P2WPKH_11), 1);
});

test("two stakes on one script merge into one entry with details sorted by stakeTxid", () => {
  const record = buildVoucherSettlementRecord({
    period: 1,
    sealHeight: 1008,
    snapshotHeight: 1003,
    stakeDeltas: [
      { stakeTxid: txid("bb"), scriptHex: P2TR_22, vouchers: 2n },
      { stakeTxid: txid("cc"), scriptHex: P2WPKH_11, vouchers: 1n },
      { stakeTxid: txid("aa"), scriptHex: P2TR_22, vouchers: 3n },
    ],
  });
  const entries = [
    {
      scriptHex: P2WPKH_11,
      vouchers: "1",
      amountSats: "4700",
      stakes: [{ stakeTxid: txid("cc"), vouchers: "1" }],
    },
    {
      scriptHex: P2TR_22,
      vouchers: "5",
      amountSats: "24700",
      stakes: [
        { stakeTxid: txid("aa"), vouchers: "3" },
        { stakeTxid: txid("bb"), vouchers: "2" },
      ],
    },
  ];
  assert.deepEqual(record, {
    version: 1,
    period: 1,
    sealHeight: 1008,
    snapshotHeight: 1003,
    parts: [
      {
        partIndex: 0,
        listHash: voucherSettlementListHash({
          period: 1,
          partIndex: 0,
          entries,
        }),
        entries,
        paid: false,
        paidTxid: null,
        paidHeight: null,
      },
    ],
    excluded: [],
  });
});

test("a period without new vouchers seals an empty record", () => {
  assert.deepEqual(
    buildVoucherSettlementRecord({
      period: 3,
      sealHeight: 3024,
      snapshotHeight: 3019,
      stakeDeltas: [],
    }),
    {
      version: 1,
      period: 3,
      sealHeight: 3024,
      snapshotHeight: 3019,
      parts: [],
      excluded: [],
    },
  );
});

test("a non-allowed script or a u32 overflow is excluded, sorted by script bytes", () => {
  assert.deepEqual(VOUCHER_SETTLEMENT_EXCLUDED_REASONS, {
    PAYOUT_SCRIPT_NOT_ALLOWED: "PAYOUT_SCRIPT_NOT_ALLOWED",
    VOUCHER_COUNT_EXCEEDS_U32: "VOUCHER_COUNT_EXCEEDS_U32",
  });
  const record = buildVoucherSettlementRecord({
    period: 1,
    sealHeight: 1008,
    snapshotHeight: 1003,
    stakeDeltas: [
      { stakeTxid: txid("01"), scriptHex: P2TR_33, vouchers: 0x1_0000_0000n },
      { stakeTxid: txid("02"), scriptHex: "6a0102", vouchers: 4n },
      { stakeTxid: txid("03"), scriptHex: P2TR_22, vouchers: 0xffff_ffffn },
    ],
  });
  assert.deepEqual(record.excluded, [
    {
      scriptHex: P2TR_33,
      vouchers: "4294967296",
      reason: VOUCHER_SETTLEMENT_EXCLUDED_REASONS.VOUCHER_COUNT_EXCEEDS_U32,
    },
    {
      scriptHex: "6a0102",
      vouchers: "4",
      reason: VOUCHER_SETTLEMENT_EXCLUDED_REASONS.PAYOUT_SCRIPT_NOT_ALLOWED,
    },
  ]);
  assert.equal(record.parts.length, 1);
  assert.deepEqual(
    record.parts[0].entries.map(({ scriptHex, vouchers, amountSats }) => ({
      scriptHex,
      vouchers,
      amountSats,
    })),
    [
      {
        scriptHex: P2TR_22,
        vouchers: "4294967295",
        amountSats: "21474836474700",
      },
    ],
  );
});

test("more than 200 entries split into parts of 200 in script order", () => {
  const stakeDeltas = [];
  for (let index = 0; index < 201; index += 1) {
    const scriptByte = index.toString(16).padStart(4, "0");
    stakeDeltas.push({
      stakeTxid: scriptByte.repeat(16),
      scriptHex: `5120${scriptByte.repeat(16)}`,
      vouchers: 1n,
    });
  }
  const record = buildVoucherSettlementRecord({
    period: 4,
    sealHeight: 4032,
    snapshotHeight: 4027,
    stakeDeltas: [...stakeDeltas].reverse(),
  });
  assert.deepEqual(
    record.parts.map((part) => [part.partIndex, part.entries.length]),
    [
      [0, 200],
      [1, 1],
    ],
  );
  assert.equal(record.parts[0].entries[0].scriptHex, `5120${"0000".repeat(16)}`);
  assert.equal(record.parts[0].entries[199].scriptHex, `5120${"00c7".repeat(16)}`);
  assert.equal(record.parts[1].entries[0].scriptHex, `5120${"00c8".repeat(16)}`);
  assert.equal(
    record.parts[1].listHash,
    voucherSettlementListHash({
      period: 4,
      partIndex: 1,
      entries: record.parts[1].entries,
    }),
  );
  assert.notEqual(record.parts[0].listHash, record.parts[1].listHash);
});

// ---- The voucher-settlements state-root group (state-root-v2.mjs) ----

const EMPTY_VOUCHER_SETTLEMENTS_ROOT = "c52c0d5461606ee37551bb90a3247b9bcfbe1526ea633331ef1325039546c43e";

test("the voucher-settlements group is a sparse group with a pinned empty root", () => {
  assert.equal(hashSparseMapV2("voucher-settlements", []).toString("hex"), EMPTY_VOUCHER_SETTLEMENTS_ROOT);
  const { ledger, nodeLedger } = createLedgers();
  assertIncrementalRootMatchesFullRoot(ledger, nodeLedger);
  assert.equal(groupRoot(ledger, "voucher-settlements"), EMPTY_VOUCHER_SETTLEMENTS_ROOT);
  assert.equal(Object.keys(stateRootV2CacheFor(ledger).groupRoots).at(-1), "voucher-settlements");
});

test("a period record is a voucher-settlements leaf on both root paths and block undo removes it", () => {
  const { ledger, nodeLedger } = createLedgers();
  const emptyRoot = assertIncrementalRootMatchesFullRoot(ledger, nodeLedger);
  const record = buildVoucherSettlementRecord({
    period: 1,
    sealHeight: 1008,
    snapshotHeight: 1003,
    stakeDeltas: [],
  });
  const undo = beginMarketBlockUndoScope(ledger, nodeLedger, 1008);
  markNodeLedgerStateKeyDirty(nodeLedger, "voucher-settlements", 1);
  nodeLedger.voucherSettlements.set(1, record);
  finishMarketBlockUndo(ledger);
  const sealedRoot = assertIncrementalRootMatchesFullRoot(ledger, nodeLedger);
  assert.notEqual(sealedRoot, emptyRoot);
  assert.equal(
    groupRoot(ledger, "voucher-settlements"),
    hashSparseMapV2("voucher-settlements", [[1, record]]).toString("hex"),
  );
  restoreMarketUndoRecord(ledger, nodeLedger, undo);
  assert.equal(nodeLedger.voucherSettlements.size, 0);
  assert.equal(assertIncrementalRootMatchesFullRoot(ledger, nodeLedger), emptyRoot);
});

// ---- Snapshot and seal at the end of a block (state/voucher-settlement-seal.mjs) ----

// Regtest M = 0: period 1 snapshots at T_1 = 1003 and seals at S_1 = 1008; period 2 at 2011 and 2016.
const REGTEST_M = 0;
const STAKE_A = txid("a1");
const STAKE_B = txid("b2");

function registerStake(nodeLedger, stakeTxid, scriptHex, height) {
  return registerStakedNode(nodeLedger, {
    stakeTxid,
    stakeAtomic: STAKE_ATOMIC,
    nodePayoutScriptHex: scriptHex,
    nodeSignPk: "65".repeat(32),
    unstakeRefundPk: "3",
    unstakeRefundViewPkHex: "04".repeat(32),
    height,
    proofValid: true,
    ruleVersion: 1,
  });
}

// A relay credit as LIST/TRANSFER books it: the node needs a recent DIGEST to be a valid market node.
function creditVouchers(ledger, nodeLedger, { stakeTxid, height, vouchers }) {
  submitStakeDigest(nodeLedger, {
    stakeTxid,
    height,
    currentHeight: height,
    stateRoot: "01".repeat(32),
    signatureValid: true,
    network: "regtest",
  });
  const stake = nodeLedger.stakes.get(stakeTxid);
  const credited = accountVoucherCredits({
    ledger,
    nodeLedger,
    payoutScriptHex: stake.nodePayoutScriptHex,
    height,
    creditsSpent: vouchers,
  });
  assert.equal(credited, true);
}

// One block: its transactions, then the end-of-block settlement step, under one undo record. Returns the root after
// checking the incremental root against a full rebuild.
async function runBlock(ledger, nodeLedger, height, transactions = async () => {}) {
  beginMarketBlockUndoScope(ledger, nodeLedger, height);
  await transactions();
  const settlement = applyVoucherSettlementBlockEnd(nodeLedger, { height, mintStartHeight: REGTEST_M });
  finishMarketBlockUndo(ledger);
  return { settlement, root: assertIncrementalRootMatchesFullRoot(ledger, nodeLedger) };
}

function rollbackAbove(ledger, nodeLedger, height) {
  while ((ledger.__marketUndoHistory ?? []).at(-1)?.height > height) {
    restoreMarketUndoRecord(ledger, nodeLedger, ledger.__marketUndoHistory.at(-1));
  }
  return assertIncrementalRootMatchesFullRoot(ledger, nodeLedger);
}

function counters(nodeLedger, stakeTxid) {
  const stake = nodeLedger.stakes.get(stakeTxid);
  return [stake.vouchersOwed, stake.vouchersSnapshot, stake.vouchersSettled, stake.vouchersPaid];
}

function entrySummary(record) {
  return record.parts.flatMap((part) =>
    part.entries.map(({ scriptHex, vouchers, amountSats, stakes }) => ({ scriptHex, vouchers, amountSats, stakes })),
  );
}

async function stakeAtGenesis() {
  const { ledger, nodeLedger } = createLedgers();
  await runBlock(ledger, nodeLedger, 0, async () => registerStake(nodeLedger, STAKE_A, P2TR_22, 0));
  return { ledger, nodeLedger };
}

test("a credit in block T_k is in period k and a credit in block T_k + 1 is in period k + 1", async () => {
  const { ledger, nodeLedger } = await stakeAtGenesis();
  await runBlock(ledger, nodeLedger, 1003, async () =>
    creditVouchers(ledger, nodeLedger, { stakeTxid: STAKE_A, height: 1003, vouchers: 2 }),
  );
  assert.deepEqual(counters(nodeLedger, STAKE_A), ["2", "2", "0", "0"]);
  await runBlock(ledger, nodeLedger, 1004, async () =>
    creditVouchers(ledger, nodeLedger, { stakeTxid: STAKE_A, height: 1004, vouchers: 3 }),
  );
  const { settlement: seal1 } = await runBlock(ledger, nodeLedger, 1008);
  assert.equal(seal1.sealPeriod, 1);
  assert.deepEqual(counters(nodeLedger, STAKE_A), ["5", "2", "2", "0"]);
  assert.deepEqual(entrySummary(seal1.record), [
    { scriptHex: P2TR_22, vouchers: "2", amountSats: "9700", stakes: [{ stakeTxid: STAKE_A, vouchers: "2" }] },
  ]);
  assert.equal(seal1.record.sealHeight, 1008);
  assert.equal(seal1.record.snapshotHeight, 1003);
  await runBlock(ledger, nodeLedger, 2011);
  const { settlement: seal2 } = await runBlock(ledger, nodeLedger, 2016);
  assert.deepEqual(counters(nodeLedger, STAKE_A), ["5", "5", "5", "0"]);
  assert.deepEqual(entrySummary(seal2.record), [
    { scriptHex: P2TR_22, vouchers: "3", amountSats: "14700", stakes: [{ stakeTxid: STAKE_A, vouchers: "3" }] },
  ]);
  assert.deepEqual([...nodeLedger.voucherSettlements.keys()].sort(), [1, 2]);
});

test("a period without new vouchers seals an empty record and dirties only its own key", async () => {
  const { ledger, nodeLedger } = await stakeAtGenesis();
  beginMarketBlockUndoScope(ledger, nodeLedger, 1003);
  applyVoucherSettlementBlockEnd(nodeLedger, { height: 1003, mintStartHeight: REGTEST_M });
  finishMarketBlockUndo(ledger);
  const dirtyAfterSnapshot = stateRootV2CacheFor(ledger).dirtySparseKeys ?? {};
  assert.equal(dirtyAfterSnapshot.stakes?.size ?? 0, 0);
  beginMarketBlockUndoScope(ledger, nodeLedger, 1008);
  const { record } = applyVoucherSettlementBlockEnd(nodeLedger, { height: 1008, mintStartHeight: REGTEST_M });
  finishMarketBlockUndo(ledger);
  const dirtyAfterSeal = stateRootV2CacheFor(ledger).dirtySparseKeys;
  assert.equal(dirtyAfterSeal.stakes?.size ?? 0, 0);
  assert.deepEqual([...dirtyAfterSeal["voucher-settlements"].values()], [1]);
  assert.deepEqual(record, {
    version: 1,
    period: 1,
    sealHeight: 1008,
    snapshotHeight: 1003,
    parts: [],
    excluded: [],
  });
  assertIncrementalRootMatchesFullRoot(ledger, nodeLedger);
});

test("no snapshot or seal happens below the network mintStartHeight", () => {
  const { nodeLedger } = createLedgers();
  const testM = 5_000;
  for (const height of [0, 1003, 1008, 4_999, 5_000, 6_002]) {
    assert.deepEqual(applyVoucherSettlementBlockEnd(nodeLedger, { height, mintStartHeight: testM }), {
      snapshotPeriod: null,
      sealPeriod: null,
      record: null,
    });
  }
  assert.equal(applyVoucherSettlementBlockEnd(nodeLedger, { height: 6_003, mintStartHeight: testM }).snapshotPeriod, 1);
  const { record } = applyVoucherSettlementBlockEnd(nodeLedger, { height: 6_008, mintStartHeight: testM });
  assert.deepEqual([record.period, record.sealHeight, record.snapshotHeight], [1, 6_008, 6_003]);
  assert.deepEqual([...nodeLedger.voucherSettlements.keys()], [1]);
});

test("STAKE enforces allowed payout scripts, so a sealed record's excluded list stays empty", async () => {
  const { ledger, nodeLedger } = await stakeAtGenesis();
  assert.throws(() => registerStake(nodeLedger, STAKE_B, "6a0102", 1), {
    name: "TypeError",
    message: "node payout script must be standard-length hex",
  });
  assert.equal(nodeLedger.stakes.has(STAKE_B), false);
  await runBlock(ledger, nodeLedger, 1000, async () =>
    creditVouchers(ledger, nodeLedger, { stakeTxid: STAKE_A, height: 1000, vouchers: 1 }),
  );
  await runBlock(ledger, nodeLedger, 1003);
  const { settlement } = await runBlock(ledger, nodeLedger, 1008);
  assert.deepEqual(settlement.record.excluded, []);
  assert.equal(entrySummary(settlement.record).length, 1);
});

test("rolling back across T_k but not S_k restores the snapshot counter and root", async () => {
  const { ledger, nodeLedger } = await stakeAtGenesis();
  const { root: rootAt1002 } = await runBlock(ledger, nodeLedger, 1002, async () =>
    creditVouchers(ledger, nodeLedger, { stakeTxid: STAKE_A, height: 1002, vouchers: 4 }),
  );
  const { root: rootAt1003 } = await runBlock(ledger, nodeLedger, 1003);
  assert.notEqual(rootAt1003, rootAt1002);
  await runBlock(ledger, nodeLedger, 1004);
  assert.deepEqual(counters(nodeLedger, STAKE_A), ["4", "4", "0", "0"]);
  assert.equal(rollbackAbove(ledger, nodeLedger, 1002), rootAt1002);
  assert.deepEqual(counters(nodeLedger, STAKE_A), ["4", "0", "0", "0"]);
  // The replacement branch credits one more voucher in block 1003, so the snapshot takes 5.
  await runBlock(ledger, nodeLedger, 1003, async () =>
    creditVouchers(ledger, nodeLedger, { stakeTxid: STAKE_A, height: 1003, vouchers: 1 }),
  );
  const { settlement } = await runBlock(ledger, nodeLedger, 1008);
  assert.deepEqual(entrySummary(settlement.record)[0].vouchers, "5");
});

test("rolling back across S_k removes the record and the settled counter", async () => {
  const { ledger, nodeLedger } = await stakeAtGenesis();
  await runBlock(ledger, nodeLedger, 1001, async () =>
    creditVouchers(ledger, nodeLedger, { stakeTxid: STAKE_A, height: 1001, vouchers: 6 }),
  );
  await runBlock(ledger, nodeLedger, 1003);
  const { root: rootAt1007 } = await runBlock(ledger, nodeLedger, 1007);
  const { root: sealedRoot } = await runBlock(ledger, nodeLedger, 1008);
  assert.deepEqual(counters(nodeLedger, STAKE_A), ["6", "6", "6", "0"]);
  assert.equal(rollbackAbove(ledger, nodeLedger, 1007), rootAt1007);
  assert.equal(nodeLedger.voucherSettlements.has(1), false);
  assert.deepEqual(counters(nodeLedger, STAKE_A), ["6", "6", "0", "0"]);
  const { root: resealedRoot } = await runBlock(ledger, nodeLedger, 1008);
  assert.equal(resealedRoot, sealedRoot);
});

test("credits, a STAKE and an UNSTAKE completion between T_k and S_k, with rollback", async () => {
  const { ledger, nodeLedger } = await stakeAtGenesis();
  // Stake A: 5 vouchers in period 1, then an UNSTAKE request at 1005 that matures at 3021, between T_3 and S_3.
  await runBlock(ledger, nodeLedger, 1000, async () =>
    creditVouchers(ledger, nodeLedger, { stakeTxid: STAKE_A, height: 1000, vouchers: 5 }),
  );
  await runBlock(ledger, nodeLedger, 1003);
  // Between T_1 and S_1: a credit to A and a new STAKE B with its own credit; both belong to period 2.
  await runBlock(ledger, nodeLedger, 1004, async () => {
    creditVouchers(ledger, nodeLedger, { stakeTxid: STAKE_A, height: 1004, vouchers: 2 });
    registerStake(nodeLedger, STAKE_B, P2WPKH_11, 1004);
  });
  await runBlock(ledger, nodeLedger, 1005, async () => {
    creditVouchers(ledger, nodeLedger, { stakeTxid: STAKE_B, height: 1005, vouchers: 7 });
    requestNodeUnstake(nodeLedger, { stakeTxid: STAKE_A, height: 1005, signatureValid: true });
  });
  const { settlement: seal1 } = await runBlock(ledger, nodeLedger, 1008);
  assert.deepEqual(entrySummary(seal1.record), [
    { scriptHex: P2TR_22, vouchers: "5", amountSats: "24700", stakes: [{ stakeTxid: STAKE_A, vouchers: "5" }] },
  ]);
  assert.deepEqual(counters(nodeLedger, STAKE_B), ["7", "0", "0", "0"]);
  await runBlock(ledger, nodeLedger, 2011);
  const { settlement: seal2 } = await runBlock(ledger, nodeLedger, 2016);
  assert.deepEqual(entrySummary(seal2.record), [
    { scriptHex: P2WPKH_11, vouchers: "7", amountSats: "34700", stakes: [{ stakeTxid: STAKE_B, vouchers: "7" }] },
    { scriptHex: P2TR_22, vouchers: "2", amountSats: "9700", stakes: [{ stakeTxid: STAKE_A, vouchers: "2" }] },
  ]);
  // Period 3: B earns 1 before T_3; A's UNSTAKE completes in block 3021, between T_3 and S_3.
  await runBlock(ledger, nodeLedger, 3018, async () =>
    creditVouchers(ledger, nodeLedger, { stakeTxid: STAKE_B, height: 3018, vouchers: 1 }),
  );
  const { root: rootAt3019 } = await runBlock(ledger, nodeLedger, 3019);
  await runBlock(ledger, nodeLedger, 3021, async () => {
    const completed = await completeMaturedUnstakes(nodeLedger, 3021, {});
    assert.deepEqual(
      completed.map((item) => item.stakeTxid),
      [STAKE_A],
    );
  });
  const { settlement: seal3, root: rootAt3024 } = await runBlock(ledger, nodeLedger, 3024);
  assert.deepEqual(entrySummary(seal3.record), [
    { scriptHex: P2WPKH_11, vouchers: "1", amountSats: "4700", stakes: [{ stakeTxid: STAKE_B, vouchers: "1" }] },
  ]);
  assert.deepEqual(counters(nodeLedger, STAKE_A), ["7", "7", "7", "0"]);
  assert.equal(nodeLedger.stakes.get(STAKE_A).unstakeCompleted, true);
  // Reorg back to T_3: the completion and the seal are undone, then the same blocks give the same root.
  assert.equal(rollbackAbove(ledger, nodeLedger, 3019), rootAt3019);
  assert.equal(nodeLedger.stakes.get(STAKE_A).unstakeCompleted, false);
  assert.equal(nodeLedger.voucherSettlements.has(3), false);
  await runBlock(ledger, nodeLedger, 3021, async () => {
    await completeMaturedUnstakes(nodeLedger, 3021, {});
  });
  assert.equal((await runBlock(ledger, nodeLedger, 3024)).root, rootAt3024);
});

// ---- Replay wiring (market-replay-implementation.mjs) ----

function replayTestConfiguration() {
  return createValidatedTestConfiguration(config);
}

function stakedCheckpoint(testConfiguration) {
  const nodeLedger = createNodeLedger(config, { testConfiguration });
  registerStake(nodeLedger, STAKE_A, P2TR_22, 990);
  registerStake(nodeLedger, STAKE_B, P2WPKH_11, 990);
  // Credits booked before the replay starts: the checkpoint's vouchersOwed counters.
  nodeLedger.stakes.get(STAKE_A).vouchersOwed = "4";
  nodeLedger.stakes.get(STAKE_B).vouchersOwed = "9";
  return nodeLedger;
}

function emptyBlocks(firstHeight, lastHeight) {
  const blocks = [];
  for (let height = firstHeight; height <= lastHeight; height += 1) blocks.push({ height, transactions: [] });
  return blocks;
}

test("replay seals period 1 at block 1008 and two independent replays agree on every root", async () => {
  const testConfiguration = replayTestConfiguration();
  const replay = (initialNodeLedger) =>
    replayMarketBlocksWithTestConfiguration(
      { blocks: emptyBlocks(1000, 1009), config, initialNodeLedger, marketUndoWindowBlocks: 20 },
      testConfiguration,
    );
  const first = await replay(stakedCheckpoint(testConfiguration));
  const second = await replay(stakedCheckpoint(testConfiguration));
  assert.deepEqual(
    first.stateRoots.map((row) => row.stateRoot),
    second.stateRoots.map((row) => row.stateRoot),
  );
  const record = first.nodeLedger.voucherSettlements.get(1);
  assert.deepEqual(entrySummary(record), [
    { scriptHex: P2WPKH_11, vouchers: "9", amountSats: "44700", stakes: [{ stakeTxid: STAKE_B, vouchers: "9" }] },
    { scriptHex: P2TR_22, vouchers: "4", amountSats: "19700", stakes: [{ stakeTxid: STAKE_A, vouchers: "4" }] },
  ]);
  assert.deepEqual(counters(first.nodeLedger, STAKE_A), ["4", "4", "4", "0"]);
  const rootsByHeight = new Map(first.stateRoots.map((row) => [row.height, row.stateRoot]));
  assert.notEqual(rootsByHeight.get(1003), rootsByHeight.get(1002));
  assert.equal(rootsByHeight.get(1004), rootsByHeight.get(1003));
  assert.notEqual(rootsByHeight.get(1008), rootsByHeight.get(1007));
  assert.equal(rootsByHeight.get(1009), rootsByHeight.get(1008));

  const chain = await createMarketChainStateForTesting(
    { config, initialNodeLedger: stakedCheckpoint(testConfiguration), startHeight: 1000 },
    testConfiguration,
  );
  for (const block of emptyBlocks(1000, 1009)) await chain.apply(block);
  assert.equal(chain.stateRoot, rootsByHeight.get(1009));
  await chain.rollbackTo(1005);
  assert.equal(chain.stateRoot, rootsByHeight.get(1005));
  assert.equal(chain.nodeLedger.voucherSettlements.has(1), false);
  for (const block of emptyBlocks(1006, 1009)) await chain.apply(block);
  assert.equal(chain.stateRoot, rootsByHeight.get(1009));
});

// Formal replay and the node's chain state take M from the network table, never 0: on signet (M = 330,580) block
// 1,008 seals nothing and period 1 seals at 331,588.
test("formal replay and chain state seal on the network mintStartHeight grid", async () => {
  const signetM = NETWORK_MINT_PARAMETERS.signet.mintStartHeight;
  assert.equal(signetM, 330_980);
  const regtestGrid = await replayMarketBlocks({ config: signetConfig, blocks: [{ height: 1_008, transactions: [] }] });
  assert.equal(regtestGrid.nodeLedger.voucherSettlements.size, 0);
  const sealed = await replayMarketBlocks({ config: signetConfig, blocks: [{ height: 331_988, transactions: [] }] });
  assert.deepEqual([...sealed.nodeLedger.voucherSettlements.keys()], [1]);
  const record = sealed.nodeLedger.voucherSettlements.get(1);
  assert.deepEqual([record.sealHeight, record.snapshotHeight], [331_988, 331_983]);

  const chainState = await createMarketChainState({ config: signetConfig, startHeight: 331_988 });
  await chainState.apply({ height: 331_988, transactions: [] });
  assert.deepEqual(chainState.nodeLedger.voucherSettlements.get(1), record);
});
