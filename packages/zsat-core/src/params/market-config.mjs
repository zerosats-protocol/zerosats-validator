import {
  ANCHOR_REFUND_SATS_PER_SHARE,
  BUY_RHO_DOMAIN,
  BUYER_FIXED_FEE_SATS,
  CIRCUIT_ASSET_ID,
  CLAIM_RHO_DOMAIN,
  CONSENSUS_MINT_ECONOMICS,
  MAX_MINT_SHARES_PER_TX,
  MARKET_DUST_THRESHOLD_SATS,
  MIN_BUY_TOTAL_SATS,
  MIN_LOT_PRICE_SATS,
  MINT_RHO_DOMAIN,
  VOUCHER_SETTLEMENT_PERIOD_BLOCKS,
  NODE_FEE_BPS,
  OPENING_PRICE_FALLBACK_SATS_PER_ZSAT,
  OPENING_PRICE_POLICY,
  NETWORK_MARKET_PARAMETERS,
  NETWORK_MINT_PARAMETERS,
  REFERRER_FEE_BPS,
  REFUND_RHO_DOMAIN,
  SELLER_FEE_BPS,
  SELLER_PAYOUT_BPS,
  VOUCHERS_PER_MINT,
  VOUCHER_PRICE_SATS,
  UNSTAKE_DELAY_BLOCKS,
  UNSTAKE_RHO_DOMAIN,
  assertSupportedNetwork,
  mintEconomicsFor,
} from "./consensus.mjs";
import { protocolDestinations } from "../rules/protocol-destinations.mjs";
import { assertMainnetLaunchParameters } from "./mainnet-launch-guard.mjs";

const MARKET_PARAMETER_VALUES = Object.freeze({
  min_lot_price_sats: MIN_LOT_PRICE_SATS,
  anchor_refund_sats_per_share: ANCHOR_REFUND_SATS_PER_SHARE,
  buyer_fixed_fee_sats: BUYER_FIXED_FEE_SATS,
  min_buy_total_sats: MIN_BUY_TOTAL_SATS,
  seller_fee_bps: SELLER_FEE_BPS,
  seller_payout_bps: SELLER_PAYOUT_BPS,
  referrer_fee_bps: REFERRER_FEE_BPS,
  node_fee_bps: NODE_FEE_BPS,
  dust_threshold_sats: MARKET_DUST_THRESHOLD_SATS,
  opening_price_fallback_unit_price: OPENING_PRICE_FALLBACK_SATS_PER_ZSAT,
  refund_rho_domain: REFUND_RHO_DOMAIN,
  buy_rho_domain: BUY_RHO_DOMAIN,
});

export function assertMarketConfigMatchesConsensus(market, { strict = false, network = null } = {}) {
  if (!market || typeof market !== "object") throw new TypeError("market configuration is required");
  for (const [key, expected] of Object.entries(MARKET_PARAMETER_VALUES)) {
    const actual = market[key];
    if (actual === undefined) {
      if (strict) throw new TypeError(`market.${key} is required by formal consensus parameters`);
      continue;
    }
    let parsed;
    try {
      parsed = BigInt(actual);
    } catch {
      throw new TypeError(`market.${key} must match its formal consensus parameter`);
    }
    if (parsed !== BigInt(expected))
      throw new RangeError(`market.${key} does not match its formal consensus parameter`);
  }
  if (strict) {
    const marketParameters = NETWORK_MARKET_PARAMETERS[network];
    if (!marketParameters)
      throw new TypeError(`no formal market parameters are configured for ${network ?? "network"}`);
    const requiredValues = {
      min_valid_nodes_to_open: marketParameters.minimumNodes,
      open_warmup_blocks: marketParameters.marketWarmupBlocks,
      open_fallback_delay_blocks: marketParameters.openFallbackDelayBlocks,
      opening_price_policy: OPENING_PRICE_POLICY,
    };
    for (const [key, expected] of Object.entries(requiredValues)) {
      if (market[key] === undefined) throw new TypeError(`market.${key} is required by formal consensus parameters`);
      if (market[key] !== expected) throw new RangeError(`market.${key} does not match its formal consensus parameter`);
    }
  }
  const noReferrerScript = market.no_referrer_payout_script;
  if (noReferrerScript === undefined || noReferrerScript === null || noReferrerScript === "") {
    if (strict) throw new TypeError("market.no_referrer_payout_script is required by formal consensus parameters");
  } else if (strict) {
    const expected = NETWORK_MARKET_PARAMETERS[network]?.noReferrerPayoutScriptHex;
    if (!expected) throw new TypeError(`no formal no-referrer payout script is configured for ${network ?? "network"}`);
    if (String(noReferrerScript).toLowerCase() !== expected)
      throw new RangeError("market.no_referrer_payout_script does not match its formal network parameter");
  }
}

