// MINT referral paid in BTC ("btc-10pct"): replay-level cases 3, 6, 7, 8, 10, 11 and 12 of
// DESIGN-MINT-REFERRAL-BTC-20261207.md section 3. Every case runs the formal block replay with the real MINT verifier,
// real registration CLAIM payloads and real owner proofs; none needs bitcoind.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { encodeMintPayloadV5, computeMintV4Hbody } from "../src/mint-payload-v3.mjs";
import { encodeEnvelope, ENVELOPE_TYPES } from "../src/exp2/envelope.mjs";
import { verifyMarketReplayMint } from "../src/market-chain-replay.mjs";
import { computeClaimPayloadHash, encodeClaimPayload } from "../src/claim-payload.mjs";
import { createClaimOwnerProof, claimOwnerProofVerifierFor } from "../src/claim-owner-proof.mjs";
import { replayMarketBlocks, rollbackMarketBlocks } from "./helpers/market-replay-testing.mjs";
import { poseidonHash } from "../../packages/zsat-core/src/rules/note-primitives.mjs";
import { quoteMintAtomicPayment } from "../../packages/zsat-core/src/rules/mint-pricing.mjs";
import { protocolScriptSet } from "../../packages/zsat-core/src/rules/protocol-destinations.mjs";
import {
  CONSENSUS_MINT_ECONOMICS,
  MINT_TOTAL_SHARES,
  NETWORK_MINT_PARAMETERS,
  mintReferralSats,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { VERIFICATION_KEY_CANONICAL_SHA256 } from "../../packages/zsat-core/src/params/consensus.mjs";
import { protocolDestinations } from "../../packages/zsat-core/src/rules/protocol-destinations.mjs";
import { buildMint } from "../wallet-api/mint.mjs";
import { setWalletNetwork } from "../wallet-api/wallet-network.mjs";
import mintKeyFixture from "../fixtures/mint-key-derivation.json" with { type: "json" };
import { ATOMIC_PER_BTC_SHARE, REFERRER_NOW, REFERRER_OLD, btcConfig } from "./helpers/mint-referral-btc-fixture.mjs";

const config = await btcConfig();
const sha = (value) => createHash("sha256").update(value).digest("hex");
const bindingKey = (scriptHex) => sha(Buffer.from(scriptHex, "hex"));
const P1 = 100_000n; // one share at the first stage: 10 sats/ZSAT x 10,000 ZSAT
const R1 = mintReferralSats(P1).referralSats; // 10,000

// Two referrers with real keys (owner proofs are real Groth16 proofs), and the scripts their own MINTs pay from.
const A_SECRET = "123456789";
const B_SECRET = "987654321";
const A_PK = await poseidonHash([A_SECRET]);
const B_PK = await poseidonHash([B_SECRET]);
const A_FUNDING = `0014${"a9".repeat(20)}`;
const B_FUNDING = `0014${"b9".repeat(20)}`;
const B_SCRIPT = `0014${"b1".repeat(20)}`;
const PAYER = `0014${"aa".repeat(20)}`;

let txSequence = 0;
// Hashed ids: the synthetic payload carriers use small counter txids, which these must never collide with.
const nextTxid = () => sha(`mint-referral-btc-replay-${++txSequence}`);

function mintTx({
  buyerPk = "123456",
  shares = 1,
  paymentSats = P1,
  treasurySats = paymentSats,
  referrerPk = "0",
  extraOutputs = [],
  payer = PAYER,
}) {
  const outputs = [
    { sats: config.mint.p2a_marker_sats, scriptHex: config.mint.p2a_marker_script },
    { sats: Number(treasurySats), scriptHex: config.mint.treasury_script },
    { sats: 25_000, scriptHex: config.mint.voucher_pool_script },
    ...extraOutputs.map(([scriptHex, sats]) => ({ sats: Number(sats), scriptHex })),
  ];
  const record = {
    requestedShares: shares,
    paymentSats: String(paymentSats),
    voucherSats: "25000",
    buyerPk: String(buyerPk),
    buyerViewPk: Buffer.alloc(32, 1),
    buyerCiphertext: Buffer.alloc(176, 2),
    referral: { referrerPk: String(referrerPk) },
    encodingVersion: 5,
    hbody: "0",
    envelope: encodeEnvelope({ type: ENVELOPE_TYPES.MINT, assetId: 0 }),
  };
  record.hbody = computeMintV4Hbody({ record, outputs }).toString();
  return {
    txid: nextTxid(),
    inputs: [{ txid: nextTxid(), vout: 0, prevout: { sats: 50_000_000_000, scriptHex: payer } }],
    outputs,
    zsat_payload_hex: encodeMintPayloadV5(record).toString("hex"),
  };
}

async function registrationTx({ secret, ownerPk, script, payoutSeq = "0" }) {
  const payload = {
    type: "CLAIM",
    version: 3,
    records: [],
    ticket: { ownerPk: "42", buyerKeyIndex: "7" },
    fees: { feeSats: 1000, feeOutputIndex: 0 },
    referrerPayoutScriptHex: script,
    payoutSeq,
    proofs: [],
  };
  const claimPayloadHash = computeClaimPayloadHash(payload, { network: "regtest" });
  payload.proofs.push({
    ownerId: ownerPk,
    proof: await createClaimOwnerProof({ network: "regtest", ownerId: ownerPk, claimPayloadHash, spendSecret: secret }),
  });
  return claimTx(payload);
}

function claimTx(payload) {
  const change = `0014${"cd".repeat(20)}`;
  return {
    txid: nextTxid(),
    inputs: [{ txid: nextTxid(), vout: 0, prevout: { sats: 10_000, scriptHex: change } }],
    outputs: [{ sats: 9_000, scriptHex: change }],
    zsat_payload_hex: encodeClaimPayload(payload).toString("hex"),
  };
}

function replay(blocks, base = null) {
  return replayMarketBlocks({
    blocks,
    config,
    claimAware: true,
    verifyMint: verifyMarketReplayMint,
    verifyClaimOwnerProof: claimOwnerProofVerifierFor("regtest"),
    ...(base ? { initialLedger: base.ledger, initialNodeLedger: base.nodeLedger } : {}),
  });
}

const eventFor = (result, tx) => result.events.find((event) => event.txid === tx.txid);
const paidToScript = (script, sats = R1) => ({ treasurySats: P1 - sats, extraOutputs: [[script, sats]] });

// One share's price with the treasury at P - r: the whole share if the referral is established, else 0.9 of it.
function assertAllocation(event, reason) {
  assert.equal(event.accepted, true, event.reason);
  assert.equal(event.mintedShares, reason === null ? 1 : 0);
  assert.equal(event.allocatedAtomic, reason === null ? ATOMIC_PER_BTC_SHARE.toString() : "900000000000");
  assert.equal(event.referralIgnoredReason, reason);
}

// Block 1: A and B qualify by minting (unreferred, from their own funding scripts). Block 2: A registers.
const qualifyA = mintTx({ buyerPk: A_PK, payer: A_FUNDING });
const qualifyB = mintTx({ buyerPk: B_PK, payer: B_FUNDING });
const registerANow = await registrationTx({ secret: A_SECRET, ownerPk: A_PK, script: REFERRER_NOW });
const qualified = await replay([{ height: 1, transactions: [qualifyA, qualifyB] }]);
const registered = await replay([{ height: 2, transactions: [registerANow] }], qualified);

test("setup: both referrers qualify by minting and A registers its script during the MINT", () => {
  assert.equal(eventFor(qualified, qualifyA).accepted, true, eventFor(qualified, qualifyA).reason);
  assert.equal(eventFor(qualified, qualifyB).accepted, true);
  assert.equal(qualified.ledger.referrers.get(A_PK).eligible, true);
  assert.equal(eventFor(registered, registerANow).accepted, true, eventFor(registered, registerANow).reason);
  assert.equal(registered.ledger.referrers.get(A_PK).payoutScriptHex, REFERRER_NOW);
});

test("case 3: self-referral by key, by payment address, or by the payer's own payout script is SELF", async () => {
  const sameKey = mintTx({ buyerPk: A_PK, referrerPk: A_PK, ...paidToScript(REFERRER_NOW) });
  const sameAddress = mintTx({ payer: A_FUNDING, referrerPk: A_PK, ...paidToScript(REFERRER_NOW) });
  const ownScript = mintTx({ payer: REFERRER_NOW, referrerPk: A_PK, ...paidToScript(REFERRER_NOW) });
  for (const tx of [sameKey, sameAddress, ownScript]) {
    const result = await replay([{ height: 3, transactions: [tx] }], registered);
    assertAllocation(eventFor(result, tx), "SELF");
    assert.equal(eventFor(result, tx).referralPaidSats, "0");
    assert.equal(result.ledger.referralBindings.size, 0);
  }

  // The previous script inside its grace is the payer's own too.
  const registerOld = await registrationTx({ secret: A_SECRET, ownerPk: A_PK, script: REFERRER_OLD });
  const changeToNow = await registrationTx({ secret: A_SECRET, ownerPk: A_PK, script: REFERRER_NOW, payoutSeq: "1" });
  const changed = await replay(
    [
      { height: 2, transactions: [registerOld] },
      { height: 146, transactions: [changeToNow] },
    ],
    qualified,
  );
  assert.equal(eventFor(changed, changeToNow).accepted, true, eventFor(changed, changeToNow).reason);
  const oldScript = mintTx({ payer: REFERRER_OLD, referrerPk: A_PK, ...paidToScript(REFERRER_NOW) });
  const result = await replay([{ height: 147, transactions: [oldScript] }], changed);
  assertAllocation(eventFor(result, oldScript), "SELF");
  assert.equal(result.ledger.referralBindings.size, 0);
});

test("case 6: a payer bound to A pays A whatever the payload names; paying B is a mismatch", async () => {
  const registerB = await registrationTx({ secret: B_SECRET, ownerPk: B_PK, script: B_SCRIPT });
  const bindToA = mintTx({ referrerPk: A_PK, ...paidToScript(REFERRER_NOW) });
  const bound = await replay([{ height: 3, transactions: [registerB, bindToA] }], registered);
  assert.equal(eventFor(bound, registerB).accepted, true, eventFor(bound, registerB).reason);
  assertAllocation(eventFor(bound, bindToA), null);
  assert.equal(eventFor(bound, bindToA).referralPaidSats, R1.toString());
  assert.equal(bound.ledger.referralBindings.get(bindingKey(PAYER)), A_PK);

  const cases = [
    [mintTx({ referrerPk: B_PK, ...paidToScript(B_SCRIPT) }), "PAYOUT_OUTPUT_MISMATCH"],
    [mintTx({ referrerPk: B_PK, treasurySats: P1 - R1 }), "PAYOUT_OUTPUT_MISMATCH"],
    [mintTx({ referrerPk: B_PK, ...paidToScript(REFERRER_NOW) }), null],
  ];
  for (const [tx, reason] of cases) {
    const result = await replay([{ height: 4, transactions: [tx] }], bound);
    const event = eventFor(result, tx);
    assertAllocation(event, reason);
    assert.equal(event.referrerPk, A_PK);
    assert.equal(event.referralPaidSats, reason === null ? R1.toString() : "0");
    assert.equal(result.ledger.referralBindings.get(bindingKey(PAYER)), A_PK);
  }
});

test("a bound payer can mint without a referral: the whole P is allocated and the binding stays", async () => {
  const bindToA = mintTx({ referrerPk: A_PK, ...paidToScript(REFERRER_NOW) });
  const bound = await replay([{ height: 3, transactions: [bindToA] }], registered);
  assert.equal(bound.ledger.referralBindings.get(bindingKey(PAYER)), A_PK);
  setWalletNetwork("regtest");
  const draft = await buildMint({
    requestedShares: 1,
    fundingUtxos: [{ txid: "a1".repeat(32), index: 0, scriptHex: PAYER, amountSats: "9000000" }],
    carrierFundingUtxo: { txid: "a2".repeat(32), index: 0, scriptHex: PAYER, amountSats: "100000", confirmedHeight: 0 },
    carrierSigningPubKeyHex: "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
    feeRateSatVb: 1,
    statusView: {
      ruleVersion: 1,
      upgrade: { status: "CURRENT", quietPeriod: false },
      protocol: {
        ...protocolDestinations("regtest"),
        refundRhoDomain: "6508617716810206805",
        proofKeySha256: { ...VERIFICATION_KEY_CANONICAL_SHA256 },
      },
      height: 3,
      config,
      mint: { mintSoldAtomic: bound.ledger.mintSoldAtomic.toString(), referralMode: "btc-10pct" },
      referrers: bound.ledger.referrers,
      referralBindings: bound.ledger.referralBindings,
    },
    walletSeedHex: mintKeyFixture.seedHex,
    mintKeyIndex: 900,
    withoutReferral: true,
  });
  const tx = {
    txid: nextTxid(),
    inputs: [{ txid: nextTxid(), vout: 0, prevout: { sats: 50_000_000_000, scriptHex: PAYER } }],
    outputs: draft.outputs,
    zsat_payload_hex: draft.payloadHex,
  };
  const result = await replay([{ height: 4, transactions: [tx] }], bound);
  const event = eventFor(result, tx);
  assert.equal(event.payerScriptHex, PAYER);
  assertAllocation(event, null);
  assert.equal(event.referralPaidSats, "0");
  assert.deepEqual([...result.ledger.referralBindings], [...bound.ledger.referralBindings]);
});

test("case 7: the old script is payable for 143 blocks after a change, a mismatch from the 144th", async () => {
  const registerOld = await registrationTx({ secret: A_SECRET, ownerPk: A_PK, script: REFERRER_OLD });
  const changeToNow = await registrationTx({ secret: A_SECRET, ownerPk: A_PK, script: REFERRER_NOW, payoutSeq: "1" });
  const changed = await replay(
    [
      { height: 2, transactions: [registerOld] },
      { height: 146, transactions: [changeToNow] },
    ],
    qualified,
  );
  const referrer = changed.ledger.referrers.get(A_PK);
  assert.equal(referrer.payoutScriptHex, REFERRER_NOW);
  assert.equal(referrer.previousPayoutScriptHex, REFERRER_OLD);

  for (const [height, reason] of [
    [146 + 143, null],
    [146 + 144, "PAYOUT_OUTPUT_MISMATCH"],
  ]) {
    const tx = mintTx({ referrerPk: A_PK, ...paidToScript(REFERRER_OLD) });
    const result = await replay([{ height, transactions: [tx] }], changed);
    assertAllocation(eventFor(result, tx), reason);
    assert.equal(result.ledger.referralBindings.size, reason === null ? 1 : 0);
  }
  // The current script is payable throughout.
  const current = mintTx({ referrerPk: A_PK, ...paidToScript(REFERRER_NOW) });
  const result = await replay([{ height: 146 + 1, transactions: [current] }], changed);
  assertAllocation(eventFor(result, current), null);
});

test("case 8: registration then MINT in one block pays; MINT then registration is NO_PAYOUT_SCRIPT", async () => {
  const register = await registrationTx({ secret: A_SECRET, ownerPk: A_PK, script: REFERRER_NOW });
  const mintAfter = mintTx({ referrerPk: A_PK, ...paidToScript(REFERRER_NOW) });
  const established = await replay([{ height: 2, transactions: [register, mintAfter] }], qualified);
  assertAllocation(eventFor(established, mintAfter), null);
  assert.equal(established.ledger.referralBindings.get(bindingKey(PAYER)), A_PK);

  const mintBefore = mintTx({ referrerPk: A_PK, ...paidToScript(REFERRER_NOW) });
  const refused = await replay([{ height: 2, transactions: [mintBefore, register] }], qualified);
  assertAllocation(eventFor(refused, mintBefore), "NO_PAYOUT_SCRIPT");
  assert.equal(eventFor(refused, register).accepted, true);
  assert.equal(refused.ledger.referralBindings.size, 0);
});

test(
  "case 10: stage crossings and the sellout partial fill end at exactly 2.1e15 atomic",
  { timeout: 300_000 },
  async () => {
    const pricing = {
      ...config.mint,
      stage_shares: NETWORK_MINT_PARAMETERS.regtest.stageShares,
      stage_unit_prices: CONSENSUS_MINT_ECONOMICS.stageUnitPricesSatsPerZsat,
      max_shares: MINT_TOTAL_SHARES,
      zsat_atomic_per_share: ATOMIC_PER_BTC_SHARE,
    };
    const quote = (shares, sold) => quoteMintAtomicPayment(BigInt(shares) * ATOMIC_PER_BTC_SHARE, sold, pricing);
    const blocks = [];
    // After the setup's two shares.
    let sold = registered.ledger.mintSoldAtomic;
    assert.equal(sold, 2n * ATOMIC_PER_BTC_SHARE);
    let height = 3;
    let transactions = [];
    const push = (tx) => {
      transactions.push(tx);
      if (transactions.length === 20) {
        blocks.push({ height: height++, transactions });
        transactions = [];
      }
    };
    // An 8-share MINT first, so every later 20-share MINT straddles a 100-share stage boundary every fifth time.
    const opening = mintTx({ shares: 8, paymentSats: quote(8, sold) });
    push(opening);
    sold += 8n * ATOMIC_PER_BTC_SHARE;
    // 103 full 20-share MINTs, alternately referred to A (treasury P - r) and unreferred.
    const crossings = [];
    for (let index = 0; index < 103; index += 1) {
      const paymentSats = quote(20, sold);
      const { referralSats } = mintReferralSats(paymentSats);
      const toA = { treasurySats: paymentSats - referralSats, extraOutputs: [[REFERRER_NOW, referralSats]] };
      const tx = mintTx({ shares: 20, paymentSats, ...(index % 2 === 0 ? { referrerPk: A_PK, ...toA } : {}) });
      push(tx);
      if (sold % (100n * ATOMIC_PER_BTC_SHARE) === 90n * ATOMIC_PER_BTC_SHARE)
        crossings.push({ tx, sold, paymentSats });
      sold += 20n * ATOMIC_PER_BTC_SHARE;
    }
    // 2,070 sold: an underpaid 15-share request fills a fraction, then an overpaid 20-share request takes exactly the
    // rest (a partial fill), and a MINT after the sellout is refused.
    const underpaid = mintTx({ shares: 15, paymentSats: quote(15, sold) - 123_457n });
    push(underpaid);
    const sellout = mintTx({ shares: 20, paymentSats: quote(20, sold) + 50_000n });
    push(sellout);
    const afterSellout = mintTx({ shares: 1, paymentSats: 400_000n });
    push(afterSellout);
    blocks.push({ height: height++, transactions });

    const result = await replay(blocks, registered);
    const mints = result.events.filter((event) => event.type === "MINT");
    assert.equal(mints.length, 107);
    const accepted = mints.filter((event) => event.accepted);
    assert.equal(
      accepted.length,
      106,
      mints.find((event) => !event.accepted && event.txid !== afterSellout.txid)?.reason,
    );
    const allocated = accepted.reduce((sum, event) => sum + BigInt(event.allocatedAtomic), 0n);
    assert.equal(allocated, 2_098n * ATOMIC_PER_BTC_SHARE);
    assert.equal(result.ledger.mintSoldAtomic, 2_100_000_000_000_000n);
    const charged = accepted.reduce((sum, event) => sum + BigInt(event.totalPriceSats ?? event.chargedSats), 0n);
    // 4.75 BTC for the whole sale, to the sat, less the setup's two shares.
    assert.equal(charged, 475_000_000n - 2n * P1);
    // The first stage crossing (90 -> 110 shares): 10 shares at 10 sats/ZSAT and 10 at 11.
    assert.equal(crossings.length, 20);
    assert.equal(crossings[0].sold, 90n * ATOMIC_PER_BTC_SHARE);
    assert.equal(crossings[0].paymentSats, 10n * 10_000n * 10n + 10n * 10_000n * 11n);
    for (const { tx, paymentSats } of crossings) {
      const event = eventFor(result, tx);
      assert.equal(event.accepted, true, event.reason);
      assert.equal(event.allocatedAtomic, (20n * ATOMIC_PER_BTC_SHARE).toString());
      assert.equal(BigInt(event.totalPriceSats ?? event.chargedSats), paymentSats);
    }

    const underpaidEvent = eventFor(result, underpaid);
    assert.ok(BigInt(underpaidEvent.allocatedAtomic) < 15n * ATOMIC_PER_BTC_SHARE);
    assert.ok(BigInt(underpaidEvent.allocatedAtomic) > 14n * ATOMIC_PER_BTC_SHARE);
    const selloutEvent = eventFor(result, sellout);
    assert.ok(BigInt(selloutEvent.allocatedAtomic) < 16n * ATOMIC_PER_BTC_SHARE);
    assert.ok(selloutEvent.overpaymentSats > 50_000, `overpayment ${selloutEvent.overpaymentSats}`);
    const referredEvents = mints.filter(
      (event) => event.referralPaidSats !== undefined && event.referralPaidSats !== "0",
    );
    assert.equal(referredEvents.length, 52);
    assert.equal(eventFor(result, afterSellout).accepted, false);
    assert.match(eventFor(result, afterSellout).reason, /exceeds remaining supply/);
  },
);

test("case 11: registration CLAIM in the MINT: qualification, R3, records, protocol scripts", async () => {
  // A qualified referrer registers (setup); an unqualified key cannot.
  const C_SECRET = "555";
  const C_PK = await poseidonHash([C_SECRET]);
  const unqualified = await registrationTx({ secret: C_SECRET, ownerPk: C_PK, script: `0014${"c1".repeat(20)}` });
  const noQualification = await replay([{ height: 3, transactions: [unqualified] }], registered);
  assert.equal(eventFor(noQualification, unqualified).accepted, false);
  assert.match(eventFor(noQualification, unqualified).reason, /qualified referrer/);

  // R3: a change within 144 blocks of the registration is refused; at 144 it is accepted.
  for (const [height, accepted] of [
    [2 + 143, false],
    [2 + 144, true],
  ]) {
    const change = await registrationTx({ secret: A_SECRET, ownerPk: A_PK, script: REFERRER_OLD, payoutSeq: "1" });
    const result = await replay([{ height, transactions: [change] }], registered);
    assert.equal(eventFor(result, change).accepted, accepted, eventFor(result, change).reason);
  }

  // A CLAIM with records is refused while the MINT is open.
  const withRecords = {
    type: "CLAIM",
    version: 3,
    records: [{ recordId: sha(Buffer.from(`${qualifyA.txid}:buyer`)) }],
    ticket: { ownerPk: "42", buyerKeyIndex: "7" },
    fees: { feeSats: 1000, feeOutputIndex: 0 },
    proofs: [],
  };
  withRecords.proofs.push({
    ownerId: A_PK,
    proof: await createClaimOwnerProof({
      network: "regtest",
      ownerId: A_PK,
      claimPayloadHash: computeClaimPayloadHash(withRecords, { network: "regtest" }),
      spendSecret: A_SECRET,
    }),
  });
  const recordsTx = claimTx(withRecords);
  const recordsResult = await replay([{ height: 3, transactions: [recordsTx] }], registered);
  assert.equal(eventFor(recordsResult, recordsTx).accepted, false);

  // No protocol script can be registered (B is qualified but not yet registered).
  for (const script of protocolScriptSet("regtest")) {
    if (script.length < 44) {
      // The P2A marker is not a payout script length at all: such a CLAIM cannot even be encoded.
      await assert.rejects(() => registrationTx({ secret: B_SECRET, ownerPk: B_PK, script }), /standard-length/);
      continue;
    }
    const protocol = await registrationTx({ secret: B_SECRET, ownerPk: B_PK, script });
    const result = await replay([{ height: 3, transactions: [protocol] }], registered);
    assert.equal(eventFor(result, protocol).accepted, false, script);
    assert.match(eventFor(result, protocol).reason, /protocol script|payout script is invalid/);
  }
});

test("buffer: a MINT paying the next-stage buffer is valid, allocates what it buys, and splits P 90/10", async () => {
  // From the setup's 2 shares to 99 with unreferred MINTs from other payers, so the next MINT crosses a stage.
  const fill = [20, 20, 20, 20, 17].map((shares, index) =>
    mintTx({ shares, paymentSats: 10_000n * 10n * BigInt(shares), payer: `0014${String(index).repeat(40)}` }),
  );
  const at99 = await replay([{ height: 3, transactions: fill }], registered);
  assert.equal(at99.ledger.mintSoldAtomic, 99n * ATOMIC_PER_BTC_SHARE);
  // Two shares: exactly 1 at 10 and 1 at 11 sats/ZSAT; the wallet's buffer prices both at 11.
  const exact = 10_000n * 10n + 10_000n * 11n;
  const buffered = 2n * 10_000n * 11n;
  const r = mintReferralSats(buffered).referralSats;
  const tx = mintTx({
    shares: 2,
    paymentSats: buffered,
    referrerPk: A_PK,
    treasurySats: buffered - r,
    extraOutputs: [[REFERRER_NOW, r]],
  });
  const result = await replay([{ height: 4, transactions: [tx] }], at99);
  const event = eventFor(result, tx);
  assert.equal(event.accepted, true, event.reason);
  assert.equal(event.allocatedAtomic, (2n * ATOMIC_PER_BTC_SHARE).toString());
  assert.equal(event.totalPriceSats, exact.toString());
  assert.equal(event.overpaymentSats, Number(buffered - exact));
  assert.equal(event.referralPaidSats, r.toString());
  assert.equal(result.ledger.referralBindings.get(bindingKey(PAYER)), A_PK);
  assert.equal(result.ledger.mintSoldAtomic, 101n * ATOMIC_PER_BTC_SHARE);

  // r taken from the charged price instead of P misprices both outputs: the MINT is invalid.
  const rFromCharged = mintReferralSats(exact).referralSats;
  const wrong = mintTx({
    shares: 2,
    paymentSats: buffered,
    referrerPk: A_PK,
    treasurySats: buffered - rFromCharged,
    extraOutputs: [[REFERRER_NOW, rFromCharged]],
  });
  const wrongResult = await replay([{ height: 4, transactions: [wrong] }], at99);
  assert.equal(eventFor(wrongResult, wrong).accepted, false);
  assert.match(eventFor(wrongResult, wrong).reason, /treasury output does not match/);
});

test("case 12: rollback of a referred MINT and a script change restores the referral state", async () => {
  const registerOld = await registrationTx({ secret: A_SECRET, ownerPk: A_PK, script: REFERRER_OLD });
  const changeToNow = await registrationTx({ secret: A_SECRET, ownerPk: A_PK, script: REFERRER_NOW, payoutSeq: "1" });
  const referred = mintTx({ referrerPk: A_PK, ...paidToScript(REFERRER_OLD) });
  const blocks = [
    { height: 1, transactions: [qualifyA, qualifyB] },
    { height: 2, transactions: [registerOld] },
    { height: 146, transactions: [changeToNow] },
    { height: 147, transactions: [referred] },
  ];
  const tip = await replay(blocks);
  assertAllocation(eventFor(tip, referred), null);
  assert.equal(tip.ledger.referralBindings.get(bindingKey(PAYER)), A_PK);
  assert.equal(tip.ledger.referrers.get(A_PK).previousPayoutScriptHex, REFERRER_OLD);

  for (const rollbackToHeight of [146, 2]) {
    const retained = await replay(blocks.filter((block) => block.height <= rollbackToHeight));
    const rolledBack = await rollbackMarketBlocks({
      blocks,
      rollbackToHeight,
      config,
      claimAware: true,
      verifyMint: verifyMarketReplayMint,
      verifyClaimOwnerProof: claimOwnerProofVerifierFor("regtest"),
      initialLedger: tip.ledger,
      initialNodeLedger: tip.nodeLedger,
    });
    assert.equal(rolledBack.stateRoot, retained.stateRoot, `root at ${rollbackToHeight}`);
    assert.deepEqual([...rolledBack.ledger.referralBindings], [...retained.ledger.referralBindings]);
    assert.deepEqual(rolledBack.ledger.referrers.get(A_PK), retained.ledger.referrers.get(A_PK));
    assert.equal(rolledBack.ledger.mintSoldAtomic, retained.ledger.mintSoldAtomic);
    assert.equal(rolledBack.ledger.mintedShares, retained.ledger.mintedShares);
  }
  const atRegistration = await replay(blocks.slice(0, 2));
  assert.equal(atRegistration.ledger.referrers.get(A_PK).payoutScriptHex, REFERRER_OLD);
  assert.equal(atRegistration.ledger.referrers.get(A_PK).previousPayoutScriptHex ?? null, null);
  assert.equal(atRegistration.ledger.referralBindings.size, 0);
});
