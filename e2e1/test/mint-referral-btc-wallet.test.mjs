// The wallet's "btc-10pct" MINT builder (wallet-api/mint.mjs): body v5, P with or without the next-stage buffer, and
// the treasury and referrer outputs from that same P. Every draft is checked by the consensus MINT verifier with the
// referrer resolved by the same core function the replay uses.
import test from "node:test";
import assert from "node:assert/strict";
import { pubSchnorr } from "@scure/btc-signer/utils.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { buildMint } from "../wallet-api/mint.mjs";
import { createRandomBuyerKeyIndex } from "../src/buyer-index-wallet.mjs";
import { statusView as nodeStatusView } from "../node-api/views.mjs";
import { prepareClaim } from "../wallet-api/claim.mjs";
import { getConsensusParameters } from "../wallet-api/consensus.mjs";
import { mintReferralFacts, previewFees } from "../src/wallet-preview-browser.mjs";
import { readAgreedMintReferral } from "../wallet-api/node-discovery.mjs";
import { createStatusViewRaw } from "../../packages/zsat-core/src/status-view-raw.mjs";
import { createMarketLedger } from "../../packages/zsat-core/src/state/market-ledger.mjs";
import { createNodeLedger } from "../../packages/zsat-core/src/state/node-ledger.mjs";
import { setWalletNetwork } from "../wallet-api/wallet-network.mjs";
import { referralBindingKeyFromScriptHex } from "../wallet-api/shared.mjs";
import { encodeReferralCode } from "../src/consensus.mjs";
import { verifyMintTransaction } from "../src/mint-verifier.mjs";
import { deriveMintOneTimeKeyFromSeed } from "../src/market-settlement-browser.mjs";
import { protocolDestinations } from "../../packages/zsat-core/src/rules/protocol-destinations.mjs";
import { resolveBtcMintReferral } from "../../packages/zsat-core/src/rules/mint-referral-btc.mjs";
import { VERIFICATION_KEY_CANONICAL_SHA256, mintReferralSats } from "../../packages/zsat-core/src/params/consensus.mjs";
import mintKeyFixture from "../fixtures/mint-key-derivation.json" with { type: "json" };
import { ATOMIC_PER_BTC_SHARE, BTC, REFERRER_NOW, btcConfig } from "./helpers/mint-referral-btc-fixture.mjs";

setWalletNetwork("regtest");
const config = await btcConfig();
const RULE_STATE = { ruleVersion: 1, upgrade: { status: "CURRENT", quietPeriod: false } };
const protocolStatus = {
  ...protocolDestinations("regtest"),
  refundRhoDomain: "6508617716810206805",
  proofKeySha256: { ...VERIFICATION_KEY_CANONICAL_SHA256 },
};
const PAYER = `0014${"07".repeat(20)}`;
const A_PK = "1234567890123456789";
const B_PK = "9876543210987654321";
const B_SCRIPT = `0014${"b1".repeat(20)}`;
const codeFor = (ownerPk) =>
  encodeReferralCode({ network: "regtest", ownerPk, viewPk: x25519.getPublicKey(new Uint8Array(32).fill(44)) });
const qualified = (payoutScriptHex) => ({
  eligible: true,
  qualification: { type: "MINT", txid: "cc".repeat(32), shares: 1, payerBindingKey: "other" },
  payoutScriptHex,
  registrationHeight: 10,
});

let keyIndex = 100;
const HONEST_REFERRERS = { [A_PK]: qualified(REFERRER_NOW), [B_PK]: qualified(B_SCRIPT) };
// What readAgreedMintReferral returns when the nodes asked agree on these referrers and bindings.
const agreedOn = ({ referrers = HONEST_REFERRERS, bindings = {}, referrerPk = null, tradeable = true }) => ({
  facts: mintReferralFacts({ referrers, referralBindings: bindings }, { payerScriptHex: PAYER, referrerPk }),
  tradeable,
});

