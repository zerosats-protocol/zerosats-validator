// MINT referral paid in BTC ("btc-10pct", DESIGN-MINT-REFERRAL-BTC-20261207.md section 1.2): the output verdict, the
// MINT verifier, and the replay's resolution of the referrer and its scripts.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  encodeMintPayloadV4,
  encodeMintPayloadV5,
  decodeMintPayloadV4,
  computeMintV4Hbody,
} from "../src/mint-payload-v3.mjs";
import { encodeEnvelope, ENVELOPE_TYPES } from "../src/exp2/envelope.mjs";
import { verifyMintTransaction } from "../src/mint-verifier.mjs";
import { processMintTransaction } from "../../packages/zsat-core/src/state/market-replay-mint.mjs";
import {
  judgeMintReferralOutputs,
  MINT_REFERRAL_IGNORED_REASONS,
} from "../../packages/zsat-core/src/rules/mint-referral-btc.mjs";
import { protocolScriptSet } from "../../packages/zsat-core/src/rules/protocol-destinations.mjs";
import { ATOMIC_PER_BTC_SHARE, REFERRER_NOW, REFERRER_OLD, btcConfig } from "./helpers/mint-referral-btc-fixture.mjs";

const TREASURY = `0014${"0d".repeat(20)}`;

function judge(treasurySats, extraOutputs = [], { referral, ignoredReason = null, paymentSats = 200_000n } = {}) {
  return judgeMintReferralOutputs({
    paymentSats,
    outputs: [{ scriptHex: TREASURY, sats: treasurySats }, ...extraOutputs],
    treasuryScriptHex: TREASURY,
    referral: referral === undefined ? { ownerPk: "789", acceptedScripts: [REFERRER_NOW, REFERRER_OLD] } : referral,
    ignoredReason,
  });
}

test("H-2 verdict: the treasury output alone decides validity, the referrer output decides the referral", () => {
  const paid = judge(180_000, [{ scriptHex: REFERRER_NOW, sats: 20_000 }]);
  assert.equal(paid.ok, true);
  assert.equal(paid.referralEstablished, true);
  assert.equal(paid.referralPaidSats, "20000");
  assert.equal(paid.referralOutputIndex, 1);
  assert.equal(paid.allocationSats, "200000");
  // A script still inside its change grace is accepted.
  assert.equal(judge(180_000, [{ scriptHex: REFERRER_OLD, sats: 20_000 }]).referralEstablished, true);
  // Treasury takes everything: valid, no referral, even with a valid referrer.
  const full = judge(200_000);
  assert.equal(full.ok, true);
  assert.equal(full.referralEstablished, false);
  assert.equal(full.referralIgnoredReason, null);
  assert.equal(full.allocationSats, "200000");
  assert.equal(judge(200_000, [], { referral: null }).referralIgnoredReason, null);
  // Treasury P - r: valid whatever happens to the other 10%; the referral needs exactly one exact output. Without it
  // only what the treasury received is allocated.
  for (const others of [
    [],
    [{ scriptHex: REFERRER_NOW, sats: 19_999 }],
    [{ scriptHex: REFERRER_NOW, sats: 20_001 }],
    [
      { scriptHex: REFERRER_NOW, sats: 20_000 },
      { scriptHex: REFERRER_OLD, sats: 20_000 },
    ],
    [{ scriptHex: `0014${"ee".repeat(20)}`, sats: 20_000 }],
  ]) {
    const verdict = judge(180_000, others);
    assert.equal(verdict.ok, true);
    assert.equal(verdict.referralEstablished, false);
    assert.equal(verdict.referralIgnoredReason, MINT_REFERRAL_IGNORED_REASONS.PAYOUT_OUTPUT_MISMATCH);
    assert.equal(verdict.allocationSats, "180000");
  }
  // An invalid referrer keeps its own reason, and the MINT stays valid at P - r.
  const self = judge(180_000, [{ scriptHex: REFERRER_NOW, sats: 20_000 }], { referral: null, ignoredReason: "SELF" });
  assert.equal(self.ok, true);
  assert.equal(self.referralEstablished, false);
  assert.equal(self.referralIgnoredReason, "SELF");
  assert.equal(self.allocationSats, "180000");
  // Any other treasury amount is invalid.
  for (const sats of [179_999, 180_001, 199_999, 200_001]) assert.equal(judge(sats).ok, false);
  // Below the dust minimum rEff is 0, so only the full payment is valid.
  assert.equal(judge(4_914, [], { paymentSats: 5_459n }).ok, false);
  assert.equal(judge(5_459, [], { paymentSats: 5_459n }).ok, true);
  assert.equal(judge(4_914, [{ scriptHex: REFERRER_NOW, sats: 546 }], { paymentSats: 5_460n }).ok, true);
  assert.equal(
    judgeMintReferralOutputs({
      paymentSats: 1n,
      outputs: [],
      treasuryScriptHex: TREASURY,
      referral: null,
    }).ok,
    false,
  );
});

