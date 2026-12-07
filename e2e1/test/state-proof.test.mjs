// W1 BUY local verification: canonical state decoding, sparse-tree state proofs against state root v2, the node's
// /state-proof and /buy-proof views, and a BUY built from proven leaves that is byte-identical to one built from the
// node's /status-view.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Worker } from "node:worker_threads";
import { SigHash, Transaction, p2tr } from "@scure/btc-signer";
import { pubSchnorr } from "@scure/btc-signer/utils.js";
import config from "../config.json" with { type: "json" };
import mintKeyFixture from "../fixtures/mint-key-derivation.json" with { type: "json" };
import { deserializeState, serializeState } from "../../packages/zsat-core/src/state/state-root.mjs";
import { hashSparseMapV2, stateRootV2FromGroupRoots } from "../../packages/zsat-core/src/state/state-root-v2.mjs";
import {
  STATE_PROOF_MAX_ITEMS,
  StateProofRequestError,
  buildStateProofResponse,
  parseStateProofItems,
  stateProofItemText,
  verifyStateProof,
} from "../../packages/zsat-core/src/state/state-proof.mjs";
import {
  buyValidationContextFromProof,
  provenLeavesToBuyView,
  referralBindingKeyForScriptHex,
} from "../../packages/zsat-core/src/state/buy-proof-view.mjs";
import { createMarketLedger, registerMarketListing } from "../../packages/zsat-core/src/state/market-ledger.mjs";
import { createNodeLedger, registerStakedNode } from "../../packages/zsat-core/src/state/node-ledger.mjs";
import { stateDigest } from "../../packages/zsat-core/src/state/market-state.mjs";
import {
  associateNodeLedgerRootCache,
  markLedgerStateKeyDirty,
  stateRootV2CacheFor,
} from "../../packages/zsat-core/src/state/state-root-v2-cache.mjs";
import { buildStatusView } from "../../packages/zsat-core/src/status-view-raw.mjs";
import { validateMultiListingBuyPayment } from "../../packages/zsat-core/src/rules/market-multi-buy-verifier.mjs";
import { lotSellerPresignSats } from "../../packages/zsat-core/src/rules/anchor-presign.mjs";
import { buyProofView, stateProofView, statusView, statusViewRawView } from "../node-api/views.mjs";
import { decodeZsatPayloadBrowser, hexBytes } from "../src/market-payload-browser.mjs";

const NETWORK = "regtest";
const HEIGHT = 300;
const BLOCK_HASH = "ab".repeat(32);
const LISTING_TXID = "cd".repeat(32);
const OTHER_LISTING_TXID = "ce".repeat(32);
const STAKE_TXID = "5a".repeat(32);
const REFERRER_PK = "4242";
const UNIT_PRICE_SATS = 12;
const LOT_VALUE_ATOMIC = "1000000000000";
const LOT_GROSS_SATS = 120_000;
const PAYER_SCRIPT_HEX = `0014${"44".repeat(20)}`;
const BUYER_SCRIPT_HEX = `0014${"33".repeat(20)}`;
const REFERRER_SCRIPT_HEX = `0014${"55".repeat(20)}`;

function secretKey(byte) {
  const secret = new Uint8Array(32);
  secret[31] = byte;
  return secret;
}
const NODE_SCRIPT_HEX = `5120${Buffer.from(pubSchnorr(secretKey(10))).toString("hex")}`;
const ANCHOR_SECRET = secretKey(7);
const ANCHOR = p2tr(pubSchnorr(ANCHOR_SECRET));
const ANCHOR_SCRIPT_HEX = Buffer.from(ANCHOR.script).toString("hex");

