export * from "./consensus-params.mjs";
export * from "./mint-pricing.mjs";
import type { ZsatNetwork } from "./consensus-params.mjs";
export declare const ALLOWED_PAYOUT_SCRIPT_TYPES: Readonly<{
  P2WPKH: RegExp;
  P2WSH: RegExp;
  P2TR: RegExp;
}>;
export declare function bitcoinAddressToScriptHex(address: string, network: ZsatNetwork): string;
export declare function scriptHexToBitcoinAddress(scriptHex: string, network: ZsatNetwork): string;
export function getConsensusParameters(network: ZsatNetwork): Readonly<{
  ANCHOR_REFUND_SATS_PER_SHARE: bigint;
  ATOMIC_PER_SHARE: bigint;
  ATOMIC_PER_ZSAT: bigint;
  BUYER_FIXED_FEE_SATS: bigint;
  MAX_BUY_LOTS: number;
  MAX_LIST_LOTS: number;
  MAX_MINT_SHARES_PER_TX: number;
  MIN_VALID_NODES_TO_OPEN: number;
  MARKET_OPEN_FALLBACK_DELAY_BLOCKS: number;
  MIN_VALID_NODES_TO_OPEN_AFTER_FALLBACK: number;
  MIN_ACTIVE_STAKES_FOR_DIVERGENCE_PAUSE: number;
  NORMAL_SIGNAL_BLOCKS: number;
  NORMAL_ACTIVATION_DELAY: number;
  NORMAL_THRESHOLD_BPS: number;
  EMERGENCY_SIGNAL_BLOCKS: number;
  EMERGENCY_ACTIVATION_DELAY: number;
  EMERGENCY_THRESHOLD_BPS: number;
  QUIET_PERIOD_BLOCKS: number;
  OPEN_WARMUP_BLOCKS: number;
  OPENING_PRICE_FALLBACK_SATS_PER_ZSAT: number;
  MAX_LISTING_BURN_BPS: number;
  MAX_PRICE_DOWN_TICKS_PER_WINDOW: number;
  PRICE_DOWN_WINDOW_BLOCKS: number;
  PRICE_EVAL_INTERVAL_BLOCKS: number;
  PRICE_MIN_SALES_FOR_ADJUSTMENT: number;
  PRICE_NO_BUYER_TIMEOUT_BLOCKS: number;
  PRICE_TICK_FIXED_INTERVALS: readonly Readonly<{
    start: number;
    end: number;
    step: number;
  }>[];
  MIN_BUY_TOTAL_SATS: bigint;
  MIN_LOT_PRICE_SATS: bigint;
  REFERRAL_REWARD_ATOMIC_PER_SHARE: bigint;
  STATUS_DIGEST_INTERVAL_BLOCKS: number;
  VOUCHER_PRICE_SATS: bigint;
  VOUCHERS_PER_MINT: number;
  ZSAT_PER_SHARE: bigint;
}>;
export function isInWalletQuietPeriod(
  height: number,
  upgradeRequired: { readonly H?: number; readonly activationHeight?: number } | null | undefined,
): boolean;
export interface TxVsizeEstimate {
  readonly commitVsize: number;
  readonly revealVsize: number;
  readonly totalVsize: number;
}
export interface TxFeeEstimate {
  readonly commitFeeSats: bigint;
  readonly revealFeeSats: bigint;
  readonly totalFeeSats: bigint;
}
export function estimateTxVsize(
  type: "MINT" | "CLAIM" | "LIST" | "BUY" | "CANCEL" | "TRANSFER",
  params?: {
    readonly recordCount?: number;
    readonly lotCount?: number;
    readonly sellerCount?: number;
    /** TRANSFER only: reveal inputs (carrier output plus funding inputs, default 2) and outputs (default 1). */
    readonly inputCount?: number;
    readonly outputCount?: number;
  },
): TxVsizeEstimate;
export function estimateTxFeeSats(
  type: "MINT" | "CLAIM" | "LIST" | "BUY" | "CANCEL" | "TRANSFER",
  params: Parameters<typeof estimateTxVsize>[1],
  feeRateSatPerVb: number | string | bigint,
): TxFeeEstimate;
// Values are defined once in packages/zsat-core/src/params/address.mjs and encoding/address.mjs.
export declare const ADDRESS_ERROR_CODES: Readonly<
  Record<
    | "NOT_A_STRING"
    | "BITCOIN_ADDRESS"
    | "MIXED_CASE"
    | "MALFORMED"
    | "BAD_CHECKSUM"
    | "UNKNOWN_HRP"
    | "WRONG_NETWORK"
    | "INVALID_PADDING"
    | "UNKNOWN_VERSION"
    | "WRONG_LENGTH"
    | "INVALID_OWNER_PK"
    | "INVALID_VIEW_PK"
    | "UNKNOWN_NETWORK"
    | "IS_PAYMENT_ADDRESS"
    | "IS_REFERRAL_CODE",
    string
  >
