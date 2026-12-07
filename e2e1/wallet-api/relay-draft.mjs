import {
  FULL_PRIVACY_LIST_ENABLED,
  MAX_LIST_LOTS,
  requiredFullPrivateListVouchers,
  requiredVouchers,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { feeSatsForVsize } from "../../packages/zsat-core/src/rules/fee-rate.mjs";
import { payloadHbodyMatches } from "../../packages/zsat-core/src/state/market-payload-validation.mjs";
import { normalizeRelayOutputs, relayPayoutScriptFor, validateProtocolRelayOutputs } from "./relay-rules.mjs";

function normalizeOutputs(outputs, label) {
  return normalizeRelayOutputs(outputs, label);
}

function equalOutputs(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function voucherCountForQuote(quote) {
  if (!Number.isSafeInteger(quote.commit?.vsize) || quote.commit.vsize < 1) {
    throw new TypeError("relay quote commit vsize is invalid");
  }
  if (!Number.isSafeInteger(quote.reveal?.vsize) || quote.reveal.vsize < 1) {
    throw new TypeError("relay quote reveal vsize is invalid");
  }
  const totalVsize = quote.commit.vsize + quote.reveal.vsize;
  if (quote.totalVsize !== totalVsize) throw new TypeError("relay quote total vsize is inconsistent");
  if (
    BigInt(quote.commit.feeSats) !== feeSatsForVsize(quote.feeRateSatPerVb, quote.commit.vsize) ||
    BigInt(quote.reveal.feeSats) !== feeSatsForVsize(quote.feeRateSatPerVb, quote.reveal.vsize)
  ) {
    throw new TypeError("relay quote fee does not match its rate and phase vsize");
  }
  if (quote.operation === "LIST") {
    return requiredFullPrivateListVouchers(totalVsize, quote.feeRateSatPerVb, quote.lotCount);
  }
  if (quote.operation !== "TRANSFER") throw new TypeError("relay quote operation must be TRANSFER or LIST");
  return requiredVouchers(totalVsize, quote.feeRateSatPerVb);
}

export function createPrivateRelayQuoteRequest({
  operation,
  outputs,
  estimatedCommitVsize,
  estimatedRevealVsize,
  lotCount,
  nullifiers,
}) {
  if (operation !== "TRANSFER" && operation !== "LIST") {
    throw new TypeError("operation must be TRANSFER or LIST");
  }
  if (operation === "LIST" && !FULL_PRIVACY_LIST_ENABLED) {
    throw new RangeError("full-private LIST is disabled");
  }
  if (!Array.isArray(nullifiers) || nullifiers.length < 1 || nullifiers.length > 2) {
    throw new TypeError("nullifiers must contain one or two note nullifiers");
  }
  const request = {
    operation,
    outputs: validateProtocolRelayOutputs(operation, normalizeOutputs(outputs, "outputs"), lotCount),
    nullifiers: nullifiers.map(String),
  };
  if (operation === "LIST") {
    if (!Number.isSafeInteger(lotCount) || lotCount < 1 || lotCount > MAX_LIST_LOTS) {
      throw new RangeError(`lotCount must be between 1 and ${MAX_LIST_LOTS}`);
    }
    request.lotCount = lotCount;
  }
  return request;
}

export function privateRelayOutputsForProof({ quote, baseOutputs, nowMs }) {
  if (!quote || typeof quote.quoteId !== "string" || !quote.quoteId) {
    throw new TypeError("relay quote is required");
  }
  if (nowMs !== undefined && (!Number.isSafeInteger(nowMs) || nowMs >= quote.expiresAt)) {
    throw new RangeError("relay quote is expired");
  }
  const base = normalizeOutputs(baseOutputs, "baseOutputs");
  const quoted = normalizeOutputs(quote.reveal?.outputs, "quote.reveal.outputs");
  if (quoted.length !== base.length + 1 || !equalOutputs(quoted.slice(0, base.length), base)) {
    throw new TypeError("relay quote outputs do not preserve the requested base outputs");
  }
  return quoted.map((output) => ({
    scriptHex: output.scriptHex,
    sats: BigInt(output.amountSats),
    amountSats: output.amountSats,
  }));
}

export function createPrivateRelaySubmitDraft({
  quote,
  payload,
  payloadHex,
  outputs,
  creditsSpent,
  commitVsize,
  revealVsize,
  nowMs,
}) {
  if (!quote || typeof quote.quoteId !== "string" || !quote.quoteId) {
    throw new TypeError("relay quote is required");
  }
  if (!Number.isSafeInteger(nowMs) || nowMs >= quote.expiresAt) throw new RangeError("relay quote is expired");
  if (quote.operation !== "TRANSFER" && quote.operation !== "LIST") {
    throw new TypeError("relay quote operation must be TRANSFER or LIST");
  }
  if (commitVsize !== quote.commit.vsize || revealVsize !== quote.reveal.vsize) {
    throw new RangeError("final transaction vsize differs from the relay quote");
  }
  const normalizedOutputs = normalizeOutputs(outputs, "outputs");
  const quotedOutputs = normalizeOutputs(quote.reveal.outputs, "quote.reveal.outputs");
  if (!equalOutputs(normalizedOutputs, quotedOutputs)) {
    throw new TypeError("outputs differ from the proof-bound relay quote");
  }
  const expectedScript = relayPayoutScriptFor(quote.operation, payload);
  if (expectedScript !== quote.nodePayoutScriptHex) {
    throw new TypeError("proof payout script differs from the relay node's script");
  }
  if (payload?.type !== quote.operation) throw new TypeError("proof payload type differs from the relay quote");
  if (typeof payloadHex !== "string" || !/^(?:[0-9a-f]{2})+$/i.test(payloadHex)) {
    throw new TypeError("payloadHex must be nonempty even-length hex");
  }
  const hbodyOutputs = normalizedOutputs.map((output) => ({
    scriptHex: output.scriptHex,
    sats: BigInt(output.amountSats),
  }));
  if (!payloadHbodyMatches(payload, hbodyOutputs)) {
    throw new TypeError("proof payload hbody does not bind the quoted outputs");
  }
  const required = voucherCountForQuote(quote);
  if (BigInt(creditsSpent) !== required || String(creditsSpent) !== quote.requiredVouchers) {
    throw Object.assign(new RangeError("creditsSpent does not equal the locally recomputed relay voucher count"), {
      code: "VOUCHERS_INSUFFICIENT",
    });
  }
  if (String(payload.creditsSpent) !== required.toString()) {
    throw Object.assign(
      new RangeError("proof payload creditsSpent differs from the locally recomputed voucher count"),
      {
        code: "VOUCHERS_INSUFFICIENT",
      },
    );
  }
  return {
    quoteId: quote.quoteId,
    operation: quote.operation,
    payload,
    payloadHex: payloadHex.toLowerCase(),
    outputs: normalizedOutputs,
    creditsSpent: required.toString(),
    commitVsize,
    revealVsize,
  };
}
