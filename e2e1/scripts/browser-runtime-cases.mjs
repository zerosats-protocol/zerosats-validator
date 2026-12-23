// One call of every export of the browser entries that need Poseidon or proofs. check-browser-runtime.mjs runs these
// in Node and, bundled, in Chromium without Buffer or process, and requires identical results.
import * as settlement from "../src/market-settlement-browser.mjs";
import * as claimOwner from "../src/claim-owner-browser.mjs";
import * as keyDerivation from "../src/market-key-derivation-browser.mjs";
import * as wallet from "../src/wallet-browser.mjs";
import * as scanDigests from "../src/scan-digests-browser.mjs";
import * as payoutAddress from "../../packages/zsat-core/src/encoding/bitcoin-address.mjs";
import * as consensus from "../src/consensus-browser.mjs";
import { VIEW_KEY_PURPOSES } from "../src/view-key-purposes.mjs";
import { getPoseidon } from "../../packages/zsat-core/src/rules/note-primitives.mjs";
import { computeNoteCommitment } from "../src/exp2/note-encryption.mjs";
import {
  getStateRootV2GroupNames,
  hashSparseMapV2,
  isSparseStateGroup,
  stateRootV2FromGroupRoots,
} from "../../packages/zsat-core/src/state/state-root-v2.mjs";
import { buildStateProofResponse, parseStateProofItems } from "../../packages/zsat-core/src/state/state-proof.mjs";
import { referralBindingKeyForScriptHex } from "../../packages/zsat-core/src/state/buy-proof-view.mjs";
import { protocolDestinations } from "../../packages/zsat-core/src/rules/protocol-destinations.mjs";
import { VERIFICATION_KEY_CANONICAL_SHA256 } from "../../packages/zsat-core/src/params/consensus.mjs";
import config from "../config.json" with { type: "json" };
import mintKeyFixture from "../fixtures/mint-key-derivation.json" with { type: "json" };

const RUNTIME_PAYER_SCRIPT_HEX = `0014${"11".repeat(20)}`;

export const ENTRIES = {
  "market-settlement-browser": settlement,
  "claim-owner-browser": claimOwner,
  "market-key-derivation-browser": keyDerivation,
  "wallet-browser": wallet,
  "scan-digests": scanDigests,
  "payout-address": payoutAddress,
  "consensus-params": {
    MIN_MINT_SHARES_PER_TX: consensus.MIN_MINT_SHARES_PER_TX,
    MINT_TOTAL_SUPPLY_ATOMIC: consensus.MINT_TOTAL_SUPPLY_ATOMIC,
    SIGNET_MINT_STAGE_SHARES: consensus.SIGNET_MINT_STAGE_SHARES,
    MINT_STAGE_SHARES: consensus.MINT_STAGE_SHARES,
    MINT_TOTAL_SHARES: consensus.MINT_TOTAL_SHARES,
    ZSAT_PER_SHARE: consensus.ZSAT_PER_SHARE,
    MINT_BASE_SATS_PER_SHARE: consensus.MINT_BASE_SATS_PER_SHARE,
  },
  "consensus-browser-rules": {
    allowedListRefHeights: consensus.allowedListRefHeights,
    verifyStateProof: consensus.verifyStateProof,
    provenLeavesToBuyView: consensus.provenLeavesToBuyView,
  },
};

const SEED_HEX = "42".repeat(32);
// A BIP-137 compact signature shape: header 31, then r || s.
const SIGNATURE_BASE64 = btoa(String.fromCharCode(31, ...Array.from({ length: 64 }, (unused, index) => index + 1)));
const VIEW_PK_HEX = "e15a069ba7da814ea39d2372312dde31459f0d974a32123864bb96a1b3e20b6d";
const CARRIER_LEAF_HEX =
  "20c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5ac0063105a53415401010001aaaaaaaaaaaaaaaa68";
const CARRIER_OUTPUT_KEY_HEX = "18b880e491409ceaad06ddd3cb0ae93f0ced6897db887145fe5e865bb9c71b56";
// An empty /notes/scan block record (the scan-accumulator.test.mjs vector).
const SCAN_ACC_BLOCK = {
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
};

