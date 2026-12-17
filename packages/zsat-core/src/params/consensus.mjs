import { ruleVersionTableError } from "./rule-version-table-error.mjs";
import { feeSatsForVsize } from "../rules/fee-rate.mjs";

export const NODE_ASSIGNMENT_DOMAIN = "ZSAT-NODE-ASSIGN-v1\0";

// BN254 Poseidon (circomlib's parameters): full rounds, S-box power, and partial rounds by input count 1 to 6
// (width t = inputs + 1). The round constants and MDS matrices are generated into params/poseidon-constants.mjs.
export const POSEIDON_FULL_ROUNDS = 8;
export const POSEIDON_SBOX_POWER = 5;
export const POSEIDON_PARTIAL_ROUNDS_BY_INPUT_COUNT = Object.freeze([56, 57, 56, 60, 60, 63]);

// BN254 field parameters are consensus constants and have one canonical definition.
export const BN254_SCALAR_MODULUS = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
export const BN254_BASE_MODULUS = 21888242871839275222246405745257275088696311157297823662689037894645226208583n;
export const TAPROOT_NUMS_KEY = "50929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0";

export const MINT_STAGE_SHARES = 100;
export const SIGNET_MINT_STAGE_SHARES = 2;
export const MINT_KEY_SCAN_GAP_LIMIT = 20;
export const MAX_MINT_KEY_INDEX = 2 ** 31 - 1;
export const MINT_STAGE_UNIT_PRICES_SATS_PER_ZSAT = Object.freeze([
  10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 22, 24, 26, 28, 30, 32, 34, 36, 38, 40,
]);
export const MINT_TOTAL_SHARES = MINT_STAGE_SHARES * MINT_STAGE_UNIT_PRICES_SATS_PER_ZSAT.length;
export const CONSENSUS_MINT_ECONOMICS = Object.freeze({
  stageShares: MINT_STAGE_SHARES,
  stageUnitPricesSatsPerZsat: MINT_STAGE_UNIT_PRICES_SATS_PER_ZSAT,
  // Deprecated compatibility name; values are sats/ZSAT, not sats/share.
  stageUnitPricesSatsPerShare: MINT_STAGE_UNIT_PRICES_SATS_PER_ZSAT,
});

// Test-network owner of MINT referral rewards when the buyer has no referrer (the regtest fixtures' value).
const TEST_NO_REFERRER_REWARD_OWNER_ID = "6275082065951062693025191952844771393149331252390508022719638233339590493096";
// Public view key of that owner, shown in its ZSAT address so anyone can check the rewards it receives. It is not a
// consensus input. Test networks only; the mainnet key is generated offline at M12.
const TEST_NO_REFERRER_REWARD_VIEW_PK_HEX = "e15a069ba7da814ea39d2372312dde31459f0d974a32123864bb96a1b3e20b6d";

// The asset id every circuit fixes (transfer2x2-referral.circom and hold.circom: assetId === 0). A note with another
// one could never be spent, so it is every network's, and not a value of NETWORK_MINT_PARAMETERS: nodes publish that
// table in /params, and a website refuses a node whose table has a field its own has not.
export const CIRCUIT_ASSET_ID = 0;

const MAINNET_MINT_PARAMETERS = Object.freeze({
  ...CONSENSUS_MINT_ECONOMICS,
  mintStartHeight: null, // FROZEN_BEFORE_MINT: must be set before mainnet release.
  durationBlocks: 12_096,
  stageShares: MINT_STAGE_SHARES,
  totalShares: MINT_TOTAL_SHARES,
  treasuryAddress: "",
  voucherPoolAddress: "",
  voucherHotPayoutAddress: "",
  // Mainnet genesis rule (project decision 2026-12-07): no referral ZSAT note, so no no-referrer reward owner.
  noReferrerRewardOwnerId: "",
  noReferrerRewardViewPkHex: "",
  mintReferralMode: "btc-10pct",
  mintReferralModeSelectable: false,
});

