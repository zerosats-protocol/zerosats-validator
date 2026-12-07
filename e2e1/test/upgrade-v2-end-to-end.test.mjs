// M9 step 0 (Fable review 2026-11-22, Q6): one replay drives this release's version 2 upgrade from a real STAKE and a
// real signed DIGEST carrying the signal through lock-in and activation, then accepts a version 2 STAKE, LIST and BUY
// after H and rejects payloads built for the other side of H.
import test from "node:test";
import assert from "node:assert/strict";
import { BUY_RHO_DOMAIN } from "../../packages/zsat-core/src/params/consensus.mjs";
import { implementedUpgradeRuleHash } from "../../packages/zsat-core/src/params/upgrade-rule-hashes.mjs";
import { setPayloadRuleVersion } from "../../packages/zsat-core/src/encoding/payload-envelope.mjs";
import {
  createBuyPayload,
  createDigestPayload,
  createListingPayload,
  createStakePayload,
} from "../src/market-payload.mjs";
import { createRefundRecognition } from "../src/market-settlement.mjs";
import { computeNoteTreeRoot } from "../src/note-tree.mjs";
import { nodeSignPublicKey, signNodeDigest } from "../src/node-signatures.mjs";
import { replayMarketBlocksForTesting } from "./helpers/market-replay-testing.mjs";

const V2_RULE_HASH = implementedUpgradeRuleHash(2);
const SIGNAL_BLOCK = 2;
const H = SIGNAL_BLOCK + 2_016;
const WINDOW_END = SIGNAL_BLOCK + 1_007;
const OUTPUT = [{ sats: 240, scriptHex: "51024e73" }];
const STAKE_ATOMIC = 10_000_000_000_000n;
const blockHashAt = (height) => height.toString(16).padStart(64, "0");
const config = {
  mint: {},
  market: {
    anchor_refund_sats_per_share: 330,
    opening_price_fallback_unit_price: 10,
    opening_price_policy: "last_minted_stage_unit_price",
    refund_rho_domain: "6508617716810206805",
    buy_rho_domain: String(BUY_RHO_DOMAIN),
  },
};

function withRuleVersion(ruleVersion, build) {
  const previous = setPayloadRuleVersion(ruleVersion);
  try {
    return build();
  } finally {
    setPayloadRuleVersion(previous);
  }
}

async function stakePayload(index, ruleVersion) {
  const secret = (index + 1).toString(16).padStart(64, "0");
  const noteRoot = await computeNoteTreeRoot([]);
  return withRuleVersion(ruleVersion, () =>
    createStakePayload({
      stakeAtomic: STAKE_ATOMIC.toString(),
      nodePayoutScriptHex: `5120${(index + 0xa0).toString(16).repeat(32)}`,
      nodeSignPk: nodeSignPublicKey(secret),
      unstakeRefundPk: String(100 + index),
      unstakeRefundViewPkHex: "cd".repeat(32),
      unstakeRecognitionCiphertextHex: "ef".repeat(176),
      noteRoot,
      changeCiphertextHex: "12".repeat(176),
      outputs: OUTPUT,
    }),
  );
}

async function openedLedger() {
  const initial = await replayMarketBlocksForTesting({
    blocks: [],
    config,
    initialMintedAtomic: 10n ** 18n,
    initialCirculatingAtomic: 10n ** 18n,
  });
  initial.ledger.currentPrice = 120;
  initial.ledger.resetHeight = 0;
  initial.ledger.priceHistory = [{ height: 0, price: 120 }];
  initial.ledger.priceEvents = [];
  return initial.ledger;
}

const replay = async (blocks) =>
  replayMarketBlocksForTesting({
    blocks,
    config,
    initialLedger: await openedLedger(),
    initialMintedAtomic: 10n ** 18n,
    initialCirculatingAtomic: 10n ** 18n,
    verifyStake: async () => ({ valid: true, nullifiers: [], outputCommitments: [] }),
    verifyListing: async () => ({ valid: true }),
    verifyMultiBuy: async () => ({ valid: true, buyerPaidSats: 1 }),
  });

async function upgradeBlocks() {
  const stakeTxid = "a1".repeat(32);
  const stakeBlock = {
    height: 1,
    block_hash: blockHashAt(1),
    transactions: [
      { txid: stakeTxid, inputs: [], outputs: OUTPUT, marketPayloadHex: (await stakePayload(0, 1)).payloadHex },
    ],
  };
  const stakeOnly = await replay([stakeBlock]);
  const digestFields = {
    stakeTxid,
    height: 1,
    blockHash: blockHashAt(1),
    running_version: 2,
    signal: { V: 2, H, rule_hash: V2_RULE_HASH },
    stateRoot: stakeOnly.stateRoots.find((row) => row.height === 1).stateRoot,
  };
  const digest = withRuleVersion(1, () =>
    createDigestPayload({
      ...digestFields,
      sig: signNodeDigest(digestFields, "01".padStart(64, "0")),
      outputs: OUTPUT,
    }),
  );
  return [
    stakeBlock,
    {
      height: SIGNAL_BLOCK,
      transactions: [{ txid: "b2".repeat(32), inputs: [], outputs: OUTPUT, marketPayloadHex: digest.payloadHex }],
    },
    { height: WINDOW_END, transactions: [] },
  ];
}

