// Pure helpers live in the browser preview module; wallet-api uses and re-exports that one implementation.
import { amount, fromHex, statusViewReferrer } from "../src/wallet-preview-browser.mjs";
export {
  REFERRER_GRACE_WALLET_MARGIN_BLOCKS,
  amount,
  asSafeInt,
  checkedProtocol,
  feeSatsNumberForVsize,
  fieldElement,
  fromHex,
  LIST_FEE_MARGIN_VSIZE,
  listVoucherCount,
  minimumStakeAtomicForStatus,
  referralBindingKeyFromScriptHex,
  resolveReferral,
  statusViewReferrer,
} from "../src/wallet-preview-browser.mjs";
import { computeHbody } from "../../packages/zsat-core/src/encoding/hbody.mjs";
import { Bytes } from "../../packages/zsat-core/src/encoding/bytes.mjs";
import { feeSatsForVsize } from "../../packages/zsat-core/src/rules/fee-rate.mjs";
import { isAllowedPayoutScriptHex } from "../../packages/zsat-core/src/encoding/script-validation.mjs";
import { payoutScriptConflict } from "../../packages/zsat-core/src/rules/payout-script-roles.mjs";
import { referrerPayoutChangeRejection } from "../../packages/zsat-core/src/rules/referral-grace.mjs";
import { WALLET_FINAL_SEQUENCE, WALLET_RBF_SEQUENCE } from "../../packages/zsat-core/src/params/wallet.mjs";
import { SigHash, Transaction, p2tr } from "@scure/btc-signer";
import { sha256 } from "@noble/hashes/sha2.js";
import { isTick, lotAmountSats, tickDistance } from "../src/price-ticks.mjs";
import {
  bytesHex,
  createCancelPayloadBrowser,
  createDigestPayloadBrowser,
  createListingPayloadBrowser,
  createMultiListingBuyPayloadBrowser,
  createStakePayloadBrowser,
  decodeMarketPayloadBrowser,
  hexBytes,
} from "../src/market-payload-browser.mjs";
import {
  computeClaimPayloadHashBrowser,
  decodeClaimPayloadBrowser,
  encodeClaimPayloadBrowser,
} from "../src/claim-payload-browser.mjs";
import { createMintPayloadV4Browser, decodeMintPayloadV4Browser } from "../src/mint-payload-browser.mjs";
import { quoteMintPayment, unitPriceAtShare } from "../src/mint-pricing.mjs";
import { decodeCanonicalBinaryPayloadBrowser } from "../src/market-payload-browser.mjs";
import { getMintStartHeight } from "../../packages/zsat-core/src/params/consensus.mjs";
import { requireCommitAfterMintStart } from "./mint-start-funding.mjs";
import { TAPROOT_NUMS_KEY } from "../src/taproot-carrier.mjs";

export { TAPROOT_NUMS_KEY };

import {
  decodeGroth16Proof,
  encodeGroth16Proof,
  validateGroth16PublicInputs,
  verifyGroth16,
} from "../src/groth16-proof-binary.mjs";

/** The chain height a status view reports: `height`, or `chain.height` for a /status-plus-chain view. */
export function statusViewHeight(statusView, purpose) {
  const height = statusView?.height ?? statusView?.chain?.height;
  if (!Number.isSafeInteger(height) || height < -1) {
    throw new TypeError(`statusView.height is required to ${purpose}`);
  }
  return height;
}

/** Require a commit broadcast now to confirm at or after the configured network MINT start height. */
export function requirePostMintStartCommit(statusView, label) {
  const network = statusView?.config?.protocol?.network;
  const mintStartHeight = getMintStartHeight(network);
  requireCommitAfterMintStart(statusViewHeight(statusView, "check the MINT start height"), mintStartHeight, label);
}

