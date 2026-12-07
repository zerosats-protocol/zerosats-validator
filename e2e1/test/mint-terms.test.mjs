import test from "node:test";
import assert from "node:assert/strict";
import { validateMintTerms } from "../src/mint-terms.mjs";
import {
  ATOMIC_PER_SHARE,
  MINT_BASE_SATS_PER_SHARE,
  NETWORK_MINT_PARAMETERS,
} from "../../packages/zsat-core/src/params/consensus.mjs";

const config = {
  max_shares: NETWORK_MINT_PARAMETERS.regtest.totalShares,
  wallet_remaining_share_threshold: 500,
  wallet_max_shares_near_cap: 10,
  sats_per_share: Number(MINT_BASE_SATS_PER_SHARE),
  zsat_atomic_per_share: ATOMIC_PER_SHARE.toString(),
  voucher_count_per_mint: 5,
  voucher_price_sats: 5_000,
  p2a_marker_sats: 240,
  p2a_marker_script: "51024e73",
  treasury_script: "5120" + "11".repeat(32),
  voucher_pool_script: "5120" + "22".repeat(32),
};

function outputs(shares, { treasuryDelta = 0, voucher = 25_000, marker = 240 } = {}) {
  return [
    { sats: marker, scriptHex: config.p2a_marker_script },
    { sats: shares * config.sats_per_share + treasuryDelta, scriptHex: config.treasury_script },
    { sats: voucher, scriptHex: config.voucher_pool_script },
    { sats: 1_000, scriptHex: "0014" + "33".repeat(20) },
  ];
}

test("mint accepts exact payments for one, three, and twenty shares", () => {
  for (const shares of [1, 3, 20]) {
    const result = validateMintTerms(config, shares, 0, outputs(shares));
    assert.equal(result.ok, true);
    assert.equal(result.mintedShares, shares);
    assert.equal(result.noteValueAtomic, (BigInt(shares) * ATOMIC_PER_SHARE).toString());
    assert.equal(result.credits, 5);
  }
});

test("mint rejects a treasury payment short by one satoshi", () => {
  assert.match(validateMintTerms(config, 1, 0, outputs(1, { treasuryDelta: -1 })).reason, /treasury/);
});

test("mint rejects share count and treasury payment mismatch", () => {
  assert.match(validateMintTerms(config, 3, 0, outputs(2)).reason, /treasury/);
});

test("mint rejects missing or underpaid vouchers", () => {
  assert.match(validateMintTerms(config, 1, 0, outputs(1, { voucher: 0 })).reason, /voucher/);
  assert.match(validateMintTerms(config, 1, 0, outputs(1, { voucher: 24_999 })).reason, /voucher/);
});

test("mint directs voucher funds only to the designated payout script", () => {
  const designated = "5120" + "44".repeat(32),
    configured = { ...config, voucher_payout_script: designated };
  assert.match(validateMintTerms(configured, 1, 0, outputs(1)).reason, /voucher payout wallet/);
  const rows = outputs(1);
  rows[2].scriptHex = designated;
  assert.equal(validateMintTerms(configured, 1, 0, rows).ok, true);
});

test("mint rejects fractional, zero, and over-cap share counts", () => {
  for (const shares of [0, 1.5, 18_901]) {
    assert.equal(validateMintTerms(config, shares, 0, outputs(1)).ok, false);
  }
});

test("mint rejects an issuance that would exceed the lifetime cap", () => {
  assert.match(validateMintTerms(config, 3, 18_899, outputs(3)).reason, /cap/);
});

test("mint rejects missing or misplaced marker output", () => {
  const noMarker = outputs(1);
  noMarker.shift();
  assert.match(validateMintTerms(config, 1, 0, noMarker).reason, /marker/);
  const movedMarker = outputs(1).reverse();
  assert.match(validateMintTerms(config, 1, 0, movedMarker).reason, /marker/);
});

test("wallet refuses a mint larger than remaining supply before sending", async () => {
  const { validateMintWalletRequest } = await import("../src/mint-terms.mjs");
  assert.equal(validateMintWalletRequest(4, 3, config).ok, false);
});

test("wallet applies the configured per-transaction cap when fewer than 500 shares remain", async () => {
  const { validateMintWalletRequest } = await import("../src/mint-terms.mjs");
  assert.equal(validateMintWalletRequest(10, 499, config).ok, true);
  assert.equal(validateMintWalletRequest(11, 499, config).ok, false);
  assert.equal(validateMintWalletRequest(20, 500, config).ok, true);
  assert.equal(validateMintWalletRequest(21, 500, config).ok, false);
});

test("protocol can accept a 21-share payment while allocating only the 20-share transaction maximum", () => {
  const result = validateMintTerms({ ...config, max_transaction_shares: 20 }, 21, 0, outputs(21), 20);
  assert.equal(result.ok, true);
  assert.equal(result.mintedShares, 20);
  assert.equal(result.noteValueAtomic, "18000000000000");
  assert.equal(result.overpaidShares, 1);
});
