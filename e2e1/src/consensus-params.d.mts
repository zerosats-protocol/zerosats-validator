// Lightweight entry: constants only (see consensus-params.mjs).
export type ZsatNetwork = "mainnet" | "signet" | "regtest" | "rehearsal";
export const VOUCHER_FEE_COVER_SATS: bigint;
/** Refund note rho domain (same on every network); scanNotesForViewKeys uses it by default. */
export const REFUND_RHO_DOMAIN: bigint;
/** Vouchers a single VOUCHER_BUY may buy (1 to this). */
export const MAX_VOUCHERS_PER_BUY: number;
/** Voucher settlement period k closes at height k x this. */
export const VOUCHER_SETTLEMENT_PERIOD_BLOCKS: number;
/** Sats deducted from each node's settlement payout per period. */
export const VOUCHER_SETTLEMENT_NODE_FEE_SATS: bigint;
export function requiredVouchers(vsize: number | bigint, feeRateSatPerVb: number | bigint): bigint;
export const ANCHOR_REFUND_SATS_PER_SHARE: bigint;
export const ATOMIC_PER_SHARE: bigint;
export const ATOMIC_PER_ZSAT: bigint;
export const BN254_BASE_MODULUS: bigint;
export const BN254_SCALAR_MODULUS: bigint;
export const TAPROOT_NUMS_KEY: string;
export const BUYER_FIXED_FEE_SATS: bigint;
export const MAX_BUY_LOTS: number;
export const MAX_LIST_LOTS: number;
export const MAX_LISTING_BURN_BPS: number;
export const MAX_PRICE_DOWN_TICKS_PER_WINDOW: number;
export const PRICE_DOWN_WINDOW_BLOCKS: number;
export const MAX_MINT_SHARES_PER_TX: number;
export const MIN_VALID_NODES_TO_OPEN: number;
export const MARKET_OPEN_FALLBACK_DELAY_BLOCKS: number;
export const MIN_VALID_NODES_TO_OPEN_AFTER_FALLBACK: number;
export const MIN_ACTIVE_STAKES_FOR_DIVERGENCE_PAUSE: number;
export const NORMAL_SIGNAL_BLOCKS: number;
export const NORMAL_ACTIVATION_DELAY: number;
export const NORMAL_THRESHOLD_BPS: number;
export const EMERGENCY_SIGNAL_BLOCKS: number;
export const EMERGENCY_ACTIVATION_DELAY: number;
export const EMERGENCY_THRESHOLD_BPS: number;
export const QUIET_PERIOD_BLOCKS: number;
export const OPEN_WARMUP_BLOCKS: number;
export const OPENING_PRICE_FALLBACK_SATS_PER_ZSAT: number;
export const OPENING_PRICE_POLICY: string;
export const MIN_STAKE_ATOMIC: bigint;
/** Minimum STAKE of `network` under `ruleVersion` (atomic units); RangeError for an unknown network or version. */
export function minimumStakeAtomicForRuleVersion(network: ZsatNetwork, ruleVersion: number): bigint;
export interface NetworkMarketParameters {
  readonly noReferrerPayoutScriptHex: string;
  /** The same script as a Bitcoin segwit address for the network ("" when unset). */
  readonly noReferrerPayoutAddress: string;
  /** The smallest STAKE, in atomic units (signet: 1,000 ZSAT). */
  readonly minimumStakeAtomic: bigint;
  /** Valid nodes needed to open the market before the fallback. */
  readonly minimumNodes: number;
  /** Blocks after MINT close until the market may open with the fallback minimum. */
  readonly openFallbackDelayBlocks: number;
  /** Valid nodes needed to open the market after the fallback delay. */
  readonly fallbackMinimumNodes: number;
  /** Blocks the opening condition must hold before the market opens. */
  readonly marketWarmupBlocks: number;
}
export const NETWORK_MARKET_PARAMETERS: Readonly<Record<ZsatNetwork, NetworkMarketParameters>>;
/** B1 upgrade rule v3: anchor-only guardian period, then a minimum valid-node count plus the lane threshold. */
export const UPGRADE_GUARDIAN_BLOCKS_AFTER_SOLD_OUT: number;
export const UPGRADE_GUARDIAN_MAX_BLOCKS_FROM_START: number;
export const MIN_VALID_NODES_TO_LOCK_IN: number;
export interface NetworkUpgradeParameters {
  /** False on regtest, which keeps the pure stake vote so the frozen fixture chains stay reproducible. */
  readonly guardianEnabled: boolean;
  /** x-only DIGEST signing key of the genesis anchor (official) node; null or "" when none is pinned. */
  readonly anchorNodeSignPkHex: string | null;
  readonly guardianBlocksAfterSoldOut: number;
  readonly guardianMaxBlocksFromStart: number;
  readonly minValidNodesToLockIn: number;
}
export const NETWORK_UPGRADE_PARAMETERS: Readonly<Record<ZsatNetwork, NetworkUpgradeParameters>>;
/** Last guardian height (inclusive), or null when the network has no guardian period. */
export function upgradeGuardianEndHeight(
  network: ZsatNetwork,
  mintContext: { mintStartHeight: number; mintSoldOutHeight?: number | null },
): number | null;
export function isInUpgradeGuardianPeriod(
  network: ZsatNetwork,
  height: number,
  mintContext: { mintStartHeight: number; mintSoldOutHeight?: number | null },
): boolean;
export const PRICE_EVAL_INTERVAL_BLOCKS: number;
export const PRICE_MIN_SALES_FOR_ADJUSTMENT: number;
export const PRICE_NO_BUYER_TIMEOUT_BLOCKS: number;
export const PRICE_TICK_FIXED_INTERVALS: readonly Readonly<{
  start: number;
  end: number;
  step: number;
}>[];
export const MIN_BUY_TOTAL_SATS: bigint;
export const MIN_LOT_PRICE_SATS: bigint;
/** Minimum lot price of `ruleVersion` (also the referral qualifying BUY minimum); throws RangeError if unknown. */
export function minLotPriceSatsForRuleVersion(ruleVersion: number): bigint;
export const REFERRAL_REWARD_ATOMIC_PER_SHARE: bigint;
export const STATUS_DIGEST_INTERVAL_BLOCKS: number;
export const VOUCHER_PRICE_SATS: bigint;
export const VOUCHERS_PER_MINT: number;
export const ZSAT_PER_SHARE: bigint;
/** MINT referral modes: "zsat-note-v1" (original rule) and "btc-10pct" (mainnet genesis rule). */
export const MINT_REFERRAL_MODES: Readonly<{ ZSAT_NOTE_V1: "zsat-note-v1"; BTC_10PCT: "btc-10pct" }>;
export type MintReferralMode = "zsat-note-v1" | "btc-10pct";
/** ZSAT per share under "btc-10pct" (all to the buyer). */
export const BTC_REFERRAL_ZSAT_PER_SHARE: bigint;
export const MINT_ECONOMICS_BY_REFERRAL_MODE: Readonly<
  Record<
    MintReferralMode,
    Readonly<{
      mode: MintReferralMode;
      zsatPerShare: bigint;
      atomicPerShare: bigint;
      baseSatsPerShare: bigint;
      referralRewardAtomicPerShare: bigint;
    }>
  >
