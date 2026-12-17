export {
  buildPsbt,
  planFunding,
  requestRelayQuote,
  cancelRelayQuote,
  buildRelayedTransactionDraft,
  submitRelayedTransaction,
  finalize,
  buildMint,
  scanMintKeys,
  releaseUnsignedMintKeyIndex,
  markMintKeyIndexSigning,
  prepareClaim,
  buildClaim,
  buildReferrerRegistration,
  prepareReferrerRegistrations,
  buildReferrerRegistrations,
  MAX_REFERRER_REGISTRATIONS_PER_BATCH,
  claimChunkCount,
  referralBindingKeyFromScriptHex,
  resolveReferral,
  MINT_KEY_SCAN_GAP_LIMIT,
  VOUCHER_KEY_SCAN_GAP_LIMIT,
  MAX_CLAIM_OWNERS,
  MAX_REFUND_KEY_SCAN_RANGE,
  TAPROOT_NUMS_KEY,
  isCarrierLeafForPubkey,
  isNumsCarrierSpend,
  prepareList,
  listRefHeight,
  buildList,
  buildBuy,
  buildCancel,
  cancelAnchorInputs,
  createRandomBuyerKeyIndex,
  prepareStake,
  buildStake,
  buildDigest,
  buildUnstake,
  prepareTransfer,
  prepareTransferQuoteRequest,
  buildTransfer,
  planProofCarrierCommit,
  estimateProofCarrierRevealFee,
  scanEncryptedNoteFromSeed,
  scanRefundNoteFromSeed,
  tryDecryptCommittedNote,
  tryDecryptRefundRecognition,
  buildVoucherBuy,
} from "../wallet-api/index.mjs";
export { initialScanStart, isOwnStake } from "./market-settlement-browser.mjs";
export {
  SCAN_ACC_VERSION,
  scanAccSeed,
  scanAccBlockText,
  nextScanAcc,
  scanAccOverBlocks,
} from "./scan-accumulator.mjs";
export type { ScanAccWireBlock } from "./scan-accumulator.mjs";
export { LOTS_DIGEST_VERSION, lotsDigest } from "./lots-digest.mjs";
export type { LotsDigestLot } from "./lots-digest.mjs";
export type { WalletStakeKeys } from "./market-settlement-browser.mjs";
export { setWalletNetwork, setWalletPayloadRuleVersion, walletPayloadRuleVersion } from "../wallet-api/index.mjs";
export {
  fetchAgreedNoteScans,
  readAgreedMintReferral,
  readAgreedReferrerPayoutSeq,
  verifyNodeEndpointAgreement,
} from "../wallet-api/node-discovery.mjs";

