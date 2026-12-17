// Signet and the rehearsal network read the same Bitcoin blocks. Every transaction of one is fed here to a replay of
// the other, and must be refused there and leave its state root alone. The tests take away the two barriers that may go
// or thin out later: both networks run the same rule version, and every proof verifier accepts any proof, as if both
// had the same proof keys. What refuses the transactions is then only addresses, names and each network's own ledger.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import { bn254 } from "@noble/curves/bn254.js";

// The rehearsal has no addresses yet, so the loader fills them in before anything reads them.
register("./helpers/filled-mainnet-loader.mjs", import.meta.url);
const core = "../../packages/zsat-core/src";
const { NETWORK_MARKET_PARAMETERS } = await import(`${core}/params/consensus.mjs`);
const { PAYLOAD_TYPES, RESERVED_PAYLOAD_TYPES, setPayloadRuleVersion } = await import(
  `${core}/encoding/payload-envelope.mjs`
);
const { encodeGroth16Proof } = await import(`${core}/encoding/proof-binary.mjs`);
const { computeHbody } = await import(`${core}/encoding/hbody.mjs`);
const { poseidonHash } = await import(`${core}/rules/note-primitives.mjs`);
const { protocolDestinations } = await import(`${core}/rules/protocol-destinations.mjs`);
const { encodeMintPayloadV4, encodeMintPayloadV5, computeMintV4Hbody } = await import("../src/mint-payload-v3.mjs");
const { encodeEnvelope, ENVELOPE_TYPES } = await import("../src/exp2/envelope.mjs");
const { verifyMarketReplayMint } = await import("../src/market-chain-replay.mjs");
const { computeClaimPayloadHash, encodeClaimPayload } = await import("../src/claim-payload.mjs");
const payloads = await import("../src/market-payload.mjs");
const { createRefundRecognition } = await import("../src/market-settlement.mjs");
const { nodeSignPublicKey, signNodeDigest, signNodeUnstake } = await import("../src/node-signatures.mjs");
const { createVoucherBuyPayload } = await import(`${core}/encoding/market-payload.mjs`);
const { replayMarketBlocksForTesting } = await import("./helpers/market-replay-testing.mjs");
const { syntheticBlockHash } = await import("./helpers/payload-carrier-fixture.mjs");
const { assertNodeRuleDocuments, readRuleDocuments } = await import("../node-api/rule-document-files.mjs");
const { assertRuleDocuments, ruleDocumentsStatusField } = await import(
  "../../packages/zsat-core/src/rules/rule-documents.mjs"
);
const { setWalletNetwork } = await import("../wallet-api/wallet-network.mjs");
const { areWalletRuleDocuments } = await import("../wallet-api/wallet-network-rules.mjs");
const { filledRehearsalConfig } = await import("./helpers/filled-mainnet-config.mjs");

const signetConfig = JSON.parse(await readFile(new URL("../config.signet.json", import.meta.url), "utf8"));
const CONFIGS = { signet: signetConfig, rehearsal: await filledRehearsalConfig() };
const NETWORK_PAIRS = [
  ["signet", "rehearsal"],
  ["rehearsal", "signet"],
];
const RULE_VERSION = 4;
const SUPPLY = 10n ** 18n;
const PRICE = 120;
const FUNDING = `0014${"a9".repeat(20)}`;
const P2A = { sats: 240, scriptHex: "51024e73" };
const SELLER_OUTPUT = { sats: 330, scriptHex: `0014${"ab".repeat(20)}` };
const NODE_SECRET = "1".padStart(64, "0");
const MINT_CLOSE_HEIGHT = 1;
// One person uses the same keys on both networks, the worst case for a copied CLAIM.
const OWNER = await poseidonHash(["123456789"]);
const sha = (value) => createHash("sha256").update(value).digest("hex");

setPayloadRuleVersion(RULE_VERSION);

function transaction(network, name, outputs, payloadHex, anchors = []) {
  return {
    txid: sha(`${network}:${name}`),
    inputs: [
      ...anchors,
      { txid: sha(`${network}:${name}:funding`), vout: 0, prevout: { sats: 50_000_000, scriptHex: FUNDING } },
    ],
    outputs,
    zsat_payload_hex: payloadHex,
  };
}

