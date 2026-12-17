// Types for ./consensus/browser: the same declarations as ./consensus for the functions it re-exports.
export * from "./consensus-params.mjs";
export { isCarrierLeafForPubkey, isNumsCarrierSpend } from "./taproot-carrier.mjs";
export { previewFees } from "./wallet-preview-browser.mjs";
export { createStatusViewFromConsensusState } from "../wallet-api/status-view.mjs";
export declare const ALLOWED_PAYOUT_SCRIPT_TYPES: Readonly<{
  P2WPKH: RegExp;
  P2WSH: RegExp;
  P2TR: RegExp;
}>;
export declare function bitcoinAddressToScriptHex(address: string, network: ZsatNetwork): string;
export declare function scriptHexToBitcoinAddress(scriptHex: string, network: ZsatNetwork): string;
export function validateNodeApiUrl(
  apiUrl: string | undefined | null,
  network: "mainnet" | "signet" | "regtest" | "rehearsal",
): string;
/** Root of the note tree over `leaves` (commitments as decimal field strings, in tree order); depth defaults to
 * NOTE_TREE_DEPTH. It is the function the node's replay uses for the note tree. */
export function computeNoteTreeRoot(leaves: readonly (string | bigint)[], depth?: number): Promise<string>;
export function listNodeEndpoints(statusOrState: unknown): ReadonlyArray<{
  readonly stakeId: string;
  readonly apiUrl: string;
  readonly lastDigestHeight: number;
}>;
export { setWalletNetwork, walletNetworkSetting } from "../wallet-api/wallet-network.mjs";
export { nextViewKeyIndex } from "../wallet-api/view-key-index.mjs";
export {
  ADDRESS_ERROR_CODES,
  ZsatAddressError,
  decodeZsatAddress,
  decodeReferralCode,
  encodeZsatAddress,
  encodeReferralCode,
  estimateTxFeeSats,
  estimateTxVsize,
  getDigestWarnings,
  getMarketOpenStatus,
  getMarketPriceView,
  allowedListRefHeights,
  quoteCurrentPriceListingBurn,
  quoteMarketBuy,
  PROTOCOL_VALUE_UNSET,
  ProtocolValueError,
  STATUS_VIEW_MISMATCH,
  assertNodeStatusMatchesProtocol,
  assertStatusViewMatchesProtocol,
  canonicalVerificationKeySha256,
  protocolDestinations,
} from "./consensus.mjs";
export {
  buildDerivationMessage,
  isOfficialOrigin,
  deriveSpendKeys,
  deriveReferralViewPk,
  estimatePassphraseKdfMs,
  verifyDeterministicSignatures,
  signDerivationMessageTwice,
  compareMintBuyerPk,
  planKeyMigration,
} from "./wallet-derivation-browser.mjs";
export {
  deriveViewSecretFromSeed,
  validateOperationalViewKeyIndex,
} from "./market-key-derivation-primitives-browser.mjs";
export declare function describePsbt(
  psbtBase64: string,
  options: { network: "mainnet" | "signet" | "regtest" | "rehearsal"; ownScriptHexes?: string[] },
): Array<{
  index: number;
  address: string | null;
  amountSats: string;
  scriptHex: string;
  role: "P2A" | "TREASURY" | "VOUCHER_POOL" | "PRIVACY_PAYOUT" | "NO_REFERRER_PAYOUT" | "CHANGE" | "PAYMENT";
}> & {
  readonly feeSats: string | null;
  /** The inputs to sign in this PSBT, from the same function as the builders' signingPlan (psbtIndex 0). */
  readonly signingPlan: ReadonlyArray<{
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
  }>;
};

export {
  buildStatusView,
  createStatusViewRaw,
  verifyStatusViewAgainstParams,
  STATUS_VIEW_RAW_VERSION,
  type StatusViewRaw,
} from "./consensus.mjs";

/** A node's GET /state-proof or /buy-proof answer (ENCODING.md "State proofs"). */
export interface StateProofResponse {
  version: 1;
  height: number;
  blockHash: string;
  stateRoot: string;
  groupRoots: Record<string, string>;
  items: ReadonlyArray<
    | {
        group: string;
        keyHex: string;
        present: boolean;
        valueHex: string | null;
        siblingBitmap: string;
        siblings: readonly string[];
      }
    | { group: "upgrade" | "scalars"; contentHex: string }
  >;
}
export type VerifiedStateProofItem =
  | { group: string; key: unknown; present: boolean; value: unknown }
  | { group: "upgrade" | "scalars"; content: unknown };
export type VerifiedStateProof =
  | { ok: true; height: number; blockHash: string; stateRoot: string; items: readonly VerifiedStateProofItem[] }
  | {
      ok: false;
      code: "STATE_PROOF_MALFORMED" | "STATE_PROOF_GROUP_ROOT_MISMATCH" | "STATE_PROOF_ROOT_MISMATCH";
    };
export declare const STATE_PROOF_MAX_ITEMS: 32;
export declare const STATE_PROOF_VERSION: 1;
/** The request item text "<group>:<canonical JSON key>", or "<group>:*" for the upgrade and scalars groups. */
export declare function stateProofItemText(group: string, key?: unknown): string;
export declare function verifyStateProof(response: unknown): VerifiedStateProof;
export declare function buyProofItemTexts(options: {
  lots: ReadonlyArray<{ listingTxid: string; lotIndex: number }>;
  payerScriptHex: string;
  referrerPks?: readonly string[];
  assignedStakeTxids?: readonly string[];
}): string[];
/** statusView rows built only from proven leaves; merge over the wallet's statusView before buildBuy. */
/** The lots a BUY takes, the payer script that funds its carrier commit, and the referrer the user names ("0": none). */
export interface BuyProofCoverage {
  lots: ReadonlyArray<{ listingTxid: string; lotIndex: number }>;
  payerScriptHex: string;
  referrerPk?: string;
  /**
   * Accept a proven upgrade_expired lot. Consensus still settles a BUY of one at its listed price, but the rules no
   * longer offer it for sale, so the default (false) throws BUY_LOT_UPGRADE_EXPIRED.
   */
  allowUpgradeExpired?: boolean;
}
/**
 * Throws BUY_PROOF_INCOMPLETE unless the proof covers every lot, listing, binding and referrer in `coverage`, and
 * BUY_LOT_UPGRADE_EXPIRED for an upgrade_expired lot unless `allowUpgradeExpired` is true.
 */
export declare function provenLeavesToBuyView(
  verifiedProof: VerifiedStateProof,
  coverage: BuyProofCoverage,
): {
  height: number;
  blockHash: string;
  stateRoot: string;
  market: { listings: Array<Record<string, unknown>> };
  referrers: Map<string, Record<string, unknown>>;
  referralBindings: Map<string, unknown>;
};
export declare function buyValidationContextFromProof(
  verifiedProof: VerifiedStateProof,
  options: BuyProofCoverage & { inclusionHeight: number },
): {
  listings: Map<string, Record<string, unknown>>;
  referralContext: Record<string, unknown>;
};
export declare function validateMarketBuyPayment(options: {
  payload: unknown;
  tx: unknown;
  listing: unknown;
  config: unknown;
  referralContext?: unknown;
  grossSats?: bigint | string | number | null;
}): { valid: boolean; reason?: string; [key: string]: unknown };
export declare function validateMultiListingBuyPayment(options: {
  payload: unknown;
  tx: unknown;
  listings: Map<string, unknown> | Record<string, unknown>;
  config: unknown;
  referralContext?: unknown;
  grossSats?: bigint | string | number | null;
}): { valid: boolean; reason?: string; [key: string]: unknown };