export const NETWORK_MINT_PARAMETERS = Object.freeze({
  regtest: Object.freeze({
    ...CONSENSUS_MINT_ECONOMICS,
    stageShares: MINT_STAGE_SHARES,
    mintStartHeight: 0, // Regtest starts at genesis so fixtures can exercise the full protocol history.
    durationBlocks: 12_096,
    totalShares: MINT_TOTAL_SHARES,
    treasuryAddress: "bcrt1qpkjxjtcx3tuufzu38d8sffnldmx55pav74u2jd",
    voucherPoolAddress: "bcrt1q0npz79flyaq4s5pgny9r0al3vhm4c7zftvar8r",
    voucherHotPayoutAddress: "bcrt1pet7ep3czdu9k4wvdlz2fp5p8x2yp7t6ttyqg2c6cmh0lgeuu9laspse7la",
    noReferrerRewardOwnerId: TEST_NO_REFERRER_REWARD_OWNER_ID,
    noReferrerRewardViewPkHex: TEST_NO_REFERRER_REWARD_VIEW_PK_HEX,
    // The recorded regtest chains use the original rule; a regtest configuration may select "btc-10pct" with
    // mint.referral_mode (mintReferralModeFor).
    mintReferralMode: "zsat-note-v1",
    mintReferralModeSelectable: true,
  }),
  // Internal-test signet keys, generated 2026-10-31; the private keys stay with the operator, outside the repository.
  signet: Object.freeze({
    ...CONSENSUS_MINT_ECONOMICS,
    mintStartHeight: 330_980, // Second signet reset frozen 2026-11-12 (tip 330476, 504 blocks ahead).
    durationBlocks: 144,
    stageShares: SIGNET_MINT_STAGE_SHARES,
    totalShares: SIGNET_MINT_STAGE_SHARES * MINT_STAGE_UNIT_PRICES_SATS_PER_ZSAT.length,
    treasuryAddress: "tb1qusn37ft7ska48vrjzu4h8vlzqu906qjdjwakut",
    // 2-of-3 P2WSH voucher cold wallet (Q7, replaced before the signet reset 2026-11-12).
    voucherPoolAddress: "tb1q4cem8nq7dpd00txr8u54q69ne3jgayeh33zy9slhxscgzwxwu5vsm6nlk0",
    voucherHotPayoutAddress: "tb1p95ptah39fcxtmms6d0hh56akpjlllr7zhr5km96da54vuuddwztsu9vm3l",
    noReferrerRewardOwnerId: TEST_NO_REFERRER_REWARD_OWNER_ID,
    noReferrerRewardViewPkHex: TEST_NO_REFERRER_REWARD_VIEW_PK_HEX,
    // Signet's MINT window ran under the original rule; replaying its history must keep that rule.
    mintReferralMode: "zsat-note-v1",
    mintReferralModeSelectable: false,
  }),
  mainnet: MAINNET_MINT_PARAMETERS,
  // The public rehearsal of the mainnet launch, on Bitcoin signet: mainnet's rules with a seven-day mint and its own
  // addresses, so a rule change on mainnet always reaches the rehearsal. Every address is named here, so that filling
  // in mainnet's can never fill in the rehearsal's (test/rehearsal-network.test.mjs).
  rehearsal: Object.freeze({
    ...MAINNET_MINT_PARAMETERS,
    mintStartHeight: 336_130,
    durationBlocks: 1_008,
    treasuryAddress: "tb1pktycv6egzukfctfhggqac764uy7a67fl6szd0l2hge7pv52l6tcqlt044z",
    voucherPoolAddress: "tb1p7h8haq57weg34vvf05qke5zvk8f3f2d377r9k4x7lrxk66cr4lhqz9vl4m",
    voucherHotPayoutAddress: "tb1pnlk3k3w4smg9mdyh4elguxf8cfl0drlugnula6t3l08ne6zf9tcqn0459u",
  }),
});

export function mintReplayStartHeight(mintStartHeight, suppliedStartHeight = undefined) {
  if (!Number.isSafeInteger(mintStartHeight) || mintStartHeight < 0) {
    throw new RangeError("mintStartHeight must be a nonnegative block height");
  }
  // The follower checkpoint is the hash immediately before the replay start block.
  const replayStartHeight = mintStartHeight;
  if (suppliedStartHeight !== undefined && suppliedStartHeight !== replayStartHeight) {
    throw new RangeError(`ZSAT_START_HEIGHT must match the consensus replay height ${replayStartHeight}`);
  }
  return replayStartHeight;
}

// The network's frozen MINT start height; a network still at its null placeholder is refused, never defaulted.
export function getMintStartHeight(network) {
  const supportedNetwork = assertSupportedNetwork(network);
  const mintStartHeight = NETWORK_MINT_PARAMETERS[supportedNetwork].mintStartHeight;
  if (mintStartHeight === null) {
    const error = new TypeError(`mint start height is not frozen for ${supportedNetwork}`);
    error.code = "MINT_START_HEIGHT_NOT_FROZEN";
    throw error;
  }
  if (!Number.isSafeInteger(mintStartHeight) || mintStartHeight < 0) {
    throw new TypeError(`mint start height is invalid for ${supportedNetwork}`);
  }
  return mintStartHeight;
}

export function resolveMintReplayStartHeight(network, suppliedStartHeight = undefined) {
  const mintStartHeight = getMintStartHeight(network);
  return mintReplayStartHeight(mintStartHeight, suppliedStartHeight);
}

export const MINT_DURATION_BLOCKS = 12_096;
export const MAX_CLAIM_RECORDS = 50;
export const MAX_CLAIM_OWNERS = 4;
export const REFERRER_REGISTRATION_GRACE_BLOCKS = 144;
export const UNSTAKE_DELAY_BLOCKS = 2_016;
export const PRICE_TICK_FIXED_INTERVALS = Object.freeze([
  Object.freeze({ start: 1, end: 20, step: 1 }),
  Object.freeze({ start: 20, end: 50, step: 2 }),
  Object.freeze({ start: 50, end: 100, step: 5 }),
  Object.freeze({ start: 100, end: 200, step: 10 }),
  Object.freeze({ start: 200, end: 500, step: 25 }),
  Object.freeze({ start: 500, end: 1_000, step: 50 }),
]);
export const ATOMIC_PER_ZSAT = 100_000_000n;
export const ZSAT_PER_SHARE = 9_000n;
export const ATOMIC_PER_SHARE = ZSAT_PER_SHARE * ATOMIC_PER_ZSAT;
export const MINT_BASE_SATS_PER_SHARE = BigInt(MINT_STAGE_UNIT_PRICES_SATS_PER_ZSAT[0]) * ZSAT_PER_SHARE;
// bigint-division: Brief 09 step 1 requires an exact one-ninth share reward; the guard rejects any remainder.
if (ATOMIC_PER_SHARE % 9n !== 0n) {
  throw new Error("MINT share atomic amount must be divisible by nine");
}
// bigint-division: the divisibility guard above makes this quotient exact.
export const REFERRAL_REWARD_ATOMIC_PER_SHARE = ATOMIC_PER_SHARE / 9n;
export const MINT_TOTAL_SUPPLY_ATOMIC =
  BigInt(MINT_TOTAL_SHARES) * (ATOMIC_PER_SHARE + REFERRAL_REWARD_ATOMIC_PER_SHARE);