function plain(value) {
  if (typeof value === "bigint") return `${value}n`;
  if (value instanceof Uint8Array)
    return `bytes:${Array.from(value, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  if (Array.isArray(value)) return value.map(plain);
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plain(item)]));
  return value;
}

async function settle(call) {
  try {
    return { ok: true, value: plain(await call()) };
  } catch (error) {
    return { ok: false, error: `${error.name}: ${error.message}` };
  }
}

async function captureOutcome(call) {
  try {
    return { status: "resolved", value: plain(await call()) };
  } catch (error) {
    return { status: "rejected", error: `${error.name}: ${error.message}` };
  }
}

// The code a call is refused with, or null when it is not refused.
async function refusalCode(call) {
  try {
    await call();
    return null;
  } catch (error) {
    return error.code ?? error.message;
  }
}

// Equal results in Node and Chromium could still both be wrong, so a case can name what it must give.
function expectResult(actual, expected) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
  return actual;
}

// A real MINT draft under rule version 2: the build runs through withStatusRuleVersion and checkedBuildResult, which
// read the payload header (a Buffer call there broke every browser build).
function buildMintDraft(mintKeyIndex) {
  wallet.setWalletNetwork("regtest");
  const scriptHex = `0014${"07".repeat(20)}`;
  return wallet.buildMint({
    requestedShares: 1,
    fundingUtxos: [{ txid: "a1".repeat(32), index: 0, scriptHex, amountSats: "3000000" }],
    carrierFundingUtxo: { txid: "a2".repeat(32), index: 0, scriptHex, amountSats: "100000", confirmedHeight: 0 },
    carrierSigningPubKeyHex: CARRIER_LEAF_HEX.slice(2, 66),
    feeRateSatVb: 1,
    statusView: {
      ruleVersion: 2,
      upgrade: { status: "CURRENT", quietPeriod: false },
      protocol: {
        ...protocolDestinations("regtest"),
        refundRhoDomain: "6508617716810206805",
        proofKeySha256: { ...VERIFICATION_KEY_CANONICAL_SHA256 },
      },
      height: 100,
      config,
      mint: { mintedShares: 0 },
    },
    walletSeedHex: mintKeyFixture.seedHex,
    mintKeyIndex,
  });
}

// Reads the facts of a referred MINT from three nodes; payoutScriptOf(host) is the script each names for the referrer.
function readMintReferral(payoutScriptOf) {
  const viewOf = (host) => ({
    height: 100,
    stateRoot: "ab".repeat(32),
    upgrade: { status: "CURRENT" },
    referrers: [["7", { eligible: true, payoutScriptHex: payoutScriptOf(host), registrationHeight: 10 }]],
    referralBindings: [],
  });
  return wallet.readAgreedMintReferral({
    endpoints: ["a", "b", "c"].map((name) => ({
      stakeId: name,
      apiUrl: `http://${name}.test/`,
      lastDigestHeight: 1,
      upgradeStatus: "CURRENT",
    })),
    payerScriptHex: RUNTIME_PAYER_SCRIPT_HEX,
    referrerPk: "7",
    cryptoApi: { getRandomValues: (target) => target.fill(0) },
    fetchImpl: async (url) => ({ ok: true, json: async () => viewOf(new URL(url).hostname) }),
  });
}

// A state proof over a referrers tree of two entries; non-map group roots are fixed filler hashes, which the
// verifier only folds into the state root.
function referrerStateProof() {
  const cache = {};
  const groupRoots = {};
  for (const name of getStateRootV2GroupNames()) {
    groupRoots[name] = isSparseStateGroup(name) ? hashSparseMapV2(name, [], {}).toString("hex") : "ab".repeat(32);
  }
  const referrers = [
    ["7", { eligible: true, payoutScriptHex: `0014${"55".repeat(20)}`, payoutSeq: "1" }],
    ["8", { eligible: false, payoutScriptHex: null, payoutSeq: "0" }],
  ];
  groupRoots.referrers = hashSparseMapV2("referrers", referrers, cache).toString("hex");
  const listingTxid = "aa".repeat(32);
  const lots = [
    [
      ["listing", listingTxid],
      {
        id: listingTxid,
        sellerRefundPk: "9",
        sellerRefundViewPkHex: "06".repeat(32),
        assignedStakeTxid: null,
        nodePayoutScriptHex: `5120${"77".repeat(32)}`,
        rulesVersion: 1,
        ruleSnapshot: null,
      },
    ],
    [
      ["lot", listingTxid, 0],
      {
        lotIndex: 0,
        valueAtomic: "1000000000000",
        priceSats: 120_000,
        unitPriceSats: 12,
        anchorScriptHex: `5120${"88".repeat(32)}`,
        anchorOutpoint: { txid: listingTxid, vout: 0 },
        status: "open",
        spendingTxid: null,
        noteCommitment: null,
        refundCause: null,
        confirmedHeight: null,
        confirmedTxIndex: null,
      },
    ],
  ];
  groupRoots.lots = hashSparseMapV2("lots", lots, cache).toString("hex");
  return buildStateProofResponse({
    cache: { ...cache, groupRoots },
    height: 12,
    blockHash: "cd".repeat(32),
    stateRoot: stateRootV2FromGroupRoots(groupRoots),
    items: parseStateProofItems([
      'referrers:"7"',
      'referrers:"9"',
      `lots:["listing","${listingTxid}"]`,
      `lots:["lot","${listingTxid}",0]`,
      `referral-bindings:"${referralBindingKeyForScriptHex(RUNTIME_PAYER_SCRIPT_HEX)}"`,
    ]),
    contentFor: () => null,
  });
}

