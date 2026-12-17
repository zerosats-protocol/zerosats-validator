/** Returns the x-only public key for a 32-byte node signing secret encoded as hex. */
export function nodeSignPublicKey(secretHex: string): string;
/** Signs the canonical DIGEST fields with a 32-byte node signing secret encoded as hex. */
export function signNodeDigest(
  fields: {
    stakeTxid: string;
    height: number;
    running_version: number;
    signal: { V: number; H: number; rule_hash: string };
    stateRoot?: string;
    state_root?: string;
    blockHash: string;
    apiUrl?: string;
  },
  secretHex: string,
): string;
/** Signs a stake transaction id with a 32-byte node signing secret encoded as hex. */
export function signNodeUnstake(stakeTxid: string, secretHex: string): string;
export function buildPsbt(...args: any[]): any;
/** A CPFP child spending a stuck parent's P2A marker or the wallet's change; sign it and submitpackage [parent, child]. */
export function buildCpfpChild(args: {
  parent: { txid: string; vsize: number; feeSats: string };
  /** The parent's other unconfirmed ancestors (a reveal's commit); all count toward the package fee rate. */
  unconfirmedAncestors?: ReadonlyArray<{ txid: string; vsize: number; feeSats: string }>;
  anchor:
    | { kind: "p2a"; vout: number; amountSats: string; scriptHex: string }
    | { kind: "change"; vout: number; amountSats: string; scriptHex: string; [signerField: string]: unknown };
  fundingUtxos?: ReadonlyArray<{ txid: string; index: number; scriptHex: string; amountSats: string }>;
  changeScriptHex: string;
  targetFeeRateSatVb: number;
}): {
  psbt: string;
  feeSats: string;
  childVsize: number;
  packageVsize: number;
  packageFeeSats: string;
  changeSats: string;
  inputCount: number;
};
export function assessDeadlineFeeRisk(args: {
  operation: string;
  tipHeight: number;
  deadlineHeight: number;
  feeRateSatVb: number;
  feeEstimates: { targets: Record<number, { feeRateSatPerVb: number }> };
}): {
  blocksLeft: number;
  recommendedFeeRateSatVb: number | null;
  /** false when the node had no bitcoind estimate and used its relay minimum; null once the deadline has passed. */
  estimated: boolean | null;
  risk: "ok" | "tight" | "likely_late";
};
export { nextViewKeyIndex } from "./view-key-index.mjs";
/** Plan the SegWit commit before binding the reveal change output into a proof. */
export function planProofCarrierCommit(options: {
  carrierFundingUtxo: WalletFundingUtxo;
  feeRateSatVb: number;
  network: "mainnet" | "signet" | "regtest" | "rehearsal";
}): {
  commitChangeSats: string;
  commitChangeScriptHex: string;
  commitFeeSats: string;
  carrierSats: string;
};
/** The reveal fee the builder estimates for a revealFromCommitChange reveal, before the proof exists. */
export function estimateProofCarrierRevealFee(options: {
  operation: "STAKE" | "UNSTAKE" | "TRANSFER";
  outputs: ReadonlyArray<{ scriptHex: string; sats?: number | string; amountSats?: string }>;
  feeRateSatVb: number;
  fundingScriptHex: string;
  network: "mainnet" | "signet" | "regtest" | "rehearsal";
}): { estimatedVsize: number; feeSats: string };
export function finalize(signedPsbt: string | string[]): any;
export function scanEncryptedNoteFromSeed(options: {
  seedHex: string;
  firstViewKeyIndex?: number;
  lastViewKeyIndex: number;
  ciphertextHex: string;
  ownerPk: string;
  commitment: string;
  assetId?: string;
  /** For a VOUCHER_BUY note: its rho is derived from this purchase txid, not read from the ciphertext. */
  voucherBuyTxid?: string;
}): Promise<{
  ok: boolean;
  viewKeyIndex?: number;
  note?: {
    assetId: string;
    value: string;
    credits: string;
    rho: string;
    s: string;
    ownerPk: string;
    commitment: string;
  };
  reason?: string;
}>;
export function scanRefundNoteFromSeed(options: {
  seedHex: string;
  firstViewKeyIndex?: number;
  lastViewKeyIndex: number;
  listing: Record<string, any>;
  lotIndex: number;
  spendingTxid: string;
  commitment: string;
  config: Record<string, any>;
}): Promise<any>;
export { isOwnStake } from "../src/market-settlement-browser.mjs";
/**
 * The refund key gap window (20): isOwnStake tries indexes firstRefundKeyIndex .. firstRefundKeyIndex + 19 (further
 * only up to a higher lastRefundKeyIndex). A wallet that walks its refund key indexes in windows uses it as the gap limit.
 */
