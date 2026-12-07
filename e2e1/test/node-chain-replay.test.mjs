import test from "node:test";
import assert from "node:assert/strict";
import config from "../config.json" with { type: "json" };
import { computeNoteTreeRoot } from "../src/note-tree.mjs";
import {
  createStakePayload,
  createDigestPayload,
  createUnstakePayload,
  createListingPayload,
} from "../src/market-payload.mjs";
import { createRefundRecognition } from "../src/market-settlement.mjs";
import { validateListingTerms } from "../src/market-listing-verifier.mjs";
import { nodeSignPublicKey, signNodeDigest, signNodeUnstake } from "../src/node-signatures.mjs";
import { replayMarketBlocks as replayMarketBlocksWithoutFixture } from "../src/market-chain-replay.mjs";
import { withSyntheticPayloadCarriers } from "./helpers/payload-carrier-fixture.mjs";
const replayWithCarriers = (options) =>
  replayMarketBlocksWithoutFixture({ ...options, blocks: withSyntheticPayloadCarriers(options.blocks ?? []) });
// V3 DIGESTs sign the hash of the block they report on, so test blocks carry a fixed hash per height.
const blockHashAt = (height) => height.toString(16).padStart(64, "0");
import { createNodeLedger } from "../../packages/zsat-core/src/state/node-ledger.mjs";
import { NETWORK_MARKET_PARAMETERS } from "../../packages/zsat-core/src/params/consensus.mjs";

const secret = "01".padStart(64, "0");
const stakeTxid = "a1".repeat(32);
const output = [{ sats: 240, scriptHex: "51024e73" }];
const payout = `5120${"ab".repeat(32)}`;

function stakeFixture() {
  return createStakePayload({
    stakeAtomic: config.nodes.stake_atomic_zsat,
    nodePayoutScriptHex: payout,
    nodeSignPk: nodeSignPublicKey(secret),
    unstakeRefundPk: "123",
    unstakeRefundViewPkHex: "cd".repeat(32),
    unstakeRecognitionCiphertextHex: "ef".repeat(176),
    noteRoot: "0",
    changeCiphertextHex: "12".repeat(176),
    outputs: output,
  });
}

test("raw replay accepts STAKE, DIGEST, and UNSTAKE and releases the note at maturity", async () => {
  const stake = stakeFixture();
  const digestFields = {
    stakeTxid,
    height: 1,
    blockHash: blockHashAt(1),
    running_version: 1,
    signal: { V: 0, H: 0, rule_hash: "00".repeat(32) },
    stateRoot: "55".repeat(32),
  };
  const digest = createDigestPayload({ ...digestFields, sig: signNodeDigest(digestFields, secret), outputs: output });
  const unstake = createUnstakePayload({ stakeTxid, sig: signNodeUnstake(stakeTxid, secret), outputs: output });
  const blocks = [
    {
      height: 1,
      block_hash: blockHashAt(1),
      transactions: [{ txid: stakeTxid, inputs: [], outputs: output, marketPayloadHex: stake.payloadHex }],
    },
    {
      height: 2,
      transactions: [{ txid: "b2".repeat(32), inputs: [], outputs: output, marketPayloadHex: digest.payloadHex }],
    },
    {
      height: 3,
      transactions: [{ txid: "c3".repeat(32), inputs: [], outputs: output, marketPayloadHex: unstake.payloadHex }],
    },
    { height: 2019, transactions: [] },
  ];
  stake.noteRoot = await computeNoteTreeRoot([]);
  // Recreate because noteRoot is part of the hbody commitment.
  const fixedStake = createStakePayload({ ...stake, noteRoot: await computeNoteTreeRoot([]), outputs: output });
  blocks[0].transactions[0].marketPayloadHex = fixedStake.payloadHex;
  const result = await replayWithCarriers({
    blocks,
    config,
    initialMintedAtomic: BigInt(config.nodes.stake_atomic_zsat),
    initialCirculatingAtomic: BigInt(config.nodes.stake_atomic_zsat),
    verifyStake: async () => ({ valid: true, nullifiers: ["nf-stake"], outputCommitments: ["17"] }),
  });
  assert.deepEqual(
    result.events.map((event) => [event.type, event.accepted]),
    [
      ["STAKE", true],
      ["DIGEST", true],
      ["UNSTAKE", true],
      ["UNSTAKE_RELEASE", true],
    ],
  );
  assert.deepEqual(result.events[0].nullifiers, ["nf-stake"]);
  assert.equal(result.nodeLedger.stakes.get(stakeTxid).unstakeCompleted, true);
  assert.equal(result.state.lockedAtomic, "0");
  assert.equal(result.state.circulatingAtomic, String(config.nodes.stake_atomic_zsat));
  assert.equal(result.ledger.spentNullifiers.has("nf-stake"), true);
  assert.equal(result.ledger.noteCommitments.length, 2);
  assert.equal(result.state.nodes.stakes.length, 1);
});