// How a MINT rewards its referrer, fixed per network at genesis (no upgrade changes it).
// "zsat-note-v1": the original rule. A share is 9,000 ZSAT to the buyer plus a 1,000 ZSAT referral note
//   (ATOMIC_PER_SHARE, REFERRAL_REWARD_ATOMIC_PER_SHARE above keep these values).
// "btc-10pct" (project decision 2026-12-07): a share is 10,000 ZSAT, all to the buyer; the MINT may pay 10% of its
//   payment in BTC to the referrer's registered payout script, and the treasury receives the rest.
export const MINT_REFERRAL_MODES = Object.freeze({ ZSAT_NOTE_V1: "zsat-note-v1", BTC_10PCT: "btc-10pct" });
export const BTC_REFERRAL_ZSAT_PER_SHARE = 10_000n;
export const MINT_ECONOMICS_BY_REFERRAL_MODE = Object.freeze({
  [MINT_REFERRAL_MODES.ZSAT_NOTE_V1]: Object.freeze({
    mode: MINT_REFERRAL_MODES.ZSAT_NOTE_V1,
    zsatPerShare: ZSAT_PER_SHARE,
    atomicPerShare: ATOMIC_PER_SHARE,
    baseSatsPerShare: MINT_BASE_SATS_PER_SHARE,
    referralRewardAtomicPerShare: REFERRAL_REWARD_ATOMIC_PER_SHARE,
  }),
  [MINT_REFERRAL_MODES.BTC_10PCT]: Object.freeze({
    mode: MINT_REFERRAL_MODES.BTC_10PCT,
    zsatPerShare: BTC_REFERRAL_ZSAT_PER_SHARE,
    atomicPerShare: BTC_REFERRAL_ZSAT_PER_SHARE * ATOMIC_PER_ZSAT,
    baseSatsPerShare: BigInt(MINT_STAGE_UNIT_PRICES_SATS_PER_ZSAT[0]) * BTC_REFERRAL_ZSAT_PER_SHARE,
    referralRewardAtomicPerShare: 0n,
  }),
});
// The referrer's share of a "btc-10pct" MINT payment, in basis points, and the smallest payment to it: below this
// the whole payment goes to the treasury (a smaller output would be dust).
export const MINT_REFERRAL_BPS = 1_000n;
export const MINT_REFERRAL_MIN_SATS = 546n;

// The MINT referral mode of a configuration: the network's fixed mode, or on regtest the mode mint.referral_mode
// selects. Any other override is refused, never ignored.
export function mintReferralModeFor(config) {
  const network = assertSupportedNetwork(config?.protocol?.network);
  const parameters = NETWORK_MINT_PARAMETERS[network];
  const requested = config?.mint?.referral_mode;
  if (requested === undefined || requested === null) return parameters.mintReferralMode;
  if (!Object.hasOwn(MINT_ECONOMICS_BY_REFERRAL_MODE, requested)) {
    throw new RangeError(`mint.referral_mode ${String(requested)} is not a MINT referral mode`);
  }
  if (requested !== parameters.mintReferralMode && !parameters.mintReferralModeSelectable) {
    throw new RangeError(`mint.referral_mode ${requested} is not allowed on ${network}`);
  }
  return requested;
}

export function mintEconomicsFor(config) {
  return MINT_ECONOMICS_BY_REFERRAL_MODE[mintReferralModeFor(config)];
}

export function isBtcReferralMint(config) {
  return mintReferralModeFor(config) === MINT_REFERRAL_MODES.BTC_10PCT;
}

// Atomic units sold when every share of the network sells (the ZSAT supply in "btc-10pct").
export function mintTotalSupplyAtomic(config) {
  const network = assertSupportedNetwork(config?.protocol?.network);
  const economics = mintEconomicsFor(config);
  const shares = BigInt(NETWORK_MINT_PARAMETERS[network].totalShares);
  return shares * (economics.atomicPerShare + economics.referralRewardAtomicPerShare);
}