export const MAX_REFUND_KEY_SCAN_RANGE: number;
export type { WalletStakeKeys } from "../src/market-settlement-browser.mjs";
export interface DecryptedNote {
  readonly value: string;
  readonly credits: string;
  readonly rho: string;
  readonly s: string;
}
export interface PoseidonHasher {
  (inputs: readonly (string | bigint)[]): unknown;
  readonly F: { toObject(value: unknown): bigint };
}
export function tryDecryptCommittedNote(options: {
  poseidon: PoseidonHasher;
  viewSecret: Uint8Array;
  ciphertext: Uint8Array;
  ownerPk: string;
  commitment: string;
  assetId?: string;
  rho?: string;
}): Promise<
  (DecryptedNote & { readonly assetId: string; readonly ownerPk: string; readonly commitment: string }) | null
>;
export function tryDecryptRefundRecognition(options: {
  viewSecret: Uint8Array;
  ciphertext: Uint8Array;
  expectedViewPublicKeyHex: string;
}): DecryptedNote | null;
/** Whether and whom a "btc-10pct" MINT pays; the other buildMint options are not typed yet. */
export interface BuildMintReferralOptions {
  /** The referrer's referral code, or null. */
  referrerAddress?: string | null;
  /** readAgreedMintReferral's result; required under "btc-10pct" unless withoutReferral is true. */
  confirmedMintReferral?: { readonly facts: string; readonly tradeable: boolean } | null;
  /**
   * "btc-10pct" only: the treasury is paid in full and no referrer, also when the payer address is bound to one; the
   * binding stays. The status view's referrers and bindings are not read. Default false. Errors carry code
   * MINT_WITHOUT_REFERRAL_INVALID (not a boolean), MINT_WITHOUT_REFERRAL_CONFLICT (with a referrerAddress) or
   * MINT_WITHOUT_REFERRAL_UNSUPPORTED (under "zsat-note-v1").
   */
  withoutReferral?: boolean;
}
/** The draft's mintReferral under "btc-10pct" (null under "zsat-note-v1"). Amounts are sats as decimal text. */
export interface MintDraftReferral {
  readonly mode: string;
  readonly paymentSats: string;
  readonly referralSats: string;
  readonly referralPaidSats: string;
  /** "0" when nobody is paid. */
  readonly referrerPk: string;
  readonly referrerPayoutScriptHex: string | null;
  readonly requestedReferrerPk: string | null;
  /** Always null when withoutReferral is true: the binding was not read. */
  readonly boundReferrerPk: string | null;
  readonly ignoredReason: string | null;
  /** Present, and true, only when the caller passed withoutReferral: true. */
  readonly withoutReferral?: true;
}
export function buildMint(options: BuildMintReferralOptions & { readonly [option: string]: any }): any;
export function scanMintKeys(options: {
  walletSeedHex: string;
  isMintOwnerPk: (ownerPk: string) => boolean | Promise<boolean>;
  gapLimit?: number;
}): Promise<{
  keys: { mintKeyIndex: number; buyerSpendSecret: string; buyerPk: string; buyerViewSecretKeyHex: string }[];
  nextMintKeyIndex: number;
}>;
/**
 * A MINT draft holds its mintKeyIndex (with a one-time mintKeyToken) until it is released or handed to signing.
 * releaseUnsignedMintKeyIndex gives the index back after the user stopped before signing (referral notice, new terms,
 * cancel), so the rebuild can use it; markMintKeyIndexSigning, called right before the PSBTs go to the signer, makes
 * the index permanently used. Errors carry code MINT_KEY_INDEX_NOT_HELD or MINT_KEY_INDEX_ALREADY_SIGNING; a build on
 * a still-held index throws MINT_KEY_INDEX_DRAFTED, and on an index handed to signing or seen on chain
 * MINT_KEY_INDEX_USED (message "mintKeyIndex N was already used", unchanged).
 */
export function releaseUnsignedMintKeyIndex(draft: { mintKeyIndex: number; mintKeyToken: string }): void;
export function markMintKeyIndexSigning(draft: { mintKeyIndex: number; mintKeyToken: string }): void;
export const MAX_MINT_KEY_INDEX: number;
export const MINT_KEY_SCAN_GAP_LIMIT: number;
export function prepareClaim(...args: any[]): any;
export function buildClaim(...args: any[]): any;
/**
 * The error a wallet builder throws when the funding UTXOs cannot pay the outputs and network fee (planFunding, and the
 * MINT, VOUCHER_BUY, LIST, BUY, STAKE, UNSTAKE, TRANSFER and CLAIM builders that use it). shortfallSats is a
 * conservative estimate of how many more sats are needed: funding that much more is enough.
 */