test("raw replay rejects bad STAKE proof, duplicate payout scripts, and invalid DIGEST signature", async () => {
  const s1 = stakeFixture();
  const root = await computeNoteTreeRoot([]);
  const s2 = createStakePayload({ ...s1, noteRoot: root, outputs: output });
  const dFields = { stakeTxid, height: 1, blockHash: blockHashAt(1), stateRoot: "66".repeat(32) };
  const badDigest = createDigestPayload({ ...dFields, sig: "00".repeat(64), outputs: output });
  const blocks = [
    {
      height: 1,
      block_hash: blockHashAt(1),
      transactions: [
        { txid: stakeTxid, outputs: output, marketPayloadHex: s1.payloadHex },
        { txid: "a2".repeat(32), outputs: output, marketPayloadHex: s2.payloadHex },
      ],
    },
    { height: 2, transactions: [{ txid: "b2".repeat(32), outputs: output, marketPayloadHex: badDigest.payloadHex }] },
  ];
  // The stake must commit the current unified note tree root.
  const fixed = createStakePayload({ ...s1, noteRoot: root, outputs: output });
  blocks[0].transactions[0].marketPayloadHex = fixed.payloadHex;
  const result = await replayWithCarriers({
    blocks,
    config,
    initialMintedAtomic: BigInt(config.nodes.stake_atomic_zsat),
    initialCirculatingAtomic: BigInt(config.nodes.stake_atomic_zsat),
    verifyStake: async () => ({ valid: true }),
  });
  assert.equal(result.events[0].accepted, true);
  assert.equal(result.events[1].accepted, false);
  assert.match(result.events[1].reason, /already has a registered stake/);
  assert.equal(result.events[2].accepted, false);
  assert.match(result.events[2].reason, /signature is invalid/);
});

test("DIGEST height must precede its containing block", async () => {
  const stake = createStakePayload({
    ...stakeFixture(),
    noteRoot: await computeNoteTreeRoot([]),
    outputs: output,
  });
  const makeDigest = (height, txid) => {
    const fields = {
      stakeTxid,
      height,
      blockHash: blockHashAt(height),
      running_version: 1,
      signal: { V: 0, H: 0, rule_hash: "00".repeat(32) },
      stateRoot: "55".repeat(32),
    };
    return {
      txid,
      inputs: [],
      outputs: output,
      marketPayloadHex: createDigestPayload({ ...fields, sig: signNodeDigest(fields, secret), outputs: output })
        .payloadHex,
    };
  };
  const blocks = [
    {
      height: 1,
      block_hash: blockHashAt(1),
      transactions: [{ txid: stakeTxid, inputs: [], outputs: output, marketPayloadHex: stake.payloadHex }],
    },
    { height: 2, transactions: [makeDigest(2, "b3".repeat(32)), makeDigest(1, "b4".repeat(32))] },
  ];
  const result = await replayWithCarriers({
    blocks,
    config,
    initialMintedAtomic: BigInt(config.nodes.stake_atomic_zsat),
    initialCirculatingAtomic: BigInt(config.nodes.stake_atomic_zsat),
    verifyStake: async () => ({ valid: true, nullifiers: [], outputCommitments: [] }),
  });
  const digestEvents = result.events.filter((event) => event.type === "DIGEST");
  assert.deepEqual(
    digestEvents.map((event) => [event.accepted, event.reason ?? null]),
    [
      [false, "DIGEST height must be strictly before the containing block"],
      [true, null],
    ],
  );
});