// r = floor(P x 10%) and rEff = r when r reaches MINT_REFERRAL_MIN_SATS, else 0. The wallet and consensus both call
// this; the remainder of the floor stays with the treasury.
export function mintReferralSats(paymentSats) {
  const payment = BigInt(paymentSats);
  if (payment < 0n) throw new RangeError("MINT payment must be nonnegative");
  // bigint-division: floor the referrer share; the remainder stays with the treasury.
  const referralSats = (payment * MINT_REFERRAL_BPS) / 10_000n;
  return {
    referralSats,
    effectiveReferralSats: referralSats >= MINT_REFERRAL_MIN_SATS ? referralSats : 0n,
  };
}
export const PRICE_TICK_SCALE_BASE = 1_000;
export const PRICE_TICK_HIGH_SEGMENT_MULTIPLIER = 5;
export const PRICE_TICK_ENTRY_INTERVAL_DIVISOR = 20;
export const MAX_LISTING_BURN_BPS = 5_000;
export const MAX_PRICE_DOWN_TICKS_PER_WINDOW = 6;
export const PRICE_DOWN_WINDOW_BLOCKS = 144;
export const MIN_MINT_SHARES_PER_TX = 1;
export const MAX_MINT_SHARES_PER_TX = 20;
// Rule version the chain starts with. An upgrade is "known" to this software when its version is above the genesis
// version, at most MAX_SUPPORTED_RULE_VERSION, and its rule_hash is the implemented one
// (params/upgrade-rule-hashes.mjs).
// Rule version 2 (docs/rules/zsat-rules-v2.md, project decision) changes no number: every per-version table repeats
// the version 1 values. Rule version 3 (docs/rules/zsat-rules-v3.md, project decision) changes no number
// either; it changes who can open an upgrade proposal (state/upgrade-voting.mjs).
// Both numbers are those of regtest and signet; params/rule-versions.mjs holds every network's.
export const GENESIS_RULE_VERSION = 1;
export const MAX_SUPPORTED_RULE_VERSION = 3;
export const VOUCHERS_PER_MINT = 5;
export const VOUCHER_PRICE_SATS = 5_000n;
export const MIN_BUY_TOTAL_SATS = 12_500n;
export const MIN_LOT_PRICE_SATS = 100_000n;
// Referrer eligibility (project decision): the referrer must have minted at least one share,
// or made at least one market BUY of at least 100,000 sats.
// The threshold equals the minimum lot price, so every valid BUY qualifies (project decision).
export const MIN_REFERRAL_QUALIFYING_BUY_SATS = MIN_LOT_PRICE_SATS;
// Project decision: the minimum lot price changes only through a protocol upgrade, and the referral threshold follows
// it. LIST and BUY both read this one table with the rule version active at the transaction's height
// (ENCODING.md "Market minimums by rule version"). An upgrade that changes the value adds its version here.
const MIN_LOT_PRICE_SATS_BY_RULE_VERSION = new Map([
  [GENESIS_RULE_VERSION, MIN_LOT_PRICE_SATS],
  [2, MIN_LOT_PRICE_SATS],
  [3, MIN_LOT_PRICE_SATS],
  // Mainnet's genesis version (params/rule-versions.mjs).
  [4, MIN_LOT_PRICE_SATS],
]);
for (let ruleVersion = GENESIS_RULE_VERSION; ruleVersion <= MAX_SUPPORTED_RULE_VERSION; ruleVersion += 1) {
  if (!MIN_LOT_PRICE_SATS_BY_RULE_VERSION.has(ruleVersion)) {
    throw new Error(`minimum lot price table has no entry for supported rule version ${ruleVersion}`);
  }
}

