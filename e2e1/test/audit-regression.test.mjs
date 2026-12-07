import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { processMintTransaction } from "../../packages/zsat-core/src/state/market-replay-mint.mjs";
import {
  ATOMIC_PER_SHARE,
  NETWORK_MINT_PARAMETERS,
  REFERRAL_REWARD_ATOMIC_PER_SHARE,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { processClaimTransaction } from "../../packages/zsat-core/src/state/market-replay-claim.mjs";
import { createMarketLedger } from "../../packages/zsat-core/src/state/market-ledger.mjs";
import { deriveClaimNote } from "../../packages/zsat-core/src/rules/claim-verifier.mjs";
import {
  validateReferralBinding,
  validateReferralPayment,
} from "../../packages/zsat-core/src/rules/market-buy-verifier.mjs";
import {
  adjudicateDigestHeight,
  divergencePausesTrading,
  getDigestWarnings,
} from "../../packages/zsat-core/src/state/digest-consensus.mjs";

function testMintConfig() {
  return {
    protocol: { network: "regtest" },
    mint: {
      zsat_atomic_per_share: ATOMIC_PER_SHARE.toString(),
      stage_shares: NETWORK_MINT_PARAMETERS.regtest.stageShares,
      max_shares: NETWORK_MINT_PARAMETERS.regtest.totalShares,
    },
  };
}

function nodeLedger(reports) {
  const stakes = new Map();
  const digests = [];
  reports.forEach((stateRoot, index) => {
    const stakeTxid = (index + 1).toString(16).padStart(2, "0").repeat(32);
    stakes.set(stakeTxid, {
      stakeTxid,
      stakedAtHeight: 1,
      unstakeRequestedHeight: null,
      unstakeCompleted: false,
      digests: [],
    });
    digests.push({ stakeTxid, height: 100, stateRoot });
  });
  return {
    stakes,
    digests,
    deviantStakeTxids: [],
    computedStateRootHistory: [{ height: 100, stateRoot: "11".repeat(32) }],
  };
}

test("H1 referral squat PoC: a MINT with a victim's ownerPk registers no payout script for the attacker", async () => {
  const payerScript = `0014${"aa".repeat(20)}`;
  const ledger = {
    referralBindings: new Map(),
    referrers: new Map(),
    mintedShares: 0,
    mintedAtomic: 0n,
    burnedAtomic: 0n,
    circulatingAtomic: 0n,
    noteCommitments: [],
    knownNoteRootHistory: [],
  };
  const events = [];
  await processMintTransaction({
    tx: { txid: "cd".repeat(32), inputs: [] },
    payload: { type: "MINT", requestedShares: 1, referral: { referrerPk: "0" } },
    block: { height: 100 },
    txIndex: 0,
    config: testMintConfig(),
    ledger,
    claimAware: false,
    resolved: [{ coinbase: false, prevout: { scriptHex: payerScript } }],
    events,
    verifyMint: async () => ({
      ok: true,
      shares: 1,
      noteValueAtomic: ATOMIC_PER_SHARE.toString(),
      notes: {
        buyer: { commitment: "11", ownerPk: "123", value: ATOMIC_PER_SHARE.toString(), credits: 1 },
      },
    }),
  });
  assert.equal(events[0].accepted, true);
  // The minted ownerPk becomes referral-eligible (option R), but no BTC payout script is attached: the attacker's
  // payer script is never registered, and the victim's reward notes stay spendable only with the victim's key.
  assert.deepEqual(ledger.referrers.get("123"), {
    payoutScriptHex: null,
    eligible: true,
    qualification: {
      type: "MINT",
      txid: "cd".repeat(32),
      shares: 1,
      payerBindingKey: createHash("sha256").update(Buffer.from(payerScript, "hex")).digest("hex"),
    },
  });
  assert.equal(ledger.referralBindings.size, 0);
});

test("A1/R3 payout script: registered under the proven owner only, changed at most every 144 blocks", async () => {
  const txid = "d1".repeat(32);
  const payoutScript = `0014${"bc".repeat(20)}`;
  const config = { protocol: { asset_id: 0, network: "regtest" }, mint: { claim_rho_domain: "6508617716810206808" } };
  const entitlement = {
    recordId: "record-1",
    ownerId: "owner-1",
    valueAtomic: "100",
    credits: 1,
    claimed: false,
  };
  const note = await deriveClaimNote({
    txid,
    sequence: 0,
    row: { ...entitlement, oneTimeOwnerPk: "123" },
    config,
  });
  const payload = {
    type: "CLAIM",
    version: 3,
    records: [{ recordId: entitlement.recordId }],
    proofs: [{ ownerId: entitlement.ownerId, proof: new Uint8Array() }],
    ticket: { ownerPk: "123", buyerKeyIndex: "0" },
    fees: { feeSats: 0, feeOutputIndex: 0 },
    referrerPayoutScriptHex: payoutScript,
    payoutSeq: "0",
  };
  const ledger = {
    mintCloseHeight: 1,
    pendingEntitlements: new Map([[entitlement.recordId, entitlement]]),
    pendingClaimAtomic: 100n,
    circulatingAtomic: 0n,
    noteCommitments: [],
    referrers: new Map(),
  };
  const nodeLedger = { stakes: new Map() };
  const events = [];
  await processClaimTransaction({
    tx: { txid, outputs: [{}] },
    payload,
    block: { height: 2 },
    txIndex: 0,
    config,
    ledger,
    nodeLedger,
    verifyClaimOwnerProof: async () => true,
    claimAware: true,
    actualFeeSats: 0n,
    events,
  });
  assert.equal(events[0].accepted, true);
  // "123" is the caller-chosen ticket owner (it could be a victim's public ownerPk); only owner-1 proved control.
  assert.equal(ledger.referrers.has("123"), false);
  assert.equal(ledger.referrers.get("owner-1").payoutScriptHex, payoutScript);
  assert.equal(ledger.pendingEntitlements.get(entitlement.recordId).claimed, true);
  assert.equal(ledger.noteCommitments[0], note.commitment);

  const secondEntitlement = { ...entitlement, recordId: "record-2", valueAtomic: "50", claimed: false };
  const secondTxid = "d2".repeat(32);
  const secondPayload = {
    ...payload,
    records: [{ recordId: secondEntitlement.recordId }],
    ticket: { ...payload.ticket },
    referrerPayoutScriptHex: `0014${"cd".repeat(20)}`,
    payoutSeq: "1",
  };
  ledger.pendingEntitlements.set(secondEntitlement.recordId, secondEntitlement);
  ledger.pendingClaimAtomic += 50n;
  const secondEvents = [];
  await processClaimTransaction({
    tx: { txid: secondTxid, outputs: [{}] },
    payload: secondPayload,
    block: { height: 3 },
    txIndex: 0,
    config,
    ledger,
    nodeLedger,
    verifyClaimOwnerProof: async () => true,
    claimAware: true,
    actualFeeSats: 0n,
    events: secondEvents,
  });
  // A change at height 3 comes within 144 blocks of the registration at 2: the whole CLAIM is invalid.
  assert.equal(secondEvents[0].accepted, false);
  assert.equal(secondEvents[0].reason, "CLAIM changes the referrer payout script within 144 blocks of the last change");
  assert.equal(ledger.pendingEntitlements.get(secondEntitlement.recordId).claimed, false);
  assert.equal(ledger.referrers.get("owner-1").payoutScriptHex, payoutScript);

  const thirdEvents = [];
  await processClaimTransaction({
    tx: { txid: "d3".repeat(32), outputs: [{}] },
    payload: secondPayload,
    block: { height: 146 },
    txIndex: 0,
    config,
    ledger,
    nodeLedger,
    verifyClaimOwnerProof: async () => true,
    claimAware: true,
    actualFeeSats: 0n,
    events: thirdEvents,
  });
  assert.equal(thirdEvents[0].accepted, true);
  assert.deepEqual(
    ["payoutScriptHex", "previousPayoutScriptHex", "changedAtHeight", "registrationHeight"].map(
      (field) => ledger.referrers.get("owner-1")[field],
    ),
    [`0014${"cd".repeat(20)}`, payoutScript, 146, 2],
  );

  // A script an active stake pays to cannot become a referrer payout script; re-sending the current one is fine.
  const stakeScript = `0014${"ee".repeat(20)}`;
  nodeLedger.stakes.set("s1", { nodePayoutScriptHex: stakeScript, unstakeCompleted: false });
  nodeLedger.activeStakePayoutScriptIndex = null;
  const claimAt = async (height, referrerPayoutScriptHex, recordId) => {
    ledger.pendingEntitlements.set(recordId, { ...entitlement, recordId, claimed: false });
    const claimEvents = [];
    await processClaimTransaction({
      tx: { txid: "d4".repeat(32), outputs: [{}] },
      payload: {
        ...payload,
        records: [{ recordId }],
        referrerPayoutScriptHex,
        payoutSeq: String(ledger.referrers.get("owner-1")?.payoutSeq ?? 0),
      },
      block: { height },
      txIndex: 0,
      config,
      ledger,
      nodeLedger,
      verifyClaimOwnerProof: async () => true,
      claimAware: true,
      actualFeeSats: 0n,
      events: claimEvents,
    });
    return claimEvents[0];
  };
  const toStake = await claimAt(400, stakeScript, "record-4");
  assert.equal(toStake.accepted, false);
  assert.equal(toStake.reason, "CLAIM referrer payout script belongs to an active stake");
  nodeLedger.stakes.set("s2", { nodePayoutScriptHex: `0014${"cd".repeat(20)}`, unstakeCompleted: false });
  nodeLedger.activeStakePayoutScriptIndex = null;
  assert.equal((await claimAt(401, `0014${"cd".repeat(20)}`, "record-5")).accepted, true);
});

test("H2/L1 divergence PoC: garbage reports neither pause trading nor mark an honest root deviant", () => {
  const honest = "11".repeat(32);
  const junk = "ee".repeat(32);
  const ledger = nodeLedger([honest, honest, junk, junk, junk, junk]);
  const result = adjudicateDigestHeight(ledger, 100);
  assert.equal(result.deviantStakeTxids.length, 4);
  assert.equal(result.deviantStakeTxids.includes("01".repeat(32)), false);
  assert.equal(result.deviantStakeTxids.includes("02".repeat(32)), false);
  assert.equal(divergencePausesTrading(result), false);
  assert.deepEqual(getDigestWarnings(ledger, 100), []);
  const allWrong = nodeLedger([junk, junk]);
  assert.deepEqual(getDigestWarnings(allWrong, 100), ["LOCAL_STATE_ROOT_MISMATCH"]);
});

test("option R: a MINT naming an eligible minter pays the reward note to that minter's ownerPk", async () => {
  const victimOwnerPk = "777";
  const ledger = {
    referralBindings: new Map(),
    referrers: new Map([[victimOwnerPk, { payoutScriptHex: null, eligible: true, qualification: { type: "MINT" } }]]),
    mintedShares: 0,
    mintedAtomic: 0n,
    burnedAtomic: 0n,
    circulatingAtomic: 0n,
    noteCommitments: [],
    knownNoteRootHistory: [],
  };
  let rewardOwner;
  const events = [];
  await processMintTransaction({
    tx: { txid: "ce".repeat(32), inputs: [] },
    payload: { type: "MINT", requestedShares: 1, buyerPk: "888", referral: { referrerPk: victimOwnerPk } },
    block: { height: 100 },
    txIndex: 0,
    config: testMintConfig(),
    ledger,
    claimAware: false,
    resolved: [{ coinbase: false, prevout: { scriptHex: `0014${"ab".repeat(20)}` } }],
    events,
    verifyMint: async ({ referralRewardOwnerPk }) => {
      rewardOwner = referralRewardOwnerPk;
      return {
        ok: true,
        shares: 1,
        noteValueAtomic: ATOMIC_PER_SHARE.toString(),
        rewardValueAtomic: REFERRAL_REWARD_ATOMIC_PER_SHARE.toString(),
        notes: {
          buyer: { commitment: "11", ownerPk: "888", value: ATOMIC_PER_SHARE.toString(), credits: 5 },
          referral: {
            commitment: "22",
            ownerPk: referralRewardOwnerPk,
            value: REFERRAL_REWARD_ATOMIC_PER_SHARE.toString(),
            credits: 0,
          },
          rewardRole: "referral",
        },
      };
    },
  });
  assert.equal(events[0].accepted, true);
  // The reward note belongs to the referrer's own ownerPk, so only the holder of that key can claim it.
  assert.equal(rewardOwner, victimOwnerPk);
  assert.equal(events[0].rewardOwnerPk, victimOwnerPk);
  // Naming oneself is still refused.
  const selfLedger = { ...ledger, referralBindings: new Map(), referrers: new Map(ledger.referrers) };
  const selfEvents = [];
  await processMintTransaction({
    tx: { txid: "cf".repeat(32), inputs: [] },
    payload: { type: "MINT", requestedShares: 1, buyerPk: victimOwnerPk, referral: { referrerPk: victimOwnerPk } },
    block: { height: 101 },
    txIndex: 0,
    config: testMintConfig(),
    ledger: selfLedger,
    claimAware: false,
    resolved: [{ coinbase: false, prevout: { scriptHex: `0014${"ac".repeat(20)}` } }],
    events: selfEvents,
    verifyMint: async ({ referralRewardOwnerPk }) => ({
      ok: true,
      shares: 1,
      noteValueAtomic: ATOMIC_PER_SHARE.toString(),
      notes: { buyer: { commitment: "33", ownerPk: victimOwnerPk, value: ATOMIC_PER_SHARE.toString(), credits: 5 } },
      referralRewardOwnerPk,
    }),
  });
  assert.equal(selfEvents[0].referralIgnoredReason, "SELF");
});

test("A1: a bound referrer without a payout script gets no BUY payout until it registers one at CLAIM", () => {
  const payerScriptHex = `0014${"12".repeat(20)}`;
  const referrerScript = `0014${"34".repeat(20)}`;
  const referrers = new Map([["789", { eligible: true, payoutScriptHex: null }]]);
  const before = validateReferralPayment({
    payload: { referrerPk: "789" },
    tx: { outputs: [] },
    referralContext: { boundReferrerPk: "789", referrers, payerScriptHex },
    expectedReferralSats: 500n,
  });
  assert.deepEqual(before, { hasReferrer: false, bindReferrerPk: null });
  referrers.set("789", { eligible: true, payoutScriptHex: referrerScript });
  const after = validateReferralPayment({
    payload: { referrerPk: "789", referrerScriptHex: referrerScript, referrerOutputIndex: 0 },
    tx: { outputs: [{ scriptHex: referrerScript, sats: 500 }] },
    referralContext: { boundReferrerPk: "789", referrers, payerScriptHex },
    expectedReferralSats: 500n,
  });
  assert.equal(after.hasReferrer, true);
  assert.equal(after.bindReferrerPk, "789");
  const copiedState = {
    ...validateReferralBinding({
      payload: { referrerPk: "789", referrerScriptHex: referrerScript },
      referralContext: { boundReferrerPk: "789", referrers, payerScriptHex },
    }),
  };
  const copiedStatePayment = validateReferralPayment({
    payload: { referrerPk: "789", referrerScriptHex: referrerScript, referrerOutputIndex: 0 },
    tx: { outputs: [{ scriptHex: referrerScript, sats: 500 }] },
    referralContext: { boundReferrerPk: "789", referrers, payerScriptHex },
    expectedReferralSats: 500n,
    referralState: copiedState,
  });
  assert.equal(copiedStatePayment.hasReferrer, true);
  assert.throws(
    () =>
      validateReferralPayment({
        payload: { referrerPk: "789", referrerScriptHex: referrerScript, referrerOutputIndex: 0 },
        tx: { outputs: [{ scriptHex: referrerScript, sats: 499 }] },
        referralContext: { boundReferrerPk: "789", referrers, payerScriptHex },
        expectedReferralSats: 500n,
      }),
    /referrer payout is incorrect/,
  );
});

test("A2: a DEVIANT stake stays DEVIANT when only other stakes report at a later height", () => {
  const honest = "11".repeat(32);
  const ledger = nodeLedger([honest, "ee".repeat(32)]);
  ledger.computedStateRootHistory.push({ height: 244, stateRoot: "22".repeat(32) });
  const first = adjudicateDigestHeight(ledger, 100);
  assert.deepEqual(first.deviantStakeTxids, ["02".repeat(32)]);
  ledger.deviantStakeTxids = first.deviantStakeTxids;
  ledger.digests.push({ stakeTxid: "01".repeat(32), height: 244, stateRoot: "22".repeat(32) });
  const second = adjudicateDigestHeight(ledger, 244);
  assert.deepEqual(second.deviantStakeTxids, ["02".repeat(32)]);
  // Reporting the local root at a later height clears the stake.
  ledger.deviantStakeTxids = second.deviantStakeTxids;
  ledger.digests.push({ stakeTxid: "02".repeat(32), height: 244, stateRoot: "22".repeat(32) });
  assert.deepEqual(adjudicateDigestHeight(ledger, 244).deviantStakeTxids, []);
});

test("option R: a payer cannot refer itself through a fresh buyer key", async () => {
  const payerScript = `0014${"9a".repeat(20)}`;
  const ledger = {
    referralBindings: new Map(),
    referrers: new Map(),
    mintedShares: 0,
    mintedAtomic: 0n,
    burnedAtomic: 0n,
    circulatingAtomic: 0n,
    noteCommitments: [],
    knownNoteRootHistory: [],
  };
  const mint = async (txidByte, buyerPk, referrerPk) => {
    const events = [];
    await processMintTransaction({
      tx: { txid: txidByte.repeat(32), inputs: [] },
      payload: { type: "MINT", requestedShares: 1, buyerPk, referral: { referrerPk } },
      block: { height: 100 },
      txIndex: 0,
      config: testMintConfig(),
      ledger,
      claimAware: false,
      resolved: [{ coinbase: false, prevout: { scriptHex: payerScript } }],
      events,
      verifyMint: async () => ({
        ok: true,
        shares: 1,
        noteValueAtomic: ATOMIC_PER_SHARE.toString(),
        notes: { buyer: { commitment: buyerPk, ownerPk: buyerPk, value: ATOMIC_PER_SHARE.toString(), credits: 5 } },
      }),
    });
    return events[0];
  };
  await mint("e1", "1001", "0");
  const second = await mint("e2", "1002", "1001");
  assert.equal(second.referralIgnoredReason, "SELF");
  assert.equal(ledger.referralBindings.size, 0);
});

test("R3 a payout script change is undone exactly when its block is rolled back", async () => {
  const { beginMarketBlockUndoScope, finishMarketBlockUndo, restoreMarketUndoRecord } = await import(
    "../../packages/zsat-core/src/state/market-undo.mjs"
  );
  const { createMarketLedger } = await import("../../packages/zsat-core/src/state/market-ledger.mjs");
  const config = { protocol: { asset_id: 0, network: "regtest" }, mint: { claim_rho_domain: "6508617716810206808" } };
  const registered = {
    eligible: true,
    qualification: null,
    payoutScriptHex: `0014${"bc".repeat(20)}`,
    registrationHeight: 10,
    payoutRegistration: { type: "CLAIM", txid: "d0".repeat(32) },
  };
  const ledger = {
    ...createMarketLedger(),
    mintCloseHeight: 1,
    pendingEntitlements: new Map([
      ["record-9", { recordId: "record-9", ownerId: "owner-1", valueAtomic: "100", credits: 1, claimed: false }],
    ]),
    pendingClaimAtomic: 100n,
    circulatingAtomic: 0n,
    referrers: new Map([["owner-1", structuredClone(registered)]]),
  };
  const nodeLedger = { stakes: new Map() };
  const record = beginMarketBlockUndoScope(ledger, nodeLedger, 200);
  const events = [];
  await processClaimTransaction({
    tx: { txid: "d9".repeat(32), outputs: [{}] },
    payload: {
      type: "CLAIM",
      version: 3,
      records: [{ recordId: "record-9" }],
      proofs: [{ ownerId: "owner-1", proof: new Uint8Array() }],
      ticket: { ownerPk: "123", buyerKeyIndex: "0" },
      fees: { feeSats: 0, feeOutputIndex: 0 },
      referrerPayoutScriptHex: `0014${"ef".repeat(20)}`,
      payoutSeq: "0",
    },
    block: { height: 200 },
    txIndex: 0,
    config,
    ledger,
    nodeLedger,
    verifyClaimOwnerProof: async () => true,
    claimAware: true,
    actualFeeSats: 0n,
    events,
  });
  finishMarketBlockUndo(ledger);
  assert.equal(events[0].accepted, true);
  assert.equal(ledger.referrers.get("owner-1").changedAtHeight, 200);
  assert.equal(ledger.referrers.get("owner-1").payoutSeq, "1");
  restoreMarketUndoRecord(ledger, nodeLedger, record);
  assert.deepEqual(ledger.referrers.get("owner-1"), registered);
  assert.equal(BigInt(ledger.referrers.get("owner-1").payoutSeq ?? 0), 0n);
  assert.equal(ledger.referrerPayoutScriptIndex.has(`0014${"bc".repeat(20)}`), true);
  assert.equal(ledger.pendingEntitlements.get("record-9").claimed, false);
});

test("P1 registration-only CLAIM proofs cannot replay across payout sequence changes", async () => {
  const config = { protocol: { asset_id: 0, network: "regtest" }, mint: { claim_rho_domain: "6508617716810206808" } };
  const ledger = createMarketLedger();
  ledger.mintCloseHeight = 1;
  ledger.circulatingAtomic = 0n;
  ledger.shieldedPoolAtomic = 0n;
  const nodeLedger = { stakes: new Map() };
  const addressA = `0014${"aa".repeat(20)}`;
  const addressB = `0014${"bb".repeat(20)}`;
  const makePayload = (payoutSeq, payoutScript) => ({
    type: "CLAIM",
    version: 3,
    records: [],
    proofs: [{ ownerId: "42", proof: "fixture-proof" }],
    ticket: { ownerPk: "123", buyerKeyIndex: "0" },
    fees: { feeSats: 0, feeOutputIndex: 0 },
    referrerPayoutScriptHex: payoutScript,
    payoutSeq,
  });
  const submit = async (height, payload, txid) => {
    const events = [];
    await processClaimTransaction({
      tx: { txid, outputs: [{}] },
      payload,
      block: { height },
      txIndex: 0,
      config,
      ledger,
      nodeLedger,
      verifyClaimOwnerProof: async () => true,
      claimAware: true,
      actualFeeSats: 0n,
      events,
    });
    return events[0];
  };
  const registrationA = makePayload("0", addressA);
  assert.equal((await submit(1, registrationA, "a1".repeat(32))).accepted, true);
  assert.equal(ledger.referrers.get("42").payoutSeq, "1");
  const replayA = await submit(2, registrationA, "a2".repeat(32));
  assert.equal(replayA.accepted, false);
  assert.equal(replayA.reason, "CLAIM payoutSeq does not match the current referrer sequence");

  const registrationB = makePayload("1", addressB);
  assert.equal((await submit(145, registrationB, "b1".repeat(32))).accepted, true);
  assert.equal(ledger.referrers.get("42").payoutSeq, "2");
  const registrationBackToA = makePayload("2", addressA);
  assert.equal((await submit(289, registrationBackToA, "a3".repeat(32))).accepted, true);
  assert.equal(ledger.referrers.get("42").payoutSeq, "3");
  const replayB = await submit(433, registrationB, "b2".repeat(32));
  assert.equal(replayB.accepted, false);
  assert.equal(replayB.reason, "CLAIM payoutSeq does not match the current referrer sequence");
  assert.equal(ledger.referrers.get("42").payoutScriptHex, addressA);
});