// Signet runs the original referral rule and reads MINT body v4, the rehearsal runs mainnet's rule and reads body v5.
function mintTx(network, { payTo = network, bodyOf = network } = {}) {
  const { treasury_script: treasury, voucher_pool_script: pool } = CONFIGS[payTo].mint;
  const sats = CONFIGS[bodyOf].mint.sats_per_share;
  const outputs = [P2A, { sats, scriptHex: treasury }, { sats: 25_000, scriptHex: pool }];
  const isV5 = bodyOf === "rehearsal";
  const record = {
    requestedShares: 1,
    paymentSats: String(sats),
    voucherSats: "25000",
    buyerPk: OWNER,
    buyerViewPk: Buffer.alloc(32, 1),
    buyerCiphertext: Buffer.alloc(176, 2),
    referral: isV5
      ? { referrerPk: "0" }
      : { referrerPk: "0", referrerViewPk: Buffer.alloc(32, 3), referrerCiphertext: Buffer.alloc(176, 4) },
    encodingVersion: isV5 ? 5 : 4,
    hbody: "0",
    envelope: encodeEnvelope({ type: ENVELOPE_TYPES.MINT, assetId: 0 }),
  };
  record.hbody = computeMintV4Hbody({ record, outputs }).toString();
  const encode = isV5 ? encodeMintPayloadV5 : encodeMintPayloadV4;
  return transaction(network, `MINT:${payTo}:${bodyOf}`, outputs, encode(record).toString("hex"));
}

// Stands for a real owner proof: its first point is the statement times the generator, so it is valid for that
// statement only, as a real proof is.
function proofOf(statement) {
  const g1 = (point) => [String(point.toAffine().x), String(point.toAffine().y), "1"];
  const g2 = bn254.G2.Point.BASE.toAffine();
  return encodeGroth16Proof({
    protocol: "groth16",
    curve: "bn128",
    pi_a: g1(bn254.G1.Point.BASE.multiply(BigInt(statement))),
    pi_b: [
      [String(g2.x.c0), String(g2.x.c1)],
      [String(g2.y.c0), String(g2.y.c1)],
      ["1", "0"],
    ],
    pi_c: g1(bn254.G1.Point.BASE),
  });
}

function claimTx(network) {
  const outputs = [{ sats: 49_999_000, scriptHex: FUNDING }];
  const payload = {
    type: "CLAIM",
    version: 3,
    records: [],
    ticket: { ownerPk: "42", buyerKeyIndex: "7" },
    fees: { feeSats: 1000, feeOutputIndex: 0 },
    referrerPayoutScriptHex: `0014${"a1".repeat(20)}`,
    payoutSeq: "0",
    proofs: [],
  };
  const statement = computeClaimPayloadHash(payload, { network });
  const proof = proofOf(statement);
  payload.proofs.push({ ownerId: OWNER, proof: { proof } });
  return transaction(network, "CLAIM", outputs, encodeClaimPayload(payload).toString("hex"));
}

function voucherBuyTx(network, { payTo = network } = {}) {
  const outputs = [P2A, { sats: 25_000, scriptHex: protocolDestinations(payTo).voucherPayoutScriptHex }];
  const { payloadHex } = createVoucherBuyPayload({
    count: 5,
    paymentSats: 25_000n,
    paymentOutputIndex: 1,
    buyerPk: "1",
    buyerViewPkHex: "22".repeat(32),
    buyerCiphertextHex: "33".repeat(176),
    outputs,
  });
  return transaction(network, `VOUCHER_BUY:${payTo}`, outputs, payloadHex);
}

const { payloads: fixturePayloads } = JSON.parse(
  await readFile(new URL("./fixtures/phase-two-payloads.json", import.meta.url), "utf8"),
);

function transferTx(network, noteRoot) {
  const outputs = [P2A];
  const payload = payloads.decodeCanonicalBinaryPayload(
    Buffer.from(fixturePayloads.TRANSFER.payloadHex, "hex"),
    "TRANSFER",
  );
  payload.root = noteRoot;
  payload.hbody = computeHbody({
    outputs: outputs.map(({ sats, scriptHex }) => ({ valueSats: sats, script: Buffer.from(scriptHex, "hex") })),
    envelope: Buffer.from(payload.envelopeHex, "hex"),
    noteCiphertext: Buffer.concat(payload.ciphertextsHex.map((hex) => Buffer.from(hex, "hex"))),
    ...(payload.relayNodePayoutScriptHex === undefined
      ? {}
      : { relayNodePayoutScriptHex: payload.relayNodePayoutScriptHex }),
  }).toString();
  return transaction(network, "TRANSFER", outputs, payloads.encodeMarketPayload("TRANSFER", payload).toString("hex"));
}