// A ledger with one staked node, a listing assigned to it, a registered referrer and the payer's binding to it.
function createChainSnapshot() {
  const ledger = createMarketLedger();
  const nodeLedger = createNodeLedger(config);
  associateNodeLedgerRootCache(ledger, nodeLedger);
  registerStakedNode(nodeLedger, {
    stakeTxid: STAKE_TXID,
    stakeAtomic: String(config.nodes.stake_atomic_zsat),
    nodePayoutScriptHex: NODE_SCRIPT_HEX,
    nodeSignPk: "65".repeat(32),
    unstakeRefundPk: "3",
    unstakeRefundViewPkHex: "04".repeat(32),
    height: 10,
    proofValid: true,
    ruleVersion: 1,
  });
  for (const [listingTxid, lotCount] of [
    [LISTING_TXID, 2],
    [OTHER_LISTING_TXID, 1],
  ]) {
    registerMarketListing(ledger, {
      listingTxid,
      lots: Array.from({ length: lotCount }, (_, lotIndex) => ({
        valueAtomic: LOT_VALUE_ATOMIC,
        // LIST replay records each lot's gross price (lotGrossPricesSats): 12 sats/ZSAT x 10,000 ZSAT.
        priceSats: LOT_GROSS_SATS,
        unitPriceSats: UNIT_PRICE_SATS,
        anchorScriptHex: ANCHOR_SCRIPT_HEX,
        anchorOutpoint: { txid: listingTxid, vout: lotIndex },
      })),
      sellerRefundPk: "9",
      sellerRefundViewPkHex: "06".repeat(32),
      sellerRecognitionCiphertextHex: "07".repeat(176),
      assignedStakeTxid: STAKE_TXID,
      nodePayoutScriptHex: NODE_SCRIPT_HEX,
    });
  }
  ledger.referrers.set(REFERRER_PK, {
    payoutScriptHex: REFERRER_SCRIPT_HEX,
    eligible: true,
    qualification: { type: "BUY", txid: "e1".repeat(32), grossSats: "150000", payerBindingKey: null },
    registrationHeight: 50,
    payoutRegistration: { type: "CLAIM", txid: "e2".repeat(32) },
    payoutSeq: "1",
  });
  ledger.referralBindings.set(referralBindingKeyForScriptHex(PAYER_SCRIPT_HEX), REFERRER_PK);
  const { stateRoot } = stateDigest(ledger, nodeLedger);
  return {
    ledger,
    nodeLedger,
    height: HEIGHT,
    stateRoot,
    blockRecords: new Map([[HEIGHT, { height: HEIGHT, hash: BLOCK_HASH.toUpperCase(), stateRoot }]]),
  };
}

// Schnorr signing uses fresh auxiliary randomness, so each anchor is presigned once and the same signature is reused.
const presignedAnchors = new Map();
function presignedAnchorInput(listingTxid, vout) {
  const key = `${listingTxid}:${vout}`;
  if (!presignedAnchors.has(key)) presignedAnchors.set(key, signAnchor(listingTxid, vout));
  return presignedAnchors.get(key);
}

function signAnchor(listingTxid, vout) {
  const presign = new Transaction({ PSBTVersion: 0 });
  presign.addInput({
    txid: listingTxid,
    index: vout,
    witnessUtxo: { script: ANCHOR.script, amount: 330n },
    sighashType: SigHash.SINGLE_ANYONECANPAY,
    tapInternalKey: ANCHOR.tapInternalKey,
  });
  presign.addOutput({ script: ANCHOR.script, amount: lotSellerPresignSats(UNIT_PRICE_SATS, LOT_VALUE_ATOMIC) });
  presign.sign(ANCHOR_SECRET, [SigHash.SINGLE_ANYONECANPAY]);
  return {
    sighashType: SigHash.SINGLE_ANYONECANPAY,
    tapKeySig: presign.inputs[0].tapKeySig,
    witnessUtxo: { scriptHex: ANCHOR_SCRIPT_HEX, amountSats: "330" },
    tapInternalKey: ANCHOR.tapInternalKey,
    estimatedWitnessBytes: 67,
  };
}

// The wallet adds the node's presignature to each lot row the same way for /status-view and proof-built rows.
function withPresignatures(listings) {
  return listings.map((listing) => ({
    ...listing,
    lots: listing.lots.map((lot) => ({
      ...lot,
      anchorInput: presignedAnchorInput(listing.id, lot.anchorOutpoint.vout),
    })),
  }));
}

function runBuildBuy(statusView, buyerKeyIndex, extraArgs = {}) {
  const buyArgs = {
    ...extraArgs,
    selectedLots: [{ listingTxid: LISTING_TXID, lotIndex: 1 }],
    buyerUtxos: [{ txid: "66".repeat(32), index: 1, scriptHex: BUYER_SCRIPT_HEX, amountSats: "400000" }],
    carrierFundingUtxo: {
      txid: "77".repeat(32),
      index: 0,
      scriptHex: PAYER_SCRIPT_HEX,
      amountSats: "100000",
      confirmedHeight: 0,
    },
    carrierSigningPubKeyHex: Buffer.from(pubSchnorr(ANCHOR_SECRET)).toString("hex"),
    walletSeedHex: mintKeyFixture.seedHex,
    feeRateSatVb: 2,
  };
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./helpers/build-buy-worker.mjs", import.meta.url), {
      workerData: { network: NETWORK, buyerKeyIndex, buyArgs, statusView },
    });
    worker.once("message", resolve);
    worker.once("error", reject);
  });
}