export function assertNodeConfigMatchesConsensus(nodes, { strict = false, network } = {}) {
  if (!nodes || typeof nodes !== "object") {
    if (!strict) return;
    throw new TypeError("nodes configuration is required");
  }
  const actual = nodes.stake_atomic_zsat;
  if (actual === undefined) {
    if (strict) throw new TypeError("nodes.stake_atomic_zsat is required by formal consensus parameters");
  } else if (strict) {
    const expected = NETWORK_MARKET_PARAMETERS[network]?.minimumStakeAtomic;
    if (expected === undefined) throw new TypeError(`no formal node parameters are configured for ${network}`);
    if (BigInt(actual) !== expected) {
      throw new RangeError("nodes.stake_atomic_zsat does not match its formal consensus parameter");
    }
  }
  const unstakeRhoDomain = nodes.unstake_rho_domain;
  if (unstakeRhoDomain === undefined) {
    if (strict) throw new TypeError("nodes.unstake_rho_domain is required by formal consensus parameters");
  } else if (BigInt(unstakeRhoDomain) !== UNSTAKE_RHO_DOMAIN) {
    throw new RangeError("nodes.unstake_rho_domain does not match its formal consensus parameter");
  }
  // The ledger always settles on the formal period, so any other configured value is refused rather than ignored.
  const period = nodes.settlement_period_blocks;
  if (period !== undefined && period !== VOUCHER_SETTLEMENT_PERIOD_BLOCKS) {
    throw new RangeError("nodes.settlement_period_blocks does not match its formal consensus parameter");
  }
}

// The MINT and CLAIM rules derive note rho from these config values, so a wrong one would give this node other notes
// than the rest of the network.
export function assertMintRhoDomainsMatchConsensus(mint, { strict = false } = {}) {
  for (const [key, expected] of [
    ["rho_domain", MINT_RHO_DOMAIN],
    ["claim_rho_domain", CLAIM_RHO_DOMAIN],
  ]) {
    const actual = mint?.[key];
    if (actual === undefined) {
      if (strict) throw new TypeError(`mint.${key} is required by formal consensus parameters`);
      continue;
    }
    // Compared as text: the values are beyond a JSON number's exact range.
    if (String(actual) !== expected.toString()) {
      throw new RangeError(`mint.${key} does not match its formal consensus parameter`);
    }
  }
}

/** The config's asset id must be the one the circuits fix. */
export function assertAssetIdMatchesConsensus(config, { strict = false } = {}) {
  const actual = config?.protocol?.asset_id;
  if (actual === undefined) {
    if (strict) throw new TypeError("protocol.asset_id is required by formal consensus parameters");
    return;
  }
  if (actual !== CIRCUIT_ASSET_ID)
    throw new RangeError("protocol.asset_id does not match its formal consensus parameter");
}