export function requireStatus(statusView) {
  if (!statusView || typeof statusView !== "object") throw new TypeError("statusView is required");
  if (!statusView.config?.market) throw new TypeError("statusView.config.market is required");
  return statusView.config.market;
}
export function findLot(statusView, listingTxid, lotIndex) {
  const listings = statusView.market?.listings;
  const listing = (Array.isArray(listings) ? listings : []).find(
    (item) => String(item.id ?? item.txid).toLowerCase() === String(listingTxid).toLowerCase(),
  );
  const lot = listing?.lots?.find((item) => item.lotIndex === lotIndex);
  return lot;
}

// The two payout-script lists a status view describes, for payoutScriptConflict (one payout script, one role).
export function statusViewPayoutScripts(statusView) {
  const referrers =
    statusView.referrers instanceof Map
      ? [...statusView.referrers.values()]
      : Object.values(statusView.referrers ?? {});
  const stakes = statusView.nodes?.stakes ?? [];
  return {
    referrerPayoutScripts: referrers.map((referrer) => referrer.payoutScriptHex).filter(Boolean),
    activeStakePayoutScripts: (stakes instanceof Map ? [...stakes.values()] : stakes)
      .filter((stake) => !stake.unstakeCompleted)
      .map((stake) => stake.nodePayoutScriptHex),
  };
}

/** Preflight R3 payout roles at the predicted inclusion height; older status views cannot answer this check. */
export function checkPayoutScriptRole({ statusView, scriptHex, role, ownerId, height }) {
  if (role !== "referrer" && role !== "stake") throw new TypeError(`unknown payout role ${role}`);
  // Without the owner a referrer change cannot be told from a first registration, so the grace rule would be skipped.
  if (role === "referrer" && (ownerId === undefined || ownerId === null)) {
    throw new TypeError("ownerId is required for the referrer role");
  }
  if (height !== undefined && (!Number.isSafeInteger(height) || height < 0)) {
    throw new TypeError("height must be a nonnegative safe integer");
  }
  if (!isAllowedPayoutScriptHex(String(scriptHex))) {
    return { ok: false, code: "INVALID_PAYOUT_SCRIPT", checked: true };
  }
  if (statusView?.referrers == null || statusView?.nodes?.stakes == null) {
    return { ok: null, code: "PAYOUT_ROLES_UNAVAILABLE", checked: false };
  }
  const { ok, code } = evaluatePayoutScriptRole({ statusView, scriptHex, role, ownerId, height });
  return { ok, code, checked: true };
}

/**
 * The R3 role rule the CLAIM and STAKE builders enforce. A missing referrers or stakes list counts as empty, as the
 * builders always have; only the public preflight reports such a status view as unchecked. `reason` is the
 * consensus rejection text the builders throw.
 */
export function evaluatePayoutScriptRole({ statusView, scriptHex, role, ownerId, height }) {
  const script = String(scriptHex).toLowerCase();
  const referrer = role === "referrer" ? statusViewReferrer(statusView, ownerId) : null;
  const currentScript = String(referrer?.payoutScriptHex ?? "").toLowerCase();
  if (role === "referrer" && currentScript === script) {
    return { ok: true, code: null, reason: null };
  }
  const conflict = payoutScriptConflict({ scriptHex: script, newRole: role, ...statusViewPayoutScripts(statusView) });
  if (conflict) {
    const code = role === "referrer" ? "PAYOUT_SCRIPT_IN_USE_BY_STAKE" : "STAKE_PAYOUT_IS_REFERRER_SCRIPT";
    return { ok: false, code, reason: conflict };
  }
  if (role === "referrer" && currentScript) {
    // R3: a CLAIM confirms no earlier than the next block; the core helper owns the inclusive grace boundary.
    const inclusionHeight = height ?? statusViewHeight(statusView, "change a payout script") + 1;
    const rejection = referrerPayoutChangeRejection(referrer, inclusionHeight);
    if (rejection) return { ok: false, code: "REFERRER_PAYOUT_CHANGE_TOO_SOON", reason: rejection };
  }
  return { ok: true, code: null, reason: null };
}