async function draftFor({
  sharesSold = 0,
  requestedShares = 1,
  referrerPk = null,
  bindings = {},
  buffer = false,
  referrers = HONEST_REFERRERS,
  confirmedMintReferral = agreedOn({ bindings, referrerPk }),
  fundingScript = PAYER,
  statusViewFields = {},
  options = {},
}) {
  const carrierSecret = new Uint8Array(32);
  carrierSecret[31] = 61;
  const statusView = {
    ...RULE_STATE,
    protocol: protocolStatus,
    height: 100,
    config,
    mint: { mintSoldAtomic: (BigInt(sharesSold) * ATOMIC_PER_BTC_SHARE).toString(), referralMode: BTC },
    referrers,
    referralBindings: bindings,
  };
  Object.defineProperties(statusView, Object.getOwnPropertyDescriptors(statusViewFields));
  const mintKeyIndex = keyIndex++;
  const draft = await buildMint({
    requestedShares,
    fundingUtxos: [{ txid: "a1".repeat(32), index: 0, scriptHex: fundingScript, amountSats: "9000000" }],
    carrierFundingUtxo: { txid: "a2".repeat(32), index: 0, scriptHex: PAYER, amountSats: "100000", confirmedHeight: 0 },
    carrierSigningPubKeyHex: Buffer.from(pubSchnorr(carrierSecret)).toString("hex"),
    feeRateSatVb: 1,
    statusView,
    walletSeedHex: mintKeyFixture.seedHex,
    mintKeyIndex,
    referrerAddress: referrerPk === null ? null : codeFor(referrerPk),
    useNextStageBuffer: buffer,
    confirmedMintReferral,
    ...options,
  });
  // Consensus view of the same MINT: the referrer resolved by the replay's function from the same state.
  const { buyerPk } = await deriveMintOneTimeKeyFromSeed({ seedHex: mintKeyFixture.seedHex, keyIndex: mintKeyIndex });
  const payerBindingKey = referralBindingKeyFromScriptHex(PAYER);
  const mintReferral = resolveBtcMintReferral({
    referrerFor: (ownerPk) => referrers[ownerPk],
    boundReferrerPk: bindings[payerBindingKey] ?? null,
    payloadReferrerPk: draft.decodedPayload.referral.referrerPk,
    buyerPk,
    payerBindingKey,
    payerScriptHex: PAYER,
    height: 101,
    network: "regtest",
  });
  const verdict = await verifyMintTransaction({
    payload: Buffer.from(draft.payloadHex, "hex"),
    outputs: draft.outputs,
    config,
    mintedShares: sharesSold,
    mintSoldAtomic: BigInt(sharesSold) * ATOMIC_PER_BTC_SHARE,
    txid: "ab".repeat(32),
    mintReferral,
  });
  return { draft, verdict };
}

const treasuryOf = (draft) => draft.outputs.find((output) => output.scriptHex === config.mint.treasury_script);

test("wallet btc-10pct MINT: body v5, treasury P - r and referrer r, accepted by consensus", async () => {
  const { draft, verdict } = await draftFor({ referrerPk: A_PK });
  assert.equal(draft.decodedPayload.encodingVersion, 5);
  assert.deepEqual(draft.decodedPayload.referral, { referrerPk: A_PK });
  assert.equal(draft.decodedPayload.paymentSats, "100000");
  assert.deepEqual(draft.mintReferral, {
    mode: BTC,
    paymentSats: "100000",
    referralSats: "10000",
    referralPaidSats: "10000",
    referrerPk: A_PK,
    referrerPayoutScriptHex: REFERRER_NOW,
    requestedReferrerPk: A_PK,
    boundReferrerPk: null,
    ignoredReason: null,
  });
  assert.equal(treasuryOf(draft).sats, 90_000);
  assert.deepEqual(draft.outputs[3], { sats: 10_000, scriptHex: REFERRER_NOW });
  assert.equal(verdict.ok, true, verdict.reason);
  assert.equal(verdict.referralVerdict.referralEstablished, true);
  assert.equal(verdict.allocatedAtomic, ATOMIC_PER_BTC_SHARE.toString());
});