async function btcMintCase({
  treasurySats,
  referrerOutputs = [],
  mintReferral,
  paymentSats = 200_000,
  bodyVersion = 5,
  legacyConfig = false,
}) {
  const config = await btcConfig();
  if (legacyConfig) {
    delete config.mint.referral_mode;
    config.mint.zsat_atomic_per_share = 900_000_000_000;
    config.mint.sats_per_share = 90_000;
    config.referral.reward_atomic_zsat_per_share = 100_000_000_000;
  }
  const outputs = [
    { sats: config.mint.p2a_marker_sats, scriptHex: config.mint.p2a_marker_script },
    { sats: treasurySats, scriptHex: config.mint.treasury_script },
    { sats: 25_000, scriptHex: config.mint.voucher_pool_script },
    ...referrerOutputs,
  ];
  const record = {
    requestedShares: 2,
    paymentSats: String(paymentSats),
    voucherSats: "25000",
    buyerPk: "123456",
    buyerViewPk: Buffer.alloc(32, 1),
    buyerCiphertext: Buffer.alloc(176, 2),
    referral:
      bodyVersion === 5
        ? { referrerPk: "789" }
        : { referrerPk: "789", referrerViewPk: Buffer.alloc(32, 3), referrerCiphertext: Buffer.alloc(176, 4) },
    encodingVersion: bodyVersion,
    hbody: "0",
    envelope: encodeEnvelope({ type: ENVELOPE_TYPES.MINT, assetId: 0 }),
  };
  record.hbody = computeMintV4Hbody({ record, outputs }).toString();
  return verifyMintTransaction({
    payload: bodyVersion === 5 ? encodeMintPayloadV5(record) : encodeMintPayloadV4(record),
    outputs,
    config,
    mintedShares: 0,
    mintSoldAtomic: 0n,
    txid: "ab".repeat(32),
    mintReferral,
  });
}

test("btc-10pct MINT allocates P or what the treasury got and makes only the buyer note", async () => {
  const referral = { ownerPk: "789", acceptedScripts: [REFERRER_NOW] };
  const paid = await btcMintCase({
    treasurySats: 180_000,
    referrerOutputs: [{ sats: 20_000, scriptHex: REFERRER_NOW }],
    mintReferral: { referral, ignoredReason: null },
  });
  assert.equal(paid.ok, true, paid.reason);
  assert.equal(paid.shares, 2);
  assert.equal(paid.allocatedAtomic, (2n * ATOMIC_PER_BTC_SHARE).toString());
  assert.equal(paid.noteValueAtomic, (2n * ATOMIC_PER_BTC_SHARE).toString());
  assert.equal(paid.notes.referral, null);
  assert.equal(paid.rewardCommitment, null);
  assert.equal(paid.rewardValueAtomic, null);
  assert.equal(paid.hasReferrer, true);
  assert.equal(paid.referrerPk, "789");
  assert.equal(paid.referralVerdict.referralPaidSats, "20000");
  assert.equal(paid.chargedSats, "200000");

  // Unreferred: the full payment's shares. A referrer refused by the replay: only what the treasury received.
  const full = await btcMintCase({ treasurySats: 200_000, mintReferral: { referral: null, ignoredReason: null } });
  assert.equal(full.ok, true, full.reason);
  assert.equal(full.shares, 2);
  assert.equal(full.hasReferrer, false);
  const refused = await btcMintCase({
    treasurySats: 180_000,
    referrerOutputs: [{ sats: 20_000, scriptHex: REFERRER_NOW }],
    mintReferral: { referral: null, ignoredReason: "NO_PAYOUT_SCRIPT" },
  });
  assert.equal(refused.ok, true, refused.reason);
  assert.equal(refused.shares, 1);
  assert.equal(refused.allocatedAtomic, "1800000000000");
  assert.equal(refused.chargedSats, "180000");
  assert.equal(refused.overpaymentSats, 0);
  assert.equal(refused.hasReferrer, false);
  assert.equal(refused.referralVerdict.referralIgnoredReason, "NO_PAYOUT_SCRIPT");

  const wrong = await btcMintCase({ treasurySats: 190_000, mintReferral: { referral, ignoredReason: null } });
  assert.equal(wrong.ok, false);
  assert.match(wrong.reason, /treasury output does not match/);
  await assert.rejects(() => btcMintCase({ treasurySats: 200_000, mintReferral: undefined }), {
    name: "ReplayContextError",
    message: /resolved by the replay/,
  });
});