test("deserializeState inverts serializeState and accepts only canonical bytes", () => {
  const value = {
    b: [1, -2, 3n, "text", null, true, false, new Uint8Array([1, 255])],
    a: { nested: ["x"] },
    __proto__key: 0,
  };
  const bytes = serializeState(value);
  const decoded = deserializeState(bytes);
  assert.deepEqual(decoded, value);
  assert.equal(Buffer.from(serializeState(decoded)).toString("hex"), Buffer.from(bytes).toString("hex"));
  const protoBytes = Buffer.concat([
    Buffer.from([8, 1, 0, 0, 0, 5, 9, 0, 0, 0]),
    Buffer.from("__proto__"),
    Buffer.from([0]),
  ]);
  const proto = deserializeState(protoBytes);
  assert.equal(Object.getPrototypeOf(proto), Object.prototype);
  assert.deepEqual(Object.keys(proto), ["__proto__"]);
  assert.equal(proto.__proto__, null);
  assert.equal(Object.getOwnPropertyDescriptor(proto, "__proto__").value, null);

  assert.throws(() => deserializeState(Buffer.concat([serializeState(1), Buffer.from([0])])), /trailing bytes/);
  assert.throws(() => deserializeState(Buffer.from([3, 2, 0, 0, 0, 0x2d, 0x30])), /not canonical/); // number "-0"
  assert.throws(() => deserializeState(Buffer.from([3, 2, 0, 0, 0, 0x30, 0x31])), /not decimal/); // number "01"
  assert.throws(() => deserializeState(Buffer.from([9])), /tag 9 is unknown/);
  assert.throws(() => deserializeState(Buffer.from([5, 9, 0, 0, 0, 0x61])), /exceeds the input/);
  const unsorted = Buffer.concat([
    Buffer.from([8, 2, 0, 0, 0]),
    Buffer.from([5, 1, 0, 0, 0, 0x62, 0]),
    Buffer.from([5, 1, 0, 0, 0, 0x61, 0]),
  ]);
  assert.throws(() => deserializeState(unsorted), /not canonical/);
});

test("sparse state proofs prove presence and absence and reject any altered field", () => {
  const entries = Array.from({ length: 40 }, (_, index) => [`owner-${index}`, { index, amount: BigInt(index) * 7n }]);
  const cache = {};
  hashSparseMapV2("referrers", entries, cache);
  const snapshot = createChainSnapshot();
  const nodeCache = stateRootV2CacheFor(snapshot.ledger);
  const liveCache = {
    sparse: { ...nodeCache.sparse, referrers: cache.sparse.referrers },
    groupRoots: { ...nodeCache.groupRoots, referrers: cache.sparse.referrers.root.toString("hex") },
  };
  const stateRoot = stateRootV2FromGroupRoots(liveCache.groupRoots);
  const response = buildStateProofResponse({
    cache: liveCache,
    height: HEIGHT,
    blockHash: BLOCK_HASH,
    stateRoot,
    items: parseStateProofItems([
      stateProofItemText("referrers", "owner-0"),
      stateProofItemText("referrers", "owner-39"),
      stateProofItemText("referrers", "nobody"),
      stateProofItemText("referrers", "owner-4000"),
    ]),
    contentFor: () => {
      throw new Error("no content group requested");
    },
  });
  const verified = verifyStateProof(response);
  assert.equal(verified.ok, true);
  assert.deepEqual(
    verified.items.map(({ key, present, value }) => [key, present, value]),
    [
      ["owner-0", true, { index: 0, amount: 0n }],
      ["owner-39", true, { index: 39, amount: 273n }],
      ["nobody", false, null],
      ["owner-4000", false, null],
    ],
  );
  // 40 leaves give a compressed path of about log2(40) non-empty siblings.
  for (const item of response.items) assert.ok(item.siblings.length >= 1 && item.siblings.length <= 12);

  const altered = (change) => {
    const copy = structuredClone(response);
    change(copy);
    return verifyStateProof(copy).code ?? "ok";
  };
  assert.equal(
    altered((copy) => {
      copy.items[0].valueHex = Buffer.from(serializeState({ index: 0, amount: 1n })).toString("hex");
    }),
    "STATE_PROOF_GROUP_ROOT_MISMATCH",
  );
  assert.equal(
    altered((copy) => {
      copy.items[2].present = true;
      copy.items[2].valueHex = Buffer.from(serializeState({ index: 0, amount: 0n })).toString("hex");
    }),
    "STATE_PROOF_GROUP_ROOT_MISMATCH",
  );
  assert.equal(
    altered((copy) => {
      copy.items[1].siblings[0] = `${copy.items[1].siblings[0].slice(0, 62)}00`;
    }),
    "STATE_PROOF_GROUP_ROOT_MISMATCH",
  );
  assert.equal(
    altered((copy) => {
      copy.items[0].siblingBitmap = "00".repeat(32);
    }),
    "STATE_PROOF_MALFORMED",
  );
  assert.equal(
    altered((copy) => {
      copy.groupRoots.lots = "00".repeat(32);
    }),
    "STATE_PROOF_ROOT_MISMATCH",
  );
  assert.equal(
    altered((copy) => {
      copy.groupRoots.extra = "00".repeat(32);
    }),
    "STATE_PROOF_MALFORMED",
  );
  assert.equal(
    altered((copy) => {
      copy.items[0].keyHex = "ff";
    }),
    "STATE_PROOF_MALFORMED",
  );
  assert.equal(
    altered((copy) => {
      copy.items = Array.from({ length: STATE_PROOF_MAX_ITEMS + 1 }, () => copy.items[0]);
    }),
    "STATE_PROOF_MALFORMED",
  );
  assert.equal(verifyStateProof(null).code, "STATE_PROOF_MALFORMED");
});

