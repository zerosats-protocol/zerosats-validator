// Browser entry: pure consensus rules and constants only. Its whole import graph is free of circomlibjs, snarkjs,
// blake-hash and Node's Buffer/process; test/consensus-browser.test.mjs enforces that. Every function is the same
// implementation that ./consensus exports, re-exported from its single definition.
export * from "./consensus-params.mjs";
export { isCarrierLeafForPubkey, isNumsCarrierSpend } from "./taproot-carrier.mjs";
export { estimateTxVsize, estimateTxFeeSats } from "../wallet-api/tx-estimates.mjs";
export {
  buildStatusView,
  createStatusViewRaw,
  verifyStatusViewAgainstParams,
  STATUS_VIEW_RAW_VERSION,
} from "../../packages/zsat-core/src/status-view-raw.mjs";
// The same modules wallet-api uses, so the browser and Node share one implementation and one network setting.
export { previewFees } from "./wallet-preview-browser.mjs";
export { createStatusViewFromConsensusState } from "../wallet-api/status-view.mjs";
export { listNodeEndpoints, validateNodeApiUrl } from "../../packages/zsat-core/src/rules/node-endpoints.mjs";
export { setWalletNetwork, walletNetworkSetting } from "../wallet-api/wallet-network.mjs";
export { nextViewKeyIndex } from "../wallet-api/view-key-index.mjs";
export {
  ADDRESS_ERROR_CODES,
  ZsatAddressError,
  decodeZsatAddress,
  encodeZsatAddress,
  decodeReferralCode,
  encodeReferralCode,
} from "../../packages/zsat-core/src/encoding/address.mjs";
export { getDigestWarnings } from "../../packages/zsat-core/src/state/digest-consensus.mjs";
export {
  buildDerivationMessage,
  isOfficialOrigin,
  deriveSpendKeys,
  deriveReferralViewPk,
  estimatePassphraseKdfMs,
  signDerivationMessageTwice,
  verifyDeterministicSignatures,
  compareMintBuyerPk,
  planKeyMigration,
} from "./wallet-derivation-browser.mjs";
export { quoteCurrentPriceListingBurn, quoteMarketBuy } from "../../packages/zsat-core/src/rules/market-policy.mjs";
export { describePsbt } from "./describe-psbt-browser.mjs";
export {
  deriveViewSecretFromSeed,
  validateOperationalViewKeyIndex,
} from "./market-key-derivation-primitives-browser.mjs";
export { getMarketPriceView } from "../../packages/zsat-core/src/rules/market-price-view.mjs";
export { getMarketOpenStatus } from "../../packages/zsat-core/src/state/market-open-status.mjs";
export { allowedListRefHeights } from "../../packages/zsat-core/src/rules/list-ref-heights.mjs";
export {
  ALLOWED_PAYOUT_SCRIPT_TYPES,
  bitcoinAddressToScriptHex,
  scriptHexToBitcoinAddress,
} from "../../packages/zsat-core/src/encoding/bitcoin-address.mjs";
export { computeNoteTreeRoot } from "../../packages/zsat-core/src/rules/note-tree.mjs";
export {
  PROTOCOL_VALUE_UNSET,
  ProtocolValueError,
  STATUS_VIEW_MISMATCH,
  assertNodeStatusMatchesProtocol,
  assertStatusViewMatchesProtocol,
  canonicalVerificationKeySha256,
  protocolDestinations,
} from "../../packages/zsat-core/src/rules/protocol-destinations.mjs";
// W1 BUY local verification: state proofs against state root v2, the proven statusView rows and the consensus BUY
// validator with its proof-built context (ENCODING.md "State proofs").
export {
  STATE_PROOF_MAX_ITEMS,
  STATE_PROOF_VERSION,
  stateProofItemText,
  verifyStateProof,
} from "../../packages/zsat-core/src/state/state-proof.mjs";
export {
  buyProofItemTexts,
  buyValidationContextFromProof,
  provenLeavesToBuyView,
} from "../../packages/zsat-core/src/state/buy-proof-view.mjs";
export { validateMarketBuyPayment } from "../../packages/zsat-core/src/rules/market-buy-verifier.mjs";
export { validateMultiListingBuyPayment } from "../../packages/zsat-core/src/rules/market-multi-buy-verifier.mjs";