test("wallet btc-10pct MINT with the next-stage buffer: P includes the buffer and splits 90/10", async () => {
  // 99 shares sold, 2 requested: exactly 1 share at 10 and 1 at 11 sats/ZSAT; the buffer prices both at 11.
  const exact = 10_000n * 10n + 10_000n * 11n;
  const buffered = 2n * 10_000n * 11n;
  const { draft, verdict } = await draftFor({ sharesSold: 99, requestedShares: 2, referrerPk: A_PK, buffer: true });
  assert.equal(draft.paymentChoices.exactTreasurySats, exact.toString());
  assert.equal(draft.paymentChoices.selectedTreasurySats, buffered.toString());
  assert.equal(draft.decodedPayload.paymentSats, buffered.toString());
  const r = mintReferralSats(buffered).referralSats;
  assert.equal(r, 22_000n);
  assert.equal(BigInt(treasuryOf(draft).sats), buffered - r);
  assert.deepEqual(draft.outputs[3], { sats: Number(r), scriptHex: REFERRER_NOW });
  assert.equal(verdict.ok, true, verdict.reason);
  assert.equal(verdict.allocatedAtomic, (2n * ATOMIC_PER_BTC_SHARE).toString());
  assert.equal(verdict.chargedSats, exact.toString());
  assert.equal(verdict.overpaymentSats, Number(buffered - exact));
  assert.equal(verdict.referralVerdict.referralPaidSats, r.toString());

  // Without a referrer the treasury takes the whole buffered P.
  const unreferred = await draftFor({ sharesSold: 99, requestedShares: 2, buffer: true });
  assert.equal(treasuryOf(unreferred.draft).sats, Number(buffered));
  assert.equal(unreferred.verdict.ok, true, unreferred.verdict.reason);
  assert.equal(unreferred.verdict.overpaymentSats, Number(buffered - exact));
});

test("wallet btc-10pct MINT falls back to the full treasury payment when the referrer cannot be paid", async () => {
  const unknown = await draftFor({ referrerPk: "5555" });
  assert.equal(unknown.draft.mintReferral.ignoredReason, "UNKNOWN");
  assert.equal(unknown.draft.mintReferral.referrerPk, "0");
  assert.deepEqual(unknown.draft.decodedPayload.referral, { referrerPk: "0" });
  assert.equal(treasuryOf(unknown.draft).sats, 100_000);
  assert.equal(unknown.verdict.ok, true, unknown.verdict.reason);
  assert.equal(unknown.verdict.referralVerdict.referralEstablished, false);

  // A payer bound to A pays A even when the code names B; one bound to a referrer without a script pays nobody.
  const bindingKey = referralBindingKeyFromScriptHex(PAYER);
  const bound = await draftFor({ referrerPk: B_PK, bindings: { [bindingKey]: A_PK } });
  assert.equal(bound.draft.mintReferral.referrerPk, A_PK);
  assert.equal(bound.draft.mintReferral.boundReferrerPk, A_PK);
  assert.deepEqual(bound.draft.outputs[3], { sats: 10_000, scriptHex: REFERRER_NOW });
  assert.equal(bound.verdict.ok, true, bound.verdict.reason);
  assert.equal(bound.verdict.referralVerdict.referralEstablished, true);

  const noScript = await draftFor({ referrerPk: null, bindings: { [bindingKey]: "777" } });
  assert.equal(noScript.draft.mintReferral.ignoredReason, "NO_PAYOUT_SCRIPT");
  assert.equal(treasuryOf(noScript.draft).sats, 100_000);
  assert.equal(noScript.verdict.ok, true, noScript.verdict.reason);
});