test("state proof requests are parsed with exact limits and error codes", () => {
  assert.deepEqual(parseStateProofItems(['lots:["lot","ab",0]', "scalars:*", 'referrers:"7"']), [
    { group: "lots", key: ["lot", "ab", 0] },
    { group: "scalars", key: null },
    { group: "referrers", key: "7" },
  ]);
  const codeOf = (texts) => {
    try {
      parseStateProofItems(texts);
      return "parsed";
    } catch (error) {
      assert.ok(error instanceof StateProofRequestError);
      return error.code;
    }
  };
  assert.equal(codeOf(Array.from({ length: 33 }, () => "scalars:*")), "STATE_PROOF_TOO_MANY_ITEMS");
  assert.equal(codeOf(Array.from({ length: 32 }, () => "scalars:*")), "parsed");
  assert.equal(codeOf(["price:*"]), "STATE_PROOF_UNKNOWN_GROUP");
  assert.equal(codeOf(["nope:1"]), "STATE_PROOF_UNKNOWN_GROUP");
  assert.equal(codeOf(["referrers:not-json"]), "STATE_PROOF_BAD_KEY");
  assert.equal(codeOf(['referrers:{"a":1}']), "STATE_PROOF_BAD_KEY");
  assert.equal(codeOf(["referrers:1.5"]), "STATE_PROOF_BAD_KEY");
  assert.equal(codeOf(["upgrade:0"]), "STATE_PROOF_BAD_KEY");
  assert.equal(codeOf([]), "STATE_PROOF_BAD_KEY");
});