export function minLotPriceSatsForRuleVersion(ruleVersion) {
  const minimumSats = MIN_LOT_PRICE_SATS_BY_RULE_VERSION.get(ruleVersion);
  if (minimumSats === undefined) throw ruleVersionTableError(`no minimum lot price for rule version ${ruleVersion}`);
  return minimumSats;
}
export const ANCHOR_REFUND_SATS_PER_SHARE = 330n;
export const P2A_MARKER_SATS = 240n;
export const BUYER_FIXED_FEE_SATS = 2_500n;
export const MAX_BUY_LOTS = 20;
export const MAX_BUYER_KEY_INDEX = 0xffffffffffffffffn;
export const MAX_VIEW_KEY_SCAN_RANGE = 10_000;
export const MAX_REFUND_KEY_SCAN_RANGE = 20;
// Proof roots expire after 2,016 blocks, matching the configured node unstake delay horizon.
export const MAX_KNOWN_NOTE_ROOT_AGE_BLOCKS = 2_016;
// Retain undo records for the same horizon used by note-root validity.
export const MARKET_UNDO_WINDOW_BLOCKS = 2_016;
export const LISTING_HEIGHT_PREDICTION_OFFSET_BLOCKS = 2;
export const MAX_MARKET_PAYLOAD_NESTING_DEPTH = 4;
export const MAX_MARKET_OBJECT_FIELDS = 64;
// LIST and BUY/CANCEL currently share the same lot cap but remain separate semantic parameters.
export const MAX_LIST_LOTS = MAX_BUY_LOTS;
// Project decision: 10 valid staked nodes open the market. If the market is still closed
// MARKET_OPEN_FALLBACK_DELAY_BLOCKS (1,008 blocks, about one week) after the mint closed,
// MIN_VALID_NODES_TO_OPEN_AFTER_FALLBACK valid nodes suffice. Both paths still need OPEN_WARMUP_BLOCKS of warmup,
// and an opened market never closes.
export const MIN_VALID_NODES_TO_OPEN = 10;
export const MARKET_OPEN_FALLBACK_DELAY_BLOCKS = 1_008;
export const MIN_VALID_NODES_TO_OPEN_AFTER_FALLBACK = 1;
export const OPEN_WARMUP_BLOCKS = 144;
// Below this many active stakes a DIVERGED digest height (no two-thirds root) is advisory and does not pause trading.
/** @deprecated Digest disagreement no longer pauses trading. */
export const MIN_ACTIVE_STAKES_FOR_DIVERGENCE_PAUSE = 4;
export const SELLER_FEE_BPS = 800;
export const SELLER_PAYOUT_BPS = 9_200;
export const REFERRER_FEE_BPS = 500;
export const NODE_FEE_BPS = 300;
export const MARKET_DUST_THRESHOLD_SATS = 546n;
export const MARKET_CARRIER_COMMIT_SATS = 50_000n;
export const MARKET_BPS_DENOMINATOR = 10_000n;
// Wallet fee coverage in sats per voucher; debit count is calculated by requiredVouchers below.
export const VOUCHER_FEE_COVER_SATS = 4000n;
// Wallet policy confirmed by the coordinator for M5v3a; these switches default to solution A.
export const FULL_PRIVACY_LIST_ENABLED = true;
export const FULL_PRIVACY_LIST_COVERS_ANCHORS = true;
export const RELAY_QUOTE_TTL_MILLISECONDS = 120_000;
export const RELAY_QUOTE_DEFAULT_MAX_CONCURRENT = 20;
export const RELAY_QUOTE_RATE_LIMIT_PER_MINUTE = 60;
// M5 vouchers (project decision): a VOUCHER_BUY buys 1 to 100 vouchers; settlement period k closes at height
// k x 1,008, and each node's payout is its unpaid vouchers x 5,000 sats minus 300 sats.
export const MAX_VOUCHERS_PER_BUY = 100;
export const VOUCHER_SETTLEMENT_PERIOD_BLOCKS = 1_008;
export const VOUCHER_SETTLEMENT_NODE_FEE_SATS = 300n;
export const VOUCHER_BUY_RHO_DOMAIN = "ZSAT-VOUCHER-BUY-RHO-v1\0";
// M5 settlement schedule (logs/m5-impl-design.md): period k seals at mintStartHeight + k x 1,008 and snapshots
// VOUCHER_SETTLEMENT_CONFIRMATIONS - 1 blocks earlier, so every voucher counted has at least six confirmations at the
// seal. A node script enters a period list only with at least VOUCHER_SETTLEMENT_MIN_VOUCHERS new vouchers, and a list
// is split into parts of at most VOUCHER_SETTLEMENT_MAX_LIST_ENTRIES outputs (about 9 kvB of P2TR outputs).
export const VOUCHER_SETTLEMENT_CONFIRMATIONS = 6;
export const VOUCHER_SETTLEMENT_MIN_VOUCHERS = 1;
export const VOUCHER_SETTLEMENT_MAX_LIST_ENTRIES = 200;
export const VOUCHER_SETTLEMENT_LIST_DOMAIN = "ZSAT-VOUCHER-SETTLEMENT-LIST-v1\0";
export const VOUCHER_SETTLEMENT_RECORD_VERSION = 1;
// M5 PAYOUT_RECORD carrier (frozen, ENCODING.md "PAYOUT_RECORD carrier and format"): the 45-byte record (8-byte
// header, bodyVersion u8, period u32 LE, listHash 32 bytes) is the single direct push of an OP_RETURN output, so the
// output script is exactly OP_RETURN (0x6a), push-45 (0x2d), then the 45 bytes. Recognized but not active yet.
export const PAYOUT_RECORD_PAYLOAD_LENGTH = 45;
export const PAYOUT_RECORD_BODY_VERSION = 1;
export const PAYOUT_RECORD_SCRIPT_PREFIX_HEX = "6a2d";
// Why a script with new vouchers is left out of every settlement part (ENCODING.md "M5 voucher settlement sealing").
// Its vouchers still count as settled and are never paid.
export const VOUCHER_SETTLEMENT_EXCLUDED_REASONS = Object.freeze({
  PAYOUT_SCRIPT_NOT_ALLOWED: "PAYOUT_SCRIPT_NOT_ALLOWED",
  VOUCHER_COUNT_EXCEEDS_U32: "VOUCHER_COUNT_EXCEEDS_U32",
});

export function requiredVouchers(vsize, feeRateSatPerVb) {
  const feeSats = feeSatsForVsize(feeRateSatPerVb, vsize);
  // Round upward so voucher coverage never falls below the fee, and charge at least one voucher.
  const vouchers = (feeSats + VOUCHER_FEE_COVER_SATS - 1n) / VOUCHER_FEE_COVER_SATS;
  return vouchers > 1n ? vouchers : 1n;
}