export function psbtInputFromAnchor(listing, lot, requirePresign = true) {
  const source = lot.anchorInput;
  const outpoint = lot.anchorOutpoint;
  const scriptPath =
    source?.tapLeafScript &&
    source?.tapInternalKey &&
    (!requirePresign || (Array.isArray(source.tapScriptSig) && source.tapScriptSig.length > 0));
  const keyPath = source?.tapInternalKey && (source?.tapKeySig || !requirePresign);
  if (!source || !outpoint || !source.witnessUtxo || !(scriptPath || keyPath)) {
    throw new Error(
      `listing ${listing.id} lot ${lot.lotIndex} is missing required Taproot anchor data` +
        (requirePresign ? " or the seller presigned SINGLE|ANYONECANPAY signature" : ""),
    );
  }
  const anchorInput = { ...source };
  // The LIST-time SINGLE|ANYONECANPAY signature only authorizes its matching
  // BUY payout. CANCEL needs a fresh wallet signature over the refund outputs.
  if (!requirePresign) {
    delete anchorInput.tapKeySig;
    delete anchorInput.tapScriptSig;
    delete anchorInput.sighashType;
  }
  return {
    ...anchorInput,
    txid: outpoint.txid,
    index: outpoint.vout,
    ...(requirePresign ? { sighashType: source.sighashType } : {}),
    witnessUtxo: {
      scriptHex: source.witnessUtxo.scriptHex ?? source.witnessUtxo.script?.toString?.("hex"),
      amountSats: source.witnessUtxo.amountSats ?? String(source.witnessUtxo.amount),
    },
    estimatedWitnessBytes: source.estimatedWitnessBytes ?? (source.tapLeafScript ? 150 : 67),
  };
}
export function addOutput(outputs, role, scriptHex, sats, extra = {}) {
  const row = {
    role,
    scriptHex: String(scriptHex).toLowerCase(),
    amountSats: String(sats),
    ...extra,
  };
  fromHex(row.scriptHex, `${role} scriptHex`);
  amount(row.amountSats, `${role} amountSats`);
  outputs.push(row);
  return outputs.length - 1;
}
export function transferHbody(outputs, envelopeHex, ciphertextsHex, relayNodePayoutScriptHex) {
  const noteCiphertext = Bytes.concat(ciphertextsHex.map((hex, index) => Bytes.from(hex, "hex")));
  return computeHbody({
    outputs: outputs.map((output) => ({
      valueSats: output.amountSats ?? output.sats,
      script: Bytes.from(output.scriptHex, "hex"),
    })),
    envelope: Bytes.from(envelopeHex, "hex"),
    noteCiphertext,
    ...(relayNodePayoutScriptHex !== undefined ? { relayNodePayoutScriptHex } : {}),
  }).toString();
}
// Capacity probe: 50 records across four owners serialize to 7,025 bytes, fitting 88 x 80-byte slots.
export const CLAIM_CHUNK_BYTES = 80;
// Deprecated legacy configuration: CLAIM payloads now expose record IDs and are never padded by record count.
export const DEFAULT_CLAIM_PADDING_BUCKETS = Object.freeze([
  { max_records: 1, chunks: 18 },
  { max_records: 5, chunks: 32 },
  { max_records: 20, chunks: 64 },
  { max_records: 50, chunks: 88 },
]);
export function claimChunkCount(recordCount, config) {
  if (!Number.isInteger(recordCount) || recordCount < 1 || recordCount > 50)
    throw new RangeError("CLAIM record count must be 1 to 50");
  const buckets = config?.mint?.claim_padding_buckets ?? DEFAULT_CLAIM_PADDING_BUCKETS;
  if (!Array.isArray(buckets) || !buckets.length) throw new TypeError("CLAIM padding buckets are missing");
  if (buckets.map((item) => item.max_records).join(",") !== "1,5,20,50")
    throw new TypeError("CLAIM padding buckets must cover exactly 1/5/20/50 records");
  const bucket = buckets.find((item) => recordCount <= item.max_records);
  if (!bucket || !Number.isInteger(bucket.chunks) || bucket.chunks < 1 || bucket.chunks > 88) {
    throw new RangeError("CLAIM record count has no valid configured padding bucket");
  }
  return bucket.chunks;
}
export function pushData(bytes) {
  const data = Uint8Array.from(bytes),
    length = data.length;
  if (length === 0) return Uint8Array.of(0);
  if (length <= 75) return Uint8Array.of(length, ...data);
  if (length <= 255) return Uint8Array.of(0x4c, length, ...data);
  if (length <= 520) return Uint8Array.of(0x4d, length & 255, length >>> 8, ...data);
  throw new RangeError("payload push exceeds tapscript limit");
}
export function payloadCarrier(payloadHex, signingPubkeyHex) {
  if (!/^(?:[0-9a-f]{2}){32}$/i.test(signingPubkeyHex))
    throw new TypeError("carrierSigningPubKeyHex must be 32-byte x-only hex");
  const payload = fromHex(payloadHex, "payloadHex");
  const pushes = [];
  for (let i = 0; i < payload.length; i += 520) pushes.push(pushData(payload.slice(i, i + 520)));
  const bodyLength = pushes.reduce((sum, item) => sum + item.length, 0);
  const leaf = new Uint8Array(1 + 32 + 1 + 2 + bodyLength + 1);
  let cursor = 0;
  leaf.set([0x20], cursor++);
  leaf.set(fromHex(signingPubkeyHex, "carrierSigningPubKeyHex"), cursor);
  cursor += 32;
  leaf[cursor++] = 0xac;
  leaf[cursor++] = 0x00;
  leaf[cursor++] = 0x63;
  for (const item of pushes) {
    leaf.set(item, cursor);
    cursor += item.length;
  }
  leaf[cursor] = 0x68;
  return p2tr(hexBytes(TAPROOT_NUMS_KEY, "Taproot NUMS key"), { script: leaf, leafVersion: 0xc0 }, undefined, true);
}
export function claimConfig(statusView) {
  const config = statusView.config;
  if (!config?.mint?.claim_rho_domain) throw new TypeError("statusView.config.mint.claim_rho_domain is required");
  return config;
}