/** A proving file: a URL to fetch, or its bytes. It must match the SHA-256 pinned in ./consensus/params. */
export type ProofArtifactSource = string | URL | Uint8Array | ArrayBuffer;
export {
  MAX_NODE_SIGN_KEY_INDEX,
  NODE_SIGN_KEY_DOMAIN,
  deriveNodeSigningSecretFromSeed,
} from "./market-key-derivation-browser.mjs";
/** M6 activation code HRP per network (bech32m; the code is about 80 characters). */
export const NODE_ACTIVATION_CODE_HRP: Readonly<{
  mainnet: "zsnodesecret";
  signet: "tzsnodesecret";
  regtest: "rzsnodesecret";
  rehearsal: "pzsnodesecret";
}>;
/** M6: the activation code (lowercase bech32m, version 0x01) that carries a derived node signing key to install.sh. */
export function encodeNodeActivationCode(params: {
  network: "mainnet" | "signet" | "regtest" | "rehearsal";
  nodeIndex: number;
  secretHex: string;
}): string;
/** Parses activation code text (one code line; # comments, blank lines, BOM and CRLF allowed). Errors carry a code. */
export function parseNodeActivationCode(
  text: string,
  network: "mainnet" | "signet" | "regtest" | "rehearsal",
): { network: "mainnet" | "signet" | "regtest" | "rehearsal"; nodeIndex: number; secretHex: string };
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
/** Error code of a wasm or zkey whose bytes differ from the pinned file; the error names `circuit`, `kind`, `file`. */
/** Blocks between an accepted UNSTAKE and the release of its stake (consensus constant, 2016). */
export const UNSTAKE_DELAY_BLOCKS: number;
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
export const PROOF_ARTIFACT_MISMATCH: "PROOF_ARTIFACT_MISMATCH";
export function createTransferProofInBrowser(params: {
  /** One or two of the wallet's notes, each with the spend secret that owns it. */
  inputs: readonly { note: Record<string, unknown>; spendSecret: string }[];
  /** Fixtures only: every leaf of the note tree. A wallet passes noteTree instead. */
  leafCommitments?: readonly string[];
  /** The wallet's local note tree (createWalletNoteTree); paths come from it, never from a node. */
  noteTree?: unknown;
  /** `{ ownerPk, viewPkHex }` from decodeZsatAddress, or null to merge into one note of the wallet's own. */
  recipient?: { ownerPk: string; viewPkHex: string } | null;
  transferValueAtomic?: string | bigint | null;
  recipientCredits?: number;
  creditsSpent?: number;
  seedHex: string;
  changeViewKeyIndex?: number;
  usedViewKeyIndexes?: readonly number[];
  extraOutputs?: readonly { scriptHex: string; sats: number | string }[];
  relayNodePayoutScriptHex?: string;
  wasm: ProofArtifactSource;
  zkey: ProofArtifactSource;
  verificationKey: unknown;
}): Promise<Record<string, unknown>>;
export function createStakeProofInBrowser(params: {
  /** One or two of the wallet's notes; together they must hold at least stakeAtomic (MIN_STAKE by default). */
  inputs: readonly { note: Record<string, unknown>; spendSecret: string }[];
  /** Fixtures only: every leaf of the note tree. A wallet passes noteTree instead. */
  leafCommitments?: readonly string[];
  /** The wallet's local note tree (createWalletNoteTree); paths come from it, never from a node. */
  noteTree?: unknown;
  seedHex: string;
  stakeAtomic?: string | bigint;
  nodePayoutScriptHex: string;
  nodeSignPk: string;
  outputs: readonly { scriptHex: string; sats: number | string }[];
  changeViewKeyIndex?: number;
  refundViewKeyIndex?: number;
  usedViewKeyIndexes?: readonly number[];
  wasm: ProofArtifactSource;
  zkey: ProofArtifactSource;
  verificationKey: unknown;
}): Promise<Record<string, unknown>>;
/** LIST step 1 (before prepareList): seed-derived change note and seller refund identity for the payload. */
export function createListingChangeInBrowser(params: {
  inputs: readonly { note: Record<string, unknown>; spendSecret: string }[];
  /** Fixtures only: every leaf of the note tree. A wallet passes noteTree instead. */
  leafCommitments?: readonly string[];
  /** The wallet's local note tree (createWalletNoteTree); paths come from it, never from a node. */
  noteTree?: unknown;
  seedHex: string;
  /** Lot principal plus seller burn, as prepareList quotes it. */
  vPubOutAtomic: string | bigint;
  creditsSpent?: number;
  changeViewKeyIndex?: number;
  refundViewKeyIndex?: number;
  usedViewKeyIndexes?: readonly number[];
}): Promise<{
  noteRoot: string;
  changeCiphertextHex: string;
  sellerRefundPk: string;
  sellerRefundViewPkHex: string;
  sellerRecognitionCiphertextHex: string;
  changeNote: Record<string, unknown>;
  changeViewKeyIndex: number;
  refundViewKeyIndex: number;
  /** Opaque spend witness for createListingProofInBrowser; holds spend secrets, never send it anywhere. */
  witness: unknown;
}>;
/** LIST step 2 (after prepareList fixed hbody): the `listingProof` buildList takes. */
export function createListingProofInBrowser(params: {
  listingChange: Awaited<ReturnType<typeof createListingChangeInBrowser>>;
  hbody: string;
  wasm: ProofArtifactSource;
  zkey: ProofArtifactSource;
  verificationKey: unknown;
}): Promise<{ proof: Uint8Array; publicSignals: string[]; nullifiers: string[]; outputCommitments: string[] }>;
export function createHoldProofInBrowser(params: {
  circuitInput: Record<string, unknown>;
  wasm: ProofArtifactSource;
  zkey: ProofArtifactSource;
  verificationKey: unknown;
}): Promise<{ proof: Uint8Array; publicSignals: string[] }>;

