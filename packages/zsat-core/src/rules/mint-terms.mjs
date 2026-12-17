function invalid(reason) {
  return { ok: false, reason };
}

function uniqueOutput(outputs, scriptHex, label) {
  const matches = outputs.filter((output) => output.scriptHex.toLowerCase() === scriptHex.toLowerCase());
  if (matches.length !== 1) return { error: `${label} output must appear exactly once` };
  return { output: matches[0] };
}

import { quoteMintPayment } from "./mint-pricing.mjs";
import { MAX_MINT_SHARES_PER_TX, MIN_MINT_SHARES_PER_TX } from "../params/consensus.mjs";

// paymentSats: in "btc-10pct" the payment that is allocated covers the price, because the treasury receives less than
// that when the referrer is paid (allocationSats of rules/mint-referral-btc.mjs, which judges the treasury output).
// Omitted, the treasury output must cover it.
// With paymentSats the price check below never refuses a MINT, and the rules have no such condition: the allocation is
// what paymentSats affords, and the quote is for its whole shares only, from no later a position.
export function validateMintTerms(
  config,
  shares,
  mintedShares,
  outputs,
  allocatedShares = shares,
  { paymentSats = null } = {},
) {
  if (!Number.isSafeInteger(shares) || shares < MIN_MINT_SHARES_PER_TX || shares > config.max_shares) {
    return invalid("share count must be an integer within the configured mint cap");
  }
  if (!Number.isSafeInteger(allocatedShares) || allocatedShares < 0 || allocatedShares > shares)
    return invalid("invalid allocated share count");
  if (!Number.isSafeInteger(mintedShares) || mintedShares < 0) return invalid("invalid prior minted share count");
  if (!Array.isArray(outputs) || outputs.length < 3) return invalid("mint outputs are incomplete");
  const txMax = MAX_MINT_SHARES_PER_TX;
  if (!Number.isSafeInteger(txMax) || txMax < 1 || allocatedShares > txMax)
    return invalid("mint allocation exceeds per-transaction share cap");
  if (mintedShares + allocatedShares > config.max_shares) return invalid("mint would exceed lifetime share cap");

  const marker = outputs[0];
  if (
    marker.scriptHex.toLowerCase() !== config.p2a_marker_script.toLowerCase() ||
    marker.sats !== config.p2a_marker_sats ||
    outputs.slice(1).some((output) => output.scriptHex.toLowerCase() === config.p2a_marker_script.toLowerCase())
  ) {
    return invalid("P2A marker must be exactly once at output index 0 with configured value");
  }

  const treasury = uniqueOutput(outputs, config.treasury_script, "treasury");
  if (treasury.error) return invalid(treasury.error);
  const expectedTreasury = config.stage_unit_prices
    ? quoteMintPayment(allocatedShares, mintedShares, config)
    : BigInt(shares) * BigInt(config.sats_per_share);
  const coveringSats = paymentSats === null ? BigInt(treasury.output.sats) : BigInt(paymentSats);
  if (coveringSats < expectedTreasury) return invalid("treasury payment does not cover allocated share price");

  const voucherScript = config.voucher_payout_script ?? config.voucher_pool_script;
  const voucher = uniqueOutput(outputs, voucherScript, "voucher payout wallet");
  if (voucher.error) return invalid(voucher.error);
  const expectedVoucher = BigInt(config.voucher_count_per_mint) * BigInt(config.voucher_price_sats);
  if (BigInt(voucher.output.sats) !== expectedVoucher)
    return invalid("voucher pool payment must cover exactly five vouchers");

  return {
    ok: true,
    mintedShares: allocatedShares,
    noteValueAtomic: (BigInt(allocatedShares) * BigInt(config.zsat_atomic_per_share)).toString(),
    credits: config.voucher_count_per_mint,
    overpaidShares: shares - allocatedShares,
    expectedTreasurySats: expectedTreasury.toString(),
    overpaymentSats: (coveringSats - expectedTreasury).toString(),
  };
}

/** Wallet preflight guard; this prevents accidental broadcasts near the cap. */
export function validateMintWalletRequest(requestedShares, remainingShares, config) {
  if (!Number.isSafeInteger(requestedShares) || requestedShares < MIN_MINT_SHARES_PER_TX)
    return invalid("requested shares must be a positive integer");
  if (!Number.isSafeInteger(remainingShares) || remainingShares < 0)
    return invalid("remaining shares must be a nonnegative integer");
  if (requestedShares > remainingShares) return invalid("requested shares exceed remaining supply");
  if (requestedShares > MAX_MINT_SHARES_PER_TX)
    return invalid(`mint request exceeds ${MAX_MINT_SHARES_PER_TX}-share transaction maximum`);
  const threshold = config.wallet_remaining_share_threshold;
  const nearCapLimit = config.wallet_max_shares_near_cap;
  if (!Number.isSafeInteger(threshold) || threshold < 1 || !Number.isSafeInteger(nearCapLimit) || nearCapLimit < 1) {
    return invalid("wallet mint guard is not configured");
  }
  if (remainingShares < threshold && requestedShares > nearCapLimit)
    return invalid("near-cap wallet share limit exceeded");
  return { ok: true, requestedShares, remainingShares };
}