async function listing(txid, ruleVersion) {
  const seller = await createRefundRecognition({ spendSecret: "222", seedHex: "22".repeat(32), viewKeyIndex: 1 });
  const outputs = [{ sats: 330, scriptHex: "0014" + "ab".repeat(20) }];
  const noteRoot = await computeNoteTreeRoot([]);
  const payload = withRuleVersion(ruleVersion, () =>
    createListingPayload({
      shareTableAtomic: ["100000000000000"],
      sharePricesSats: [120],
      currentPrice: 120,
      refHeight: 0,
      outputs,
      sellerRefundPk: seller.sellerRefundPk,
      sellerRefundViewPkHex: seller.sellerRefundViewPkHex,
      sellerRecognitionCiphertextHex: seller.ciphertextHex,
      noteRoot,
    }),
  );
  return { txid, inputs: [], outputs, marketPayloadHex: payload.payloadHex };
}

function buy(txid, listingTxid, ruleVersion) {
  const outputs = [{ sats: 1, scriptHex: "0014" + "ab".repeat(20) }];
  const payload = withRuleVersion(ruleVersion, () =>
    createBuyPayload({
      anchors: [{ listingTxid, lotIndex: 0, sellerOutputIndex: 0, nodeFeeOutputIndex: 1, anchorRefundOutputIndex: 2 }],
      outputs,
      buyerPk: "333",
      buyerKeyIndex: "0",
      referrerPk: "0",
      buyerPaidOutputIndexes: [0],
      nodeFeeOutputIndexes: [1],
      fixedNodeFeeOutputIndex: 1,
    }),
  );
  return { txid, inputs: [{ txid: listingTxid, vout: 0 }], outputs, marketPayloadHex: payload.payloadHex };
}

test("a signed DIGEST locks v2 in; after H a v2 STAKE, LIST and BUY are accepted and v1 payloads are not", async () => {
  const blocks = await upgradeBlocks();
  const v2List = await listing("d4".repeat(32), 2);
  const preHList = await listing("f1".repeat(32), 1);
  const v1ListAfterH = await listing("d5".repeat(32), 1);
  const tx = async (txidByte, payloadHex) => ({
    txid: txidByte.repeat(32),
    inputs: [],
    outputs: OUTPUT,
    marketPayloadHex: payloadHex,
  });
  blocks.push(
    {
      height: H - 1,
      transactions: [await tx("c1", (await stakePayload(1, 2)).payloadHex), preHList],
    },
    { height: H, transactions: [] },
    {
      height: H + 1,
      transactions: [
        await tx("c2", (await stakePayload(2, 2)).payloadHex),
        await tx("c3", (await stakePayload(3, 1)).payloadHex),
        v2List,
        v1ListAfterH,
      ],
    },
    { height: H + 2, transactions: [buy("e5".repeat(32), v2List.txid, 2), buy("e6".repeat(32), preHList.txid, 1)] },
  );
  const result = await replay(blocks);
  assert.deepEqual(
    result.events.map((event) => [
      event.type,
      event.height,
      event.txid.slice(0, 2),
      event.accepted,
      event.reason ?? null,
    ]),
    [
      ["STAKE", 1, "a1", true, null],
      ["DIGEST", SIGNAL_BLOCK, "b2", true, null],
      ["STAKE", H - 1, "c1", false, "STAKE rule_version 2 is not the active rule version 1"],
      ["LIST", H - 1, "f1", true, null],
      ["STAKE", H + 1, "c2", true, null],
      ["STAKE", H + 1, "c3", false, "STAKE rule_version 1 is not the active rule version 2"],
      ["LIST", H + 1, "d4", true, null],
      ["LIST", H + 1, "d5", false, "LIST rule_version 1 is not the active rule version 2"],
      ["BUY", H + 2, "e5", true, null],
      // A rejected payload that spends an anchor is recorded as a plain spend of that anchor.
      ["UNKNOWN", H + 2, "e6", false, "BUY rule_version 1 is not the active rule version 2"],
    ],
  );
  // The DIGEST opened the normal proposal at block 2; it locked in at 1,009 and is active from H.
  const [proposal] = result.nodeLedger.upgradeVoting.proposals;
  assert.equal(proposal.id, `normal:2:${H}:${V2_RULE_HASH}:${SIGNAL_BLOCK}`);
  assert.equal(proposal.status, "ACTIVE");
  assert.equal(proposal.closedHeight, WINDOW_END);
  assert.deepEqual(proposal.votes, ["a1".repeat(32)]);
  assert.deepEqual(result.nodeLedger.upgradeRequired, { V: 2, H });
  assert.equal(result.nodeLedger.stakes.get("a1".repeat(32)).runningVersion, 2);
  // Post-H v2 STAKE registered; the v2 lot was sold; the pre-H lot expired at H and the v1 BUY refunded it.
  assert.equal(result.nodeLedger.stakes.has("c2".repeat(32)), true);
  assert.equal(result.nodeLedger.stakes.has("c3".repeat(32)), false);
  assert.equal(result.ledger.listings.get(v2List.txid).lots[0].status, "sold");
  const expired = result.ledger.listings.get(preHList.txid).lots[0];
  assert.equal(expired.status, "refunded");
  assert.equal(expired.refundCause, "SPEND_WITHOUT_VALID_BUY");
});
