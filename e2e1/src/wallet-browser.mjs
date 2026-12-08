// Browser wallet API: these are shared implementations also exported by ./wallet-api.
export {
  nodeSignPublicKey,
  signNodeDigest,
  signNodeUnstake,
} from "../../packages/zsat-core/src/state/node-signatures.mjs";
export { verifyNodeDigest, verifyNodeUnstake } from "./node-signature-verification.mjs";
export {
  MAX_NODE_SIGN_KEY_INDEX,
  NODE_SIGN_KEY_DOMAIN,
  deriveNodeSigningSecretFromSeed,
} from "./market-key-derivation-primitives-browser.mjs";
export {
  NODE_ACTIVATION_CODE_HRP,
  encodeNodeActivationCode,
  parseNodeActivationCode,
} from "../../packages/zsat-core/src/encoding/node-activation-code.mjs";
export { buildPsbt, finalize } from "../wallet-api/psbt.mjs";
export { planFunding } from "../wallet-api/funding.mjs";
export { estimateProofCarrierRevealFee, planProofCarrierCommit } from "../wallet-api/proof-carrier.mjs";
export { selectNotes } from "../wallet-api/select-notes.mjs";
export { prepareTransferQuoteRequest } from "./transfer-quote-request.mjs";
export {
  anchorInputFromPresign,
  attachAnchorPresigs,
  submitAnchorPresigns,
} from "../wallet-api/anchor-presign-client.mjs";
export { MAX_PRESIGN_PSBT_CHARS } from "./anchor-presign.mjs";
export {
  appendWalletNoteTreeBlock,
  NOTE_TREE_ROLLBACK_UNAVAILABLE,
  rollbackWalletNoteTree,
  createWalletNoteTree,
  exportWalletNoteTree,
  NOTE_TREE_ROOT_MISMATCH,
  walletNoteTreePath,
  walletNoteTreeRoot,
} from "./wallet-note-tree.mjs";
export {
  requestRelayQuote,
  cancelRelayQuote,
  buildRelayedTransactionDraft,
  submitRelayedTransaction,
} from "../wallet-api/relay-client.mjs";
export {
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
} from "../wallet-api/mint-claim.mjs";
export { checkPayoutScriptRole, claimChunkCount } from "../wallet-api/shared.mjs";
export { referralBindingKeyFromScriptHex, resolveReferral } from "./wallet-preview-browser.mjs";
export { validNodePayoutScripts } from "../../packages/zsat-core/src/status-view-raw.mjs";
export { P2A_MARKER_SATS, RELAY_QUOTE_TTL_MILLISECONDS } from "../../packages/zsat-core/src/params/consensus.mjs";
export {
  MAX_REFUND_KEY_SCAN_RANGE,
  MINT_KEY_SCAN_GAP_LIMIT,
  UNSTAKE_DELAY_BLOCKS,
} from "../../packages/zsat-core/src/params/consensus.mjs";
export { VOUCHER_KEY_SCAN_GAP_LIMIT } from "../wallet-api/voucher-buy.mjs";
export { MAX_CLAIM_OWNERS } from "../wallet-api/index.mjs";
export { TAPROOT_NUMS_KEY, isCarrierLeafForPubkey, isNumsCarrierSpend } from "../wallet-api/index.mjs";
export { listRefHeight, prepareList, buildList } from "../wallet-api/listing.mjs";
export { buildBuy, buildBrowserCancel as buildCancel, cancelAnchorInputs } from "../wallet-api/market.mjs";
export { createRandomBuyerKeyIndex } from "./buyer-index-wallet.mjs";
export {
  prepareStake,
  buildStake,
  buildDigest,
  buildUnstake,
  prepareTransfer,
  buildTransfer,
} from "../wallet-api/proof-transactions.mjs";
export { scanEncryptedNoteFromSeed } from "./seed-note-scanning.mjs";
export { scanRefundNoteFromSeed } from "./market-settlement.mjs";
export { initialScanStart, isOwnStake } from "./market-settlement-browser.mjs";
export {
  SCAN_ACC_VERSION,
  scanAccSeed,
  scanAccBlockText,
  nextScanAcc,
  scanAccOverBlocks,
} from "./scan-accumulator.mjs";
export { LOTS_DIGEST_VERSION, lotsDigest } from "./lots-digest.mjs";
export { tryDecryptCommittedNote, tryDecryptRefundRecognition } from "./note-scan-primitives.mjs";
export { buildVoucherBuy } from "../wallet-api/voucher-buy.mjs";
export { setWalletNetwork } from "../wallet-api/wallet-network.mjs";
export { setWalletPayloadRuleVersion, walletPayloadRuleVersion } from "../wallet-api/wallet-rule-version.mjs";
export {
  fetchAgreedNoteScans,
  readAgreedMintReferral,
  readAgreedReferrerPayoutSeq,
  verifyNodeEndpointAgreement,
} from "../wallet-api/node-discovery.mjs";
export {
  createTransferProofInBrowser,
  createStakeProofInBrowser,
  createListingChangeInBrowser,
  createListingProofInBrowser,
  createHoldProofInBrowser,
} from "./proofs-browser.mjs";
export { PROOF_ARTIFACT_MISMATCH } from "./proof-artifacts-browser.mjs";
export { createClaimOwnerProofInBrowser } from "./claim-owner-browser.mjs";