export function assertMintConfigMatchesConsensus(config, { strict = false } = {}) {
  const network = config?.protocol?.network;
  assertSupportedNetwork(network);
  assertMainnetLaunchParameters(config);
  assertAssetIdMatchesConsensus(config, { strict });
  const mintNetworkParameters = NETWORK_MINT_PARAMETERS[network];
  // Validates mint.referral_mode as well: only regtest may select a mode other than its network's.
  const economics = mintEconomicsFor(config);
  const mint = config?.mint;
  const referral = config?.referral;
  if (!mint || typeof mint !== "object") {
    if (!strict) return;
    throw new TypeError("mint configuration is required");
  }
  const mintParameters = Object.freeze({
    sats_per_share: economics.baseSatsPerShare,
    stage_shares: mintNetworkParameters.stageShares,
    zsat_atomic_per_share: economics.atomicPerShare,
    max_shares: mintNetworkParameters.totalShares,
    voucher_count_per_mint: VOUCHERS_PER_MINT,
    voucher_price_sats: VOUCHER_PRICE_SATS,
    max_transaction_shares: MAX_MINT_SHARES_PER_TX,
    lock_duration_blocks: mintNetworkParameters.durationBlocks,
  });
  for (const [key, expected] of Object.entries(mintParameters)) {
    const actual = mint[key];
    if (actual === undefined) {
      if (strict) throw new TypeError(`mint.${key} is required by formal consensus parameters`);
      continue;
    }
    if (BigInt(actual) !== BigInt(expected))
      throw new RangeError(`mint.${key} does not match its formal consensus parameter`);
  }
  assertMintRhoDomainsMatchConsensus(mint, { strict });
  assertMintDestinationsMatchProtocol(config);
  const prices = mint.stage_unit_prices;
  if (prices === undefined) {
    if (strict) throw new TypeError("mint.stage_unit_prices is required by formal consensus parameters");
  } else if (
    !Array.isArray(prices) ||
    prices.length !== CONSENSUS_MINT_ECONOMICS.stageUnitPricesSatsPerZsat.length ||
    prices.some((price, index) => price !== CONSENSUS_MINT_ECONOMICS.stageUnitPricesSatsPerZsat[index])
  ) {
    throw new RangeError("mint.stage_unit_prices does not match its formal consensus parameter");
  }
  const reward = referral?.reward_atomic_zsat_per_share;
  if (reward === undefined) {
    if (strict) throw new TypeError("referral.reward_atomic_zsat_per_share is required by formal consensus parameters");
  } else if (BigInt(reward) !== economics.referralRewardAtomicPerShare) {
    throw new RangeError("referral.reward_atomic_zsat_per_share does not match its formal consensus parameter");
  }
  const unstakeDelay = config?.nodes?.unstake_delay_blocks;
  if (unstakeDelay === undefined) {
    if (strict) throw new TypeError("nodes.unstake_delay_blocks is required by formal consensus parameters");
  } else if (unstakeDelay !== UNSTAKE_DELAY_BLOCKS) {
    throw new RangeError("nodes.unstake_delay_blocks does not match its formal consensus parameter");
  }
  assertNodeConfigMatchesConsensus(config?.nodes, { strict, network });
  // The no-referrer reward owner decides who owns a MINT reward note, so every node must use the network's value.
  // "btc-10pct" has no reward note and no such owner.
  if (strict && economics.referralRewardAtomicPerShare > 0n) {
    const network = config?.protocol?.network;
    const expectedOwnerId = NETWORK_MINT_PARAMETERS[network]?.noReferrerRewardOwnerId;
    if (!expectedOwnerId)
      throw new TypeError(`no formal no-referrer reward owner is configured for ${network ?? "network"}`);
    // The formal value is used regardless (rules/mint-notes.mjs); a disagreeing config is a misconfiguration.
    const ownerId = referral?.no_referrer_reward_owner_id;
    if (ownerId !== undefined && String(ownerId) !== expectedOwnerId)
      throw new RangeError("referral.no_referrer_reward_owner_id does not match its formal network parameter");
  }
}

// W4 on the node side: a node's configured payment scripts must be its network's protocol values, so a node and the
// wallets it serves never disagree on where a MINT pays. Values a network has not fixed yet are not compared.
function assertMintDestinationsMatchProtocol(config) {
  const network = assertSupportedNetwork(config?.protocol?.network);
  const destinations = protocolDestinations(network);
  const pinned = [
    ["treasury_script", destinations.treasuryScriptHex],
    ["voucher_pool_script", destinations.voucherPayoutScriptHex],
    ["voucher_payout_script", destinations.voucherPayoutScriptHex],
    ["voucher_hot_payout_script", destinations.voucherHotPayoutScriptHex],
    ["p2a_marker_script", destinations.p2aScriptHex],
  ];
  for (const [key, expected] of pinned) {
    const actual = config.mint[key];
    if (actual === undefined || expected === null) continue;
    if (String(actual).toLowerCase() !== expected) {
      throw new RangeError(`mint.${key} does not match the ${network} protocol value`);
    }
  }
}