test("wallet btc-10pct MINT is built only from referral facts the nodes agree on (review 23 M-1)", async () => {
  const LIAR_SCRIPT = `0014${"ee".repeat(20)}`;
  const lyingReferrers = { ...HONEST_REFERRERS, [A_PK]: qualified(LIAR_SCRIPT) };
  // One node names its own script as A's: the honest nodes' agreed facts do not match its view.
  await assert.rejects(draftFor({ referrerPk: A_PK, referrers: lyingReferrers }), { code: "MINT_REFERRAL_MISMATCH" });
  // A lying view that hides the payer's binding to A, so the treasury would take the whole payment, is refused too.
  const bindingKey = referralBindingKeyFromScriptHex(PAYER);
  await assert.rejects(draftFor({ confirmedMintReferral: agreedOn({ bindings: { [bindingKey]: A_PK } }) }), {
    code: "MINT_REFERRAL_MISMATCH",
  });
  // No confirmation, or one too few nodes answered comparably: refused with a retryable code, never built unreferred.
  await assert.rejects(draftFor({ referrerPk: A_PK, confirmedMintReferral: null }), {
    code: "MINT_REFERRAL_UNCONFIRMED",
  });
  await assert.rejects(
    draftFor({ referrerPk: A_PK, confirmedMintReferral: agreedOn({ referrerPk: A_PK, tradeable: false }) }),
    { code: "MINT_REFERRAL_UNCONFIRMED" },
  );
  // A confirmation for another referral code does not fit this MINT.
  await assert.rejects(draftFor({ referrerPk: A_PK, confirmedMintReferral: agreedOn({ referrerPk: B_PK }) }), {
    code: "MINT_REFERRAL_MISMATCH",
  });

  // readAgreedMintReferral over three nodes: agreement returns the facts buildMint accepts; one liar stops it.
  const rawView = (referrers) => ({
    height: 100,
    stateRoot: "ab".repeat(32),
    upgrade: { status: "CURRENT" },
    referrers: Object.entries(referrers),
    referralBindings: [],
  });
  const endpoints = ["a", "b", "c"].map((name) => ({
    stakeId: name,
    apiUrl: `http://${name}.test/`,
    lastDigestHeight: 1,
    upgradeStatus: "CURRENT",
  }));
  const read = (viewFor) =>
    readAgreedMintReferral({
      endpoints,
      payerScriptHex: PAYER,
      referrerPk: A_PK,
      cryptoApi: { getRandomValues: (target) => ((target[0] = 0), target) },
      fetchImpl: async (url) => ({ ok: true, json: async () => viewFor(new URL(url).hostname) }),
    });
  const agreed = await read(() => rawView(HONEST_REFERRERS));
  assert.equal(agreed.agreedNodes, 3);
  assert.equal(agreed.tradeable, true);
  const { draft, verdict } = await draftFor({ referrerPk: A_PK, confirmedMintReferral: agreed });
  assert.deepEqual(draft.outputs[3], { sats: 10_000, scriptHex: REFERRER_NOW });
  assert.equal(verdict.ok, true, verdict.reason);
  await assert.rejects(
    read((host) => rawView(host === "b.test" ? lyingReferrers : HONEST_REFERRERS)),
    { code: "MINT_REFERRAL_FACTS_MISMATCH" },
  );
});