// Replay-side resolution of the referrer (state/market-replay-mint.mjs), with the verifier stubbed to capture it.
const PAYER = `0014${"aa".repeat(20)}`;
const BINDING_KEY = createHash("sha256").update(Buffer.from(PAYER, "hex")).digest("hex");

async function replayBtcMint({ referrers, bindings = new Map(), referrerPk = "789", verdict, height = 200 }) {
  const config = await btcConfig();
  const paymentInput = { txid: "01".repeat(32), vout: 0, witness: ["11".repeat(64)] };
  const ledger = {
    referralBindings: bindings,
    referrers,
    mintedShares: 0,
    mintSoldAtomic: 0n,
    mintedAtomic: 0n,
    burnedAtomic: 0n,
    circulatingAtomic: 0n,
    noteCommitments: [],
    knownNoteRootHistory: [],
  };
  const events = [];
  let seen;
  await processMintTransaction({
    tx: { txid: "ab".repeat(32), inputs: [paymentInput] },
    payload: { type: "MINT", referral: { referrerPk }, requestedShares: 1, buyerPk: "123" },
    block: { height },
    txIndex: 0,
    config,
    ledger,
    claimAware: false,
    resolved: [{ coinbase: false, input: paymentInput, prevout: { scriptHex: PAYER } }],
    events,
    verifyMint: async ({ mintReferral }) => {
      seen = mintReferral;
      return {
        ok: true,
        shares: 1,
        allocatedAtomic: ATOMIC_PER_BTC_SHARE.toString(),
        chargedSats: "100000",
        noteValueAtomic: ATOMIC_PER_BTC_SHARE.toString(),
        notes: { buyer: { commitment: "11", ownerPk: "123", value: ATOMIC_PER_BTC_SHARE.toString(), credits: 5 } },
        referralVerdict: verdict(mintReferral),
      };
    },
  });
  return { seen, event: events[0], ledger };
}

const qualified = (fields = {}) => ({
  eligible: true,
  qualification: { type: "MINT", txid: "cc".repeat(32), shares: 1, payerBindingKey: "other" },
  payoutScriptHex: REFERRER_NOW,
  registrationHeight: 10,
  ...fields,
});
const establish = (mintReferral) =>
  mintReferral.referral
    ? {
        ok: true,
        referralEstablished: true,
        referralSats: "10000",
        referralPaidSats: "10000",
        referralOutputIndex: 3,
        referralIgnoredReason: null,
      }
    : {
        ok: true,
        referralEstablished: false,
        referralSats: "10000",
        referralPaidSats: "0",
        referralOutputIndex: null,
        referralIgnoredReason: mintReferral.ignoredReason,
      };