function stakeTx(network, noteRoot) {
  const outputs = [P2A];
  const { payloadHex } = payloads.createStakePayload({
    stakeAtomic: NETWORK_MARKET_PARAMETERS[network].minimumStakeAtomic.toString(),
    nodePayoutScriptHex: `5120${"c1".repeat(32)}`,
    nodeSignPk: nodeSignPublicKey(NODE_SECRET),
    unstakeRefundPk: "100",
    unstakeRefundViewPkHex: "cd".repeat(32),
    unstakeRecognitionCiphertextHex: "ef".repeat(176),
    noteRoot,
    changeCiphertextHex: "12".repeat(176),
    outputs,
  });
  return transaction(network, "STAKE", outputs, payloadHex);
}

async function listTx(network, noteRoot) {
  const seller = await createRefundRecognition({ spendSecret: "222", seedHex: "22".repeat(32), viewKeyIndex: 1 });
  const outputs = [SELLER_OUTPUT, { ...SELLER_OUTPUT }];
  const { payloadHex } = payloads.createListingPayload({
    shareTableAtomic: ["100000000000000", "100000000000000"],
    sharePricesSats: [PRICE, PRICE],
    currentPrice: PRICE,
    refHeight: 0,
    outputs,
    sellerRefundPk: seller.sellerRefundPk,
    sellerRefundViewPkHex: seller.sellerRefundViewPkHex,
    sellerRecognitionCiphertextHex: seller.ciphertextHex,
    noteRoot,
  });
  return transaction(network, "LIST", outputs, payloadHex);
}

function buyTx(network, listingTxid) {
  const outputs = [{ sats: 1, scriptHex: SELLER_OUTPUT.scriptHex }];
  const { payloadHex } = payloads.createBuyPayload({
    anchors: [{ listingTxid, lotIndex: 0, sellerOutputIndex: 0, nodeFeeOutputIndex: 1, anchorRefundOutputIndex: 2 }],
    outputs,
    buyerPk: "333",
    buyerKeyIndex: "0",
    referrerPk: "0",
    buyerPaidOutputIndexes: [0],
    nodeFeeOutputIndexes: [1],
    fixedNodeFeeOutputIndex: 1,
  });
  return transaction(network, "BUY", outputs, payloadHex, [{ txid: listingTxid, vout: 0, prevout: SELLER_OUTPUT }]);
}

function cancelTx(network, listingTxid) {
  const { payloadHex } = payloads.createCancelPayload({ listingTxid, lotIndexes: [1], outputs: [P2A] });
  return transaction(network, "CANCEL", [P2A], payloadHex, [{ txid: listingTxid, vout: 1, prevout: SELLER_OUTPUT }]);
}

function digestTx(network, stakeTxid, height, stateRoot) {
  const fields = {
    stakeTxid,
    height,
    blockHash: syntheticBlockHash(height),
    running_version: RULE_VERSION,
    signal: { V: 0, H: 0, rule_hash: "00".repeat(32) },
    stateRoot,
  };
  const { payloadHex } = payloads.createDigestPayload({
    ...fields,
    sig: signNodeDigest(fields, NODE_SECRET),
    outputs: [P2A],
  });
  return transaction(network, "DIGEST", [P2A], payloadHex);
}

function unstakeTx(network, stakeTxid) {
  const { payloadHex } = payloads.createUnstakePayload({
    stakeTxid,
    sig: signNodeUnstake(stakeTxid, NODE_SECRET),
    outputs: [P2A],
  });
  return transaction(network, "UNSTAKE", [P2A], payloadHex);
}

const acceptedSpend = (tx, root) => ({
  valid: true,
  root,
  nullifiers: [`nullifier-${tx.txid}`],
  outputCommitments: [],
});