test("wallet btc-10pct MINT without a referral reads no referral entries and needs no confirmation", async () => {
  const bindings = { [referralBindingKeyFromScriptHex(PAYER)]: A_PK };
  const unread = () => {
    throw new Error("the referral entries of the status view were read");
  };
  const statusViewFields = {
    get referrers() {
      return unread();
    },
    get referralBindings() {
      return unread();
    },
  };
  for (const confirmedMintReferral of [null, agreedOn({ bindings, tradeable: false }), agreedOn({ bindings })]) {
    const { draft, verdict } = await draftFor({
      bindings,
      confirmedMintReferral,
      statusViewFields,
      options: { withoutReferral: true },
    });
    assert.deepEqual(draft.mintReferral, {
      mode: BTC,
      paymentSats: "100000",
      referralSats: "10000",
      referralPaidSats: "0",
      referrerPk: "0",
      referrerPayoutScriptHex: null,
      requestedReferrerPk: null,
      boundReferrerPk: null,
      ignoredReason: null,
      withoutReferral: true,
    });
    assert.deepEqual(draft.decodedPayload.referral, { referrerPk: "0" });
    assert.equal(treasuryOf(draft).sats, 100_000);
    assert.ok(!draft.outputs.some((output) => output.scriptHex === REFERRER_NOW));
    assert.equal(verdict.ok, true, verdict.reason);
    assert.equal(verdict.referralVerdict.referralEstablished, false);
    assert.equal(verdict.allocatedAtomic, ATOMIC_PER_BTC_SHARE.toString());
  }

  // false is the default: the confirmation is still required, and the result does not name the option.
  const asDefault = { options: { withoutReferral: false } };
  await assert.rejects(draftFor({ ...asDefault, confirmedMintReferral: null }), { code: "MINT_REFERRAL_UNCONFIRMED" });
  const referred = await draftFor({ ...asDefault, referrerPk: A_PK });
  assert.equal(referred.draft.mintReferral.referralPaidSats, "10000");
  assert.equal(Object.hasOwn(referred.draft.mintReferral, "withoutReferral"), false);

  // The other checks stay.
  await assert.rejects(
    draftFor({
      statusViewFields: { mint: { mintSoldAtomic: "0", referralMode: "zsat-note-v1" } },
      options: { withoutReferral: true },
    }),
    { code: "MINT_REFERRAL_MODE_MISMATCH" },
  );
});

test("wallet MINT refuses withoutReferral with a referrer, in the original mode, or not a boolean", async () => {
  await assert.rejects(draftFor({ referrerPk: A_PK, options: { withoutReferral: true } }), {
    code: "MINT_WITHOUT_REFERRAL_CONFLICT",
  });
  for (const withoutReferral of [null, 1, "true", "false"]) {
    await assert.rejects(draftFor({ options: { withoutReferral } }), { code: "MINT_WITHOUT_REFERRAL_INVALID" });
  }
  const legacyConfig = structuredClone(config);
  delete legacyConfig.mint.referral_mode;
  await assert.rejects(draftFor({ statusViewFields: { config: legacyConfig }, options: { withoutReferral: true } }), {
    code: "MINT_WITHOUT_REFERRAL_UNSUPPORTED",
  });
});

test("wallet MINT refuses a status view whose referral mode differs from the network's (review 23 M-2)", async () => {
  const attempt = (mint) =>
    buildMint({
      requestedShares: 1,
      fundingUtxos: [],
      carrierFundingUtxo: null,
      statusView: { ...RULE_STATE, protocol: protocolStatus, height: 100, config, mint },
      walletSeedHex: mintKeyFixture.seedHex,
      mintKeyIndex: 1,
    });
  await assert.rejects(attempt({ referralMode: "zsat-note-v1" }), {
    code: "MINT_REFERRAL_MODE_MISMATCH",
    message: /referral mode zsat-note-v1 differs from this network's btc-10pct/,
  });
  // Under "btc-10pct" a view that does not name its mode (a node on the original rule, or before M-2) is refused.
  await assert.rejects(attempt({}), { code: "MINT_REFERRAL_MODE_MISMATCH", message: /\(none\) differs/ });
  // The status view a btc-10pct node serves names its mode and passes the check.
  const raw = createStatusViewRaw({
    ledger: createMarketLedger(),
    nodeLedger: createNodeLedger(config),
    height: 100,
    stateRoot: "00".repeat(32),
    network: "regtest",
    referralMode: config.mint.referral_mode,
  });
  assert.equal(raw.mint.referralMode, BTC);
  await assert.rejects(attempt(raw.mint), (error) => error.code !== "MINT_REFERRAL_MODE_MISMATCH");
});