>;
export type ZsatAddressErrorCode = string;
export declare class ZsatAddressError extends Error {
  readonly code: ZsatAddressErrorCode;
  constructor(code: ZsatAddressErrorCode, message: string);
}
export interface DecodedZsatAddress {
  readonly network: ZsatNetwork;
  readonly version: number;
  /** Owner key Poseidon(spendSecret) as a decimal BN254 field element. */
  readonly ownerPk: string;
  /** X25519 view public key, 64 lowercase hex characters. */
  readonly viewPkHex: string;
}
export function encodeZsatAddress(params: {
  readonly network: ZsatNetwork;
  readonly ownerPk: string | bigint;
  readonly viewPk: Uint8Array | string;
}): string;
export function decodeZsatAddress(address: string, network: ZsatNetwork): DecodedZsatAddress;
export function encodeReferralCode(params: Parameters<typeof encodeZsatAddress>[0]): string;
export function decodeReferralCode(code: string, network: ZsatNetwork): DecodedZsatAddress;
/** @deprecated Always returns false; digest disagreement is advisory. */
export function divergencePausesTrading(
  digestConsensusRecord: { readonly status: string; readonly activeStakeCount: number } | null | undefined,
): boolean;
export function getDigestWarnings(record: unknown, height: number): string[];
/** Keeps one note per (ownerPk, rho): the larger value, ties broken by the smaller commitment. */
export function selectSpendableNotesByRho<
  T extends {
    ownerPk: string | bigint;
    rho: string | bigint;
    valueAtomic?: string | bigint;
    value?: string | bigint;
    commitment: string | bigint;
  },
>(notes: readonly T[]): T[];
export interface MarketOpenRecord {
  readonly marketOpenedAtHeight?: number | null;
  readonly marketCandidateSinceHeight?: number | null;
  readonly validNodeCount?: number;
  readonly mintCloseHeight?: number | null;
}
export interface MarketOpenStatus {
  readonly open: boolean;
  readonly openedAtHeight: number | null;
  readonly validNodeCount: number;
  readonly requiredNodes: number;
  readonly fallbackActive: boolean;
  readonly fallbackHeight: number | null;
  readonly candidateSinceHeight: number | null;
  /** Height at which the market opened, or will open if the node count holds; null when not yet a candidate. */
  readonly opensAtHeight: number | null;
}
/** Read-only market-open gate under the formal parameters (10 nodes; 1 node from mint close + 1,008 blocks). */
/** Market-open gate parameters; defaults to the formal values. A test chain passes its replayed nodeLedger.params. */
export interface MarketOpenParams {
  readonly minimumNodes: number;
  readonly fallbackMinimumNodes: number;
  readonly openFallbackDelayBlocks: number;
  readonly marketWarmupBlocks: number;
}
export function getMarketOpenStatus(
  record: MarketOpenRecord | null | undefined,
  height: number,
  params: MarketOpenParams,
): MarketOpenStatus;
export interface CurrentPriceListingBurnQuote {
  readonly currentPrice: number;
  readonly burnsAtomic: readonly string[];
  readonly sellerBurnAtomic: string;
  readonly totalBurnAtomic: string;
  readonly buyerLotValuesAtomic: readonly string[];
  readonly vPubOutAtomic: string;
  readonly circulatingValueAtomic: string;
}
/** Burn owed by a LIST priced below the current price (capped tick distance), per lot and in total. */
export function quoteCurrentPriceListingBurn(params: {
  readonly currentPrice: number;
  readonly lots: readonly {
    readonly valueAtomic: bigint | string;
    readonly unitPriceSats: number | string;
    readonly priceSats?: bigint | string | number;
  }[];
  /** Rule version whose minimum lot price applies; defaults to the genesis version. */
  readonly ruleVersion?: number;
}): CurrentPriceListingBurnQuote;
/** Rule snapshot carried by each listing (listing.ruleSnapshot). */
export interface MarketRuleSnapshot {
  readonly version: number;
  /** Not read by the quote: each lot's seller payout is its gross minus the referrer and node shares. */
  readonly sellerPayoutBps?: number;
  readonly referrerFeeBps: number;
  readonly nodeFeeBps: number;
  readonly anchorRefundSats: number | bigint;
  /** BUYER_FIXED_FEE_SATS (bigint) or a config number; the quote reports it as a number like its other sats. */
  readonly fixedNodeFeeSats: number | bigint;
  readonly dustThresholdSats: number | bigint;
}
export interface MarketBuyQuote {
  readonly sellerSats: number;
  readonly referrerSats: number;
  readonly noReferrerSats: number;
  readonly nodeSats: number;
  readonly fixedNodeFeeSats: number;
  readonly anchorRefunds: readonly number[];
  readonly mergedReferralDustSats: number;
  readonly rulesVersion: number;
  readonly outputs: readonly {
    readonly role: string;
    readonly index?: number;
    readonly sats: number;
  }[];
}
/**
 * Output split for a BUY of `k` lots with gross price `grossSats` under a listing's rule snapshot. The node and
 * referrer shares round down per lot, so a BUY of more than one lot needs `lotGrossSats` (each lot's gross price,
 * summing to `grossSats`).
 */