export interface InsufficientFundsError extends RangeError {
  code: "INSUFFICIENT_FUNDS";
  shortfallSats: number;
}
export function buildReferrerRegistration(...args: any[]): any;
/** Most owners one buildReferrerRegistrations call registers (8). */
export const MAX_REFERRER_REGISTRATIONS_PER_BATCH: number;
/** Options shared by prepareReferrerRegistrations and buildReferrerRegistrations; the rest are buildReferrerRegistration's. */
export interface ReferrerRegistrationBatchOptions {
  registrationOwnerIds: readonly string[];
  referrerPayoutScriptHex: string;
  /** Each owner's confirmed payoutSeq as the status view reports it ("0" for a first registration). */
  confirmedPayoutSeqs: Readonly<Record<string, string>>;
  carrierFundingUtxo: WalletFundingUtxo;
  carrierSigningPubKeyHex: string;
  feeRateSatVb: number;
  statusView: any;
}
/** One prepared registration CLAIM per owner, with the claimPayloadHash its claim_owner proof must bind. */
export function prepareReferrerRegistrations(
  options: ReferrerRegistrationBatchOptions,
): Promise<Array<{ ownerId: string; claimPayloadHash: string } & Record<string, unknown>>>;
/** The registrations as one chain of commit/reveal PSBTs (in signing order) the wallet signs in one step. */
export function buildReferrerRegistrations(
  options: ReferrerRegistrationBatchOptions & { proofResults: ReadonlyArray<{ ownerId: string; proof: unknown }> },
): Promise<{ operation: "REFERRER_REGISTRATIONS"; drafts: any[]; psbts: string[]; signingPlan: unknown }>;
export function claimChunkCount(...args: any[]): any;
export interface PayoutScriptRoleCheck {
  ok: boolean | null;
  code:
    | "INVALID_PAYOUT_SCRIPT"
    | "PAYOUT_ROLES_UNAVAILABLE"
    | "PAYOUT_SCRIPT_IN_USE_BY_STAKE"
    | "REFERRER_PAYOUT_CHANGE_TOO_SOON"
    | "STAKE_PAYOUT_IS_REFERRER_SCRIPT"
    | null;
  checked: boolean;
}
export function checkPayoutScriptRole(
  params:
    | { statusView: Record<string, unknown>; scriptHex: string; role: "referrer"; ownerId: string; height?: number }
    | { statusView: Record<string, unknown>; scriptHex: string; role: "stake"; height?: number },
): PayoutScriptRoleCheck;
/** SHA-256 of the canonical payer script bytes, as lowercase hex. */
export function referralBindingKeyFromScriptHex(payerScriptHex: string): string;
/** Resolves the eligible bound or supplied referrer for a BUY. */
export function resolveReferral(options: {
  statusView: any;
  payerScriptHex: string;
  referralCode?: string;
  buyerPk?: string | number | bigint;
}): { ownerPk: string; scriptHex: string } | null;
export const MAX_CLAIM_OWNERS: number;
export const RELAY_QUOTE_TTL_MILLISECONDS: number;
/** Value of the P2A marker output every proof carrier reveal begins with (consensus constant, 240 sats). */
export const P2A_MARKER_SATS: bigint;
export function validNodePayoutScripts(
  statusView: {
    nodes: {
      stakes: Array<{
        stakeTxid: string;
        nodePayoutScriptHex: string;
        stakedAtHeight: number;
        unstakeCompleted: boolean;
        unstakeRequestedHeight: number | null;
        runningVersion?: number;
      }>;
      digests: Array<{ stakeTxid: string; height: number }>;
      deviantStakeTxids?: string[];
      upgradeRequired?: { V: number; H: number } | null;
    };
  },
  height: number,
): { payoutScripts: string[]; checkedDeviantAndOutdated: boolean };
export const TAPROOT_NUMS_KEY: string;
export function isCarrierLeafForPubkey(tapLeafScriptHex: string, xOnlyPubkeyHex: string): boolean;
export function isNumsCarrierSpend(controlBlockHex: string, tapLeafScriptHex: string, outputKeyHex: string): boolean;
export function prepareList(...args: any[]): any;
export function listRefHeight(statusView: any): number;
export function prepareListRelayQuoteRequest(...args: any[]): any;
export function buildList(...args: any[]): any;
export interface BuyBuildOptions {
  /**
   * The verifyNodeEndpointAgreement result the trade relies on (or statusView.agreement). When given, the build fails
   * with NODE_AGREEMENT_NOT_TRADEABLE unless it is tradeable. Callers must pass it: the builder cannot ask the nodes.
   */
  agreement?: { readonly tradeable: boolean; readonly askedNodes: number; readonly comparedNodes: number };
  selectedLots: ReadonlyArray<{ listingTxid: string; lotIndex: number }>;
  /** Empty (or omitted) when revealFromCommitChange is true. */
  buyerUtxos?: readonly unknown[];
  carrierFundingUtxo: unknown;
  carrierSigningPubKeyHex: string;
  walletSeedHex: string;
  buyerPk?: string | number | bigint;
  buyerKeyIndex: string | number | bigint;
  referralCode?: string | null;
  feeRateSatVb: number;
  statusView: any;
  /** Pay the reveal from the commit change (single-UTXO wallet); requires empty buyerUtxos. */
  revealFromCommitChange?: boolean;
  /**
   * Buy upgrade_expired lots too. Consensus settles them at the listed price, but the rules no longer offer them for
   * sale, so by default (false) such a lot throws BUY_LOT_UPGRADE_EXPIRED.
   */
  allowUpgradeExpired?: boolean;
}
export function buildBuy(options: BuyBuildOptions): Promise<any>;
export function createRandomBuyerKeyIndex(): string;
export function buildCancel(...args: any[]): any;
export function cancelAnchorInputs(
  statusView: any,
  listingTxid: string,
  anchorSigningPubKeyHex: string,
  lotIndexes: readonly number[],
): readonly {
  txid: string;
  index: number;
  witnessUtxo: { script: Uint8Array; amount: bigint };
  tapInternalKey: Uint8Array;
}[];
export { previewFees } from "../src/wallet-preview-browser.mjs";
export interface VoucherBuyBuildOptions {
  /**
   * The verifyNodeEndpointAgreement result the purchase relies on (or statusView.agreement). When given, the build fails
   * with NODE_AGREEMENT_NOT_TRADEABLE unless it is tradeable. Callers must pass it: the builder cannot ask the nodes.
   */
  agreement?: { readonly tradeable: boolean; readonly askedNodes: number; readonly comparedNodes: number };
  fundingUtxos: readonly unknown[];
  carrierFundingUtxo: unknown;
  carrierSigningPubKeyHex: string;
  feeRateSatVb: number;
  statusView: unknown;
  walletSeedHex: string;
  voucherKeyIndex?: number;
  usedVoucherKeyIndexes?: readonly number[];
  viewKeyIndex?: number;
  usedViewKeyIndexes?: readonly number[];
  count?: number;
  payout?: "cold" | "hot";
}
export function buildVoucherBuy(options: VoucherBuyBuildOptions): Promise<unknown>;
export interface VoucherBuyKey {
  readonly keyIndex: number;
  readonly buyerKeyIndex: string;
  readonly buyerSpendSecret: string;
  readonly buyerPk: string;
}
export function scanVoucherBuyKeys(options: {
  walletSeedHex: string;
  isVoucherOwnerPk: (ownerPk: string) => boolean | Promise<boolean>;
  gapLimit?: number;
}): Promise<{ keys: readonly VoucherBuyKey[]; nextVoucherKeyIndex: number }>;
export const VOUCHER_KEY_SCAN_GAP_LIMIT: number;
export function getStatusViewCoreAddresses(...args: any[]): any;
export function createStatusViewFromConsensusState(...args: any[]): any;
export function prepareStake(...args: any[]): any;
/** Set revealFromCommitChange only after binding commit change to the proof's reveal output. */
export interface ProofCarrierFundingMode {
  fundingUtxos: WalletFundingUtxo[];
  revealFromCommitChange?: boolean;
  carrierFundingUtxo: WalletFundingUtxo;
  carrierSigningPubKeyHex: string;
  feeRateSatVb: number;
  statusView: unknown;
  outputs: TransferOutput[];
}
export function buildStake(params: ProofCarrierFundingMode & { stake: unknown; stakeProof: unknown }): Promise<any>;
export function buildDigest(...args: any[]): any;
export function buildUnstake(params: ProofCarrierFundingMode & { stakeTxid: string; sig: string }): any;
/** Returns false for malformed txids, signatures, or public keys instead of throwing. */
export function verifyNodeUnstake(stakeTxid: string, sigHex: string, nodeSignPk: string): boolean;
/** Returns false for malformed or incomplete DIGEST fields, signatures, or public keys instead of throwing. */
export function verifyNodeDigest(
  fields: {
    stakeTxid: string;
    height: number;
    running_version: number;
    signal: { V: number; H: number; rule_hash: string };
    stateRoot?: string;
    state_root?: string;
    blockHash: string;
    apiUrl?: string;
  },
  sigHex: string,
  nodeSignPk: string,
): boolean;
export function prepareTransfer(...args: any[]): any;
/** Public relay quote fields computed from locally held notes, without a note tree or proof. */
export function prepareTransferQuoteRequest(params: {
  inputs: readonly {
    note: {
      ownerPk: string;
      valueAtomic?: string;
      value?: string;
      credits: string;
      rho: string;
      s?: string;
      commitment: string;
    };
    spendSecret: string;
  }[];
  extraOutputs?: readonly { sats: number | string; scriptHex: string }[];
}): Promise<{
  operation: "TRANSFER";
  nullifiers: string[];
  outputs: { sats: number | string; scriptHex: string }[];
}>;
export function buildTransfer(params: BuildTransferParams): Promise<TransferDraft>;
export function getConsensusParameters(network: "mainnet" | "signet" | "regtest" | "rehearsal"): Readonly<{
  ANCHOR_REFUND_SATS_PER_SHARE: bigint;
  ATOMIC_PER_SHARE: bigint;
  ATOMIC_PER_ZSAT: bigint;
  BUYER_FIXED_FEE_SATS: bigint;
  MAX_BUY_LOTS: number;
  MAX_LIST_LOTS: number;
  MAX_LISTING_BURN_BPS: number;
  MAX_PRICE_DOWN_TICKS_PER_WINDOW: number;
  PRICE_DOWN_WINDOW_BLOCKS: number;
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
  OPENING_PRICE_POLICY: string;
  MIN_STAKE_ATOMIC: bigint;
  MINT_DURATION_BLOCKS: number;
  MINT_STAGE_SHARES: number;
  MINT_TOTAL_SHARES: number;
  NETWORK_MARKET_PARAMETERS: Readonly<{
    regtest: Readonly<{
      noReferrerPayoutScriptHex: string;
      minimumStakeAtomic: bigint;
      minimumNodes: number;
      openFallbackDelayBlocks: number;
      fallbackMinimumNodes: number;
      marketWarmupBlocks: number;
    }>;
    signet: Readonly<{
      noReferrerPayoutScriptHex: string;
      minimumStakeAtomic: bigint;
      minimumNodes: number;
      openFallbackDelayBlocks: number;
      fallbackMinimumNodes: number;
      marketWarmupBlocks: number;
    }>;
    mainnet: Readonly<{
      noReferrerPayoutScriptHex: string;
      minimumStakeAtomic: bigint;
      minimumNodes: number;
      openFallbackDelayBlocks: number;
      fallbackMinimumNodes: number;
      marketWarmupBlocks: number;
    }>;
  }>;
  PRICE_EVAL_INTERVAL_BLOCKS: number;
  PRICE_NO_BUYER_TIMEOUT_BLOCKS: number;
  PRICE_TICK_FIXED_INTERVALS: readonly Readonly<{ start: number; end: number; step: number }>[];
  MIN_BUY_TOTAL_SATS: bigint;
  MIN_LOT_PRICE_SATS: bigint;
  REFERRAL_REWARD_ATOMIC_PER_SHARE: bigint;
  STATUS_DIGEST_INTERVAL_BLOCKS: number;
  VOUCHER_PRICE_SATS: bigint;
  VOUCHERS_PER_MINT: number;
  ZSAT_PER_SHARE: bigint;
}>;
export function createPrivateRelayQuoteRequest(options: {
  operation: "TRANSFER" | "LIST";
  outputs: readonly { scriptHex: string; sats?: bigint | number | string; amountSats?: bigint | number | string }[];
  estimatedCommitVsize?: number;
  estimatedRevealVsize?: number;
  lotCount?: number;
  nullifiers: readonly string[];
}): {
  operation: "TRANSFER" | "LIST";
  outputs: readonly { scriptHex: string; amountSats: string }[];
  nullifiers: readonly string[];
  lotCount?: number;
};
export function privateRelayOutputsForProof(options: {
  quote: any;
  baseOutputs: readonly { scriptHex: string; sats?: bigint | number | string; amountSats?: bigint | number | string }[];
  nowMs?: number;
}): readonly { scriptHex: string; sats: bigint; amountSats: string }[];
export function createPrivateRelaySubmitDraft(options: {
  quote: any;
  payload: any;
  payloadHex: string;
  outputs: readonly { scriptHex: string; sats?: bigint | number | string; amountSats?: bigint | number | string }[];
  creditsSpent: bigint | number | string;
  commitVsize: number;
  revealVsize: number;
  nowMs: number;
}): any;
export { estimateTxFeeSats, estimateTxVsize, type TxFeeEstimate, type TxVsizeEstimate } from "../src/consensus.mjs";