test("wallet consensus parameters and the MINT preview follow the network's referral mode", () => {
  const mainnet = getConsensusParameters("mainnet");
  assert.equal(mainnet.MINT_REFERRAL_MODE, BTC);
  assert.equal(mainnet.ZSAT_PER_SHARE, 10_000n);
  assert.equal(mainnet.ATOMIC_PER_SHARE, ATOMIC_PER_BTC_SHARE);
  assert.equal(mainnet.REFERRAL_REWARD_ATOMIC_PER_SHARE, 0n);
  assert.equal(mainnet.MINT_TOTAL_SUPPLY_ATOMIC, 2_100_000_000_000_000n);
  assert.equal(mainnet.MINT_REFERRAL_BPS, 1_000n);
  assert.equal(mainnet.MINT_REFERRAL_MIN_SATS, 546n);
  const signet = getConsensusParameters("signet");
  assert.equal(signet.MINT_REFERRAL_MODE, "zsat-note-v1");
  assert.equal(signet.ZSAT_PER_SHARE, 9_000n);
  assert.equal(signet.REFERRAL_REWARD_ATOMIC_PER_SHARE, 100_000_000_000n);
  assert.throws(() => getConsensusParameters("signet", { referralMode: BTC }), /not allowed on signet/);
  assert.equal(getConsensusParameters("regtest").MINT_REFERRAL_MODE, "zsat-note-v1");
  assert.equal(getConsensusParameters("regtest", { referralMode: BTC }).ZSAT_PER_SHARE, 10_000n);

  // 99 shares sold, 2 requested: P = 210,000 exact or 220,000 with the buffer; r is 10% of each.
  const statusView = {
    ...RULE_STATE,
    protocol: protocolStatus,
    height: 100,
    config,
    mint: { mintSoldAtomic: (99n * ATOMIC_PER_BTC_SHARE).toString() },
  };
  const preview = previewFees({
    operation: "MINT",
    feeRateSatVb: 1,
    estimatedVsize: 400,
    statusView,
    requestedShares: 2,
  });
  assert.equal(preview.referralMode, BTC);
  assert.equal(preview.mintedShares, 99);
  assert.equal(preview.treasuryPaymentSats, "210000");
  assert.equal(preview.nextStageBufferedTreasuryPaymentSats, "220000");
  assert.equal(preview.referralSatsIfReferred, "21000");
  assert.equal(preview.nextStageBufferedReferralSatsIfReferred, "22000");
});

test("wallet btc-10pct registration-only CLAIM: from the mint start, qualified referrers only", async () => {
  const intent = (fields = {}) => ({
    recordIds: [],
    registrationOwnerId: A_PK,
    carrierFundingUtxo: { txid: "92".repeat(32), index: 0, scriptHex: PAYER, amountSats: "100000" },
    carrierSigningPubKeyHex: Buffer.from(pubSchnorr(Uint8Array.from([...Array(31).fill(0), 31]))).toString("hex"),
    feeRateSatVb: 1,
    referrerPayoutScriptHex: REFERRER_NOW,
    confirmedPayoutSeq: "0",
    statusView: {
      ...RULE_STATE,
      config,
      height: 25,
      mint: { closeHeight: 12_096, entitlements: [] },
      referrers: { [A_PK]: { ...qualified(null), payoutScriptHex: undefined } },
    },
    ...fields,
  });
  // Before the close: a qualified referrer can prepare its registration.
  const prepared = await prepareClaim(intent());
  assert.match(String(prepared.claimPayloadHash), /^[0-9]+$/);
  // An owner that has not minted is told to mint first; a protocol script is refused.
  await assert.rejects(prepareClaim(intent({ registrationOwnerId: B_PK + "1" })), { code: "REFERRER_NOT_QUALIFIED" });
  await assert.rejects(
    prepareClaim(intent({ referrerPayoutScriptHex: config.mint.treasury_script })),
    /protocol script|standard Bitcoin script/,
  );
  // The original rule still waits for the close, even for a registration-only CLAIM.
  const legacyConfig = structuredClone(config);
  delete legacyConfig.mint.referral_mode;
  legacyConfig.mint.zsat_atomic_per_share = 900_000_000_000;
  legacyConfig.mint.sats_per_share = 90_000;
  legacyConfig.referral.reward_atomic_zsat_per_share = 100_000_000_000;
  const legacy = intent();
  await assert.rejects(
    prepareClaim({ ...legacy, statusView: { ...legacy.statusView, config: legacyConfig } }),
    /CLAIM is not available before the mint close height/,
  );
});

