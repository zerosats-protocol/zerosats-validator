import { createPrivateRelaySubmitDraft } from "./relay-draft.mjs";

function relayEndpoint(nodeUrl, path) {
  const base = new URL(nodeUrl);
  if (base.protocol !== "https:" && base.hostname !== "localhost" && base.hostname !== "127.0.0.1") {
    throw new TypeError("relay node URL must use HTTPS outside localhost");
  }
  base.pathname = `${base.pathname.replace(/\/$/, "")}${path}`;
  base.search = "";
  base.hash = "";
  return base.toString();
}

async function postJson(fetchImpl, url, body) {
  if (typeof fetchImpl !== "function") throw new TypeError("browser fetch is required for relay operations");
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  let result;
  try {
    result = await response.json();
  } catch {
    throw Object.assign(new Error(`relay node answered ${response.status} without JSON`), {
      code: "RELAY_BAD_RESPONSE",
    });
  }
  if (!response.ok) {
    const error = new Error(result?.error?.message ?? "relay node rejected the request");
    if (typeof result?.error?.code === "string") error.code = result.error.code;
    throw error;
  }
  return result;
}

/** Request a node-funded quote. Failure is returned to the caller; no self-funded fallback is attempted. */
export function requestRelayQuote({ nodeUrl, operation, outputs, nullifiers, lotCount, fetchImpl = globalThis.fetch }) {
  if (operation !== "TRANSFER" && operation !== "LIST") {
    throw new TypeError("relay operation must be TRANSFER or LIST");
  }
  if (!Array.isArray(outputs) || outputs.length === 0 || !Array.isArray(nullifiers) || nullifiers.length === 0) {
    throw new TypeError("relay quote requires outputs and nullifiers");
  }
  const body = { operation, outputs, nullifiers: nullifiers.map(String) };
  if (operation === "LIST") body.lotCount = lotCount;
  return postJson(fetchImpl, relayEndpoint(nodeUrl, "/relay/quote"), body);
}

/** Release an unused quote before requesting a replacement that may spend the same notes. */
export function cancelRelayQuote({ nodeUrl, quoteId, fetchImpl = globalThis.fetch }) {
  if (typeof quoteId !== "string" || quoteId.length < 1 || quoteId.length > 128) {
    throw new TypeError("relay quote ID must be a nonempty string of at most 128 characters");
  }
  return postJson(fetchImpl, relayEndpoint(nodeUrl, "/relay/cancel"), { quoteId });
}

/**
 * The exact /relay/submit body for a TRANSFER or LIST, checked against the quote: the same function buildTransfer and
 * buildList use when given a relayQuote (relay-draft.mjs), so the voucher formula has one implementation:
 * TRANSFER max(1, ceil(fees / 4000)); LIST max(1, ceil((fees + 330 x lots) / 4000)).
 */
export function buildRelayedTransactionDraft(options) {
  return createPrivateRelaySubmitDraft(options);
}

/** Submit the proof-bound draft; a node rejection is surfaced without changing fee mode. */
export function submitRelayedTransaction({ nodeUrl, draft, fetchImpl = globalThis.fetch }) {
  if (!draft || typeof draft.quoteId !== "string" || !draft.quoteId) {
    throw new TypeError("relay draft with quoteId is required");
  }
  return postJson(fetchImpl, relayEndpoint(nodeUrl, "/relay/submit"), draft);
}
