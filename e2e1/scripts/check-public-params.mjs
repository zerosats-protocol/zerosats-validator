import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { isMainModule } from "../node-api/is-main-module.mjs";

// These parameters support implementation details and are intentionally excluded from the stable frontend API.
export const INTERNAL_ONLY_CONSENSUS_PARAMS = Object.freeze({
  NODE_ASSIGNMENT_DOMAIN: "The core LIST assignment rule owns this hash domain; frontend callers use the rule.",
  CIRCUIT_ASSET_ID: "The launch guard compares each network's asset id with it; nothing outside the core needs it.",
  POSEIDON_FULL_ROUNDS: "The frontend consumes the generated Poseidon implementation, not its circuit tuning.",
  POSEIDON_SBOX_POWER: "The frontend consumes the generated Poseidon implementation, not its circuit tuning.",
  POSEIDON_PARTIAL_ROUNDS_BY_INPUT_COUNT:
    "The frontend consumes the generated Poseidon implementation, not its circuit tuning.",
  MINT_KEY_SCAN_GAP_LIMIT:
    "Wallet key scanning uses its dedicated wallet API rather than the consensus parameter surface.",
  MAX_MINT_KEY_INDEX: "This is an internal MINT key scan bound and is not part of the frontend parameter API.",
  MINT_STAGE_UNIT_PRICES_SATS_PER_ZSAT: "Stage prices are exposed through the typed mint economics view.",
  UNSTAKE_DELAY_BLOCKS: "This state transition delay is consumed by node and replay implementations only.",
  PRICE_TICK_SCALE_BASE: "This is an implementation scale used by the price tick calculation.",
  PRICE_TICK_HIGH_SEGMENT_MULTIPLIER: "This is an implementation detail of high-segment price tick sizing.",
  PRICE_TICK_ENTRY_INTERVAL_DIVISOR: "This is an implementation detail of price tick interval construction.",
  MIN_REFERRAL_QUALIFYING_BUY_SATS:
    "Referral qualification is exposed through status rules, not a standalone frontend constant.",
  MAX_SUPPORTED_RULE_VERSION: "Upgrade enforcement consumes this validator boundary internally.",
  P2A_MARKER_SATS: "The carrier builder owns marker output construction and its internal amount.",
  MAX_BUYER_KEY_INDEX:
    "Wallet key index validation is exposed through wallet functions, not its internal integer bound.",
  MAX_VIEW_KEY_SCAN_RANGE: "Wallet scanning enforces this internal resource limit through its public scan function.",
  MAX_REFUND_KEY_SCAN_RANGE:
    "Refund scanning enforces this resource limit; wallets read it from ./wallet-api and ./wallet-browser instead.",
  MAX_KNOWN_NOTE_ROOT_AGE_BLOCKS: "The validator uses this internal note-root retention bound.",
  MARKET_UNDO_WINDOW_BLOCKS: "Node replay and rollback own this internal state retention parameter.",
  LISTING_HEIGHT_PREDICTION_OFFSET_BLOCKS: "Wallet status views use this internal offset to anticipate LIST inclusion.",
  MAX_MARKET_PAYLOAD_NESTING_DEPTH: "The canonical payload parser enforces this internal recursion bound.",
  MAX_MARKET_OBJECT_FIELDS: "The canonical payload parser enforces this internal field-count bound.",
  SELLER_FEE_BPS: "The protocol's seller share is expressed through the public payout and fee rules.",
  MARKET_CARRIER_COMMIT_SATS: "The carrier encoder owns this internal fixed output amount.",
  FULL_PRIVACY_LIST_ENABLED:
    "This implementation switch is consumed by wallet fee policy and is not a frontend setting.",
  FULL_PRIVACY_LIST_COVERS_ANCHORS:
    "This implementation switch is consumed by wallet fee policy and is not a frontend setting.",
  RELAY_QUOTE_TTL_MILLISECONDS: "Relay quote expiry is enforced by the relay service and is not consensus policy.",
  RELAY_QUOTE_DEFAULT_MAX_CONCURRENT: "Relay concurrency is enforced by the relay service and is not consensus policy.",
  RELAY_QUOTE_RATE_LIMIT_PER_MINUTE:
    "Relay rate limiting is enforced by the relay service and is not consensus policy.",
  VOUCHER_BUY_RHO_DOMAIN: "Voucher rho derivation is encapsulated by the core voucher-buy rule.",
  VOUCHER_SETTLEMENT_CONFIRMATIONS:
    "Settlement period heights are exposed through the core voucher-settlement-schedule rule.",
  VOUCHER_SETTLEMENT_MIN_VOUCHERS: "The validator applies this settlement list threshold internally.",
  VOUCHER_SETTLEMENT_MAX_LIST_ENTRIES: "The validator splits settlement lists into parts internally.",
  VOUCHER_SETTLEMENT_LIST_DOMAIN: "Settlement list hashing is encapsulated by the core settlement rule.",
  VOUCHER_SETTLEMENT_RECORD_VERSION: "The validator owns the settlement record format version.",
  PAYOUT_RECORD_PAYLOAD_LENGTH: "The core PAYOUT_RECORD codec owns this fixed record length.",
  PAYOUT_RECORD_BODY_VERSION: "The core PAYOUT_RECORD codec owns this body version.",
  PAYOUT_RECORD_SCRIPT_PREFIX_HEX: "The core PAYOUT_RECORD codec owns this OP_RETURN script form.",
  VOUCHER_SETTLEMENT_EXCLUDED_REASONS: "Settlement records carry these reason codes; the seal rule assigns them.",
  BUY_RHO_DOMAIN: "Buyer note rho derivation is encapsulated by the core market-note rule.",
  UNSTAKE_RHO_DOMAIN: "Unstake return rho derivation is encapsulated by the core node-ledger rule.",
  VERIFICATION_KEY_CANONICAL_SHA256: "Canonical key integrity pins are consumed by validator verification code.",
  P2A_MARKER_SCRIPT_HEX: "The carrier encoder owns this internal output script.",
  MAINNET_VERIFICATION_KEY_CANONICAL_SHA256: "Canonical key pins are read through verificationKeyCanonicalSha256For.",
  REHEARSAL_VERIFICATION_KEY_CANONICAL_SHA256: "Canonical key pins are read through verificationKeyCanonicalSha256For.",
  NETWORK_PROOF_KEY_SET:
    "The per-network key and proving file lookups apply it; callers name a network, not a key set.",
  MINT_RHO_DOMAIN: "MINT note rho derivation is encapsulated by the core mint-note rule.",
  CLAIM_RHO_DOMAIN: "CLAIM note rho derivation is encapsulated by the core claim rule.",
  NOTE_TREE_DEPTH: "The note tree API owns its fixed depth and exposes paths and roots directly.",
  TRANSFER_NULLIFIER_TAG: "The transfer circuit and core transfer rule own this derivation domain.",
  TRANSFER_DUMMY_INPUT_SECRET_DOMAIN: "This circuit-only domain separates dummy input secret derivation.",
  TRANSFER_DUMMY_INPUT_RHO_DOMAIN: "This circuit-only domain separates dummy input rho derivation.",
  TRANSFER_RHO_OUT_DOMAIN: "The core transfer rule encapsulates transaction output rho derivation.",
  CANONICAL_BUY_ENCODING_VERSION: "The market codec owns this encoding version and exposes codec behavior.",
  PROPOSAL_FAILURE_COOLDOWN_BLOCKS:
    "Upgrade voting exposes proposal outcomes without exposing its internal cooldown knob.",
  EMERGENCY_PROPOSAL_FAILURE_COOLDOWN_BLOCKS:
    "Upgrade voting exposes proposal outcomes without exposing its internal cooldown knob.",
  MAX_CONCURRENT_PROPOSALS_PER_LANE: "Upgrade voting enforces lane capacity internally.",
  EMERGENCY_MAX_CONCURRENT_PROPOSALS: "Upgrade voting enforces emergency proposal capacity internally.",
});