test("the node proves its tip state and reports the same height, blockHash and stateRoot in /status", () => {
  const snapshot = createChainSnapshot();
  const response = stateProofView(snapshot, [
    stateProofItemText("lots", ["listing", LISTING_TXID]),
    stateProofItemText("lots", ["lot", LISTING_TXID, 1]),
    stateProofItemText("lots", ["lot", LISTING_TXID, 9]),
    stateProofItemText("stakes", STAKE_TXID),
    stateProofItemText("deviant-stakes", STAKE_TXID),
    stateProofItemText("upgrade"),
    stateProofItemText("scalars"),
  ]);
  assert.equal(response.height, HEIGHT);
  assert.equal(response.blockHash, BLOCK_HASH);
  assert.equal(response.stateRoot, snapshot.stateRoot);
  const verified = verifyStateProof(response);
  assert.equal(verified.ok, true);
  const [listing, lot, missingLot, stake, deviant, upgrade, scalars] = verified.items;
  assert.equal(listing.value.nodePayoutScriptHex, NODE_SCRIPT_HEX);
  assert.equal(listing.value.assignedStakeTxid, STAKE_TXID);
  assert.deepEqual([lot.value.lotIndex, lot.value.valueAtomic, lot.value.unitPriceSats], [1, LOT_VALUE_ATOMIC, 12]);
  assert.equal(lot.value.status, "open");
  assert.deepEqual([missingLot.present, missingLot.value], [false, null]);
  assert.equal(stake.value.nodePayoutScriptHex, NODE_SCRIPT_HEX);
  assert.equal(deviant.present, false);
  assert.deepEqual(upgrade.content, { upgradeRequired: false, upgradeStatus: null });
  assert.equal(scalars.content.stakeRecordCount, 1);

  const status = statusView(snapshot, { network: NETWORK, proofKeySha256: {}, digest: null });
  assert.deepEqual([status.height, status.blockHash, status.stateRoot], [HEIGHT, BLOCK_HASH, snapshot.stateRoot]);
  const raw = statusViewRawView(snapshot, { network: NETWORK });
  assert.deepEqual([raw.height, raw.blockHash, raw.stateRoot], [HEIGHT, BLOCK_HASH, snapshot.stateRoot]);

  // A cache that no longer matches the tip state root is refused instead of answered.
  const stale = { ...snapshot, stateRoot: "11".repeat(32) };
  assert.throws(
    () => stateProofView(stale, [stateProofItemText("scalars")]),
    (error) => error.code === "STATE_PROOF_UNAVAILABLE",
  );
  assert.throws(
    () => stateProofView({ ...snapshot, height: -1 }, [stateProofItemText("scalars")]),
    (error) => error.code === "NODE_SYNCING",
  );
});

test("a BUY from proven leaves equals the /status-view BUY byte for byte and passes consensus", async () => {
  const snapshot = createChainSnapshot();
  const walletParams = { network: NETWORK, config };
  const nodeView = buildStatusView(statusViewRawView(snapshot, { network: NETWORK }), walletParams);
  const statusViewBuy = {
    ...nodeView,
    market: { ...nodeView.market, listings: withPresignatures(nodeView.market.listings) },
  };

  const response = buyProofView(snapshot, { listingTxid: LISTING_TXID, lotIndex: 1, payerScriptHex: PAYER_SCRIPT_HEX });
  assert.deepEqual(
    response.items.map(({ group }) => group),
    ["lots", "lots", "referral-bindings", "referrers", "stakes", "deviant-stakes", "upgrade", "scalars"],
  );
  const verified = verifyStateProof(JSON.parse(JSON.stringify(response)));
  assert.equal(verified.ok, true);
  const buyLots = [{ listingTxid: LISTING_TXID, lotIndex: 1 }];
  const proven = provenLeavesToBuyView(verified, { lots: buyLots, payerScriptHex: PAYER_SCRIPT_HEX });
  assert.deepEqual([proven.height, proven.blockHash, proven.stateRoot], [HEIGHT, BLOCK_HASH, snapshot.stateRoot]);
  // The proven rows are the node's own rows for the proven keys.
  const nodeListing = nodeView.market.listings.find((row) => row.id === LISTING_TXID);
  // The node adds `presigned` from its presignature store; it is not chain state, so proven rows do not carry it.
  const { presigned, ...nodeLot } = nodeListing.lots[1];
  assert.equal(presigned, false);
  assert.deepEqual(proven.market.listings, [{ ...nodeListing, lots: [nodeLot] }]);
  assert.deepEqual(proven.referrers.get(REFERRER_PK), nodeView.referrers.get(REFERRER_PK));
  assert.deepEqual([...proven.referralBindings], [[referralBindingKeyForScriptHex(PAYER_SCRIPT_HEX), REFERRER_PK]]);
  const provenBuyView = {
    ...nodeView,
    height: proven.height,
    stateRoot: proven.stateRoot,
    market: { ...nodeView.market, listings: withPresignatures(proven.market.listings) },
    referrers: proven.referrers,
    referralBindings: proven.referralBindings,
  };

  const buyerKeyIndex = "123456789";
  const [fromStatusView, fromProof] = await Promise.all([
    runBuildBuy(statusViewBuy, buyerKeyIndex),
    runBuildBuy(provenBuyView, buyerKeyIndex),
  ]);
  assert.equal(fromProof.payloadHex, fromStatusView.payloadHex);
  assert.equal(fromProof.commitPsbt, fromStatusView.commitPsbt);
  assert.equal(fromProof.psbt, fromStatusView.psbt);

  const payload = decodeZsatPayloadBrowser(hexBytes(fromProof.payloadHex, "BUY payload"));
  assert.equal(payload.referrerPk, REFERRER_PK);
  const inclusionHeight = HEIGHT + 1;
  const context = buyValidationContextFromProof(verified, {
    lots: buyLots,
    payerScriptHex: PAYER_SCRIPT_HEX,
    inclusionHeight,
    referrerPk: payload.referrerPk,
  });
  const tx = { outputs: fromProof.outputCheck };
  const fromProofResult = validateMultiListingBuyPayment({ payload, tx, config, ...context });
  assert.equal(fromProofResult.valid, true, fromProofResult.reason);
  // Replay's own context from the ledger gives the same verdict.
  const bindingKey = createHash("sha256").update(Buffer.from(PAYER_SCRIPT_HEX, "hex")).digest("hex");
  const fromLedgerResult = validateMultiListingBuyPayment({
    payload,
    tx,
    config,
    listings: new Map([[LISTING_TXID, snapshot.ledger.listings.get(LISTING_TXID)]]),
    referralContext: {
      payerScriptHex: PAYER_SCRIPT_HEX,
      payerBindingKey: bindingKey,
      boundReferrerPk: snapshot.ledger.referralBindings.get(bindingKey),
      referrers: snapshot.ledger.referrers,
      inclusionHeight,
    },
  });
  assert.deepEqual(fromProofResult, fromLedgerResult);

  // A proof that leaves out the bound referrer cannot build a validation context.
  const withoutReferrer = { ...verified, items: verified.items.filter(({ group }) => group !== "referrers") };
  assert.throws(
    () =>
      buyValidationContextFromProof(withoutReferrer, {
        lots: buyLots,
        payerScriptHex: PAYER_SCRIPT_HEX,
        inclusionHeight,
      }),
    (error) => error.code === "BUY_PROOF_INCOMPLETE" && /referrer 4242/.test(error.message),
  );
  assert.throws(() => provenLeavesToBuyView({ ok: false, code: "STATE_PROOF_ROOT_MISMATCH" }), /verified state proof/);
});