export function quoteMarketBuy(params: {
  readonly grossSats?: bigint | number | string;
  readonly k: number;
  readonly lotGrossSats?: readonly (bigint | number | string)[];
  readonly hasReferrer: boolean;
  readonly rules: MarketRuleSnapshot;
}): MarketBuyQuote;
export interface MarketPriceView {
  readonly height: number;
  readonly currentPrice: number | null;
  readonly resetHeight: number | null;
  readonly nextEvaluationHeight: number;
  /** Later of the timeout evaluation height and the first evaluation after downshift quota returns. */
  readonly timeoutPriceDropHeight: number | null;
  /** Remaining downward ticks in the inclusive 144-block window at `height`. */
  readonly priceDownTicksRemaining: number;
  /** Current height when a tick is available; otherwise the earliest record expiry height. */
  readonly nextPriceDownAllowedHeight: number;
  readonly openLotAtomicByPrice: unknown;
  readonly burnBpsAtPrice: unknown;
  readonly priceHistory: readonly { readonly height: number; readonly price: number }[];
  readonly priceEvents: readonly {
    readonly height: number;
    readonly from: number | null;
    readonly to: number;
    readonly trigger: string;
  }[];
}
/** Current price, next evaluation height and price history from a replayed market ledger. */
export function getMarketPriceView(params: {
  readonly ledger: unknown;
  readonly height: number;
  readonly prices?: readonly number[];
}): MarketPriceView;
/** LIST checkpoint heights strictly before the proposed inclusion height, retaining replay order. */
export function allowedListRefHeights(
  priceHistory: readonly { readonly height: number }[],
  listingHeight: number,
): number[];

/** W4: protocol payment destinations for a network; null where the network has not fixed a value yet. */
export interface ProtocolDestinations {
  readonly treasuryScriptHex: string | null;
  readonly voucherPayoutScriptHex: string | null;
  readonly privacyPayoutScriptHex: string | null;
  readonly noReferrerPayoutScriptHex: string | null;
  readonly p2aScriptHex: string;
}
export const STATUS_VIEW_MISMATCH: "STATUS_VIEW_MISMATCH";
export const PROTOCOL_VALUE_UNSET: "PROTOCOL_VALUE_UNSET";
export class ProtocolValueError extends Error {
  readonly code: "STATUS_VIEW_MISMATCH" | "STATUS_PROTOCOL_MISSING" | "PROTOCOL_VALUE_UNSET";
  readonly field: string;
}
export function protocolDestinations(network: "mainnet" | "signet" | "regtest" | "rehearsal"): ProtocolDestinations;
/** Throws ProtocolValueError (code STATUS_VIEW_MISMATCH, field) when a status view field differs from the protocol. */
/** Checks a node's /status response: it must name the network and carry protocol values equal to the built-in ones. */
export function assertNodeStatusMatchesProtocol(nodeStatus: unknown, network: "mainnet" | "signet" | "regtest" | "rehearsal"): void;
export function assertStatusViewMatchesProtocol(statusView: unknown, network: "mainnet" | "signet" | "regtest" | "rehearsal"): void;
export function canonicalVerificationKeySha256(key: unknown): string;

