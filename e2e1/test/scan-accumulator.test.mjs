// Wallet scan v2: the running scan hash (scan-accumulator.mjs). Fixed vectors were cross-checked with Python's
// hashlib and json.dumps(sort_keys=True, separators=(",", ":")).
import test from "node:test";
import assert from "node:assert/strict";
import {
  SCAN_ACC_DOMAIN,
  SCAN_ACC_VERSION,
  nextScanAcc,
  scanAccBlockText,
  scanAccOverBlocks,
  scanAccSeed,
} from "../src/scan-accumulator.mjs";

const EMPTY_BLOCK = {
  height: 5,
  hash: "ab".repeat(32),
  stateRoot: "cd".repeat(32),
  firstLeafIndex: 0,
  leafCount: 0,
  leaves: [],
  noteRoot: "0",
  payloads: [],
  newCommitments: [],
  refunds: [],
  nullifiers: [],
  mints: [],
  claims: [],
  payloadDecodeFailureCount: 0,
  frontier: [],
  previousNoteRoot: "0",
  stateRootGroupRoots: { notes: "11".repeat(32) },
};

const FULL_BLOCK = {
  ...EMPTY_BLOCK,
  firstLeafIndex: 7,
  leafCount: 1,
  leaves: ["12345"],
  noteRoot: "67890",
  payloads: [{ txid: "01".repeat(32), txIndex: 1, payloadHex: "5a53" }],
  newCommitments: [
    {
      leafIndex: 7,
      commitment: "12345",
      txid: "01".repeat(32),
      type: "MINT",
      ciphertextHex: "aa",
      txIndex: 1,
      sourceData: { role: "buyer", buyerPk: "9", unitPriceSats: 15 },
    },
  ],
  refunds: [{ listingTxid: "02".repeat(32), lotIndex: 0, spendingTxid: "03".repeat(32), commitment: "4" }],
  nullifiers: ["555"],
  mints: [{ txid: "01".repeat(32), buyerPk: "9", shares: "1", entitlementIds: ["e1"] }],
  claims: [{ txid: "04".repeat(32), entitlementIds: ["e0"], note: { commitment: "6", rho: "7", valueAtomic: "8" } }],
};

test("the seed and the first step match the fixed vectors", () => {
  assert.equal(SCAN_ACC_VERSION, 1);
  assert.equal(SCAN_ACC_DOMAIN, "ZSAT-SCAN-ACC-v1\0");
  assert.equal(scanAccSeed("mainnet"), "252c6053187c98404596702fe7cb59e005bf6e824ccc8d888281ad1c28c3ccea");
  assert.equal(scanAccSeed("signet"), "9bc880bad4ba80107e4d2bf00094cf50941b4caab57384a23bda1a65bb90bff4");
  assert.equal(scanAccSeed("regtest"), "10b51460e49574bbf00e255cfa93f85a935d3a45941e595f8912840acb606d27");
  assert.equal(
    scanAccBlockText(EMPTY_BLOCK),
    `{"claims":[],"firstLeafIndex":0,"hash":"${"ab".repeat(32)}","height":5,"leafCount":0,"leaves":[],"mints":[],` +
      `"newCommitments":[],"noteRoot":"0","nullifiers":[],"payloads":[],"refunds":[],` +
      `"stateRoot":"${"cd".repeat(32)}"}`,
  );
  assert.equal(
    nextScanAcc(scanAccSeed("regtest"), EMPTY_BLOCK),
    "db4ac5e30c223e1db6e7c927b368cdfbb6b6728119d1dca91c3252a90acdc440",
  );
});

test("derivable fields, display fields, unknown fields, key order and scanAcc itself do not change the hash", () => {
  const seed = scanAccSeed("regtest");
  const reference = nextScanAcc(seed, FULL_BLOCK);
  const variants = [
    { ...FULL_BLOCK, frontier: ["1", "2"], previousNoteRoot: "99", stateRootGroupRoots: {} },
    { ...FULL_BLOCK, scanAcc: "ff".repeat(32), explorer: { transactions: [] }, someLaterField: 1 },
    {
      ...FULL_BLOCK,
      newCommitments: [{ ...FULL_BLOCK.newCommitments[0], sourceData: { buyerPk: "9", role: "buyer" } }],
    },
    Object.fromEntries(Object.entries(FULL_BLOCK).reverse()),
  ];
  for (const variant of variants) assert.equal(nextScanAcc(seed, variant), reference);
});