export function requiredFullPrivateListVouchers(totalVsize, feeRateSatPerVb, lotCount) {
  if (!FULL_PRIVACY_LIST_ENABLED) throw new RangeError("full-private LIST is disabled");
  if (!Number.isSafeInteger(lotCount) || lotCount < 1 || lotCount > MAX_LIST_LOTS) {
    throw new RangeError(`lotCount must be between 1 and ${MAX_LIST_LOTS}`);
  }
  const feeSats = feeSatsForVsize(feeRateSatPerVb, totalVsize);
  const anchorSats = FULL_PRIVACY_LIST_COVERS_ANCHORS ? ANCHOR_REFUND_SATS_PER_SHARE * BigInt(lotCount) : 0n;
  const coveredSats = feeSats + anchorSats;
  // Round upward so vouchers cover the full two-transaction fee and configured anchor principal.
  const vouchers = (coveredSats + VOUCHER_FEE_COVER_SATS - 1n) / VOUCHER_FEE_COVER_SATS;
  return vouchers > 1n ? vouchers : 1n;
}
// Exact integer tick label in sats/ZSAT; the same value is enforced by the network config.
export const OPENING_PRICE_FALLBACK_SATS_PER_ZSAT = 10;
export const OPENING_PRICE_POLICY = "last_minted_stage_unit_price";
// SHA-256 of each key's canonical JSON (object keys sorted, no whitespace): the form wallets compare a status
// view's key against (rules/protocol-destinations.mjs). check:verification-keys keeps both pins in step.
export const VERIFICATION_KEY_CANONICAL_SHA256 = Object.freeze({
  claimOwner: "bc9dc8380f5987d910743ac76693a540823ffa0c692330cf27377e23fc56192a",
  transfer2x2Referral: "ecc73a8ce32a4c080f0b7d2bc4899fc8bc9117f2e29df35cba9393978835c159",
});
// The pay-to-anchor marker output every protocol carrier transaction includes.
export const P2A_MARKER_SCRIPT_HEX = "51024e73";
// Mainnet's proof keys come from the launch ceremony, whose pin step (ceremony/pin.mjs) fills in this block and the one
// in params/verification-key-files.mjs. The table above is for the development keys of regtest and signet and never
// changes with it. An empty value means not pinned yet: a mainnet node, replay or wallet refuses to run
// (params/mainnet-launch-guard.mjs).
export const MAINNET_VERIFICATION_KEY_CANONICAL_SHA256 = Object.freeze({
  claimOwner: "",
  transfer2x2Referral: "",
});
// The same for the rehearsal's own keys. The project made them alone, so it could forge proofs with them: they are for
// the rehearsal, whose tokens are worth nothing, and the launch guard refuses them on mainnet.
export const REHEARSAL_VERIFICATION_KEY_CANONICAL_SHA256 = Object.freeze({
  claimOwner: "875a4dad4c4234216c7146bd47b729f8a748a1c72ca22e13932f3a12fe98f854",
  transfer2x2Referral: "da7a2540284dc625cabb4bb64b2dd5e3fd8ca6570c7be9cf553ba7ff48dfcac3",
});
// The set of proof keys each network uses.
export const NETWORK_PROOF_KEY_SET = Object.freeze({
  mainnet: "mainnet",
  regtest: "development",
  signet: "development",
  rehearsal: "rehearsal",
});
const VERIFICATION_KEY_CANONICAL_SHA256_BY_SET = Object.freeze({
  development: VERIFICATION_KEY_CANONICAL_SHA256,
  rehearsal: REHEARSAL_VERIFICATION_KEY_CANONICAL_SHA256,
  mainnet: MAINNET_VERIFICATION_KEY_CANONICAL_SHA256,
});
// Networks that launch with mainnet's rules: mainnet and its rehearsal.
const MAINNET_RULE_NETWORKS = Object.freeze(["mainnet", "rehearsal"]);
export function hasMainnetRules(network) {
  return MAINNET_RULE_NETWORKS.includes(assertSupportedNetwork(network));
}
/** SHA-256 of each consensus key's canonical JSON, for one network. */
export function verificationKeyCanonicalSha256For(network) {
  return VERIFICATION_KEY_CANONICAL_SHA256_BY_SET[NETWORK_PROOF_KEY_SET[assertSupportedNetwork(network)]];
}
// Transfer-circuit note derivation. The nullifier tag and output-rho domain are also fixed constants in
// circuits/transfer2x2-referral.circom; a test asserts that both copies agree.
// Depth of the unified note tree; transfer2x2-referral.circom fixes the same depth.
export const NOTE_TREE_DEPTH = 32;
export const TRANSFER_NULLIFIER_TAG = 7n;
export const TRANSFER_DUMMY_INPUT_SECRET_DOMAIN = 0x5a53415444554d4d595f534543524554n;
export const TRANSFER_DUMMY_INPUT_RHO_DOMAIN = 0x5a53415444554d4d595f52484fn;
// Audit M1 (2026-10-30): output rho = Poseidon(TRANSFER_RHO_OUT_DOMAIN, nf0, nf1, index), so outputs of distinct
// spends can never share a rho (and therefore a nullifier). Next value after the five note rho domains.
export const TRANSFER_RHO_OUT_DOMAIN = 6508617716810206809n;
// Refund note rho domain: rho = Poseidon(REFUND_RHO_DOMAIN, ...) for a lot refunded to its seller. The same value on
// every network; config.market.refund_rho_domain must equal it.
export const REFUND_RHO_DOMAIN = 6508617716810206805n;
// Market buyer and unstake-return note rho domains are fixed across supported networks.
export const BUY_RHO_DOMAIN = 6508617716810206806n;
export const UNSTAKE_RHO_DOMAIN = 6508617716810206807n;
// MINT and CLAIM note rho domains. The rules read them from the config, which must equal these values
// (params/market-config.mjs): a node with another value would derive other notes and leave the chain.
export const MINT_RHO_DOMAIN = 6508617716810206804n;
export const CLAIM_RHO_DOMAIN = 6508617716810206808n;
export const MIN_STAKE_ATOMIC = 10_000_000_000_000n;
const MAINNET_MARKET_PARAMETERS = Object.freeze({
  noReferrerPayoutScriptHex: "",
  minimumStakeAtomic: MIN_STAKE_ATOMIC,
  minimumNodes: 10,
  openFallbackDelayBlocks: 1_008,
  fallbackMinimumNodes: 1,
  marketWarmupBlocks: 144,
});
export const NETWORK_MARKET_PARAMETERS = Object.freeze({
  regtest: Object.freeze({
    noReferrerPayoutScriptHex: "51209e3da9e7034f292933c7d6f69d3fb2d11a6804675fe07b348fe73359f7818b60",
    minimumStakeAtomic: MIN_STAKE_ATOMIC,
    minimumNodes: 10,
    openFallbackDelayBlocks: 1_008,
    fallbackMinimumNodes: 1,
    marketWarmupBlocks: 144,
  }),
  signet: Object.freeze({
    noReferrerPayoutScriptHex: "5120b0980e4568144e25d8d9482b8e6c742972ae026719d8b837b148afc9cc1ad240",
    minimumStakeAtomic: 100_000_000_000n,
    minimumNodes: 10,
    openFallbackDelayBlocks: 144,
    fallbackMinimumNodes: 1,
    marketWarmupBlocks: 36,
  }),
  mainnet: MAINNET_MARKET_PARAMETERS,
  rehearsal: Object.freeze({
    ...MAINNET_MARKET_PARAMETERS,
    noReferrerPayoutScriptHex: "51207c92a1bed2c5748e4d92b448bf42c194e275341c176e41d4bf52a8380de5d09b",
  }),
});
// Project decision: the minimum stake is a fixed amount per network and changes only through a protocol upgrade (no
// price feed). A STAKE must meet the value of the rule version active at its height (ENCODING.md "Minimum stake by
// rule version"). Each network's genesis entry is NETWORK_MARKET_PARAMETERS[network].minimumStakeAtomic; an upgrade
// that changes a value adds its version here. Node validity never re-reads the minimum, so a stake registered earlier
// stays valid after a change.
const MIN_STAKE_ATOMIC_BY_RULE_VERSION = Object.freeze(
  Object.fromEntries(
    Object.entries(NETWORK_MARKET_PARAMETERS).map(([network, parameters]) => [
      network,
      new Map([
        [GENESIS_RULE_VERSION, parameters.minimumStakeAtomic],
        [2, parameters.minimumStakeAtomic],
        [3, parameters.minimumStakeAtomic],
        [4, parameters.minimumStakeAtomic],
      ]),
    ]),
  ),
);
for (const [network, table] of Object.entries(MIN_STAKE_ATOMIC_BY_RULE_VERSION)) {
  for (let ruleVersion = GENESIS_RULE_VERSION; ruleVersion <= MAX_SUPPORTED_RULE_VERSION; ruleVersion += 1) {
    if (!table.has(ruleVersion)) {
      throw new Error(`${network} minimum stake table has no entry for supported rule version ${ruleVersion}`);
    }
  }
}