/** Public chain state a node publishes at GET /status-view; JSON-safe, no config and no keys. */
export interface StatusViewRaw {
  readonly version: 1;
  readonly network: "mainnet" | "signet" | "regtest" | "rehearsal";
  readonly height: number;
  readonly stateRoot: string;
  readonly mint: {
    readonly height: number;
    readonly mintStartHeight: number;
    readonly mintedShares: number;
    readonly mintSoldAtomic: string;
    readonly closeHeight: number | null;
    readonly stages: readonly {
      readonly stage: number;
      readonly priceSatsPerZsat: number;
      readonly priceSatsPerShare: number;
    }[];
    readonly currentStage: number;
    readonly soldInCurrentStage: number;
    readonly totalSold: number;
    readonly entitlements: readonly { readonly id: string; readonly [field: string]: unknown }[];
    readonly [field: string]: unknown;
  };
  readonly market: {
    readonly open?: boolean;
    readonly currentPrice: number | null;
    readonly priceHistory: readonly { readonly height: number; readonly price: number }[];
    readonly predictedListingHeight: number;
    readonly currentRefHeight: number | null;
    readonly previousRefHeight: number | null;
    readonly allowedRefHeights: readonly number[];
    readonly listings: readonly {
      readonly id: string;
      /** Stake assigned when the LIST confirmed; null when no node was valid (nodePayoutScriptHex is then the no-referrer script). */
      readonly assignedStakeTxid: string | null;
      readonly nodePayoutScriptHex: string;
      readonly sellerRefundPk: string;
      readonly sellerRefundViewPkHex: string;
      readonly rulesVersion: number;
      readonly lots: readonly {
        readonly lotIndex: number;
        readonly valueAtomic: string;
        readonly unitPriceSats: string;
        /** upgrade_expired: listed before an upgrade activated; the seller can CANCEL it for a full refund. */
        readonly status: "open" | "upgrade_expired";
        readonly anchorOutpoint: string | null;
        readonly anchorScriptHex: string | null;
        /** Height of the block that confirmed the LIST; null only for lots not created by LIST replay. */
        readonly listedHeight: number | null;
        /** Added by the node's /status-view: whether this node holds a verified presignature for the lot. */
        readonly presigned?: boolean;
        /**
         * Non-consensus, from this node's own mempool: whether the anchor is already spent by an unconfirmed
         * transaction. Omitted when the node's mempool status is stale or unavailable (never treat absence as false).
         */
        readonly anchorSpentInMempool?: boolean;
        readonly anchorSpendingTxid?: string;
      }[];
    }[];
    readonly [field: string]: unknown;
  };
  readonly nodes: {
    readonly marketOpenedAtHeight: number | null;
    readonly stakes: readonly {
      readonly txid?: string;
      readonly stakeTxid?: string;
      readonly amountAtomic?: string;
      readonly unstakeRefundPk?: string;
      readonly [field: string]: unknown;
    }[];
    readonly digests: readonly {
      readonly stakeTxid?: string;
      readonly height?: number;
      readonly running_version?: number;
      readonly stateRoot?: string;
      readonly state_root?: string;
      readonly [field: string]: unknown;
    }[];
  };
  readonly referrers: readonly [string, unknown][];
  readonly referralBindings: readonly [string, unknown][];
}
export const STATUS_VIEW_RAW_VERSION: 1;
export function createStatusViewRaw(params: {
  ledger: unknown;
  nodeLedger: unknown;
  height: number;
  stateRoot: string;
  network: "mainnet" | "signet" | "regtest" | "rehearsal";
  /** A regtest node's selected MINT referral mode (mint.referral_mode); other networks use their own. */
  referralMode?: "zsat-note-v1" | "btc-10pct";
}): StatusViewRaw;
/** The builders' statusView: chain state from the node, config and proof keys from the wallet's own parameters. */
export function buildStatusView(
  statusRaw: StatusViewRaw,
  params: {
    network: "mainnet" | "signet" | "regtest" | "rehearsal";
    config: Record<string, unknown>;
    proofKeys?: Record<string, unknown>;
  },
): Record<string, unknown>;
/** Throws when a status view does not match the wallet's network protocol and consensus market parameters. */
export function verifyStatusViewAgainstParams(statusView: unknown, network: "mainnet" | "signet" | "regtest" | "rehearsal"): true;
/** v2 state root group names in commitment order (Node only). */
export function getStateRootV2GroupNames(): string[];
/** The "notes" group root a v2 state root commits for a note tree root (decimal string), as 64 lowercase hex. */
export function notesGroupRootV2(noteRoot: string): string;
/** The v2 state root (64 lowercase hex) over every group root, each 64 lowercase hex, keyed by group name. */
export function stateRootV2FromGroupRoots(groupRoots: Readonly<Record<string, string>>): string;
/** True when `noteRoot` is the notes group of `stateRoot` given the other group roots. */
export function verifyStateRootV2NoteRoot(
  stateRoot: string,
  noteRoot: string,
  groupRoots: Readonly<Record<string, string>>,
): boolean;
