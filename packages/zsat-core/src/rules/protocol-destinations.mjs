// W4 (wallet review 2026-10-31): payment destinations and verification keys come only from the built-in network
// parameters. A status view from a remote node is compared against them and never used as the source, so a
// dishonest node cannot redirect a MINT payment or swap a verification key. Pure: browser entry safe.
import { sha256 } from "@noble/hashes/sha2.js";
import { bitcoinAddressToScriptHex } from "../encoding/bitcoin-address.mjs";
import { isAllowedPayoutScriptHex } from "../encoding/script-validation.mjs";
import {
  CIRCUIT_ASSET_ID,
  NETWORK_MARKET_PARAMETERS,
  NETWORK_MINT_PARAMETERS,
  P2A_MARKER_SCRIPT_HEX,
  REFUND_RHO_DOMAIN,
  assertSupportedNetwork,
  verificationKeyCanonicalSha256For,
} from "../params/consensus.mjs";

export const STATUS_VIEW_MISMATCH = "STATUS_VIEW_MISMATCH";
export const STATUS_PROTOCOL_MISSING = "STATUS_PROTOCOL_MISSING";
export const PROTOCOL_VALUE_UNSET = "PROTOCOL_VALUE_UNSET";

export class ProtocolValueError extends Error {
  constructor(code, field, message) {
    super(message);
    this.name = "ProtocolValueError";
    this.code = code;
    this.field = field;
  }
}

function networkParameters(network) {
  assertSupportedNetwork(network);
  return {
    mint: NETWORK_MINT_PARAMETERS[network],
    market: NETWORK_MARKET_PARAMETERS[network],
  };
}

// A value not yet fixed for a network is an empty string in the parameter tables; it reads as null here.
function scriptFromAddress(network, address) {
  return address ? bitcoinAddressToScriptHex(address, network) : null;
}

const destinationsByNetwork = new Map();

export function protocolDestinations(network) {
  if (destinationsByNetwork.has(network)) return destinationsByNetwork.get(network);
  const { mint, market } = networkParameters(network);
  const privacyPayoutScriptHex = market.noReferrerPayoutScriptHex || null;
  if (privacyPayoutScriptHex && !isAllowedPayoutScriptHex(privacyPayoutScriptHex)) {
    throw new TypeError(`no-referrer payout script is not an allowed payout type for ${network}`);
  }
  const destinations = Object.freeze({
    treasuryScriptHex: scriptFromAddress(network, mint.treasuryAddress),
    voucherPayoutScriptHex: scriptFromAddress(network, mint.voucherPoolAddress),
    voucherHotPayoutScriptHex: scriptFromAddress(network, mint.voucherHotPayoutAddress),
    privacyPayoutScriptHex,
    noReferrerPayoutScriptHex: privacyPayoutScriptHex,
    p2aScriptHex: P2A_MARKER_SCRIPT_HEX,
  });
  destinationsByNetwork.set(network, destinations);
  return destinations;
}

// Every script the protocol itself pays (treasury, voucher wallets, the no-referrer payout, the P2A marker). A referrer
// payout script may never be one of them ("btc-10pct": registration refuses it, and a MINT whose referrer scripts meet
// one treats the referrer as invalid). Values a network has not fixed yet are left out.
export function protocolScriptSet(network) {
  const destinations = protocolDestinations(network);
  return new Set(
    [
      destinations.treasuryScriptHex,
      destinations.voucherPayoutScriptHex,
      destinations.voucherHotPayoutScriptHex,
      destinations.noReferrerPayoutScriptHex,
      destinations.p2aScriptHex,
    ]
      .filter(Boolean)
      .map((script) => String(script).toLowerCase()),
  );
}

// The value a wallet builds with; a value the network has not fixed yet stops construction.
export function requireProtocolDestination(network, field) {
  const value = protocolDestinations(network)[field];
  if (value === null || value === undefined) {
    throw new ProtocolValueError(PROTOCOL_VALUE_UNSET, field, `${field} is not set for ${network} yet`);
  }
  return value;
}

