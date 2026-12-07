import test from "node:test";
import assert from "node:assert/strict";
import * as walletBrowser from "../src/wallet-browser.mjs";
import * as walletApi from "../wallet-api/index.mjs";
import { scriptHash } from "../../packages/zsat-core/src/state/market-state.mjs";
import { MAX_PRESIGN_PSBT_CHARS } from "../src/anchor-presign.mjs";
import {
  P2A_MARKER_SATS,
  RELAY_QUOTE_TTL_MILLISECONDS,
  UNSTAKE_DELAY_BLOCKS,
} from "../../packages/zsat-core/src/params/consensus.mjs";

const sharedFunctions = [
  "buildPsbt",
  "planFunding",
  "planProofCarrierCommit",
  "estimateProofCarrierRevealFee",
  "requestRelayQuote",
  "cancelRelayQuote",
  "buildRelayedTransactionDraft",
  "submitRelayedTransaction",
  "finalize",
  "buildMint",
  "scanMintKeys",
  "prepareClaim",
  "buildClaim",
  "buildReferrerRegistration",
  "prepareReferrerRegistrations",
  "buildReferrerRegistrations",
  "claimChunkCount",
  "checkPayoutScriptRole",
  "prepareList",
  "buildList",
  "buildBuy",
  "createRandomBuyerKeyIndex",
  "prepareStake",
  "buildStake",
  "buildDigest",
  "buildUnstake",
  "prepareTransfer",
  "buildTransfer",
  "scanEncryptedNoteFromSeed",
  "scanRefundNoteFromSeed",
  "isOwnStake",
  "tryDecryptCommittedNote",
  "tryDecryptRefundRecognition",
  "buildVoucherBuy",
  "resolveReferral",
  "referralBindingKeyFromScriptHex",
  "validNodePayoutScripts",
];

test("wallet browser exports reuse each wallet-api implementation", () => {
  for (const name of sharedFunctions) {
    assert.equal(typeof walletBrowser[name], "function", `${name} is exported`);
    assert.equal(walletBrowser[name], walletApi[name], `${name} shares its implementation`);
  }
});

test("browser referral binding key matches consensus for a payer script", () => {
  const payerScriptHex = "0014751e76e8199196d454941c45d1b3a323f1433bd6";
  const expectedKey = "8838f796bf4970b148779c05b74b8c49515b322d04035f7faa5d9b2375df2396";
  assert.equal(scriptHash(payerScriptHex), expectedKey);
  assert.equal(walletBrowser.referralBindingKeyFromScriptHex(payerScriptHex), expectedKey);
  assert.equal(walletApi.referralBindingKeyFromScriptHex(payerScriptHex), expectedKey);
});

test("browser scan gaps reuse wallet-api constants", () => {
  assert.equal(walletBrowser.MINT_KEY_SCAN_GAP_LIMIT, 20);
  assert.equal(walletBrowser.MINT_KEY_SCAN_GAP_LIMIT, walletApi.MINT_KEY_SCAN_GAP_LIMIT);
  assert.equal(walletBrowser.VOUCHER_KEY_SCAN_GAP_LIMIT, 20);
  assert.equal(walletBrowser.VOUCHER_KEY_SCAN_GAP_LIMIT, walletApi.VOUCHER_KEY_SCAN_GAP_LIMIT);
});

test("browser entry exports the consensus unstake delay", () => {
  assert.equal(walletBrowser.UNSTAKE_DELAY_BLOCKS, 2_016);
  assert.equal(walletBrowser.UNSTAKE_DELAY_BLOCKS, UNSTAKE_DELAY_BLOCKS);
});

test("wallet entries export the core relay quote TTL", () => {
  assert.equal(walletBrowser.RELAY_QUOTE_TTL_MILLISECONDS, 120_000);
  assert.equal(walletBrowser.RELAY_QUOTE_TTL_MILLISECONDS, RELAY_QUOTE_TTL_MILLISECONDS);
  assert.equal(walletApi.RELAY_QUOTE_TTL_MILLISECONDS, RELAY_QUOTE_TTL_MILLISECONDS);
  assert.equal(walletBrowser.P2A_MARKER_SATS, 240n);
  assert.equal(walletBrowser.P2A_MARKER_SATS, P2A_MARKER_SATS);
  assert.equal(walletApi.P2A_MARKER_SATS, P2A_MARKER_SATS);
  assert.equal(walletBrowser.MAX_PRESIGN_PSBT_CHARS, 4_000);
  assert.equal(walletApi.MAX_PRESIGN_PSBT_CHARS, MAX_PRESIGN_PSBT_CHARS);
  assert.equal(walletBrowser.MAX_PRESIGN_PSBT_CHARS, MAX_PRESIGN_PSBT_CHARS);
});

// The browser CANCEL takes no legacy anchor-key fallback: the caller must name the anchor key it listed with.
test("browser buildCancel requires an explicit anchorSigningPubKeyHex", async () => {
  const { buildBrowserCancel } = await import("../wallet-api/market-cancel.mjs");
  assert.equal(walletBrowser.buildCancel, buildBrowserCancel);
  assert.notEqual(walletBrowser.buildCancel, walletApi.buildCancel);
  assert.throws(
    () => walletBrowser.buildCancel({ selectedLots: [], statusView: {} }),
    (error) =>
      error.code === "CANCEL_ANCHOR_KEY_REQUIRED" && error.message === "buildCancel requires anchorSigningPubKeyHex",
  );
});