/** Next step towards spending amountAtomic from notes with spent === false: SPEND with one or two notes, or MERGE two. */
export function selectNotes(params: { notes: readonly Record<string, unknown>[]; amountAtomic: string | bigint }): {
  step: "SPEND" | "MERGE";
  inputs: Record<string, unknown>[];
  /** Transactions still needed after this one (merges plus the final spend). */
  stepsAfterThis: number;
};

export { createClaimOwnerProofInBrowser } from "./claim-owner-browser.mjs";

/** The wallet's local note tree: a frontier plus incremental witnesses for the wallet's own notes. */
export interface WalletNoteTree {
  leafCount: number;
  frontier: (string | null)[];
  witnesses: Map<string, unknown>;
  /** Block boundaries kept for rollback (the market undo window). */
  history: { height: number; before: unknown }[];
  /** The last block appended; null for a restored state that did not record it. */
  lastHeight: number | null;
  /** The lowest height the tree can roll back to. */
  rollbackFloor: number;
}
export const NOTE_TREE_ROOT_MISMATCH: "NOTE_TREE_ROOT_MISMATCH";
export const NOTE_TREE_ROLLBACK_UNAVAILABLE: "NOTE_TREE_ROLLBACK_UNAVAILABLE";
export function createWalletNoteTree(saved?: ReturnType<typeof exportWalletNoteTree> | null): WalletNoteTree;
export function exportWalletNoteTree(tree: WalletNoteTree): {
  leafCount: number;
  frontier: (string | null)[];
  witnesses: [string, unknown][];
  history: { height: number; before: unknown }[];
  lastHeight: number | null;
  rollbackFloor: number;
};
/**
 * Appends one /notes/scan block (its leaves in order) and checks the root against the block's noteRoot; on any
 * refusal the tree is unchanged.
 */
export function appendWalletNoteTreeBlock(
  tree: WalletNoteTree,
  block: { height: number; firstLeafIndex: number; leafCount: number; leaves: readonly string[]; noteRoot: string },
  options?: { track?: ReadonlySet<string> },
): Promise<WalletNoteTree>;
/** Undoes every appended block above `height` (a reorg's fork point). */
export function rollbackWalletNoteTree(tree: WalletNoteTree, height: number): WalletNoteTree;
export function walletNoteTreeRoot(tree: WalletNoteTree): Promise<string>;
/** A tracked note's Merkle path against the local root. */
export function walletNoteTreePath(
  tree: WalletNoteTree,
  commitment: string,
): Promise<{ leafIndex: number; pathElements: string[]; pathIndices: string[]; root: string }>;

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
export { checkPayoutScriptRole } from "../wallet-api/index.mjs";
export type { PayoutScriptRoleCheck } from "../wallet-api/index.mjs";
/** Fetches a listing's presignatures, re-verifies each against the status view's lot, sets lot.anchorInput. */
export function attachAnchorPresigs(params: {
  nodeUrl: string;
  statusView: Record<string, unknown>;
  listingTxid: string;
  fetchImpl?: typeof fetch;
}): Promise<number[]>;
/** The anchor input buildBuy spends, from a verified presignature PSBT. */
export function anchorInputFromPresign(psbtBase64: string): Record<string, unknown>;