// W1-1: a proof that verifies but does not cover what the BUY depends on must not yield BUY rows.
test("W1-1: proven BUY rows require the chosen lot, its listing, the payer binding and the referrers", () => {
  const snapshot = createChainSnapshot();
  const buyLots = [{ listingTxid: LISTING_TXID, lotIndex: 1 }];
  const proofOf = (texts) => {
    const verified = verifyStateProof(JSON.parse(JSON.stringify(stateProofView(snapshot, texts))));
    assert.equal(verified.ok, true);
    return verified;
  };
  const header = stateProofItemText("lots", ["listing", LISTING_TXID]);
  const lot1 = stateProofItemText("lots", ["lot", LISTING_TXID, 1]);
  const binding = stateProofItemText("referral-bindings", referralBindingKeyForScriptHex(PAYER_SCRIPT_HEX));
  const referrer = stateProofItemText("referrers", REFERRER_PK);
  const viewFor = (texts, options = {}) =>
    provenLeavesToBuyView(proofOf(texts), { lots: buyLots, payerScriptHex: PAYER_SCRIPT_HEX, ...options });
  const incompleteWith = (texts, options, pattern) =>
    assert.throws(
      () => viewFor(texts, options),
      (error) => error.code === "BUY_PROOF_INCOMPLETE" && pattern.test(error.message),
    );
  // The complete set is accepted.
  assert.equal(viewFor([header, lot1, binding, referrer]).referralBindings.size, 1);
  // 1. The payer binding is missing: without it buildBuy would name no referrer and consensus would reject the BUY.
  incompleteWith([header, lot1, referrer], {}, /payer referral binding/);
  // 2. The bound referrer, or the referrer the user names, is missing.
  incompleteWith([header, lot1, binding], {}, /referrer 4242/);
  incompleteWith([header, lot1, binding, referrer], { referrerPk: "77" }, /referrer 77/);
  // 3. The node proved a different lot of the listing.
  incompleteWith([header, stateProofItemText("lots", ["lot", LISTING_TXID, 0]), binding, referrer], {}, /lot cd.*:1/);
  // 4. An exclusion proof for the chosen lot: the key with lotIndex "1" (a string) is a real, absent key.
  const stringIndexLot = stateProofItemText("lots", ["lot", LISTING_TXID, "1"]);
  assert.equal(proofOf([header, stringIndexLot, binding, referrer]).items[1].present, false);
  incompleteWith([header, stringIndexLot, binding, referrer], {}, /lot cd.*:1/);
  // The listing header is required as well.
  incompleteWith([lot1, binding, referrer], {}, /listing cd/);
  // A proven absence of the payer binding is coverage: an unbound payer.
  const unboundPayer = `0014${"99".repeat(20)}`;
  const unbound = stateProofItemText("referral-bindings", referralBindingKeyForScriptHex(unboundPayer));
  assert.equal(viewFor([header, lot1, unbound], { payerScriptHex: unboundPayer }).referralBindings.size, 0);
});