/** Amount in sats, as a decimal string, bigint or safe integer. */
export type SatsAmount = string | bigint | number;

/** A Bitcoin output: the script and its value (either field name is accepted). */
export type TransferOutput =
  | { scriptHex: string; sats: SatsAmount; amountSats?: SatsAmount }
  | { scriptHex: string; amountSats: SatsAmount; sats?: SatsAmount };

/** A UTXO that funds fees or the payload carrier. */
export interface WalletFundingUtxo {
  txid: string;
  index?: number;
  vout?: number;
  scriptHex?: string;
  amountSats?: SatsAmount;
  witnessUtxo?: { scriptHex: string; amountSats: string };
  estimatedWitnessBytes?: number;
  tapInternalKey?: Uint8Array;
  tapMerkleRoot?: Uint8Array;
  tapLeafScript?: unknown;
  sighashType?: number;
}

/** One output note of a locally generated TRANSFER proof. */
export interface TransferOutputNote {
  assetId: string;
  valueAtomic: string;
  credits: string;
  ownerPk: string;
  rho: string;
  s: string;
  commitment: string;
  viewSecretHex?: string;
}

/** The browser prover's TRANSFER result, passed unchanged to buildTransfer. */
export interface TransferProofResult {
  payloadHex: string;
  hbody: string;
  outputs: TransferOutput[];
  /** Required when recipientOutputIndex or recipientCredits is set: output 0 is checked against the proof. */
  outputNotes?: TransferOutputNote[];
  root?: string;
  outputCommitments?: string[];
  nullifiers?: string[];
  ciphertextsHex?: string[];
  publicSignals?: string[];
  valueIn?: (string | number | bigint)[];
  creditsIn?: (string | number | bigint)[];
  valueOut?: (string | number | bigint)[];
  creditsOut?: (string | number | bigint)[];
  creditsSpent?: string | number | bigint;
  /** RECIPIENT_OUTPUT_INDEX (0) when output 0 is sent to someone else; null for change or a self-merge (08b2). */
  recipientOutputIndex?: 0 | null;
}

