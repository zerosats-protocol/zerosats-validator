import test from "node:test";
import assert from "node:assert/strict";
import { getPoseidon } from "../../packages/zsat-core/src/rules/note-primitives.mjs";
import { validateReferralPayment } from "../../packages/zsat-core/src/rules/market-buy-verifier.mjs";
import { noteCommitmentMatches } from "../src/exp2/note-encryption.mjs";
import { computeNoteCommitment } from "../../packages/zsat-core/src/rules/note-commitment.mjs";
import { poseidonHash } from "../../packages/zsat-core/src/rules/note-primitives.mjs";
import {
  qualifyReferrerFromBuy,
  recordReferrerQualification,
} from "../../packages/zsat-core/src/state/market-referrer-qualification.mjs";
import { hashStateV2 } from "../../packages/zsat-core/src/state/state-root-v2.mjs";
import { createStateRootV2FixtureState } from "./helpers/state-root-v2-state.mjs";
import { isSelfReferral } from "../../packages/zsat-core/src/rules/referral-self.mjs";

test("SELF comparison normalizes hexadecimal and decimal buyer field keys", () => {
  assert.equal(isSelfReferral({ referrerPk: "42", buyerPk: "0x2a" }), true);
  // A key that is not a field element fails closed instead of being treated as a different key.
  assert.throws(() => isSelfReferral({ referrerPk: "42", buyerPk: "zz42" }), {
    name: "TypeError",
    message: "buyerPk is not a field element",
  });
  assert.throws(() => isSelfReferral({ referrerPk: "nope", buyerPk: "42" }), {
    name: "TypeError",
    message: "referrerPk is not a field element",
  });
});

test("BUY accepts the no-referrer form during registration grace and rejects it at the boundary", () => {
  const referralContext = {
    boundReferrerPk: "9",
    inclusionHeight: 100,
    referrers: new Map([["9", { eligible: true, payoutScriptHex: "5120" + "11".repeat(32), registrationHeight: 100 }]]),
  };
  const sameBlock = validateReferralPayment({
    payload: { referrerPk: "0" },
    tx: { outputs: [] },
    referralContext,
    expectedReferralSats: 0n,
  });
  assert.deepEqual(sameBlock, { hasReferrer: false, bindReferrerPk: null });
  const nextBlock = validateReferralPayment({
    payload: { referrerPk: "0" },
    tx: { outputs: [] },
    referralContext: { ...referralContext, inclusionHeight: 101 },
    expectedReferralSats: 0n,
  });
  assert.deepEqual(nextBlock, { hasReferrer: false, bindReferrerPk: null });
  assert.deepEqual(
    validateReferralPayment({
      payload: { referrerPk: "0" },
      tx: { outputs: [] },
      referralContext: { ...referralContext, inclusionHeight: 243 },
      expectedReferralSats: 0n,
    }),
    { hasReferrer: false, bindReferrerPk: null },
  );
  assert.throws(
    () =>
      validateReferralPayment({
        payload: { referrerPk: "0" },
        tx: { outputs: [] },
        referralContext: { ...referralContext, inclusionHeight: 244 },
        expectedReferralSats: 0n,
      }),
    { message: "BUY omits the payer address bound referrer after the 144-block registration grace period" },
  );
  assert.throws(
    () =>
      validateReferralPayment({
        payload: { referrerPk: "0" },
        tx: { outputs: [] },
        referralContext: { ...referralContext, inclusionHeight: undefined },
        expectedReferralSats: 0n,
      }),
    { message: "BUY referral context is missing the inclusion block height" },
  );
  assert.throws(
    () =>
      validateReferralPayment({
        payload: { referrerPk: "0" },
        tx: { outputs: [] },
        referralContext: { ...referralContext, inclusionHeight: undefined },
        expectedReferralSats: 0n,
        height: 100,
      }),
    { message: "BUY referral context is missing the inclusion block height" },
  );
});

test("note commitment matching uses five inputs at s=0 and six inputs otherwise", async () => {
  const poseidon = await getPoseidon();
  const baseNote = { assetId: "1", value: "1000", credits: "2", rho: "4" };
  assert.equal(
    await noteCommitmentMatches(
      poseidon,
      { ...baseNote, s: "0" },
      "3",
      "14546719410980551846933649702147171175343528501096437193262850003156073562493",
    ),
    true,
  );
  assert.equal(
    await noteCommitmentMatches(
      poseidon,
      { ...baseNote, s: "5" },
      "3",
      "9458242321601131254149996209159384994678638871603713158350064031976511132530",
    ),
    true,
  );
  assert.equal(
    await noteCommitmentMatches(
      poseidon,
      { ...baseNote, s: "00" },
      "3",
      "14546719410980551846933649702147171175343528501096437193262850003156073562493",
    ),
    await noteCommitmentMatches(
      poseidon,
      { ...baseNote, s: "0" },
      "3",
      "14546719410980551846933649702147171175343528501096437193262850003156073562493",
    ),
  );
});