/** Build MINT commit/reveal PSBTs from the selected share count. MINT note keys are
 * created locally by the existing protocol builder and returned only to the caller. */
/**
 * A wallet funding input. Its nSequence comes from walletFundingSequence(operation); a sequence the caller set on the
 * UTXO is not kept.
 */
export function normalizeFundingUtxo(utxo, label, operation = null) {
  const scriptHex = String(utxo.scriptHex ?? utxo.witnessUtxo?.scriptHex ?? "").toLowerCase();
  const amountSats = String(utxo.amountSats ?? utxo.witnessUtxo?.amountSats ?? "");
  fromHex(scriptHex, `${label}.scriptHex`);
  amount(amountSats, `${label}.amountSats`);
  return {
    txid: utxo.txid,
    index: utxo.index ?? utxo.vout,
    witnessUtxo: { scriptHex, amountSats },
    estimatedWitnessBytes: utxo.estimatedWitnessBytes,
    ...(utxo.tapInternalKey !== undefined ? { tapInternalKey: utxo.tapInternalKey } : {}),
    ...(utxo.tapMerkleRoot !== undefined ? { tapMerkleRoot: utxo.tapMerkleRoot } : {}),
    ...(utxo.tapLeafScript !== undefined ? { tapLeafScript: utxo.tapLeafScript } : {}),
    ...(utxo.sighashType !== undefined ? { sighashType: utxo.sighashType } : {}),
    ...walletFundingSequence(operation),
  };
}

// Fable R1: wallet funding inputs signal BIP125 replaceability, except a LIST's. Replacing a LIST commit or reveal
// changes the LIST reveal txid that every seller anchor presignature binds, so a LIST is accelerated only by CPFP.
export function walletFundingSequence(operation = null) {
  return { sequence: operation === "LIST" ? WALLET_FINAL_SEQUENCE : WALLET_RBF_SEQUENCE };
}

/** Assemble a canonical BUY v3 from selected open lots and wallet UTXOs. Every seller,
 * referrer, node, anchor refund and fixed-fee output is derived here and then checked
 * against the decoded payload before a PSBT is returned. */

export { feeSatsForVsize };
