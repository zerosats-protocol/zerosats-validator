// Full consensus surface for the frontend: every constant from ./consensus/params plus the pure rule functions.
export * from "./consensus-params.mjs";
export { getConsensusParameters } from "../wallet-api/consensus.mjs";
export {
  DEFAULT_MINT_STAGE_UNIT_PRICES,
  unitPriceAtShare,
  quoteMintPayment,
  affordableMintShares,
  allocateMintPayment,
  quoteMintAtomicPayment,
  getMintStageView,
} from "./mint-pricing.mjs";
export { isInWalletQuietPeriod } from "../../packages/zsat-core/src/state/upgrade-voting.mjs";
export { estimateTxVsize, estimateTxFeeSats } from "../wallet-api/tx-estimates.mjs";
export {
  buildStatusView,
  createStatusViewRaw,
  verifyStatusViewAgainstParams,
  STATUS_VIEW_RAW_VERSION,
} from "../../packages/zsat-core/src/status-view-raw.mjs";
export {
  ADDRESS_ERROR_CODES,
  ZsatAddressError,
  decodeZsatAddress,
  encodeZsatAddress,
  decodeReferralCode,
  encodeReferralCode,
} from "../../packages/zsat-core/src/encoding/address.mjs";
export { divergencePausesTrading, getDigestWarnings } from "../../packages/zsat-core/src/state/digest-consensus.mjs";
export { selectSpendableNotesByRho } from "../../packages/zsat-core/src/rules/transfer-rho.mjs";
export { quoteCurrentPriceListingBurn, quoteMarketBuy } from "../../packages/zsat-core/src/rules/market-policy.mjs";
export { getMarketPriceView } from "../../packages/zsat-core/src/rules/market-price-view.mjs";
export { allowedListRefHeights } from "../../packages/zsat-core/src/rules/list-ref-heights.mjs";
export { getMarketOpenStatus } from "../../packages/zsat-core/src/state/node-ledger.mjs";
// Node only (not in ./consensus/browser): v2 state root assembly, for tests that build scan blocks whose stateRoot
// commits their noteRoot (requireCommittedRoots).
export {
  getStateRootV2GroupNames,
  notesGroupRootV2,
  stateRootV2FromGroupRoots,
  verifyStateRootV2NoteRoot,
} from "../../packages/zsat-core/src/state/state-root-v2.mjs";
export {
  ALLOWED_PAYOUT_SCRIPT_TYPES,
  bitcoinAddressToScriptHex,
  scriptHexToBitcoinAddress,
} from "../../packages/zsat-core/src/encoding/bitcoin-address.mjs";
export {
  PROTOCOL_VALUE_UNSET,
  ProtocolValueError,
  STATUS_VIEW_MISMATCH,
  assertNodeStatusMatchesProtocol,
  assertStatusViewMatchesProtocol,
  canonicalVerificationKeySha256,
  protocolDestinations,
} from "../../packages/zsat-core/src/rules/protocol-destinations.mjs";