/** The status-view fields buildTransfer reads. */
export interface TransferStatusView {
  config: {
    market: { p2a_marker_script?: string; p2a_marker_sats?: SatsAmount; [key: string]: unknown };
    mint?: { p2a_marker_script?: string; p2a_marker_sats?: SatsAmount; [key: string]: unknown };
    transfer?: { anchor_sats?: SatsAmount; [key: string]: unknown };
    proof_keys?: { transfer?: unknown };
    transfer_verification_key?: unknown;
    [key: string]: unknown;
  };
  proofKeys?: { transfer?: unknown };
  [key: string]: unknown;
}

export interface BuildTransferParams {
  /**
   * The verifyNodeEndpointAgreement result the trade relies on (or statusView.agreement). When given, the build fails
   * with NODE_AGREEMENT_NOT_TRADEABLE unless it is tradeable. Callers must pass it: the builder cannot ask the nodes.
   */
  agreement?: { readonly tradeable: boolean; readonly askedNodes: number; readonly comparedNodes: number };
  proofResult: TransferProofResult;
  /** Must equal proofResult.outputs exactly; the first output is the P2A marker. */
  outputs: TransferOutput[];
  /** Set true with fundingUtxos: [] to spend the SegWit commit's change output. Defaults to false. */
  revealFromCommitChange?: boolean;
  fundingUtxos: WalletFundingUtxo[];
  carrierFundingUtxo: WalletFundingUtxo;
  carrierSigningPubKeyHex: string;
  /** Positive whole sat/vB. */
  feeRateSatVb: number;
  statusView: TransferStatusView;
  /** Credits in the recipient note; checked against the proof's first output. */
  recipientCredits?: number | null;
  /**
   * Required as "self" when the wallet pays the fee itself (no relayQuote); the wallet never falls back to a
   * self-funded semi-private TRANSFER on its own. Omit it for a node-funded TRANSFER with a relayQuote.
   */
  feeMode?: "self";
}