test("raw LIST replay assigns the node valid at the end of the previous block", async () => {
  const scaledConfig = structuredClone(config);
  const initialNodeLedger = createNodeLedger(scaledConfig);
  initialNodeLedger.marketOpenedAtHeight = 0;
  const noteRoot = await computeNoteTreeRoot([]);
  const stake = createStakePayload({ ...stakeFixture(), noteRoot, outputs: output });
  const stakeBlock = {
    height: 1,
    block_hash: blockHashAt(1),
    transactions: [{ txid: stakeTxid, outputs: output, marketPayloadHex: stake.payloadHex }],
  };
  const replayOptions = {
    config: scaledConfig,
    initialMintedAtomic: BigInt(config.nodes.stake_atomic_zsat) * 2n,
    initialCirculatingAtomic: BigInt(config.nodes.stake_atomic_zsat) * 2n,
    verifyStake: async () => ({ valid: true }),
  };
  // The DIGEST must report the honest root at height 1; a mismatching root would make the node DEVIANT.
  const stakeOnly = await replayWithCarriers({
    ...replayOptions,
    blocks: [stakeBlock],
    initialNodeLedger: structuredClone(initialNodeLedger),
  });
  const digestFields = {
    stakeTxid,
    height: 1,
    blockHash: blockHashAt(1),
    running_version: 1,
    signal: { V: 0, H: 0, rule_hash: "00".repeat(32) },
    stateRoot: stakeOnly.stateRoots.find((row) => row.height === 1).stateRoot,
  };
  const digest = createDigestPayload({ ...digestFields, sig: signNodeDigest(digestFields, secret), outputs: output });
  const seller = await createRefundRecognition({ spendSecret: "456", seedHex: "45".repeat(32), viewKeyIndex: 1 });
  const makeList = async (txid) => {
    const outputs = [{ sats: 330, scriptHex: `0014${"cd".repeat(20)}` }];
    const payload = createListingPayload({
      shareTableAtomic: ["100000000000"],
      sharePricesSats: [100000],
      outputs,
      sellerRefundPk: seller.sellerRefundPk,
      sellerRefundViewPkHex: seller.sellerRefundViewPkHex,
      sellerRecognitionCiphertextHex: seller.ciphertextHex,
      rulesVersion: 1,
      refHeight: 0,
      currentPrice: 120,
      noteRoot,
    });
    return { txid, outputs, marketPayloadHex: payload.payloadHex };
  };
  const firstList = await makeList("d4".repeat(32));
  const secondList = await makeList("d3".repeat(32));
  // The only DIGEST reports height 1 and the interval is 144 blocks: the node is valid through height 145, so it is a
  // candidate for a LIST in block 146 (snapshot at 145) but not in block 147.
  const lastValidList = await makeList("d5".repeat(32));
  const staleList = await makeList("d6".repeat(32));
  const blocks = [
    stakeBlock,
    { height: 2, transactions: [{ txid: "b2".repeat(32), outputs: output, marketPayloadHex: digest.payloadHex }] },
    { height: 3, transactions: [firstList, secondList] },
    { height: 146, transactions: [lastValidList] },
    { height: 147, transactions: [staleList] },
  ];
  const result = await replayWithCarriers({
    ...replayOptions,
    blocks,
    initialNodeLedger,
    verifyListing: (context) =>
      validateListingTerms({
        payload: context.payload,
        outputs: context.tx.outputs,
        config: scaledConfig,
        listingHeight: context.block.height,
        allowedRefHeights: context.allowedRefHeights,
        priceAtRefHeight: context.priceAtRefHeight,
        ruleVersion: context.ruleVersion,
      }),
  });
  const listEvents = result.events.filter((event) => event.type === "LIST");
  assert.deepEqual(
    listEvents.map(({ txid, accepted, assignedStakeTxid, nodePayoutScriptHex }) => ({
      txid,
      accepted,
      assignedStakeTxid,
      nodePayoutScriptHex,
    })),
    [
      { txid: "d4".repeat(32), accepted: true, assignedStakeTxid: stakeTxid, nodePayoutScriptHex: payout },
      { txid: "d3".repeat(32), accepted: true, assignedStakeTxid: stakeTxid, nodePayoutScriptHex: payout },
      { txid: "d5".repeat(32), accepted: true, assignedStakeTxid: stakeTxid, nodePayoutScriptHex: payout },
      {
        txid: "d6".repeat(32),
        accepted: true,
        assignedStakeTxid: null,
        nodePayoutScriptHex: NETWORK_MARKET_PARAMETERS.regtest.noReferrerPayoutScriptHex,
      },
    ],
  );
});

