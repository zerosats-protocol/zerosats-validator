// Lightweight consensus parameters for the frontend: constants only, plus the no-referrer payout address derived
// from its script. Imports nothing but parameter modules and the dependency-free bech32 encoder.
import * as coreConsensusParameters from "../../packages/zsat-core/src/params/consensus.mjs";
import { encodeZsatAddress } from "../../packages/zsat-core/src/encoding/address.mjs";
import { getNoReferrerPayoutAddress } from "../../packages/zsat-core/src/params/network-address.mjs";
export { PROOF_ARTIFACTS, proofArtifactsFor } from "../../packages/zsat-core/src/params/proof-artifacts.mjs";
export { getNoReferrerPayoutAddress };

export {
  ANCHOR_REFUND_SATS_PER_SHARE,
  ATOMIC_PER_SHARE,
  ATOMIC_PER_ZSAT,
  BN254_BASE_MODULUS,
  BN254_SCALAR_MODULUS,
  TAPROOT_NUMS_KEY,
  BUYER_FIXED_FEE_SATS,
  CONSENSUS_MINT_ECONOMICS,
  EMERGENCY_ACTIVATION_DELAY,
  EMERGENCY_SIGNAL_BLOCKS,
  EMERGENCY_THRESHOLD_BPS,
  VOUCHER_FEE_COVER_SATS,
  REFUND_RHO_DOMAIN,
  MAX_VOUCHERS_PER_BUY,
  VOUCHER_SETTLEMENT_PERIOD_BLOCKS,
  VOUCHER_SETTLEMENT_NODE_FEE_SATS,
  requiredVouchers,
  MARKET_BPS_DENOMINATOR,
  MAX_LISTING_BURN_BPS,
  MAX_PRICE_DOWN_TICKS_PER_WINDOW,
  MARKET_DUST_THRESHOLD_SATS,
  MARKET_OPEN_FALLBACK_DELAY_BLOCKS,
  MAX_BUY_LOTS,
  GENESIS_RULE_VERSION,
  MAX_CLAIM_RECORDS,
  MAX_CLAIM_OWNERS,
  MAX_LIST_LOTS,
  MAX_MINT_SHARES_PER_TX,
  MIN_MINT_SHARES_PER_TX,
  MIN_ACTIVE_STAKES_FOR_DIVERGENCE_PAUSE,
  MIN_BUY_TOTAL_SATS,
  MIN_LOT_PRICE_SATS,
  minLotPriceSatsForRuleVersion,
  MIN_STAKE_ATOMIC,
  minimumStakeAtomicForRuleVersion,
  MINT_BASE_SATS_PER_SHARE,
  MINT_STAGE_SHARES,
  MINT_TOTAL_SHARES,
  MINT_TOTAL_SUPPLY_ATOMIC,
  SIGNET_MINT_STAGE_SHARES,
  MIN_VALID_NODES_TO_OPEN,
  MIN_VALID_NODES_TO_OPEN_AFTER_FALLBACK,
  MIN_VALID_NODES_TO_LOCK_IN,
  NETWORK_UPGRADE_PARAMETERS,
  UPGRADE_GUARDIAN_BLOCKS_AFTER_SOLD_OUT,
  UPGRADE_GUARDIAN_MAX_BLOCKS_FROM_START,
  upgradeGuardianEndHeight,
  isInUpgradeGuardianPeriod,
  MINT_DURATION_BLOCKS,
  NODE_FEE_BPS,
  NORMAL_ACTIVATION_DELAY,
  NORMAL_SIGNAL_BLOCKS,
  NORMAL_THRESHOLD_BPS,
  OPEN_WARMUP_BLOCKS,
  OPENING_PRICE_FALLBACK_SATS_PER_ZSAT,
  OPENING_PRICE_POLICY,
  PRICE_EVAL_INTERVAL_BLOCKS,
  PRICE_MIN_SALES_FOR_ADJUSTMENT,
  PRICE_NO_BUYER_TIMEOUT_BLOCKS,
  PRICE_DOWN_WINDOW_BLOCKS,
  PRICE_TICK_FIXED_INTERVALS,
  QUIET_PERIOD_BLOCKS,
  REFERRAL_REWARD_ATOMIC_PER_SHARE,
  REFERRER_FEE_BPS,
  REFERRER_REGISTRATION_GRACE_BLOCKS,
  SELLER_PAYOUT_BPS,
  STATUS_DIGEST_INTERVAL_BLOCKS,
  VOUCHER_PRICE_SATS,
  VOUCHERS_PER_MINT,
  ZSAT_PER_SHARE,
  BTC_REFERRAL_ZSAT_PER_SHARE,
  MINT_ECONOMICS_BY_REFERRAL_MODE,
  MINT_REFERRAL_BPS,
  MINT_REFERRAL_MIN_SATS,
  MINT_REFERRAL_MODES,
  mintReferralSats,
} from "../../packages/zsat-core/src/params/consensus.mjs";
export {
  ADDRESS_HRP,
  ADDRESS_VERSION_V1,
  BITCOIN_ADDRESS_HRP,
  REFERRAL_CODE_HRP,
} from "../../packages/zsat-core/src/params/address.mjs";
export {
  SIGNING_DOMAIN,
  OFFICIAL_ORIGINS,
  PASSPHRASE_KDF_PARAMS,
} from "../../packages/zsat-core/src/params/address.mjs";
export { RECIPIENT_OUTPUT_INDEX } from "./transfer-recipient-policy.mjs";

// Per-network mint parameters with the no-referrer reward owner also shown as a ZSAT address (null when the network
// has no view key yet; mainnet's is generated offline at M12). Derived here so the address is never stored twice.
export const NETWORK_MINT_PARAMETERS = Object.freeze(
  Object.fromEntries(
    Object.entries(coreConsensusParameters.NETWORK_MINT_PARAMETERS).map(([network, parameters]) => [
      network,
      Object.freeze({
        ...parameters,
        noReferrerRewardAddress:
          parameters.noReferrerRewardOwnerId && parameters.noReferrerRewardViewPkHex
            ? encodeZsatAddress({
                network,
                ownerPk: parameters.noReferrerRewardOwnerId,
                viewPk: parameters.noReferrerRewardViewPkHex,
              })
            : null,
      }),
    ]),
  ),
);

// Per-network market parameters with the no-referrer payout script also shown as a Bitcoin address ("" when unset).
export const NETWORK_MARKET_PARAMETERS = Object.freeze(
  Object.fromEntries(
    Object.entries(coreConsensusParameters.NETWORK_MARKET_PARAMETERS).map(([network, parameters]) => [
      network,
      Object.freeze({
        ...parameters,
        noReferrerPayoutAddress: getNoReferrerPayoutAddress(network),
      }),
    ]),
  ),
);