>;
/** The referrer's share of a "btc-10pct" MINT payment, in basis points. */
export const MINT_REFERRAL_BPS: bigint;
/** Smallest referrer payment; below it the whole MINT payment goes to the treasury. */
export const MINT_REFERRAL_MIN_SATS: bigint;
/** r = floor(P x 10%), and rEff = r when r reaches MINT_REFERRAL_MIN_SATS, else 0. */
export function mintReferralSats(paymentSats: bigint | number | string): {
  referralSats: bigint;
  effectiveReferralSats: bigint;
};
export interface ConsensusMintEconomics {
  readonly stageShares: number;
  readonly stageUnitPricesSatsPerZsat: readonly number[];
  /** Deprecated compatibility property; the values are sats/ZSAT. */
  readonly stageUnitPricesSatsPerShare: readonly number[];
}
export interface NetworkMintParameters extends ConsensusMintEconomics {
  /** MINT window length in blocks (signet: 144). */
  readonly durationBlocks: number;
  /** Shares across all stages (signet: 189). */
  readonly totalShares: number;
  readonly treasuryAddress: string;
  readonly voucherPoolAddress: string;
  readonly voucherHotPayoutAddress: string;
  /** Owner of MINT referral rewards when the buyer has no referrer ("" when the network has none yet). */
  readonly noReferrerRewardOwnerId: string;
  /** Public view key of that owner, for display and income checks only ("" when unset). */
  readonly noReferrerRewardViewPkHex: string;
  /** ZSAT address derived from the owner id and view key; null until both are configured (mainnet: M12). */
  readonly noReferrerRewardAddress: string | null;
}
export const CONSENSUS_MINT_ECONOMICS: Readonly<ConsensusMintEconomics>;
export const NETWORK_MINT_PARAMETERS: Readonly<{
  regtest: Readonly<NetworkMintParameters>;
  signet: Readonly<NetworkMintParameters>;
  mainnet: Readonly<NetworkMintParameters>;
}>;
export const MIN_MINT_SHARES_PER_TX: number;
export const MAX_CLAIM_RECORDS: number;
export const MAX_CLAIM_OWNERS: number;
export function getNoReferrerPayoutAddress(network: "regtest" | "signet" | "rehearsal" | "mainnet"): string;
export const MINT_DURATION_BLOCKS: number;
export const MINT_BASE_SATS_PER_SHARE: bigint;
export const MINT_STAGE_SHARES: number;
export const MINT_TOTAL_SHARES: number;
export const MINT_TOTAL_SUPPLY_ATOMIC: bigint;
export const SIGNET_MINT_STAGE_SHARES: number;
export const SELLER_PAYOUT_BPS: number;
export const REFERRER_FEE_BPS: number;
export const REFERRER_REGISTRATION_GRACE_BLOCKS: number;
export const NODE_FEE_BPS: number;
export const MARKET_BPS_DENOMINATOR: bigint;
export const MARKET_DUST_THRESHOLD_SATS: bigint;
export declare const ADDRESS_HRP: Readonly<Record<ZsatNetwork, string>>;
export declare const REFERRAL_CODE_HRP: Readonly<Record<ZsatNetwork, string>>;
export declare const ADDRESS_VERSION_V1: number;
export declare const BITCOIN_ADDRESS_HRP: Readonly<Record<ZsatNetwork, string>>;
export declare const SIGNING_DOMAIN: Readonly<Record<ZsatNetwork, string>>;
export declare const OFFICIAL_ORIGINS: Readonly<Record<ZsatNetwork, readonly string[]>>;
export declare const PASSPHRASE_KDF_PARAMS: Readonly<{
  N: number;
  r: number;
  p: number;
  dkLen: number;
  name: "scrypt-v1";
}>;
/** Output index of the recipient note in a TRANSFER proof (08b2); change and self-merges carry no mark. */
export declare const RECIPIENT_OUTPUT_INDEX: 0;
/** Rule version active from genesis. */
export declare const GENESIS_RULE_VERSION: number;

export interface ProofArtifactPin {
  readonly file: string;
  readonly bytes: number;
  readonly sha256: string;
}
export type ProofArtifactTable = Readonly<{
  transfer2x2Referral: Readonly<{ wasm: ProofArtifactPin; zkey: ProofArtifactPin }>;
  claimOwner: Readonly<{ wasm: ProofArtifactPin; zkey: ProofArtifactPin }>;
  hold: Readonly<{ wasm: ProofArtifactPin; zkey: ProofArtifactPin; verificationKeyCanonicalSha256: string }>;
}>;
/** Development proving files, used on regtest and signet; browser provers refuse other bytes. */
export const PROOF_ARTIFACTS: ProofArtifactTable;
/** Proving files of one network. Mainnet's entries are empty until the launch ceremony. */
export function proofArtifactsFor(network: ZsatNetwork): ProofArtifactTable;