test("a STAKE on a payout script a referrer already receives on is invalid (one script, one role)", async () => {
  const { createMarketLedger } = await import("../../packages/zsat-core/src/state/market-ledger.mjs");
  const { payoutScriptConflict } = await import("../../packages/zsat-core/src/rules/payout-script-roles.mjs");
  assert.equal(
    payoutScriptConflict({
      scriptHex: payout.toUpperCase(),
      newRole: "stake",
      referrerPayoutScripts: [payout],
      activeStakePayoutScripts: [],
    }),
    "STAKE node payout script is a registered referrer payout script",
  );
  assert.equal(
    payoutScriptConflict({
      scriptHex: payout,
      newRole: "referrer",
      referrerPayoutScripts: [payout],
      activeStakePayoutScripts: [],
    }),
    null,
  );
  const stake = createStakePayload({ ...stakeFixture(), noteRoot: await computeNoteTreeRoot([]), outputs: output });
  const replayWithReferrer = async (referrerScript) => {
    const initialLedger = createMarketLedger();
    initialLedger.circulatingAtomic = BigInt(config.nodes.stake_atomic_zsat);
    initialLedger.shieldedPoolAtomic = BigInt(config.nodes.stake_atomic_zsat);
    initialLedger.mintedAtomic = BigInt(config.nodes.stake_atomic_zsat);
    initialLedger.referrers.set("777", {
      eligible: true,
      qualification: null,
      payoutScriptHex: referrerScript,
      registrationHeight: 0,
    });
    const initialNodeLedger = createNodeLedger(config);
    const { rebuildPayoutScriptIndexes } = await import("../../packages/zsat-core/src/state/payout-script-index.mjs");
    rebuildPayoutScriptIndexes(initialLedger, initialNodeLedger);
    return replayWithCarriers({
      blocks: [
        {
          height: 1,
          transactions: [{ txid: stakeTxid, inputs: [], outputs: output, marketPayloadHex: stake.payloadHex }],
        },
      ],
      config,
      initialLedger,
      initialNodeLedger,
      verifyStake: async () => ({ valid: true, nullifiers: ["nf-stake"], outputCommitments: ["17"] }),
    });
  };
  const blocked = await replayWithReferrer(payout);
  assert.deepEqual(
    blocked.events.map((event) => [event.type, event.accepted, event.reason ?? null]),
    [["STAKE", false, "STAKE node payout script is a registered referrer payout script"]],
  );
  assert.equal(blocked.nodeLedger.stakes.size, 0);
  const allowed = await replayWithReferrer(`0014${"cd".repeat(20)}`);
  assert.equal(allowed.events[0].accepted, true);
});

test("V3: a DIGEST signed on another fork is dropped, and each stake reports strictly increasing heights", async () => {
  const stake = createStakePayload({ ...stakeFixture(), noteRoot: await computeNoteTreeRoot([]), outputs: output });
  const digestTx = (txid, height, blockHash) => {
    const fields = {
      stakeTxid,
      height,
      blockHash,
      running_version: 1,
      signal: { V: 0, H: 0, rule_hash: "00".repeat(32) },
      stateRoot: "55".repeat(32),
    };
    const digest = createDigestPayload({ ...fields, sig: signNodeDigest(fields, secret), outputs: output });
    return { txid, inputs: [], outputs: output, marketPayloadHex: digest.payloadHex };
  };
  const blocks = [
    {
      height: 1,
      block_hash: blockHashAt(1),
      transactions: [{ txid: stakeTxid, inputs: [], outputs: output, marketPayloadHex: stake.payloadHex }],
    },
    { height: 2, block_hash: blockHashAt(2), transactions: [] },
    {
      height: 3,
      block_hash: blockHashAt(3),
      transactions: [
        digestTx("d1".repeat(32), 1, "ab".repeat(32)),
        digestTx("d2".repeat(32), 2, blockHashAt(2)),
        digestTx("d3".repeat(32), 2, blockHashAt(2)),
        digestTx("d4".repeat(32), 1, blockHashAt(1)),
      ],
    },
  ];
  const result = await replayWithCarriers({
    blocks,
    config,
    initialMintedAtomic: BigInt(config.nodes.stake_atomic_zsat),
    initialCirculatingAtomic: BigInt(config.nodes.stake_atomic_zsat),
    verifyStake: async () => ({ valid: true, nullifiers: ["nf-stake"], outputCommitments: ["17"] }),
  });
  const digestEvents = result.events.filter((event) => event.type === "DIGEST");
  assert.deepEqual(
    digestEvents.map((event) => [event.accepted, event.reason ?? null]),
    [
      [false, "DIGEST signature is invalid"],
      [true, null],
      [false, "DIGEST height 2 is not above this stake's previous DIGEST at 2"],
      [false, "DIGEST height 1 is not above this stake's previous DIGEST at 2"],
    ],
  );
  // The fork-signed DIGEST left no record and no divergence verdict; only the height-2 report counts.
  assert.deepEqual(
    result.nodeLedger.digests.map((digest) => digest.height),
    [2],
  );
  assert.equal(result.nodeLedger.firstDigestDivergence.height, 2);
  assert.equal(result.nodeLedger.firstDigestDivergence.reportedRoot, "55".repeat(32));
});