/** One input the wallet must sign: carriers on the script path with the untweaked key (disableTweak), others by address. */
export interface SigningPlanEntry {
  psbtIndex: number;
  inputIndex: number;
  role: "funding" | "carrier" | "anchor-presig";
  address: string | null;
  scriptHex: string | null;
  sighashType: number;
  tapLeafHashHex?: string;
  tapInternalKeyHex?: string;
  tapLeafScriptHex?: string;
  controlBlockHex?: string;
  outputKeyHex?: string;
  disableTweak: boolean;
}

/** Unsigned commit and reveal PSBTs for a TRANSFER. */
export interface TransferDraft {
  operation: "TRANSFER";
  payloadHex: string;
  payload: null;
  outputs: { scriptHex: string; amountSats: string }[];
  /** Base64 PSBTs: [commit, reveal]. */
  psbts: [string, string];
  commitPsbt: string;
  revealPsbt: string;
  /** The reveal PSBT, its unsigned transaction and fee (same as revealPsbt). */
  psbt: string;
  unsignedTxHex: string;
  estimatedVsize: number;
  feeSats: string;
  commitFeeSats: string;
  networkFeeSats: string;
  /** Every input the wallet signs; psbtIndex points into signingBatch (psbts, then any LIST anchor presignatures). */
  signingPlan: SigningPlanEntry[];
}
export { setWalletNetwork } from "./wallet-network.mjs";
/** Sets the header rule version of payloads built from now on (use /status.ruleVersion); returns the previous one. */
export function setWalletPayloadRuleVersion(ruleVersion: number): number;
/** The header rule version payloads are built with now (the genesis version until set). */
export function walletPayloadRuleVersion(): number;

export interface FundingUtxo {
  txid: string;
  index: number;
  witnessUtxo: { scriptHex: string; amountSats: string };
  [key: string]: unknown;
}

export interface FundingPlan {
  psbt: string;
  unsignedTxHex: string;
  estimatedVsize: number;
  feeSats: string;
  changeSats: string;
  inputs: FundingUtxo[];
  outputs: { scriptHex: string; amountSats: string }[];
  summary: Array<{
    index: number;
    address: string | null;
    amountSats: string;
    scriptHex: string;
    role: string;
  }> & { readonly feeSats: string | null };
}