// One share sells the mint out in block 1, and phase two is open from block 2, so phases refuse nothing below.
async function replay(network, blocks) {
  const config = structuredClone(CONFIGS[network]);
  Object.assign(config.mint, { max_shares: 1, mint_start_height: MINT_CLOSE_HEIGHT });
  if (network === "rehearsal") {
    // The test replay fills missing settings with regtest's, which the launch guard refuses on this network.
    Object.assign(config.referral, {
      no_referrer_reward_owner_id: undefined,
      no_referrer_reward_view_pk_hex: undefined,
    });
    config.market.no_referrer_payout_address = undefined;
  }
  const options = {
    config,
    claimAware: true,
    ruleVersions: { genesisVersion: RULE_VERSION, maxSupportedVersion: RULE_VERSION },
    // The same rule version on both, and phase two under it, so that versions keep nothing apart either.
    launchPhase: { staged: network === "rehearsal", phaseTwoOpeningHeight: 2, phaseTwoRuleVersion: RULE_VERSION },
    verifyMint: (context) => verifyMarketReplayMint({ ...context, config: CONFIGS[network] }),
    verifyClaimOwnerProof: async ({ proof, claimPayloadHash }) =>
      Buffer.from(proofOf(claimPayloadHash)).equals(Buffer.from(proof.proof ?? proof)),
    verifyTransfer: async ({ tx, payload }) => acceptedSpend(tx, payload.root),
    verifyStake: async ({ tx, payload }) => acceptedSpend(tx, payload.noteRoot),
    verifyListing: async () => ({ valid: true }),
    verifyMultiBuy: async () => ({ valid: true, buyerPaidSats: 1 }),
  };
  const opened = await replayMarketBlocksForTesting({ ...options, blocks: [] });
  const { ledger } = opened;
  // Supply from before the mint, so that a first LIST and STAKE have something to spend, and an open market.
  Object.assign(ledger, { mintedAtomic: SUPPLY, circulatingAtomic: SUPPLY, shieldedPoolAtomic: SUPPLY });
  Object.assign(ledger, { currentPrice: PRICE, resetHeight: 0, priceEvents: [] });
  ledger.priceHistory = [{ height: 0, price: PRICE }];
  return replayMarketBlocksForTesting({ ...options, blocks, initialLedger: ledger });
}

const blocksOf = (transactionsByHeight) =>
  transactionsByHeight.map((transactions, index) => ({ height: index + 1, transactions }));

// A chain of `network` with one transaction of every payload type, each accepted there.
async function chainOf(network) {
  const history = [[mintTx(network)], [claimTx(network), voucherBuyTx(network)]];
  const noteRoot = String((await replay(network, blocksOf(history))).ledger.noteTreeRoot);
  const list = await listTx(network, noteRoot);
  const stake = stakeTx(network, noteRoot);
  history.push([transferTx(network, noteRoot), list, stake]);
  const { stateRoot } = await replay(network, blocksOf(history));
  history.push([
    buyTx(network, list.txid),
    cancelTx(network, list.txid),
    digestTx(network, stake.txid, history.length, stateRoot),
  ]);
  history.push([unstakeTx(network, stake.txid)]);
  return history;
}

const CHAINS = { signet: await chainOf("signet"), rehearsal: await chainOf("rehearsal") };
const typeOf = (tx) =>
  Object.keys(PAYLOAD_TYPES).find((name) => PAYLOAD_TYPES[name] === Buffer.from(tx.zsat_payload_hex, "hex")[7]);
const withoutPayload = (tx) => ({ ...tx, zsat_payload_hex: undefined });
const eventsFor = (result, tx) => result.events.filter((event) => event.txid === tx.txid);

// Replays `home`'s chain with `foreign` transactions at the start of their blocks, and checks that they changed
// nothing.
async function assertNoEffect(home, foreignByHeight, message) {
  const mixed = (foreign) => blocksOf(CHAINS[home].map((own, index) => [...foreign(index), ...own]));
  const withForeign = await replay(
    home,
    mixed((index) => foreignByHeight[index] ?? []),
  );
  const plain = await replay(
    home,
    mixed((index) => (foreignByHeight[index] ?? []).map(withoutPayload)),
  );
  for (const tx of foreignByHeight.flat()) {
    const accepted = eventsFor(withForeign, tx).filter((event) => event.accepted !== false);
    assert.deepEqual(accepted, [], `${message}: ${typeOf(tx)}`);
  }
  const rootsOf = (result) => result.stateRoots.map(({ height, stateRoot }) => [height, stateRoot]);
  assert.deepEqual(rootsOf(withForeign), rootsOf(plain), message);
  for (const tx of CHAINS[home].flat()) {
    assert.equal(eventsFor(withForeign, tx)[0]?.accepted, true, `${message}: own ${typeOf(tx)}`);
  }
  return withForeign;
}

test("both chains hold every active payload type, each accepted on its own network", async () => {
  const reserved = new Set(RESERVED_PAYLOAD_TYPES);
  const activeTypes = Object.keys(PAYLOAD_TYPES).filter((name) => !reserved.has(PAYLOAD_TYPES[name]));
  for (const network of ["signet", "rehearsal"]) {
    const result = await replay(network, blocksOf(CHAINS[network]));
    for (const tx of CHAINS[network].flat()) {
      const [event] = eventsFor(result, tx);
      assert.equal(event?.accepted, true, `${network} ${typeOf(tx)}: ${event?.reason}`);
    }
    assert.deepEqual([...new Set(CHAINS[network].flat().map(typeOf))].sort(), activeTypes.sort());
  }
});

