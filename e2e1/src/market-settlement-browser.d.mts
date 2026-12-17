// Browser key derivation that needs Poseidon: one-time BUY and MINT keys and the W8 identity.
type OneTimeKey = {
  readonly buyerKeyIndex: string;
  readonly buyerSpendSecret: string;
  readonly buyerPk: string;
};
/** Wallet key material shared with scanNotesForViewKeys for refund identity recovery. */
export type WalletStakeKeys = {
  readonly seedHex: string;
  readonly firstRefundKeyIndex?: number;
  /** Highest refund identity index already discovered by a prior scan. */
  readonly lastRefundKeyIndex?: number;
};
/** Returns true when the stake's public refund key derives from this wallet seed and scan range. */
export function isOwnStake(
  stakeEntry: { readonly unstakeRefundPk?: string | bigint },
  keys: WalletStakeKeys,
): Promise<boolean>;
export { seedHexFromSignature } from "./market-key-derivation-browser.mjs";
export function deriveBuyerOneTimeKeyFromSignature(params: {
  readonly signatureBase64: string;
  readonly keyIndex: number | bigint | string;
}): Promise<OneTimeKey>;
export function deriveBuyerOneTimeKeyFromSeed(params: {
  readonly seedHex: string;
  readonly keyIndex: number | bigint | string;
}): Promise<OneTimeKey>;
export function deriveMintOneTimeKeyFromSeed(params: {
  readonly seedHex: string;
  readonly keyIndex: number | bigint | string;
}): Promise<OneTimeKey & { readonly buyerViewSecretKeyHex: string }>;
export function deriveVoucherBuyOneTimeKeyFromSeed(params: {
  readonly seedHex: string;
  readonly keyIndex: number | bigint | string;
}): Promise<OneTimeKey>;
/** W8 second step: ownerPk = Poseidon(spendSecret) and the ZSAT address, after deriveSpendKeys. */
export function deriveSpendKeyIdentity(params: {
  readonly spendSecret: string | bigint;
  readonly viewPk: Uint8Array | string;
  readonly network: "mainnet" | "signet" | "regtest" | "rehearsal";
}): Promise<{ readonly ownerPk: string; readonly address: string }>;
export function computeNullifier(
  note: { readonly rho: string | bigint },
  spendSecret: string | bigint,
): Promise<string>;
export type CommitmentSourceDataByType = {
  readonly MINT: { readonly role: "buyer" | "referral" };
  readonly CLAIM: never;
  readonly BUY: {
    readonly listingTxid: string;
    readonly lotIndex: number;
    readonly buyerPk?: string;
    readonly buyerKeyIndex?: string;
    readonly valueAtomic?: string;
  };
  readonly UNSTAKE_RELEASE: { readonly unstakeRefundPk: string; readonly stakeAtomic: string };
  readonly REFUND: {
    readonly listingTxid: string;
    readonly lotIndex: number;
    readonly sellerRefundPk: string;
    readonly sellerRefundViewPkHex: string;
    readonly sellerRecognitionCiphertextHex: string;
    readonly shareTableAtomic: readonly string[];
  };
  readonly STAKE: never;
  readonly LIST: never;
  readonly TRANSFER: never;
  readonly VOUCHER_BUY: never;
  readonly UNKNOWN: never;
};
export type CommitmentSourceRecord = {
  readonly leafIndex: number;
  readonly commitment: string;
  readonly txid: string | null;
  readonly ciphertextHex?: string;
  readonly payloadDecodeFailure?: boolean;
  readonly txIndex?: number;
} & {
  [Type in keyof CommitmentSourceDataByType]: {
    readonly type: Type;
  } & ([CommitmentSourceDataByType[Type]] extends [never]
    ? { readonly sourceData?: never }
    : { readonly sourceData?: CommitmentSourceDataByType[Type] });
}[keyof CommitmentSourceDataByType];
export interface KnownListing {
  readonly listingTxid: string;
  readonly sellerRefundPk?: string;
  readonly sellerRefundViewPkHex?: string;
  readonly shareTableAtomic?: readonly string[];
  readonly sellerRecognitionCiphertextHex?: string;
  readonly [field: string]: unknown;
}
export interface ScannedNote {
  readonly ciphertextHex?: string;
  readonly commitment: string;
  readonly ownerPk?: string;
  readonly assetId?: string;
  readonly kind?: string;
  readonly txid?: string;
  readonly valueAtomic?: string;
  readonly credits?: string;
  readonly rho?: string;
  readonly nullifier?: string;
  readonly spent?: boolean | "unknown";
  /** BUY notes: the listing and lot bought; both are bound by the recomputed note commitment. */
  readonly listingTxid?: string;
  readonly lotIndex?: number;
  /**
   * BUY notes: the lot's unit price in sats as a decimal string. Untrusted display metadata from the node, kept only
   * when every scanned node reported the same value; absent from older nodes. Never used to recognize or spend a note.
   */
  readonly unitPriceSats?: string;
  readonly [field: string]: unknown;
}
export interface ScannedListing extends KnownListing {
  readonly viewKeyIndex?: number;
  readonly viewKeySource?: string;
}
export type PendingEntitlement = BuyerPendingEntitlement | RewardPendingEntitlement;
export interface BuyerPendingEntitlement {
  readonly txid: string;
  readonly buyerPk: string;
  readonly allocatedAtomic?: string;
  readonly shares: string;
  readonly stage?: number;
  readonly totalPriceSats?: string;
  readonly entitlementIds: readonly [string];
  readonly mintKeyIndex: number;
}
export interface RewardPendingEntitlement {
  readonly txid: string;
  readonly rewardRole?: string;
  readonly ownerPk: string;
  readonly valueAtomic: string;
  readonly credits: string;
  readonly entitlementIds: readonly [string];
}
export interface ScanWarning {
  readonly reason: string;
  readonly txid?: string;
  readonly commitment?: string;
  readonly listingTxid?: string;
  readonly lotIndex?: number;
}
export function applySpentNullifiers<T extends Record<string, unknown>>(
  notes: readonly T[],
  nullifiers: readonly (string | bigint)[],
): T[];
export function scanNotesForViewKeys(params: {
  /** Require committed block roots (default true); false is reserved for explicit test or legacy fixtures. */
  readonly requireCommittedRoots?: boolean;
  /** Persisted preceding note-tree cursor; required when scanning from a nonempty tree. */
  readonly expectedStart?: { readonly height: number; readonly leafCount: number; readonly noteRoot: string };
  readonly blocks: readonly {
    readonly height: number;
    readonly hash?: string;
    readonly txid?: string;
    readonly firstLeafIndex?: number;
    readonly frontier?: readonly (string | null)[];
    readonly previousNoteRoot?: string;
    readonly leafCount?: number;
    readonly leaves?: readonly string[];
    readonly newCommitments?: readonly CommitmentSourceRecord[];
    readonly noteRoot?: string;
    readonly stateRoot?: string;
    readonly stateRootGroupRoots?: Readonly<Record<string, string>>;
    readonly notes?: readonly {
      readonly ciphertextHex: string;
      readonly commitment: string;
      readonly ownerPk?: string;
      readonly assetId?: string;
      readonly kind?: string;
      readonly txid?: string;
    }[];
    readonly payloads?: readonly {
      readonly txid: string;
      readonly payloadHex: string;
    }[];
    readonly refunds?: readonly {
      readonly listingTxid: string;
      readonly lotIndex: number;
      readonly spendingTxid: string;
      readonly commitment: string;
    }[];
    readonly nullifiers?: readonly string[];
    readonly mints?: readonly {
      readonly txid: string;
      readonly buyerPk: string;
      readonly rewardOwnerPk?: string | null;
      readonly rewardRole?: string | null;
      readonly rewardValueAtomic?: string | null;
      readonly rewardCredits?: string | null;
      readonly shares: string;
      readonly stage: number;
      readonly totalPriceSats: string;
      readonly allocatedAtomic: string;
      readonly entitlementIds: readonly string[];
    }[];
    readonly claims?: readonly {
      readonly txid: string;
      readonly entitlementIds: readonly string[];
      readonly note?: {
        readonly assetId: string | number;
        readonly ownerPk: string;
        readonly buyerKeyIndex: string;
        readonly commitment: string;
        readonly rho: string;
        readonly valueAtomic: string;
        readonly credits: number | string;
      };
    }[];
  }[];
  readonly viewKeys: readonly {
    readonly index: number;
    readonly secretHex: string;
    readonly ownerPk?: string;
    readonly spendSecret?: string;
  }[];
  readonly ownerPk: string;
  readonly refundPublicKeys?: readonly string[];
  /** Optional; defaults to REFUND_RHO_DOMAIN from ./consensus/params, and must equal it when given. */
  readonly refundRhoDomain?: string;
  readonly knownListings?: readonly KnownListing[];
  /** Seed used to derive change viewing secrets for `changeViewKeyIndexes`. */
  readonly seedHex?: string;
  readonly firstRefundKeyIndex?: number;
  readonly lastRefundKeyIndex?: number;
  readonly changeOwnerPk?: string;
  /** Change view key indexes to derive and try locally when `seedHex` is available. */
  readonly changeViewKeyIndexes?: readonly number[];
  readonly spendKeys?: readonly {
    readonly ownerPk: string;
    readonly spendSecret: string;
  }[];
  /** Resume from the prior result; the output is highest newly matched index + 1, or this input if unmatched. */
  readonly nextMintKeyIndex?: number;
  /** Entitlements claimed in earlier scan windows. */
  readonly claimedEntitlementIds?: readonly string[];
  /** Other node scans for the same height range; their roots and identification data must agree. */
  readonly agreedNodeScans?: readonly (
    | readonly Record<string, unknown>[]
    | { readonly blocks: readonly Record<string, unknown>[] }
  )[];
}): Promise<{
  readonly notes: readonly ScannedNote[];
  readonly listings: readonly ScannedListing[];
  readonly pendingEntitlements: readonly PendingEntitlement[];
  readonly warnings: readonly ScanWarning[];
  readonly nextMintKeyIndex?: number;
  readonly claimedEntitlementIds?: readonly string[];
  readonly spentNullifiers: readonly string[];
  readonly scanEnd?: { readonly height: number; readonly leafCount: number; readonly noteRoot: string };
  /** Present when blocks include newCommitments; counts records this wallet could not identify. */
  readonly unrecognizedCommitmentCount?: number;
  readonly unrecognizedCommitmentLeafIndexes?: readonly number[];
  readonly identificationSource?: "single-node" | "multi-node";
  readonly rootSource?: "single-node" | "agreed";
  readonly lastRefundKeyIndex?: number;
}>;

/** Returns the async initial scan cursor immediately before the frozen MINT start height. */
export function initialScanStart(network: "mainnet" | "signet" | "regtest" | "rehearsal"): Promise<{
  readonly height: number;
  readonly leafCount: 0;
  readonly noteRoot: string;
}>;

/** Drops pending entitlements an earlier window returned once a later window shows them claimed. */
export function applyClaimedEntitlements(
  pendingEntitlements: readonly PendingEntitlement[],
  claimedEntitlementIds: readonly string[],
): PendingEntitlement[];