test("btc-10pct replay passes the referrer and its scripts, and binds only an established referral", async () => {
  const { seen, event, ledger } = await replayBtcMint({
    referrers: new Map([["789", qualified()]]),
    verdict: establish,
  });
  assert.deepEqual(seen, { referral: { ownerPk: "789", acceptedScripts: [REFERRER_NOW] }, ignoredReason: null });
  assert.equal(event.accepted, true);
  assert.equal(event.referralIgnoredReason, null);
  assert.equal(event.referralPaidSats, "10000");
  assert.equal(ledger.referralBindings.get(BINDING_KEY), "789");
  assert.equal(ledger.mintedShares, 1);
  assert.equal(ledger.mintSoldAtomic, ATOMIC_PER_BTC_SHARE);

  // A previous script inside its grace stays payable; after the grace only the current one.
  const changed = qualified({ previousPayoutScriptHex: REFERRER_OLD, changedAtHeight: 100 });
  const inGrace = await replayBtcMint({ referrers: new Map([["789", changed]]), verdict: establish, height: 243 });
  assert.deepEqual(inGrace.seen.referral.acceptedScripts, [REFERRER_NOW, REFERRER_OLD]);
  const afterGrace = await replayBtcMint({ referrers: new Map([["789", changed]]), verdict: establish, height: 244 });
  assert.deepEqual(afterGrace.seen.referral.acceptedScripts, [REFERRER_NOW]);

  // Not established by the outputs: no binding.
  const mismatch = await replayBtcMint({
    referrers: new Map([["789", qualified()]]),
    verdict: () => ({
      ok: true,
      referralEstablished: false,
      referralSats: "10000",
      referralPaidSats: "0",
      referralOutputIndex: null,
      referralIgnoredReason: "PAYOUT_OUTPUT_MISMATCH",
    }),
  });
  assert.equal(mismatch.event.referralIgnoredReason, "PAYOUT_OUTPUT_MISMATCH");
  assert.equal(mismatch.ledger.referralBindings.size, 0);
});

test("btc-10pct replay refuses a referrer without a script, with a protocol script, or paid by itself", async () => {
  const noScript = await replayBtcMint({
    referrers: new Map([["789", qualified({ payoutScriptHex: null })]]),
    verdict: establish,
  });
  assert.deepEqual(noScript.seen, { referral: null, ignoredReason: "NO_PAYOUT_SCRIPT" });
  assert.equal(noScript.event.accepted, true);
  assert.equal(noScript.ledger.referralBindings.size, 0);

  const treasury = [...protocolScriptSet("regtest")][0];
  const protocol = await replayBtcMint({
    referrers: new Map([["789", qualified({ payoutScriptHex: treasury })]]),
    verdict: establish,
  });
  assert.equal(protocol.seen.ignoredReason, "PROTOCOL_SCRIPT");

  // The payer pays from the referrer's previous script, still inside its grace: SELF.
  const selfOld = await replayBtcMint({
    referrers: new Map([["789", qualified({ previousPayoutScriptHex: PAYER, changedAtHeight: 150 })]]),
    verdict: establish,
  });
  assert.equal(selfOld.seen.ignoredReason, "SELF");

  const unknown = await replayBtcMint({ referrers: new Map(), verdict: establish });
  assert.equal(unknown.seen.ignoredReason, "UNKNOWN");
  const ineligible = await replayBtcMint({
    referrers: new Map([["789", qualified({ eligible: false })]]),
    verdict: establish,
  });
  assert.equal(ineligible.seen.ignoredReason, "INELIGIBLE");
  const none = await replayBtcMint({ referrers: new Map(), referrerPk: "0", verdict: establish });
  assert.deepEqual(none.seen, { referral: null, ignoredReason: null });

  // A payer bound to a referrer pays that referrer, whatever the payload names.
  const bound = await replayBtcMint({
    referrers: new Map([
      ["789", qualified()],
      ["456", qualified({ payoutScriptHex: REFERRER_OLD })],
    ]),
    bindings: new Map([[BINDING_KEY, "456"]]),
    verdict: establish,
  });
  assert.deepEqual(bound.seen.referral, { ownerPk: "456", acceptedScripts: [REFERRER_OLD] });
  assert.equal(bound.ledger.referralBindings.get(BINDING_KEY), "456");
});