/** claimFiles: { wasm, zkey, verificationKey } as URLs or paths the running environment can load. */
export async function runCases({ claimFiles }) {
  const identity = await settlement.deriveSpendKeyIdentity({
    spendSecret: "23456",
    viewPk: VIEW_PK_HEX,
    network: "regtest",
  });
  const cases = {
    // Constants only: each value is recorded directly, so no call cases are needed.
    "consensus-params": {},
    "consensus-browser-rules": {
      allowedListRefHeights: () => {
        const heights = consensus.allowedListRefHeights(
          [{ height: 0 }, { height: 6 }, { height: 12 }, { height: 18 }],
          19,
        );
        if (heights.length !== 2 || heights[0] !== 12 || heights[1] !== 18) {
          throw new Error(`unexpected LIST reference heights: ${heights.join(",")}`);
        }
        return heights;
      },
      verifyStateProof: () => {
        const verified = consensus.verifyStateProof(referrerStateProof());
        if (
          !verified.ok ||
          verified.items[0].present !== true ||
          verified.items[1].present !== false ||
          verified.items[4].present !== false
        ) {
          throw new Error(`unexpected state proof result: ${JSON.stringify(verified)}`);
        }
        return verified;
      },
      provenLeavesToBuyView: () => {
        const view = consensus.provenLeavesToBuyView(consensus.verifyStateProof(referrerStateProof()), {
          lots: [{ listingTxid: "aa".repeat(32), lotIndex: 0 }],
          payerScriptHex: RUNTIME_PAYER_SCRIPT_HEX,
          referrerPk: "7",
        });
        if (
          view.referrers.get("7")?.payoutSeq !== "1" ||
          view.referrers.has("9") ||
          view.market.listings.length !== 1
        ) {
          throw new Error("unexpected proven referrer rows");
        }
        return { ...view, referrers: [...view.referrers], referralBindings: [...view.referralBindings] };
      },
    },
    "market-settlement-browser": {
      initialScanStart: async () => {
        const cursor = await settlement.initialScanStart("signet");
        const expected = {
          height: 330_979,
          leafCount: 0,
          noteRoot: "21443572485391568159800782191812935835534334817699172242223315142338162256601",
        };
        if (JSON.stringify(cursor) !== JSON.stringify(expected)) {
          throw new Error(`unexpected initial signet scan cursor: ${JSON.stringify(cursor)}`);
        }
        return cursor;
      },
      deriveBuyerOneTimeKeyFromSeed: () => settlement.deriveBuyerOneTimeKeyFromSeed({ seedHex: SEED_HEX, keyIndex: 3 }),
      deriveBuyerOneTimeKeyFromSignature: () =>
        settlement.deriveBuyerOneTimeKeyFromSignature({ signatureBase64: SIGNATURE_BASE64, keyIndex: 1 }),
      deriveMintOneTimeKeyFromSeed: () => settlement.deriveMintOneTimeKeyFromSeed({ seedHex: SEED_HEX, keyIndex: 0 }),
      deriveSpendKeyIdentity: async () => identity,
      isOwnStake: async () => {
        const { refundSpendSecret } = await keyDerivation.deriveRefundSpendSecretFromSeed({
          seedHex: SEED_HEX,
          keyIndex: 6,
        });
        const refundIdentity = await settlement.deriveSpendKeyIdentity({
          spendSecret: refundSpendSecret,
          viewPk: VIEW_PK_HEX,
          network: "regtest",
        });
        return settlement.isOwnStake({ unstakeRefundPk: refundIdentity.ownerPk }, { seedHex: SEED_HEX });
      },
      computeNullifier: () => settlement.computeNullifier({ rho: "123" }, "57"),
      applySpentNullifiers: () =>
        settlement.applySpentNullifiers(
          [
            { nullifier: "9", spent: false },
            { nullifier: "8", spent: false },
          ],
          ["9"],
        ),
      applyClaimedEntitlements: () =>
        settlement.applyClaimedEntitlements([{ entitlementIds: ["a"] }, { entitlementIds: ["b"] }], ["a"]),
      deriveVoucherBuyOneTimeKeyFromSeed: () =>
        settlement.deriveVoucherBuyOneTimeKeyFromSeed({ seedHex: SEED_HEX, keyIndex: 2 }),
      seedHexFromSignature: () => settlement.seedHexFromSignature(SIGNATURE_BASE64),
      // A seed scan derives the seed's refund identities (Poseidon) and must skip malformed node data.
      scanNotesForViewKeys: () =>
        settlement.scanNotesForViewKeys({
          requireCommittedRoots: false,
          blocks: [
            { height: 1, refunds: [null, { listingTxid: 7 }], notes: "malformed", payloads: [{ payloadHex: "00" }] },
          ],
          viewKeys: [],
          seedHex: SEED_HEX,
          refundRhoDomain: "6508617716810206805",
        }),
    },
    "payout-address": {
      bitcoinAddressToScriptHex: () =>
        payoutAddress.bitcoinAddressToScriptHex("bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", "mainnet"),
      scriptHexToBitcoinAddress: () =>
        payoutAddress.scriptHexToBitcoinAddress("0014751e76e8199196d454941c45d1b3a323f1433bd6", "mainnet"),
      ALLOWED_PAYOUT_SCRIPT_TYPES: () => Object.keys(payoutAddress.ALLOWED_PAYOUT_SCRIPT_TYPES),
    },
    "claim-owner-browser": {
      createClaimOwnerProofInBrowser: async () => {
        const result = await claimOwner.createClaimOwnerProofInBrowser({
          ownerId: identity.ownerPk,
          claimPayloadHash: "777",
          spendSecret: "23456",
          wasmUrl: claimFiles.wasm,
          zkeyUrl: claimFiles.zkey,
          verificationKey: claimFiles.verificationKey,
          network: "regtest",
        });
        // The proof itself is randomized; its statement and its local verification (inside the call) are compared.
        return { publicSignals: result.publicSignals, proofBytes: result.proof.length };
      },
    },
    "market-key-derivation-browser": {
      compactSignatureBytes: () => keyDerivation.compactSignatureBytes(SIGNATURE_BASE64),
      compactSignatureRs: () => keyDerivation.compactSignatureRs(SIGNATURE_BASE64),
      deriveBuyerSpendSecretFromSeed: () =>
        keyDerivation.deriveBuyerSpendSecretFromSeed({ seedHex: SEED_HEX, keyIndex: 2 }),
      deriveBuyerSpendSecretFromSignature: () =>
        keyDerivation.deriveBuyerSpendSecretFromSignature({ signatureBase64: SIGNATURE_BASE64, keyIndex: 2 }),
      deriveMintSpendSecretFromSeed: () =>
        keyDerivation.deriveMintSpendSecretFromSeed({ seedHex: SEED_HEX, keyIndex: 4 }),
      deriveMintViewSecretFromSpendSecret: () =>
        keyDerivation.deriveMintViewSecretFromSpendSecret({ buyerSpendSecret: "23456" }),
      deriveOperationalViewSecretFromSeed: () =>
        keyDerivation.deriveOperationalViewSecretFromSeed({
          seedHex: SEED_HEX,
          keyIndex: 5,
          purpose: VIEW_KEY_PURPOSES.noteScan,
        }),
      // Expected: HMAC-SHA-256(seed, domain || source || u64le(7)) as docs/ENCODING.md has it, computed in Python.
      deriveReferralViewSecretFromSeed: () =>
        expectResult(
          ["mint", "buy"].map((keySource) =>
            keyDerivation.deriveReferralViewSecretFromSeed({ seedHex: SEED_HEX, keySource, keyIndex: 7 }),
          ),
          [
            "7f002c3dc734d36ea8d213c58e6b5cdd056da7bcc75212f586e052c4447c8372",
            "33af4d19f2f38a028b1f2285562677cc9dba40622908dd64da58d676e8cd4559",
          ],
        ),
      deriveRefundSpendSecretFromSeed: () =>
        keyDerivation.deriveRefundSpendSecretFromSeed({ seedHex: SEED_HEX, keyIndex: 6 }),
      deriveNodeSigningSecretFromSeed: () =>
        keyDerivation.deriveNodeSigningSecretFromSeed({ seedHex: SEED_HEX, network: "signet", nodeIndex: 3 }),
      deriveSeedFromSignature: () =>
        keyDerivation.deriveSeedFromSignature({ signature: SIGNATURE_BASE64, passphrase: "pw" }),
      deriveViewSecretFromSeed: () => keyDerivation.deriveViewSecretFromSeed({ seedHex: SEED_HEX, keyIndex: 7 }),
      deriveVoucherBuySpendSecretFromSeed: () =>
        keyDerivation.deriveVoucherBuySpendSecretFromSeed({ seedHex: SEED_HEX, keyIndex: 2 }),
      deriveWalletIdentitySpendSecret: () => keyDerivation.deriveWalletIdentitySpendSecret({ seedHex: SEED_HEX }),
      seedHexFromSignature: () => keyDerivation.seedHexFromSignature(SIGNATURE_BASE64),
      validateOperationalViewKeyIndex: () => keyDerivation.validateOperationalViewKeyIndex(8, "check"),
      validateViewKeyScanRange: () => keyDerivation.validateViewKeyScanRange(1, 20, "check"),
    },
    "wallet-browser": {
      deriveNodeSigningSecretFromSeed: () =>
        wallet.deriveNodeSigningSecretFromSeed({ seedHex: SEED_HEX, network: "regtest", nodeIndex: 0 }),
      encodeNodeActivationCode: () =>
        wallet.encodeNodeActivationCode({ network: "signet", nodeIndex: 7, secretHex: "01".repeat(32) }),
      parseNodeActivationCode: () => {
        const code = wallet.encodeNodeActivationCode({ network: "regtest", nodeIndex: 2, secretHex: "02".repeat(32) });
        return wallet.parseNodeActivationCode(`# SECRET\r\n${code}\r\n`, "regtest");
      },
      validNodePayoutScripts: () => {
        const stakeTxid = "11".repeat(32);
        const payoutScriptHex = `0014${"22".repeat(20)}`;
        const result = wallet.validNodePayoutScripts(
          {
            nodes: {
              stakes: [
                {
                  stakeTxid,
                  nodePayoutScriptHex: payoutScriptHex,
                  stakedAtHeight: 1,
                  unstakeCompleted: false,
                  unstakeRequestedHeight: null,
                },
              ],
              digests: [{ stakeTxid, height: 9 }],
              deviantStakeTxids: [],
              upgradeRequired: null,
            },
          },
          10,
        );
        if (
          JSON.stringify(result) !==
          JSON.stringify({
            payoutScripts: [payoutScriptHex],
            checkedDeviantAndOutdated: true,
          })
        )
          throw new Error("unexpected valid node payout scripts");
        return result;
      },
      referralBindingKeyFromScriptHex: () => {
        const actual = wallet.referralBindingKeyFromScriptHex("0014751e76e8199196d454941c45d1b3a323f1433bd6");
        const expected = "8838f796bf4970b148779c05b74b8c49515b322d04035f7faa5d9b2375df2396";
        if (actual !== expected) throw new Error(`unexpected referral binding key: ${actual}`);
        return actual;
      },
      resolveReferral: () => {
        const actual = wallet.resolveReferral({
          statusView: { referralBindings: {}, referrers: {} },
          payerScriptHex: "0014751e76e8199196d454941c45d1b3a323f1433bd6",
        });
        if (actual !== null) throw new Error("unexpected referrer for an unbound payer");
        return actual;
      },
      initialScanStart: () => wallet.initialScanStart("signet"),
      isOwnStake: async () => {
        const { refundSpendSecret } = await keyDerivation.deriveRefundSpendSecretFromSeed({
          seedHex: SEED_HEX,
          keyIndex: 6,
        });
        const refundIdentity = await settlement.deriveSpendKeyIdentity({
          spendSecret: refundSpendSecret,
          viewPk: VIEW_PK_HEX,
          network: "regtest",
        });
        return [
          await wallet.isOwnStake({ unstakeRefundPk: refundIdentity.ownerPk }, { seedHex: SEED_HEX }),
          await wallet.isOwnStake({ unstakeRefundPk: refundIdentity.ownerPk }, { seedHex: "43".repeat(32) }),
        ];
      },
      verifyNodeDigest: () => {
        const digestFields = {
          stakeTxid: "11".repeat(32),
          height: 123,
          running_version: 1,
          signal: { V: 2, H: 456, rule_hash: "22".repeat(32) },
          stateRoot: "33".repeat(32),
          blockHash: "44".repeat(32),
          apiUrl: "https://node.example",
        };
        const secretHex = "01".padStart(64, "0");
        return wallet.verifyNodeDigest(
          digestFields,
          wallet.signNodeDigest(digestFields, secretHex),
          wallet.nodeSignPublicKey(secretHex),
        );
      },
      verifyNodeUnstake: () => {
        const stakeTxid = "11".repeat(32);
        const secretHex = "01".padStart(64, "0");
        return wallet.verifyNodeUnstake(
          stakeTxid,
          wallet.signNodeUnstake(stakeTxid, secretHex),
          wallet.nodeSignPublicKey(secretHex),
        );
      },
      nodeSignPublicKey: () => wallet.nodeSignPublicKey("01".padStart(64, "0")),
      listRefHeight: () => wallet.listRefHeight({ market: { allowedRefHeights: [12, 18] } }),
      cancelAnchorInputs: () =>
        wallet.cancelAnchorInputs(
          {
            market: {
              listings: [
                {
                  id: "ab".repeat(32),
                  lots: [
                    {
                      lotIndex: 0,
                      status: "open",
                      anchorScriptHex: "5120da4710964f7852695de2da025290e24af6d8c281de5a0b902b7135fd9fd74d21",
                      anchorOutpoint: { txid: "ab".repeat(32), vout: 1 },
                    },
                  ],
                },
              ],
            },
          },
          "ab".repeat(32),
          "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
          [0],
        ),
      signNodeDigest: () => {
        const digestFields = {
          stakeTxid: "11".repeat(32),
          height: 123,
          running_version: 1,
          signal: { V: 2, H: 456, rule_hash: "22".repeat(32) },
          stateRoot: "33".repeat(32),
          blockHash: "44".repeat(32),
          apiUrl: "https://node.example",
        };
        const secretHex = "01".padStart(64, "0");
        const sig = wallet.signNodeDigest(digestFields, secretHex);
        const nodeSignPk = wallet.nodeSignPublicKey(secretHex);
        return wallet.verifyNodeDigest(digestFields, sig, nodeSignPk);
      },
      signNodeUnstake: () => {
        const stakeTxid = "11".repeat(32);
        const secretHex = "01".padStart(64, "0");
        const sig = wallet.signNodeUnstake(stakeTxid, secretHex);
        const nodeSignPk = wallet.nodeSignPublicKey(secretHex);
        return wallet.verifyNodeUnstake(stakeTxid, sig, nodeSignPk);
      },
      MAX_CLAIM_OWNERS: () => wallet.MAX_CLAIM_OWNERS,
      planFunding: () => captureOutcome(() => wallet.planFunding({})),
      planProofCarrierCommit: () =>
        wallet.planProofCarrierCommit({
          carrierFundingUtxo: {
            txid: "91".repeat(32),
            index: 0,
            scriptHex: `0014${"ab".repeat(20)}`,
            amountSats: "100000",
          },
          feeRateSatVb: 1,
          network: "regtest",
        }),
      estimateProofCarrierRevealFee: () =>
        wallet.estimateProofCarrierRevealFee({
          operation: "UNSTAKE",
          outputs: [{ sats: 99_000, scriptHex: `0014${"ab".repeat(20)}` }],
          feeRateSatVb: 2,
          fundingScriptHex: `0014${"ab".repeat(20)}`,
          network: "regtest",
        }),
      requestRelayQuote: () => captureOutcome(() => wallet.requestRelayQuote({})),
      cancelRelayQuote: () => captureOutcome(() => wallet.cancelRelayQuote({})),
      buildRelayedTransactionDraft: () => captureOutcome(() => wallet.buildRelayedTransactionDraft({})),
      submitRelayedTransaction: () => captureOutcome(() => wallet.submitRelayedTransaction({})),
      buildPsbt: () => captureOutcome(() => wallet.buildPsbt()),
      finalize: () => captureOutcome(() => wallet.finalize("")),
      // It must succeed in both runtimes, so failures are not captured.
      buildMint: async () => {
        const draft = await buildMintDraft(7);
        if (typeof draft.payloadHex !== "string") throw new Error("the MINT draft has no payloadHex");
        // Header bytes 5-6: the u16 LE rule version.
        const headerRuleVersion = Number.parseInt(draft.payloadHex.slice(12, 14) + draft.payloadHex.slice(10, 12), 16);
        return { operation: draft.operation, headerRuleVersion, psbts: draft.psbts.length };
      },
      // The key index of a draft that never reached the signer can be drafted again.
      releaseUnsignedMintKeyIndex: async () => {
        const draft = await buildMintDraft(8);
        const whileHeld = await refusalCode(() => buildMintDraft(8));
        wallet.releaseUnsignedMintKeyIndex(draft);
        const rebuilt = await buildMintDraft(8);
        return expectResult(
          {
            whileHeld,
            rebuiltIndex: rebuilt.mintKeyIndex,
            releasedTwice: await refusalCode(() => wallet.releaseUnsignedMintKeyIndex(draft)),
          },
          { whileHeld: "MINT_KEY_INDEX_DRAFTED", rebuiltIndex: 8, releasedTwice: "MINT_KEY_INDEX_NOT_HELD" },
        );
      },
      // One that was handed to the signer never can.
      markMintKeyIndexSigning: async () => {
        const draft = await buildMintDraft(9);
        wallet.markMintKeyIndexSigning(draft);
        return expectResult(
          {
            released: await refusalCode(() => wallet.releaseUnsignedMintKeyIndex(draft)),
            draftedAgain: await refusalCode(() => buildMintDraft(9)),
          },
          { released: "MINT_KEY_INDEX_ALREADY_SIGNING", draftedAgain: "MINT_KEY_INDEX_USED" },
        );
      },
      // Three nodes that agree give the facts; one that names another payout script stops the MINT.
      readAgreedMintReferral: async () => {
        const honest = `0014${"55".repeat(20)}`;
        const agreed = await readMintReferral(() => honest);
        const liar = await refusalCode(() =>
          readMintReferral((host) => (host === "b.test" ? `0014${"66".repeat(20)}` : honest)),
        );
        expectResult(
          { agreedNodes: agreed.agreedNodes, tradeable: agreed.tradeable, liar },
          { agreedNodes: 3, tradeable: true, liar: "MINT_REFERRAL_FACTS_MISMATCH" },
        );
        return agreed;
      },
      scanMintKeys: () => captureOutcome(() => wallet.scanMintKeys({})),
      prepareClaim: () => captureOutcome(() => wallet.prepareClaim({})),
      buildClaim: () => captureOutcome(() => wallet.buildClaim({})),
      claimChunkCount: () => captureOutcome(() => wallet.claimChunkCount(1)),
      checkPayoutScriptRole: () =>
        captureOutcome(() =>
          wallet.checkPayoutScriptRole({
            statusView: { height: 10, referrers: {}, nodes: { stakes: [] } },
            scriptHex: `0014${"11".repeat(20)}`,
            role: "stake",
          }),
        ),
      isCarrierLeafForPubkey: () =>
        captureOutcome(() => wallet.isCarrierLeafForPubkey(CARRIER_LEAF_HEX, CARRIER_LEAF_HEX.slice(2, 66))),
      isNumsCarrierSpend: () =>
        captureOutcome(() =>
          wallet.isNumsCarrierSpend(`c1${wallet.TAPROOT_NUMS_KEY}`, CARRIER_LEAF_HEX, CARRIER_OUTPUT_KEY_HEX),
        ),
      buildReferrerRegistration: () => captureOutcome(() => wallet.buildReferrerRegistration({})),
      prepareReferrerRegistrations: () =>
        captureOutcome(() => wallet.prepareReferrerRegistrations({ registrationOwnerIds: [] })),
      buildReferrerRegistrations: () =>
        captureOutcome(() => wallet.buildReferrerRegistrations({ registrationOwnerIds: [], proofResults: [] })),
      prepareList: () => captureOutcome(() => wallet.prepareList({})),
      buildList: () => captureOutcome(() => wallet.buildList({})),
      buildBuy: () => captureOutcome(() => wallet.buildBuy({ walletSeedHex: SEED_HEX })),
      buildCancel: () => captureOutcome(() => wallet.buildCancel({})),
      createRandomBuyerKeyIndex: () => captureOutcome(() => BigInt(wallet.createRandomBuyerKeyIndex()) >= 0n),
      prepareStake: () => captureOutcome(() => wallet.prepareStake({})),
      buildStake: () => captureOutcome(() => wallet.buildStake({})),
      buildDigest: () => captureOutcome(() => wallet.buildDigest({})),
      buildUnstake: () => captureOutcome(() => wallet.buildUnstake({})),
      prepareTransfer: () => captureOutcome(() => wallet.prepareTransfer({})),
      prepareTransferQuoteRequest: () =>
        captureOutcome(async () => {
          const poseidon = await getPoseidon();
          const spendSecret = "424242";
          const ownerPk = poseidon.F.toObject(poseidon([BigInt(spendSecret)])).toString();
          const note = { ownerPk, valueAtomic: "1000", credits: "0", rho: "9191", s: "17" };
          note.commitment = await computeNoteCommitment(
            poseidon,
            { assetId: "0", value: note.valueAtomic, credits: note.credits, rho: note.rho, s: note.s },
            ownerPk,
          );
          const quote = await wallet.prepareTransferQuoteRequest({
            inputs: [{ note, spendSecret }],
          });
          return quote;
        }),
      buildTransfer: () => captureOutcome(() => wallet.buildTransfer({})),
      scanEncryptedNoteFromSeed: () => captureOutcome(() => wallet.scanEncryptedNoteFromSeed({})),
      scanRefundNoteFromSeed: () => captureOutcome(() => wallet.scanRefundNoteFromSeed({})),
      tryDecryptCommittedNote: () => captureOutcome(() => wallet.tryDecryptCommittedNote({})),
      tryDecryptRefundRecognition: () => captureOutcome(() => wallet.tryDecryptRefundRecognition({})),
      buildVoucherBuy: () => captureOutcome(() => wallet.buildVoucherBuy({})),
      setWalletNetwork: () =>
        captureOutcome(() => {
          wallet.setWalletNetwork("regtest");
        }),
      // Switching to version 2 and back must give the same results in Node and Chromium; version 3 is refused.
      setWalletPayloadRuleVersion: () =>
        captureOutcome(() => {
          const previous = wallet.setWalletPayloadRuleVersion(2);
          const switched = wallet.walletPayloadRuleVersion();
          wallet.setWalletPayloadRuleVersion(previous);
          let refused = null;
          try {
            wallet.setWalletPayloadRuleVersion(3);
          } catch (error) {
            refused = error.message;
          }
          return { previous, switched, restored: wallet.walletPayloadRuleVersion(), refused };
        }),
      walletPayloadRuleVersion: () => captureOutcome(() => wallet.walletPayloadRuleVersion()),
      // The provers' input checks run before any proving file is loaded, so both runtimes refuse the same way.
      createTransferProofInBrowser: () => captureOutcome(() => wallet.createTransferProofInBrowser({ inputs: [] })),
      createStakeProofInBrowser: () => captureOutcome(() => wallet.createStakeProofInBrowser({ inputs: [] })),
      createListingChangeInBrowser: () => captureOutcome(() => wallet.createListingChangeInBrowser({ inputs: [] })),
      createListingProofInBrowser: () =>
        captureOutcome(() => wallet.createListingProofInBrowser({ listingChange: {} })),
      createHoldProofInBrowser: () => captureOutcome(() => wallet.createHoldProofInBrowser({ verificationKey: {} })),
      // The same function as claim-owner-browser's, re-exported; its full proof case runs under that entry.
      createClaimOwnerProofInBrowser: () =>
        captureOutcome(() => wallet.createClaimOwnerProofInBrowser({ ownerId: "x" })),
      createWalletNoteTree: () => captureOutcome(() => wallet.createWalletNoteTree().leafCount),
      exportWalletNoteTree: () =>
        captureOutcome(() => wallet.exportWalletNoteTree(wallet.createWalletNoteTree()).leafCount),
      walletNoteTreeRoot: () => captureOutcome(() => wallet.walletNoteTreeRoot(wallet.createWalletNoteTree())),
      appendWalletNoteTreeBlock: () =>
        captureOutcome(async () => {
          const tree = wallet.createWalletNoteTree();
          await wallet.appendWalletNoteTreeBlock(
            tree,
            // The root of leaves 11 and 12 in core's depth-32 tree, so the path below is computed and checked.
            {
              height: 1,
              firstLeafIndex: 0,
              leafCount: 2,
              leaves: ["11", "12"],
              noteRoot: "9148175236822458836532813672680167925491018659766362270494887209368768111342",
            },
            { track: new Set(["12"]) },
          );
          return wallet.walletNoteTreePath(tree, "12");
        }),
      rollbackWalletNoteTree: () =>
        captureOutcome(async () => {
          const tree = wallet.createWalletNoteTree();
          await wallet.appendWalletNoteTreeBlock(tree, {
            height: 1,
            firstLeafIndex: 0,
            leafCount: 2,
            leaves: ["11", "12"],
            noteRoot: "9148175236822458836532813672680167925491018659766362270494887209368768111342",
          });
          wallet.rollbackWalletNoteTree(tree, 0);
          return [tree.leafCount, tree.lastHeight];
        }),
      walletNoteTreePath: () => captureOutcome(() => wallet.walletNoteTreePath(wallet.createWalletNoteTree(), "1")),
      verifyNodeEndpointAgreement: () =>
        captureOutcome(() =>
          wallet.verifyNodeEndpointAgreement({ endpoints: [], fetchImpl: async () => new Response("{}") }),
        ),
      fetchAgreedNoteScans: () =>
        captureOutcome(() =>
          wallet.fetchAgreedNoteScans({
            endpoints: [],
            fromHeight: 0,
            limit: 1,
            fetchImpl: async () => new Response("{}"),
          }),
        ),
      readAgreedReferrerPayoutSeq: () =>
        captureOutcome(() =>
          wallet.readAgreedReferrerPayoutSeq({
            endpoints: [],
            ownerId: "1",
            fetchImpl: async () => new Response("{}"),
          }),
        ),
      submitAnchorPresigns: () =>
        captureOutcome(() => wallet.submitAnchorPresigns({ nodeUrls: [], revealTxid: "00".repeat(32), presigns: [] })),
      attachAnchorPresigs: () =>
        captureOutcome(() =>
          wallet.attachAnchorPresigs({ nodeUrl: "https://x.invalid", statusView: {}, listingTxid: "aa" }),
        ),
      anchorInputFromPresign: () => captureOutcome(() => wallet.anchorInputFromPresign("")),
      selectNotes: () =>
        captureOutcome(() =>
          wallet.selectNotes({
            notes: [
              { valueAtomic: "60", credits: "1", commitment: "1", spent: false },
              { valueAtomic: "50", credits: "0", commitment: "2", spent: false },
              { valueAtomic: "40", credits: "0", commitment: "3", spent: false },
            ],
            amountAtomic: "140",
          }),
        ),
      scanAccSeed: () => captureOutcome(() => wallet.scanAccSeed("regtest")),
      scanAccBlockText: () => captureOutcome(() => wallet.scanAccBlockText(SCAN_ACC_BLOCK)),
      nextScanAcc: () => captureOutcome(() => wallet.nextScanAcc(wallet.scanAccSeed("regtest"), SCAN_ACC_BLOCK)),
      scanAccOverBlocks: () =>
        captureOutcome(() =>
          wallet.scanAccOverBlocks(wallet.scanAccSeed("regtest"), [SCAN_ACC_BLOCK, { ...SCAN_ACC_BLOCK, height: 6 }]),
        ),
      lotsDigest: () =>
        captureOutcome(() =>
          wallet.lotsDigest({
            network: "regtest",
            height: 20,
            blockHash: "11".repeat(32),
            minPriceSats: 10,
            lots: [
              {
                listingTxid: "ab".repeat(32),
                lotIndex: 0,
                listedHeight: 12,
                status: "open",
                unitPriceSats: 15,
                valueAtomic: "1000",
                assignedStakeTxid: null,
                nodePayoutScriptHex: `5120${"77".repeat(32)}`,
              },
            ],
          }),
        ),
    },
    "scan-digests": {
      scanAccSeed: () => captureOutcome(() => scanDigests.scanAccSeed("regtest")),
      scanAccBlockText: () => captureOutcome(() => scanDigests.scanAccBlockText(SCAN_ACC_BLOCK)),
      nextScanAcc: () =>
        captureOutcome(() => scanDigests.nextScanAcc(scanDigests.scanAccSeed("regtest"), SCAN_ACC_BLOCK)),
      scanAccOverBlocks: () =>
        captureOutcome(() =>
          scanDigests.scanAccOverBlocks(scanDigests.scanAccSeed("regtest"), [
            SCAN_ACC_BLOCK,
            { ...SCAN_ACC_BLOCK, height: 6 },
          ]),
        ),
      lotsDigest: () =>
        captureOutcome(() =>
          scanDigests.lotsDigest({
            network: "regtest",
            height: 20,
            blockHash: "11".repeat(32),
            minPriceSats: 10,
            lots: [
              {
                listingTxid: "ab".repeat(32),
                lotIndex: 0,
                listedHeight: 12,
                status: "open",
                unitPriceSats: 15,
                valueAtomic: "1000",
                assignedStakeTxid: null,
                nodePayoutScriptHex: `5120${"77".repeat(32)}`,
              },
            ],
          }),
        ),
    },
  };
  const results = {};
  for (const [entryName, entry] of Object.entries(ENTRIES)) {
    results[entryName] = {};
    for (const name of Object.keys(entry).sort()) {
      const call = cases[entryName][name];
      results[entryName][name] =
        typeof entry[name] === "function"
          ? call
            ? await settle(call)
            : { ok: false, error: "NO_CASE: every exported function needs a case here" }
          : { ok: true, value: plain(entry[name]) };
    }
  }
  return results;
}