test("shared note commitment treats decimal zero salts identically", async () => {
  const note = { assetId: "1", value: "1000", credits: "2", rho: "4" };
  const withZero = await computeNoteCommitment({ ...note, s: "0" }, "3", poseidonHash);
  const withPaddedZero = await computeNoteCommitment({ ...note, s: "00" }, "3", poseidonHash);
  assert.equal(withPaddedZero, withZero);
});

test("BUY qualification uses gross thresholds, buyerPk ownership, and is idempotent", () => {
  const ledger = { referrers: new Map() };
  assert.equal(
    qualifyReferrerFromBuy({ ledger, buyerPk: "1001", txid: "aa", grossSats: 99_999n, ruleVersion: 1 }),
    false,
  );
  assert.equal(ledger.referrers.has("1001"), false);
  const payerBindingKey = "ab".repeat(32);
  assert.equal(
    qualifyReferrerFromBuy({
      ledger,
      buyerPk: "2002",
      txid: "bb",
      grossSats: 100_000n,
      payerBindingKey,
      ruleVersion: 1,
    }),
    true,
  );
  assert.equal(ledger.referrers.get("2002").eligible, true);
  assert.equal(ledger.referrers.get("2002").qualification.grossSats, "100000");
  assert.equal(ledger.referrers.get("2002").payoutScriptHex, null);
  assert.equal(ledger.referrers.get("2002").qualification.payerBindingKey, payerBindingKey);
  assert.equal(ledger.referrers.has("1001"), false);

  const before = structuredClone(ledger.referrers.get("2002"));
  const stateBefore = createStateRootV2FixtureState();
  stateBefore.referrers = [...ledger.referrers];
  const fullStateRootBefore = hashStateV2(stateBefore);
  recordReferrerQualification({
    ledger,
    ownerPk: "2002",
    qualification: { type: "BUY", txid: "cc", grossSats: "200000" },
  });
  assert.deepEqual(ledger.referrers.get("2002"), before);
  const stateAfter = createStateRootV2FixtureState();
  stateAfter.referrers = [...ledger.referrers];
  assert.equal(hashStateV2(stateAfter), fullStateRootBefore);
});

test("a BUY cannot turn an attacker into the payout owner for an impersonated buyerPk", () => {
  const ledger = { referrers: new Map() };
  const victimPk = "2002";
  const attackerPk = "1001";
  const victimPayoutScriptHex = `5120${"22".repeat(32)}`;
  qualifyReferrerFromBuy({ ledger, buyerPk: victimPk, txid: "aa", grossSats: 100_000n, ruleVersion: 1 });

  assert.equal(ledger.referrers.get(victimPk).eligible, true);
  assert.equal(ledger.referrers.get(victimPk).payoutScriptHex, null);
  assert.equal(ledger.referrers.has(attackerPk), false);
  assert.throws(
    () =>
      validateReferralPayment({
        payload: { referrerPk: attackerPk },
        tx: { outputs: [] },
        referralContext: { payerScriptHex: "0014" + "33".repeat(20), referrers: ledger.referrers },
        expectedReferralSats: 5_000n,
        height: 500,
      }),
    { message: "BUY referral code is unknown or unqualified" },
  );

  const registeredReferrers = new Map([
    [victimPk, { eligible: true, payoutScriptHex: victimPayoutScriptHex, registrationHeight: 100 }],
  ]);
  const victimPayout = validateReferralPayment({
    payload: {
      referrerPk: victimPk,
      referrerScriptHex: victimPayoutScriptHex,
      referrerOutputIndex: 0,
    },
    tx: { outputs: [{ scriptHex: victimPayoutScriptHex, sats: 5_000n }] },
    referralContext: { payerScriptHex: "0014" + "33".repeat(20), referrers: registeredReferrers },
    expectedReferralSats: 5_000n,
    height: 501,
  });
  assert.equal(victimPayout.hasReferrer, true);
  assert.equal(victimPayout.bindReferrerPk, victimPk);
  assert.equal(registeredReferrers.get(victimPk).payoutScriptHex, victimPayoutScriptHex);
  assert.equal(registeredReferrers.has(attackerPk), false);
});