test("review 22 M-2: a wrapper that drops mintReferral stops the replay, never rejects the MINT", async () => {
  const config = await btcConfig();
  const paymentInput = { txid: "01".repeat(32), vout: 0, witness: ["11".repeat(64)] };
  const ledger = {
    referralBindings: new Map(),
    referrers: new Map(),
    mintedShares: 0,
    mintSoldAtomic: 0n,
    mintedAtomic: 0n,
    burnedAtomic: 0n,
    circulatingAtomic: 0n,
    noteCommitments: [],
    knownNoteRootHistory: [],
  };
  const events = [];
  await assert.rejects(
    () =>
      processMintTransaction({
        tx: { txid: "ab".repeat(32), inputs: [paymentInput], outputs: [] },
        payload: { type: "MINT", referral: { referrerPk: "0" }, requestedShares: 1, buyerPk: "123" },
        block: { height: 5 },
        txIndex: 0,
        config,
        ledger,
        claimAware: false,
        resolved: [{ coinbase: false, input: paymentInput, prevout: { scriptHex: PAYER } }],
        events,
        // An old-style wrapper: forwards everything except mintReferral.
        verifyMint: ({ payload, mintSoldAtomic }) =>
          verifyMintTransaction({
            payload: Buffer.alloc(0),
            decodedPayload: { ...payload, assetId: 0, paymentSats: "100000" },
            outputs: [],
            config,
            mintedShares: 0,
            mintSoldAtomic,
            txid: "ab".repeat(32),
          }),
      }),
    { name: "ReplayContextError" },
  );
  assert.deepEqual(events, []);
});

test("review 22: the event names the bound referrer A it judged, not the payload's B", async () => {
  const refusedA = await replayBtcMint({
    referrers: new Map([
      ["789", qualified()],
      ["456", qualified({ payoutScriptHex: null })],
    ]),
    bindings: new Map([[BINDING_KEY, "456"]]),
    verdict: establish,
  });
  assert.equal(refusedA.seen.ignoredReason, "NO_PAYOUT_SCRIPT");
  assert.equal(refusedA.event.referrerPk, "456");
  assert.equal(refusedA.event.referralIgnoredReason, "NO_PAYOUT_SCRIPT");
  assert.equal(refusedA.ledger.referralBindings.get(BINDING_KEY), "456");
});

test("payload v5: the referral section carries only referrerPk, and each mode accepts only its own body", async () => {
  const base = {
    requestedShares: 1,
    paymentSats: "100000",
    voucherSats: "25000",
    buyerPk: "123456",
    buyerViewPk: Buffer.alloc(32, 1),
    buyerCiphertext: Buffer.alloc(176, 2),
    hbody: "7",
    envelope: encodeEnvelope({ type: ENVELOPE_TYPES.MINT, assetId: 0 }),
  };
  const v5 = encodeMintPayloadV5({ ...base, encodingVersion: 5, referral: { referrerPk: "789" } });
  const v4 = encodeMintPayloadV4({
    ...base,
    referral: { referrerPk: "789", referrerViewPk: Buffer.alloc(32, 3), referrerCiphertext: Buffer.alloc(176, 4) },
  });
  assert.equal(v5[8], 5);
  assert.equal(v4.length - v5.length, 32 + 176);
  const decoded = decodeMintPayloadV4(v5);
  assert.equal(decoded.encodingVersion, 5);
  assert.deepEqual(decoded.referral, { referrerPk: "789" });
  assert.deepEqual(Buffer.from(encodeMintPayloadV5(decoded)), Buffer.from(v5));
  const unreferred = encodeMintPayloadV5({ ...base, encodingVersion: 5, referral: { referrerPk: "0" } });
  assert.equal(unreferred.length, v5.length - 32);
  assert.deepEqual(decodeMintPayloadV4(unreferred).referral, { referrerPk: "0" });
  // Trailing bytes and a v4-length referral section are refused.
  assert.throws(() => decodeMintPayloadV4(Buffer.concat([v5, Buffer.alloc(1)])), /length/);
  assert.throws(() => decodeMintPayloadV4(Buffer.concat([v4.subarray(0, 8), Buffer.from([5]), v4.subarray(9)])));
  // A record that names v4 cannot be encoded as v5 (its hbody would hash the v4 referral section).
  assert.throws(() => encodeMintPayloadV5({ ...base, referral: { referrerPk: "789" }, encodingVersion: 4 }), /v4/);

  const mintReferral = { referral: null, ignoredReason: null };
  const v4InBtc = await btcMintCase({ treasurySats: 200_000, mintReferral, bodyVersion: 4 });
  assert.equal(v4InBtc.ok, false);
  assert.match(v4InBtc.reason, /MINT body v4 is not accepted under mint referral mode btc-10pct/);
  const v5InLegacy = await btcMintCase({ treasurySats: 200_000, bodyVersion: 5, legacyConfig: true });
  assert.equal(v5InLegacy.ok, false);
  assert.match(v5InLegacy.reason, /MINT body v5 is not accepted under mint referral mode zsat-note-v1/);
});