export function minimumStakeAtomicForRuleVersion(network, ruleVersion) {
  const table = Object.hasOwn(MIN_STAKE_ATOMIC_BY_RULE_VERSION, String(network))
    ? MIN_STAKE_ATOMIC_BY_RULE_VERSION[network]
    : undefined;
  if (table === undefined) throw ruleVersionTableError(`no minimum stake table for network ${network}`);
  const minimumAtomic = table.get(ruleVersion);
  if (minimumAtomic === undefined)
    throw ruleVersionTableError(`no ${network} minimum stake for rule version ${ruleVersion}`);
  return minimumAtomic;
}

export function assertSupportedNetwork(network, message = "config.protocol.network must name a supported network") {
  if (
    typeof network !== "string" ||
    !Object.hasOwn(NETWORK_MINT_PARAMETERS, network) ||
    !Object.hasOwn(NETWORK_MARKET_PARAMETERS, network)
  ) {
    throw new TypeError(message);
  }
  return network;
}
export const STATUS_DIGEST_INTERVAL_BLOCKS = 144;
export const PRICE_EVAL_INTERVAL_BLOCKS = 6;
export const PRICE_MIN_SALES_FOR_ADJUSTMENT = 3;
export const PRICE_NO_BUYER_TIMEOUT_BLOCKS = 36;
export const CANONICAL_BUY_ENCODING_VERSION = 3;