// Verification keys are compared by SHA-256 of their canonical JSON (object keys sorted, no whitespace), so the
// result does not depend on how a node serialised the key.
// A Groth16 key nests a few levels; anything deeper or not plain JSON data cannot be a verification key.
const MAX_KEY_DEPTH = 8;

function canonicalJson(value, depth = 0) {
  if (depth > MAX_KEY_DEPTH) throw new TypeError("verification key nests too deeply");
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item, depth + 1)).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key], depth + 1)}`).join(",")}}`;
  }
  const isJsonScalar =
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value));
  if (!isJsonScalar) throw new TypeError("verification key holds a value that is not JSON data");
  return JSON.stringify(value);
}

const keyDigests = new WeakMap();

export function canonicalVerificationKeySha256(key) {
  if (key !== null && typeof key === "object" && keyDigests.has(key)) return keyDigests.get(key);
  const digest = sha256(new TextEncoder().encode(canonicalJson(key)));
  const hex = [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  if (key !== null && typeof key === "object") keyDigests.set(key, hex);
  return hex;
}

function keyMatchesPin(key, pinnedName, network) {
  try {
    return canonicalVerificationKeySha256(key) === verificationKeyCanonicalSha256For(network)[pinnedName];
  } catch {
    // A key that cannot be hashed is reported as a mismatch of its field, like any other wrong key.
    return false;
  }
}

function mismatch(field) {
  return new ProtocolValueError(STATUS_VIEW_MISMATCH, field, `statusView ${field} differs from the protocol value`);
}

const SCRIPT_FIELDS = Object.freeze([
  ["config.mint.treasury_script", (config) => config?.mint?.treasury_script, "treasuryScriptHex"],
  ["config.mint.voucher_payout_script", (config) => config?.mint?.voucher_payout_script, "voucherPayoutScriptHex"],
  ["config.mint.voucher_pool_script", (config) => config?.mint?.voucher_pool_script, "voucherPayoutScriptHex"],
  [
    "config.mint.voucher_hot_payout_script",
    (config) => config?.mint?.voucher_hot_payout_script,
    "voucherHotPayoutScriptHex",
  ],
  [
    "config.market.no_referrer_payout_script",
    (config) => config?.market?.no_referrer_payout_script,
    "noReferrerPayoutScriptHex",
  ],
  ["config.mint.p2a_marker_script", (config) => config?.mint?.p2a_marker_script, "p2aScriptHex"],
  ["config.market.p2a_marker_script", (config) => config?.market?.p2a_marker_script, "p2aScriptHex"],
]);

// Keys a status view may carry, and the pinned key each must equal (LIST, STAKE and TRANSFER share one circuit).
const KEY_FIELDS = Object.freeze([
  ["proofKeys.claimOwner", (view) => view.proofKeys?.claimOwner, "claimOwner"],
  ["config.proof_keys.claim_owner", (view) => view.config?.proof_keys?.claim_owner, "claimOwner"],
  ["config.claim_owner_verification_key", (view) => view.config?.claim_owner_verification_key, "claimOwner"],
  ["proofKeys.listing", (view) => view.proofKeys?.listing, "transfer2x2Referral"],
  ["proofKeys.stake", (view) => view.proofKeys?.stake, "transfer2x2Referral"],
  ["proofKeys.transfer", (view) => view.proofKeys?.transfer, "transfer2x2Referral"],
  ["config.proof_keys.listing", (view) => view.config?.proof_keys?.listing, "transfer2x2Referral"],
  ["config.proof_keys.stake", (view) => view.config?.proof_keys?.stake, "transfer2x2Referral"],
  ["config.proof_keys.transfer", (view) => view.config?.proof_keys?.transfer, "transfer2x2Referral"],
  ["config.listing_verification_key", (view) => view.config?.listing_verification_key, "transfer2x2Referral"],
  ["config.stake_verification_key", (view) => view.config?.stake_verification_key, "transfer2x2Referral"],
  ["config.transfer_verification_key", (view) => view.config?.transfer_verification_key, "transfer2x2Referral"],
]);

/**
 * The check for a node's /status response itself. A node cannot skip it by leaving fields out: the response must
 * name the wallet's network and carry its protocol envelope, and every value in it must equal the built-in one.
 */
export function assertNodeStatusMatchesProtocol(nodeStatus, network) {
  if (nodeStatus?.network !== network) {
    throw new ProtocolValueError(STATUS_VIEW_MISMATCH, "network", `node status is not for ${network}`);
  }
  if (nodeStatus.protocol === undefined || nodeStatus.protocol === null) {
    throw new ProtocolValueError(STATUS_PROTOCOL_MISSING, "protocol", "node status carries no protocol envelope");
  }
  assertStatusViewMatchesProtocol(nodeStatus, network);
}

/**
 * Throws ProtocolValueError { code: STATUS_VIEW_MISMATCH, field } for the first status view field that differs from
 * the protocol value; fields the status view does not carry are not compared. The frontend runs this on every node
 * it queries.
 */
export function assertStatusViewMatchesProtocol(statusView, network) {
  const destinations = protocolDestinations(network);
  const reportedProtocol = statusView?.protocol;
  // Config fragments used by local builders are not node /status responses. A real node status always identifies
  // its network, so its protocol envelope is mandatory before wallet construction can use that response.
  const isNodeStatus = typeof statusView?.network === "string";
  if (isNodeStatus && (reportedProtocol === undefined || reportedProtocol === null)) {
    throw new ProtocolValueError(STATUS_PROTOCOL_MISSING, "protocol", "statusView.protocol is required");
  }
  if (reportedProtocol !== undefined && reportedProtocol !== null) {
    for (const field of [
      "treasuryScriptHex",
      "voucherPayoutScriptHex",
      "privacyPayoutScriptHex",
      "noReferrerPayoutScriptHex",
    ]) {
      if (reportedProtocol[field] !== destinations[field]) throw mismatch(`protocol.${field}`);
    }
    if (reportedProtocol.refundRhoDomain !== REFUND_RHO_DOMAIN.toString()) {
      throw mismatch("protocol.refundRhoDomain");
    }
    for (const [name, digest] of Object.entries(verificationKeyCanonicalSha256For(network))) {
      // An empty digest is not pinned yet, so nothing a node reports can match it.
      if (digest === "" || reportedProtocol.proofKeySha256?.[name] !== digest) {
        throw mismatch(`protocol.proofKeySha256.${name}`);
      }
    }
  }
  const config = statusView?.config;
  // The network is the caller's own setting; a view describing another network is a mismatch, not a new table.
  const viewNetwork = config?.protocol?.network;
  if (viewNetwork !== undefined && viewNetwork !== network) throw mismatch("config.protocol.network");
  // A MINT names the asset id of the view's config; with another one it would be invalid and its bitcoin lost.
  const viewAssetId = config?.protocol?.asset_id;
  if (viewAssetId !== undefined && viewAssetId !== CIRCUIT_ASSET_ID) {
    throw mismatch("config.protocol.asset_id");
  }
  for (const [field, read, protocolField] of SCRIPT_FIELDS) {
    const value = read(config);
    // A value the network has not fixed yet cannot be compared; builders refuse it through requireProtocolDestination.
    if (value === undefined || value === null || destinations[protocolField] === null) continue;
    if (String(value).toLowerCase() !== destinations[protocolField]) throw mismatch(field);
  }
  for (const [field, read, pinnedName] of KEY_FIELDS) {
    const key = read(statusView ?? {});
    if (key === undefined || key === null) continue;
    if (!keyMatchesPin(key, pinnedName, network)) throw mismatch(field);
  }
}