test("every field a wallet uses to find its notes changes the hash", () => {
  const seed = scanAccSeed("regtest");
  const reference = nextScanAcc(seed, FULL_BLOCK);
  const changed = {
    hash: { ...FULL_BLOCK, hash: "ac".repeat(32) },
    stateRoot: { ...FULL_BLOCK, stateRoot: "ce".repeat(32) },
    leaves: { ...FULL_BLOCK, leaves: ["12346"] },
    noteRoot: { ...FULL_BLOCK, noteRoot: "67891" },
    payloads: { ...FULL_BLOCK, payloads: [{ ...FULL_BLOCK.payloads[0], payloadHex: "5a54" }] },
    ciphertext: {
      ...FULL_BLOCK,
      newCommitments: [{ ...FULL_BLOCK.newCommitments[0], ciphertextHex: "ab" }],
    },
    sourceData: {
      ...FULL_BLOCK,
      newCommitments: [{ ...FULL_BLOCK.newCommitments[0], sourceData: { role: "buyer", buyerPk: "10" } }],
    },
    refunds: { ...FULL_BLOCK, refunds: [] },
    nullifierDropped: { ...FULL_BLOCK, nullifiers: [] },
    mintDropped: { ...FULL_BLOCK, mints: [] },
    claimDropped: { ...FULL_BLOCK, claims: [] },
    claimNote: { ...FULL_BLOCK, claims: [{ ...FULL_BLOCK.claims[0], note: { commitment: "6", rho: "8" } }] },
  };
  for (const [name, block] of Object.entries(changed)) {
    assert.notEqual(nextScanAcc(seed, block), reference, name);
  }
});

test("the hash chains: a skipped, repeated or reordered block gives another value", () => {
  const seed = scanAccSeed("regtest");
  const blocks = [EMPTY_BLOCK, FULL_BLOCK, { ...EMPTY_BLOCK, height: 6 }];
  const reference = scanAccOverBlocks(seed, blocks);
  assert.equal(reference, nextScanAcc(nextScanAcc(nextScanAcc(seed, blocks[0]), blocks[1]), blocks[2]));
  assert.notEqual(scanAccOverBlocks(seed, [blocks[0], blocks[2]]), reference);
  assert.notEqual(scanAccOverBlocks(seed, [blocks[0], blocks[1], blocks[1], blocks[2]]), reference);
  assert.notEqual(scanAccOverBlocks(seed, [blocks[1], blocks[0], blocks[2]]), reference);
  assert.notEqual(scanAccOverBlocks(scanAccSeed("signet"), blocks), reference);
});

test("values that are not wire JSON are refused", () => {
  const seed = scanAccSeed("regtest");
  assert.throws(() => nextScanAcc(seed, { ...EMPTY_BLOCK, leafCount: 1n }), /JSON values/);
  assert.throws(() => nextScanAcc(seed, { ...EMPTY_BLOCK, height: 1.5 }), /safe integers/);
  assert.throws(() => nextScanAcc("AB".repeat(32), EMPTY_BLOCK), /64 lowercase hex/);
  assert.throws(() => nextScanAcc(seed, null), /scan block record/);
  assert.throws(() => scanAccSeed(""), /network/);
});

test("records from releases with one diagnostic field more or less give the same scanAcc", () => {
  const seed = scanAccSeed("regtest");
  const reference = nextScanAcc(seed, FULL_BLOCK);
  const { payloadDecodeFailureCount, ...withoutCount } = FULL_BLOCK;
  assert.equal(payloadDecodeFailureCount, 0);
  const variants = {
    countMissing: withoutCount,
    countDifferent: { ...FULL_BLOCK, payloadDecodeFailureCount: 3 },
    commitmentFlagAdded: {
      ...FULL_BLOCK,
      newCommitments: [{ ...FULL_BLOCK.newCommitments[0], payloadDecodeFailure: true }],
    },
    unknownDiagnosticAdded: { ...FULL_BLOCK, decodeMilliseconds: 12, newDiagnostics: { warnings: 1 } },
    explorerAdded: { ...FULL_BLOCK, explorer: { transactions: [{ txid: "05".repeat(32) }] } },
  };
  for (const [name, block] of Object.entries(variants)) assert.equal(nextScanAcc(seed, block), reference, name);
});