// M3 upgrade signaling and wallet quiet-period parameters, specified by spec-upgrade-safety.md v0.3.
export const NORMAL_SIGNAL_BLOCKS = 1_008;
export const NORMAL_ACTIVATION_DELAY = 1_008;
export const NORMAL_THRESHOLD_BPS = 9_000;
export const EMERGENCY_SIGNAL_BLOCKS = 144;
export const EMERGENCY_ACTIVATION_DELAY = 144;
export const EMERGENCY_THRESHOLD_BPS = 7_500;
export const QUIET_PERIOD_BLOCKS = 12;
// spec-upgrade-safety.md v0.4: one-week cooldown after a proposal failure.
export const PROPOSAL_FAILURE_COOLDOWN_BLOCKS = 1_008;
export const EMERGENCY_PROPOSAL_FAILURE_COOLDOWN_BLOCKS = 1_008;
export const MAX_CONCURRENT_PROPOSALS_PER_LANE = 8;
export const EMERGENCY_MAX_CONCURRENT_PROPOSALS = 8;

// B1 upgrade-rule v3 (project decision): during the guardian period only the genesis anchor node (the
// official node, identified by its stake's nodeSignPk) decides a proposal; after it, a proposal locks in only when
// at least MIN_VALID_NODES_TO_LOCK_IN valid nodes exist and the lane threshold of active stakes agrees.
// The guardian period runs from the mint start height to the sold-out height plus about six months, and never past
// the hard cap counted from the start height. A mint that times out without selling out (or sells out exactly at the
// timeout height) keeps the guardian until that cap.
export const UPGRADE_GUARDIAN_BLOCKS_AFTER_SOLD_OUT = 26_280;
export const UPGRADE_GUARDIAN_MAX_BLOCKS_FROM_START = 78_840;
export const MIN_VALID_NODES_TO_LOCK_IN = 10;
const MAINNET_UPGRADE_PARAMETERS = Object.freeze({
  guardianEnabled: true,
  anchorNodeSignPkHex: "", // FROZEN_BEFORE_MINT: the mainnet launch guard refuses an empty anchor key.
  guardianBlocksAfterSoldOut: UPGRADE_GUARDIAN_BLOCKS_AFTER_SOLD_OUT,
  guardianMaxBlocksFromStart: UPGRADE_GUARDIAN_MAX_BLOCKS_FROM_START,
  minValidNodesToLockIn: MIN_VALID_NODES_TO_LOCK_IN,
});
export const NETWORK_UPGRADE_PARAMETERS = Object.freeze({
  // Regtest keeps the v0.4 stake-vote rule so the frozen M3/M4 fixture chains and their roots stay reproducible.
  regtest: Object.freeze({
    guardianEnabled: false,
    anchorNodeSignPkHex: null,
    guardianBlocksAfterSoldOut: 0,
    guardianMaxBlocksFromStart: 0,
    minValidNodesToLockIn: 0,
  }),
  signet: Object.freeze({
    guardianEnabled: true,
    // x-only public key of the official signet node's DIGEST signing key (deploy thread 2026-11-11; the key is
    // kept across signet resets). An empty value matches no stake, so every guardian-period proposal would fail.
    anchorNodeSignPkHex: "24fbbac81b1550b91f3928140b0da887f8b8752e96c86f10e53e5177d5c7318d",
    guardianBlocksAfterSoldOut: UPGRADE_GUARDIAN_BLOCKS_AFTER_SOLD_OUT,
    guardianMaxBlocksFromStart: UPGRADE_GUARDIAN_MAX_BLOCKS_FROM_START,
    minValidNodesToLockIn: MIN_VALID_NODES_TO_LOCK_IN,
  }),
  mainnet: MAINNET_UPGRADE_PARAMETERS,
  rehearsal: Object.freeze({
    ...MAINNET_UPGRADE_PARAMETERS,
    anchorNodeSignPkHex: "d7d5f29e5f07bd6aef9b9e0aa3cce7689816e4abcfee1312dfe17fe8da6206e6",
  }),
});

/**
 * Last block height (inclusive) of the upgrade guardian period, or null when the network has no guardian period.
 * `mintSoldOutHeight` is null while the mint has not sold out.
 */
export function upgradeGuardianEndHeight(network, { mintStartHeight, mintSoldOutHeight = null }) {
  const parameters = NETWORK_UPGRADE_PARAMETERS[assertSupportedNetwork(network)];
  if (!parameters.guardianEnabled) return null;
  if (!Number.isSafeInteger(mintStartHeight) || mintStartHeight < 0) {
    throw new RangeError("mintStartHeight must be a nonnegative block height");
  }
  const hardCap = mintStartHeight + parameters.guardianMaxBlocksFromStart;
  if (mintSoldOutHeight === null || mintSoldOutHeight === undefined) return hardCap;
  if (!Number.isSafeInteger(mintSoldOutHeight) || mintSoldOutHeight < mintStartHeight) {
    throw new RangeError("mintSoldOutHeight must be at or after mintStartHeight");
  }
  const afterSoldOut = mintSoldOutHeight + parameters.guardianBlocksAfterSoldOut;
  // consensus-math-allow: selects the earlier of two block heights.
  return Math.min(hardCap, afterSoldOut);
}

/** True when a proposal finalized at `height` is decided by the anchor node alone. */
export function isInUpgradeGuardianPeriod(network, height, mintContext) {
  if (!Number.isSafeInteger(height) || height < 0) throw new TypeError("height must be a nonnegative integer");
  const endHeight = upgradeGuardianEndHeight(network, mintContext);
  return endHeight !== null && height >= mintContext.mintStartHeight && height <= endHeight;
}