for (const [home, other] of NETWORK_PAIRS) {
  test(`${other}'s transactions are refused on ${home} and leave its state root alone`, async () => {
    // All together, at the heights they have on their own network.
    const result = await assertNoEffect(home, CHAINS[other], "whole chain");
    const reasons = Object.fromEntries(
      CHAINS[other].flat().map((tx) => [typeOf(tx), eventsFor(result, tx)[0]?.reason ?? "no effect"]),
    );
    assert.deepEqual(reasons, {
      MINT:
        home === "rehearsal"
          ? "MINT body v4 is not accepted under mint referral mode btc-10pct"
          : "MINT body v5 is not accepted under mint referral mode zsat-note-v1",
      CLAIM: `CLAIM owner proof is invalid for ${OWNER}`,
      VOUCHER_BUY: "VOUCHER_BUY payment output is not a voucher payout",
      TRANSFER: "TRANSFER uses an unknown note root",
      LIST: "LIST proof root is not in the known note-root window",
      STAKE: "STAKE proof root is not in the known note-root window",
      BUY: "no effect",
      CANCEL: "no effect",
      DIGEST: "DIGEST references unknown stake",
      UNSTAKE: "UNSTAKE references unknown stake",
    });
  });

  test(`each of ${other}'s transactions is refused on ${home} on its own, in every later block too`, async () => {
    for (const [index, transactions] of CHAINS[other].entries()) {
      for (const tx of transactions) {
        for (let at = index; at < CHAINS[home].length; at += 1) {
          const foreign = [];
          foreign[at] = [tx];
          await assertNoEffect(
            home,
            Array.from(foreign, (row) => row ?? []),
            `${typeOf(tx)} in block ${at + 1}`,
          );
        }
      }
    }
  });

  test(`VOUCHER_BUY, kept apart only by its address: ${home} refuses a payment to ${other}`, async () => {
    // Nothing else in this payload is tied to a network: the same purchase paid to this network's pool is accepted.
    const own = voucherBuyTx(home, { payTo: home });
    const [event] = eventsFor(await replay(home, blocksOf([[mintTx(home)], [own]])), own);
    assert.equal(event.accepted, true);
    await assertNoEffect(home, [[], [voucherBuyTx(other, { payTo: other })]], "VOUCHER_BUY");
    const hot = voucherBuyTx(other);
    hot.outputs = [P2A, { sats: 25_000, scriptHex: protocolDestinations(other).voucherHotPayoutScriptHex }];
    await assertNoEffect(home, [[], [hot]], "VOUCHER_BUY to the hot wallet");
    const payouts = [home, other].map((network) => {
      const { voucherPayoutScriptHex, voucherHotPayoutScriptHex } = protocolDestinations(network);
      return [voucherPayoutScriptHex, voucherHotPayoutScriptHex];
    });
    assert.equal(new Set(payouts.flat()).size, 4);
  });

  test(`a MINT in ${home}'s own format that pays ${other} is refused on ${home}`, async () => {
    const foreign = mintTx(other, { payTo: other, bodyOf: home });
    const result = await assertNoEffect(home, [[foreign]], "MINT");
    assert.equal(eventsFor(result, foreign)[0].reason, "declared mint payment does not match treasury output");
  });
}

test("the rehearsal has mainnet's rules and parameters of its own", async (t) => {
  const networks = ["mainnet", "rehearsal"];
  const [mainnet, rehearsal] = networks.map((network) => ruleDocumentsStatusField(network).ruleDocuments);
  assert.equal(rehearsal.ruleHash, mainnet.ruleHash);
  assert.notEqual(rehearsal.parameterHash, mainnet.parameterHash);
  for (const network of networks) await assertNodeRuleDocuments(network);
  const { parameters } = await readRuleDocuments("mainnet");
  const documents = await readRuleDocuments("rehearsal");
  assert.throws(() => assertRuleDocuments("rehearsal", { ...documents, parameters }), {
    code: "RULE_DOCUMENT_MISMATCH",
    field: "Network name",
  });
  t.after(() => setWalletNetwork("regtest"));
  setWalletNetwork("rehearsal");
  assert.deepEqual([mainnet, rehearsal].map(areWalletRuleDocuments), [false, true]);
});