test("W1-4: the validation context refuses a proven lot that is no longer open", () => {
  const snapshot = createChainSnapshot();
  snapshot.ledger.listings.get(LISTING_TXID).lots[1].status = "sold";
  markLedgerStateKeyDirty(snapshot.ledger, "lots", ["lot", LISTING_TXID, 1]);
  const { stateRoot } = stateDigest(snapshot.ledger, snapshot.nodeLedger);
  const sold = {
    ...snapshot,
    stateRoot,
    blockRecords: new Map([[HEIGHT, { height: HEIGHT, hash: BLOCK_HASH, stateRoot }]]),
  };
  const verified = verifyStateProof(
    buyProofView(sold, { listingTxid: LISTING_TXID, lotIndex: 1, payerScriptHex: PAYER_SCRIPT_HEX }),
  );
  assert.equal(verified.ok, true);
  assert.equal(verified.items[1].value.status, "sold");
  assert.throws(
    () =>
      buyValidationContextFromProof(verified, {
        lots: [{ listingTxid: LISTING_TXID, lotIndex: 1 }],
        payerScriptHex: PAYER_SCRIPT_HEX,
        inclusionHeight: HEIGHT + 1,
      }),
    (error) => error.code === "BUY_PROOF_INCOMPLETE" && /is sold, not open for sale/.test(error.message),
  );
});