test("review 23 low: MINT change never pays the referrer's script; records CLAIMs get the btc checks", async () => {
  // The funding coin sits on A's payout script: its change would be a second output to A (a payout mismatch), so the
  // change goes to the payer's carrier funding script and the referral is established.
  const { draft, verdict } = await draftFor({ referrerPk: A_PK, fundingScript: REFERRER_NOW });
  const toReferrer = draft.outputs.filter((output) => output.scriptHex === REFERRER_NOW);
  assert.deepEqual(toReferrer, [{ sats: 10_000, scriptHex: REFERRER_NOW }]);
  assert.equal(verdict.ok, true, verdict.reason);
  assert.equal(verdict.referralVerdict.referralEstablished, true);

  // A CLAIM with records that also registers a script: the btc checks apply as to a registration-only CLAIM.
  const UNQUALIFIED = "4242";
  const claimIntent = (ownerId, referrerPayoutScriptHex) => ({
    recordIds: ["e1"],
    registrationOwnerId: null,
    recipient: { ownerPk: "5", buyerKeyIndex: createRandomBuyerKeyIndex() },
    carrierFundingUtxo: { txid: "93".repeat(32), index: 0, scriptHex: PAYER, amountSats: "100000" },
    carrierSigningPubKeyHex: Buffer.from(pubSchnorr(Uint8Array.from([...Array(31).fill(0), 33]))).toString("hex"),
    feeRateSatVb: 1,
    referrerPayoutScriptHex,
    confirmedPayoutSeq: "0",
    statusView: {
      ...RULE_STATE,
      config,
      height: 13_000,
      mint: {
        closeHeight: 12_096,
        entitlements: [{ recordId: "e1", ownerId, valueAtomic: "1000", credits: 0 }],
      },
      referrers: { [A_PK]: { ...qualified(null), payoutScriptHex: undefined } },
    },
  });
  await assert.rejects(prepareClaim(claimIntent(UNQUALIFIED, REFERRER_NOW)), { code: "REFERRER_NOT_QUALIFIED" });
  await assert.rejects(
    prepareClaim(claimIntent(A_PK, config.mint.voucher_pool_script)),
    /protocol script|standard Bitcoin script/,
  );
  const prepared = await prepareClaim(claimIntent(A_PK, REFERRER_NOW));
  assert.match(String(prepared.claimPayloadHash), /^[0-9]+$/);

  // /status names what qualified each referrer under btc-10pct only; the original rule's /status is unchanged.
  const ledger = createMarketLedger();
  ledger.referrers.set(A_PK, qualified(REFERRER_NOW));
  const snapshot = { ledger, nodeLedger: createNodeLedger(config), height: 5, stateRoot: "00".repeat(32) };
  const statusFor = (referralMode) =>
    nodeStatusView(snapshot, { network: "regtest", referralMode, syncStoppedAtHeight: null, proofKeySha256: {} });
  assert.deepEqual(statusFor(BTC).referrers[A_PK].qualification, qualified(REFERRER_NOW).qualification);
  assert.equal(Object.hasOwn(statusFor(undefined).referrers[A_PK], "qualification"), false);
});