function exportedNames(source, expression) {
  return new Set([...source.matchAll(expression)].map((match) => match[1]));
}

function namedReexports(source) {
  const names = new Set();
  const blocks = source.matchAll(/export\s*\{([^}]*)\}\s*from\s*["'][^"']*params\/consensus\.mjs["']/gs);
  for (const block of blocks) {
    const identifiers = block[1].replace(/\/\*[\s\S]*?\*\//g, "").split(",");
    for (const identifier of identifiers) {
      const name = identifier.trim().split(/\s+as\s+/)[0];
      if (/^[A-Z][A-Z0-9_]*$/.test(name)) names.add(name);
    }
  }
  return names;
}

export function checkPublicParams({
  coreSource,
  paramsSource,
  paramsTypesSource,
  browserSource,
  browserTypesSource,
  internalOnly = INTERNAL_ONLY_CONSENSUS_PARAMS,
}) {
  const errors = [];
  const coreConstants = exportedNames(coreSource, /^export const ([A-Z][A-Z0-9_]*)\s*=/gm);
  const publicRuntime = namedReexports(paramsSource);
  for (const name of exportedNames(paramsSource, /^export const ([A-Z][A-Z0-9_]*)\s*=/gm)) {
    publicRuntime.add(name);
  }
  const publicTypes = exportedNames(paramsTypesSource, /^export (?:declare )?const ([A-Z][A-Z0-9_]*)\s*:/gm);
  const browserReexportsParams = /export \* from ["']\.\/consensus-params\.mjs["']/.test(browserSource);
  const browserTypesReexportParams = /export \* from ["']\.\/consensus-params\.mjs["']/.test(browserTypesSource);

  if (!browserReexportsParams) errors.push("consensus-browser.mjs must re-export consensus-params.mjs");
  if (!browserTypesReexportParams)
    errors.push("consensus-browser.d.mts must re-export consensus-params.mjs declarations");

  for (const name of Object.keys(internalOnly)) {
    if (typeof internalOnly[name] !== "string" || internalOnly[name].trim() === "") {
      errors.push(`${name} must have a one-sentence internal-only reason`);
    }
    if (!coreConstants.has(name)) errors.push(`${name} is listed internal-only but is not a core exported constant`);
    if (publicRuntime.has(name)) errors.push(`${name} cannot be both public and internal-only`);
  }

  for (const name of coreConstants) {
    if (internalOnly[name]) continue;
    if (!publicRuntime.has(name)) errors.push(`${name} is missing from consensus-params.mjs and internal-only list`);
    if (!publicTypes.has(name)) errors.push(`${name} is missing from consensus-params.d.mts`);
  }

  return errors;
}

async function main() {
  const e2eRoot = resolve(import.meta.dirname, "..");
  const coreSource = await readFile(resolve(e2eRoot, "../packages/zsat-core/src/params/consensus.mjs"), "utf8");
  const paramsSource = await readFile(resolve(e2eRoot, "src/consensus-params.mjs"), "utf8");
  const paramsTypesSource = await readFile(resolve(e2eRoot, "src/consensus-params.d.mts"), "utf8");
  const browserSource = await readFile(resolve(e2eRoot, "src/consensus-browser.mjs"), "utf8");
  const browserTypesSource = await readFile(resolve(e2eRoot, "src/consensus-browser.d.mts"), "utf8");
  const errors = checkPublicParams({
    coreSource,
    paramsSource,
    paramsTypesSource,
    browserSource,
    browserTypesSource,
  });

  if (errors.length > 0) {
    process.stderr.write(`${errors.join("\n")}\n`);
    process.exitCode = 1;
    return;
  }

  const internalOnlyCount = Object.keys(INTERNAL_ONLY_CONSENSUS_PARAMS).length;
  process.stdout.write(`public parameter check passed: ${internalOnlyCount} internal-only constants documented\n`);
}

if (isMainModule(import.meta.url)) {
  await main();
}