/** Build an unsigned PSBT from deterministic UTXO selection and exact vsize fee calculation. */
export function planFunding(args: {
  fundingUtxos: FundingUtxo[];
  outputs: { scriptHex: string; amountSats?: string; sats?: string | bigint }[];
  changeScriptHex: string;
  feeRateSatVb: number;
  network?: "mainnet" | "signet" | "regtest" | "rehearsal";
  ownScriptHexes?: string[];
}): FundingPlan;

export interface PrivateRelayQuote {
  quoteId: string;
  operation: "TRANSFER" | "LIST";
  expiresAt: number;
  totalVsize: number;
  feeRateSatPerVb: string;
  requiredVouchers: string;
  nodePayoutScriptHex: string;
  commit: { vsize: number; feeSats: string; inputs: FundingUtxo[] };
  reveal: { vsize: number; feeSats: string; inputs: FundingUtxo[]; outputs: FundingPlan["outputs"] };
}

export function requestRelayQuote(args: {
  nodeUrl: string;
  operation: "TRANSFER" | "LIST";
  outputs: FundingPlan["outputs"];
  nullifiers: string[];
  lotCount?: number;
  fetchImpl?: typeof fetch;
}): Promise<PrivateRelayQuote>;

export function cancelRelayQuote(args: {
  nodeUrl: string;
  quoteId: string;
  fetchImpl?: typeof fetch;
}): Promise<{ cancelled: true }>;

export function buildRelayedTransactionDraft(args: {
  quote: PrivateRelayQuote;
  payload: Record<string, unknown>;
  payloadHex: string;
  outputs: FundingPlan["outputs"];
  creditsSpent: string | number | bigint;
  commitVsize: number;
  revealVsize: number;
  nowMs: number;
}): Record<string, unknown>;

export function submitRelayedTransaction(args: {
  nodeUrl: string;
  draft: Record<string, unknown>;
  fetchImpl?: typeof fetch;
}): Promise<Record<string, unknown>>;

export function verifyNodeEndpointAgreement(options: {
  endpoints: ReadonlyArray<{ readonly stakeId: string; readonly apiUrl: string; readonly lastDigestHeight: number }>;
  fetchImpl?: typeof fetch;
  cryptoApi?: Pick<Crypto, "getRandomValues">;
}): Promise<{
  readonly height: number;
  readonly stateRoot: string;
  readonly agreedNodes: number;
  /** The header rule version for the next block, agreed by every asked node; builders take it from statusView. */
  readonly ruleVersion: number;
  /** True in the quiet period [H - 12, H): no LIST, BUY or TRANSFER may be built. */
  readonly quietPeriod: boolean;
  /** Every asked node reports upgrade status CURRENT; trade only when true. */
  readonly allCurrent: boolean;
  /** Every asked endpoint with its upgrade status; PRE_UPGRADE means a release without the upgrade view. */
  readonly endpoints: ReadonlyArray<{
    readonly stakeId: string;
    readonly apiUrl: string;
    readonly upgradeStatus: "CURRENT" | "UPGRADE_REQUIRED" | "OUTDATED" | "PRE_UPGRADE";
  }>;
  readonly askedNodes: number;
  /** Nodes whose roots were compared (CURRENT and UPGRADE_REQUIRED once one is CURRENT). */
  readonly comparedNodes: number;
  /** False when several nodes were asked but only one could be compared: build no trade on that. */
  readonly tradeable: boolean;
  /** The compared endpoints (annotated); pass them to the agreed /status-view and /notes/scan reads. */
  readonly comparedEndpoints: ReadonlyArray<{
    readonly stakeId: string;
    readonly apiUrl: string;
    readonly lastDigestHeight: number;
    readonly upgradeStatus: "CURRENT" | "UPGRADE_REQUIRED" | "OUTDATED" | "PRE_UPGRADE";
  }>;
}>;
/** Returns the async initial scan cursor immediately before the frozen MINT start height. */
export function initialScanStart(network: "mainnet" | "signet" | "regtest" | "rehearsal"): Promise<{
  readonly height: number;
  readonly leafCount: 0;
  readonly noteRoot: string;
}>;
/**
 * Fetches validated contiguous scan pages from DIGEST-registered endpoints only. The client includes a read-back
 * block, selects its rollback cursor, filters blocks and agreedNodeScans identically above that cursor, then passes
 * expectedStart { height, leafCount, noteRoot } to scanNotesForViewKeys. A reorg beyond recentBlocks, or a legacy
 * cursor without lastNoteRoot, requires a rescan from firstLeafIndex 0. Pages cap at 144 blocks and responses at
 * 64 MiB. A shorter honest node response limits the result to the common prefix.
 */