// Fable A1 (2026-11-25): consensus settles a BUY of an upgrade_expired lot at its listed price (A5), but the v2 rules
// say such a lot is no longer offered for sale. The proof path and buildBuy refuse it unless the caller opts in.
test("A1: a proven upgrade_expired lot is bought only with the opt-in, and that BUY passes consensus", async () => {
  const snapshot = createChainSnapshot();
  snapshot.ledger.listings.get(LISTING_TXID).lots[1].status = "upgrade_expired";
  markLedgerStateKeyDirty(snapshot.ledger, "lots", ["lot", LISTING_TXID, 1]);
  const { stateRoot } = stateDigest(snapshot.ledger, snapshot.nodeLedger);
  const expired = {
    ...snapshot,
    stateRoot,
    blockRecords: new Map([[HEIGHT, { height: HEIGHT, hash: BLOCK_HASH, stateRoot }]]),
  };
  const verified = verifyStateProof(
    JSON.parse(
      JSON.stringify(
        buyProofView(expired, { listingTxid: LISTING_TXID, lotIndex: 1, payerScriptHex: PAYER_SCRIPT_HEX }),
      ),
    ),
  );
  assert.equal(verified.ok, true);
  assert.equal(verified.items[1].value.status, "upgrade_expired");
  const buyLots = [{ listingTxid: LISTING_TXID, lotIndex: 1 }];
  const inclusionHeight = HEIGHT + 1;
  const isExpiredRefusal = (error) =>
    error.code === "BUY_LOT_UPGRADE_EXPIRED" && /cd.*:1 is upgrade_expired/.test(error.message);

  // Without the opt-in neither proof helper yields rows or a validation context.
  assert.throws(
    () => provenLeavesToBuyView(verified, { lots: buyLots, payerScriptHex: PAYER_SCRIPT_HEX }),
    isExpiredRefusal,
  );
  assert.throws(
    () => buyValidationContextFromProof(verified, { lots: buyLots, payerScriptHex: PAYER_SCRIPT_HEX, inclusionHeight }),
    isExpiredRefusal,
  );
  assert.throws(
    () =>
      provenLeavesToBuyView(verified, { lots: buyLots, payerScriptHex: PAYER_SCRIPT_HEX, allowUpgradeExpired: "yes" }),
    /allowUpgradeExpired must be a boolean/,
  );
  // A proof that also carries the expired lot while the BUY names only the open one: without the opt-in the expired
  // row is left out of the proven rows, with it the row stays.
  const bothLots = verifyStateProof(
    JSON.parse(
      JSON.stringify(
        stateProofView(expired, [
          stateProofItemText("lots", ["listing", LISTING_TXID]),
          stateProofItemText("lots", ["lot", LISTING_TXID, 0]),
          stateProofItemText("lots", ["lot", LISTING_TXID, 1]),
          stateProofItemText("referral-bindings", referralBindingKeyForScriptHex(PAYER_SCRIPT_HEX)),
          stateProofItemText("referrers", REFERRER_PK),
        ]),
      ),
    ),
  );
  assert.equal(bothLots.ok, true);
  const openLotOnly = { lots: [{ listingTxid: LISTING_TXID, lotIndex: 0 }], payerScriptHex: PAYER_SCRIPT_HEX };
  const provenLotRows = (options) =>
    provenLeavesToBuyView(bothLots, options).market.listings[0].lots.map((lot) => [lot.lotIndex, lot.status]);
  assert.deepEqual(provenLotRows(openLotOnly), [[0, "open"]]);
  assert.deepEqual(provenLotRows({ ...openLotOnly, allowUpgradeExpired: true }), [
    [0, "open"],
    [1, "upgrade_expired"],
  ]);

  // With it, the proven rows are the node's own /status-view rows, which show the lot as upgrade_expired.
  const proven = provenLeavesToBuyView(verified, {
    lots: buyLots,
    payerScriptHex: PAYER_SCRIPT_HEX,
    allowUpgradeExpired: true,
  });
  const walletParams = { network: NETWORK, config };
  const nodeView = buildStatusView(statusViewRawView(expired, { network: NETWORK }), walletParams);
  const nodeListing = nodeView.market.listings.find((row) => row.id === LISTING_TXID);
  const { presigned, ...nodeLot } = nodeListing.lots[1];
  assert.equal(presigned, false);
  assert.equal(nodeLot.status, "upgrade_expired");
  assert.deepEqual(proven.market.listings, [{ ...nodeListing, lots: [nodeLot] }]);

  const statusViewBuy = {
    ...nodeView,
    market: { ...nodeView.market, listings: withPresignatures(nodeView.market.listings) },
  };
  const provenBuyView = {
    ...nodeView,
    height: proven.height,
    stateRoot: proven.stateRoot,
    market: { ...nodeView.market, listings: withPresignatures(proven.market.listings) },
    referrers: proven.referrers,
    referralBindings: proven.referralBindings,
  };
  const buyerKeyIndex = "123456790";
  // buildBuy refuses the lot by default, from either view.
  for (const view of [statusViewBuy, provenBuyView]) {
    await assert.rejects(runBuildBuy(view, buyerKeyIndex), /cd.*:1 is upgrade_expired; pass allowUpgradeExpired/);
  }
  const [fromStatusView, fromProof] = await Promise.all([
    runBuildBuy(statusViewBuy, buyerKeyIndex, { allowUpgradeExpired: true }),
    runBuildBuy(provenBuyView, buyerKeyIndex, { allowUpgradeExpired: true }),
  ]);
  assert.equal(fromProof.payloadHex, fromStatusView.payloadHex);
  assert.equal(fromProof.psbt, fromStatusView.psbt);

  // Consensus accepts the opt-in BUY at the listed price, from the proof context and from the ledger alike.
  const payload = decodeZsatPayloadBrowser(hexBytes(fromProof.payloadHex, "BUY payload"));
  const context = buyValidationContextFromProof(verified, {
    lots: buyLots,
    payerScriptHex: PAYER_SCRIPT_HEX,
    inclusionHeight,
    referrerPk: payload.referrerPk,
    allowUpgradeExpired: true,
  });
  const tx = { outputs: fromProof.outputCheck };
  const fromProofResult = validateMultiListingBuyPayment({ payload, tx, config, ...context });
  assert.equal(fromProofResult.valid, true, fromProofResult.reason);
  const bindingKey = referralBindingKeyForScriptHex(PAYER_SCRIPT_HEX);
  const fromLedgerResult = validateMultiListingBuyPayment({
    payload,
    tx,
    config,
    listings: new Map([[LISTING_TXID, expired.ledger.listings.get(LISTING_TXID)]]),
    referralContext: {
      payerScriptHex: PAYER_SCRIPT_HEX,
      payerBindingKey: bindingKey,
      boundReferrerPk: expired.ledger.referralBindings.get(bindingKey),
      referrers: expired.ledger.referrers,
      inclusionHeight,
    },
  });
  assert.deepEqual(fromProofResult, fromLedgerResult);
});