export function fetchAgreedNoteScans(options: {
  readonly endpoints: ReadonlyArray<{
    readonly stakeId: string;
    readonly apiUrl: string;
    readonly lastDigestHeight: number;
  }>;
  readonly fromHeight: number;
  readonly limit: number;
  readonly fetchImpl?: typeof fetch;
  readonly cryptoApi?: Pick<Crypto, "getRandomValues">;
}): Promise<{
  readonly blocks: readonly Record<string, unknown>[];
  readonly agreedNodeScans: readonly (readonly Record<string, unknown>[])[];
  readonly identificationSource: "single-node" | "multi-node";
  readonly rootSource: "single-node" | "agreed";
  readonly agreedNodes: number;
  /** How many nodes were asked and how many answered comparably; tradeable is false when one of several did. */
  readonly askedNodes: number;
  readonly comparedNodes: number;
  readonly tradeable: boolean;
}>;
/**
 * The facts a "btc-10pct" MINT pays its referrer from (the payer's binding and the referrer entries involved) as up to
 * three randomly chosen nodes report them from /status-view; throws when their snapshots or facts differ (code
 * MINT_REFERRAL_FACTS_MISMATCH). buildMint requires the result as confirmedMintReferral under "btc-10pct" and refuses
 * a status view whose facts differ (MINT_REFERRAL_MISMATCH): retry with a fresh status view.
 */
export function readAgreedMintReferral(options: {
  endpoints: ReadonlyArray<{ readonly stakeId: string; readonly apiUrl: string; readonly lastDigestHeight: number }>;
  /** The MINT's carrier funding script: the payer address the referral binding follows. */
  payerScriptHex: string;
  /** The ownerPk the referral code names, or null. */
  referrerPk?: string | null;
  fetchImpl?: typeof fetch;
  cryptoApi?: Pick<Crypto, "getRandomValues">;
}): Promise<{
  readonly facts: string;
  readonly height: number;
  readonly stateRoot: string;
  readonly agreedNodes: number;
  readonly askedNodes: number;
  readonly comparedNodes: number;
  readonly tradeable: boolean;
}>;
/**
 * A referrer's payoutSeq as up to three randomly chosen nodes report it from /status-view (all of them when fewer than
 * three exist, at least one); throws when their snapshots or values differ (code REFERRER_PAYOUT_SEQ_MISMATCH).
 * agreedNodes is how many nodes confirmed it (1 means a single-node check). Pass `payoutSeq` to prepareClaim/buildClaim as
 * `confirmedPayoutSeq` whenever the CLAIM sets referrerPayoutScriptHex.
 */
export function readAgreedReferrerPayoutSeq(options: {
  endpoints: ReadonlyArray<{ readonly stakeId: string; readonly apiUrl: string; readonly lastDigestHeight: number }>;
  ownerId: string;
  fetchImpl?: typeof fetch;
  cryptoApi?: Pick<Crypto, "getRandomValues">;
}): Promise<{
  readonly payoutSeq: string;
  readonly height: number;
  readonly stateRoot: string;
  readonly agreedNodes: number;
  /** How many nodes were asked and how many answered comparably; tradeable is false when one of several did. */
  readonly askedNodes: number;
  readonly comparedNodes: number;
  readonly tradeable: boolean;
}>;
/** Next step towards spending amountAtomic from notes with spent === false: SPEND with one or two notes, or MERGE two. */
export function selectNotes(params: { notes: readonly Record<string, unknown>[]; amountAtomic: string | bigint }): {
  step: "SPEND" | "MERGE";
  inputs: Record<string, unknown>[];
  /** Transactions still needed after this one (merges plus the final spend). */
  stepsAfterThis: number;
};

/**
 * Sends signed LIST anchor presignatures to every node; a node that has one answers duplicate. A node that has not
 * seen the LIST confirmed answers LISTING_NOT_YET_CONFIRMED (a busy node RATE_LIMITED); that submission is retried
 * every ten minutes, at most six times, so the promise can take up to an hour. `error` is the node's code (ANCHOR_PRESIGN_INVALID, LISTING_CLOSED,
 * LISTING_NOT_YET_CONFIRMED after the last retry, ...) or a network error message.
 */
/** Longest base64 presignature PSBT a node accepts on POST /listings/presigs (4000 characters). */
export const MAX_PRESIGN_PSBT_CHARS: number;
export function submitAnchorPresigns(params: {
  nodeUrls: readonly string[];
  revealTxid: string;
  presigns: readonly { lotIndex: number; psbt: string }[];
  fetchImpl?: typeof fetch;
  wait?: (milliseconds: number) => Promise<void>;
  maxRounds?: number;
}): Promise<{ nodeUrl: string; lotIndex: number; stored?: boolean; duplicate?: boolean; error?: string }[]>;
/** Fetches a listing's presignatures, re-verifies each against the status view's lot, sets lot.anchorInput. */
export function attachAnchorPresigs(params: {
  nodeUrl: string;
  statusView: Record<string, unknown>;
  listingTxid: string;
  fetchImpl?: typeof fetch;
}): Promise<number[]>;
/** The anchor input buildBuy spends, from a verified presignature PSBT. */
export function anchorInputFromPresign(psbtBase64: string): Record<string, unknown>;
