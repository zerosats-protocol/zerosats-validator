// M5 node data API over node:http. Ten read-only GET endpoints and one relay endpoint. The server keeps no request
// log and no client address; responses carry only chain-derived data. A failing handler answers 500 and the
// process keeps serving.
import { createServer } from "node:http";
import { createClientAddressReader } from "./client-address.mjs";
import { BITCOIND_RPC_TRANSPORT_ERROR } from "./bitcoind-rpc.mjs";
import {
  createPresignStore,
  MAX_PEER_PRESIGN_JSON_BYTES,
  PEER_PRESIGN_BATCH,
  PRESIGN_STORE_FULL,
} from "./presig-store.mjs";
import { LISTING_CLOSED, LISTING_NOT_YET_CONFIRMED, PRESIGN_RATE_LIMITED } from "../src/anchor-presign.mjs";
import { StateProofRequestError } from "../../packages/zsat-core/src/state/state-proof.mjs";
import { OutspendRequestError } from "./outspend.mjs";
import { createMerklePathCache } from "./merkle-path-cache.mjs";
import {
  MAX_LOTS_PER_PAGE,
  MAX_SCAN_BLOCKS_PER_PAGE,
  buyProofView,
  digestsView,
  scanCommitmentView,
  marketLotsView,
  marketPriceView,
  DEFAULT_PRICE_RECORDS_PER_VIEW,
  MAX_PRICE_RECORDS_PER_VIEW,
  merklePathInput,
  mintStageView,
  notesScanView,
  nodesView,
  nodeUpgradeView,
  nullifierView,
  paramsView,
  parseFieldElement,
  stateProofView,
  statusView,
  statusViewRawView,
} from "./views.mjs";
import {
  currentRelayRuleState,
  payloadHeaderAtStart,
  payloadHeadersInRawTransaction,
  quietPeriodRefusal,
  relayRuleRefusal,
} from "./relay-rule-gate.mjs";
import { RELAY_LOSS_BUDGET_REACHED, RELAY_OUTSTANDING_LIMIT } from "./relay-loss-guard.mjs";
import {
  EXPLORER_MAX_BLOCKS,
  EXPLORER_MAX_POINTS,
  explorerBlockView,
  explorerBlocksView,
  explorerSeriesView,
  explorerTransactionView,
} from "./explorer.mjs";

// A standard Bitcoin transaction is at most 400,000 weight units, so at most 400,000 bytes (800,000 hex characters).
export const MAX_RELAY_TX_HEX_CHARS = 800_000;
export const MAX_RELAY_DRAFT_JSON_BYTES = 1_600_000;
// A cancellation carries one quote ID of at most 128 characters.
const MAX_RELAY_CANCEL_JSON_BYTES = 1024;
export const MAX_API_RESPONSE_BYTES = 2_000_000;
// Chain-wide snapshots (status, status-view) and scan pages grow with the chain. They get a larger cap than the small
// endpoints, still below the wallet's own 64 MB read limit, so growth never turns them into a permanent 413.
export const MAX_SNAPSHOT_RESPONSE_BYTES = 32_000_000;
// A repeated request for the same chain state is answered from the serialized text for this long, so request volume
// cannot multiply the work of building and serializing a large response.
const SNAPSHOT_ROUTE_PATHS = new Set(["/status", "/status-view", "/notes/scan"]);
const RESPONSE_CACHE_MS = 1_000;
const RESPONSE_CACHE_ENTRIES = 8;
const RESPONSE_CACHE_MAX_BYTES = 4_000_000;
const RAW_TX_HEX_PATTERN = /^(?:[0-9a-f]{2})+$/;

// Thrown by relayTransaction when the Bitcoin node refuses the transaction; reason is bitcoind's reject reason.
export class RelayRejection extends Error {
  constructor(reason) {
    super(`transaction rejected: ${reason}`);
    this.reason = String(reason);
  }
}

class RequestError extends Error {
  constructor(statusCode, code, message) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

function jsonText(value) {
  return JSON.stringify(value, (key, item) => (typeof item === "bigint" ? item.toString() : item));
}

// The data is public chain state, so any origin may read it; no credentials are accepted.
const CORS_HEADERS = Object.freeze({
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type",
});

// The status code and JSON text an answer is sent with; a body over maxBytes becomes a 413.
function serialize(statusCode, body, maxBytes = MAX_API_RESPONSE_BYTES) {
  const bodyText = jsonText(body);
  if (Buffer.byteLength(bodyText, "utf8") > maxBytes) {
    return {
      statusCode: 413,
      text: jsonText({ error: { code: "RESPONSE_TOO_LARGE", message: "response exceeds the configured size limit" } }),
    };
  }
  return { statusCode, text: bodyText };
}

function sendSerialized(response, { statusCode, text }) {
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...CORS_HEADERS,
  });
  response.end(text);
}

function send(response, statusCode, body, maxBytes) {
  sendSerialized(response, serialize(statusCode, body, maxBytes));
}

// Writes an unexpected failure to the operator's log. Request bodies, keys and credentials are never passed here:
// only the error's own stack (or message), which names code locations and the failing condition.
function internalErrorText(error) {
  if (error instanceof Error) return error.stack ?? `${error.name}: ${error.message}`;
  return String(error);
}

function sendError(response, error, logInternalError) {
  if (error instanceof RequestError) {
    send(response, error.statusCode, {
      error: { code: error.code, message: error.message },
    });
    return;
  }
  logInternalError(`zerosats node: internal error: ${internalErrorText(error)}`);
  // Internal failures are not described to the client; the chain state is unchanged by any read.
  send(response, 500, {
    error: {
      code: "INTERNAL_ERROR",
      message: "the node could not answer this request",
    },
  });
}

export const EXPLORER_REQUESTS_PER_CONNECTION_PER_MINUTE = 60;
export const EXPLORER_REQUESTS_PER_MINUTE = 600;
export const STATE_PROOF_REQUESTS_PER_CONNECTION_PER_MINUTE = 60;
export const STATE_PROOF_REQUESTS_PER_MINUTE = 1_200;
export const OUTSPEND_REQUESTS_PER_CONNECTION_PER_MINUTE = 60;
export const OUTSPEND_REQUESTS_PER_MINUTE = 600;
const RATE_WINDOW_MS = 60_000;

// A fixed one-minute window per connection and one for all connections together; a refusal is a 429 with `code`.
function createRequestRateLimiter({ perConnection, global, code, message }) {
  const connectionWindows = new WeakMap();
  let globalWindow = { startedAt: Date.now(), count: 0 };
  return function enforce(socket) {
    const currentTime = Date.now();
    if (currentTime - globalWindow.startedAt >= RATE_WINDOW_MS) globalWindow = { startedAt: currentTime, count: 0 };
    const connectionWindow = connectionWindows.get(socket);
    const nextConnectionWindow =
      !connectionWindow || currentTime - connectionWindow.startedAt >= RATE_WINDOW_MS
        ? { startedAt: currentTime, count: 0 }
        : connectionWindow;
    if (nextConnectionWindow.count >= perConnection || globalWindow.count >= global) {
      throw new RequestError(429, code, message);
    }
    nextConnectionWindow.count += 1;
    globalWindow.count += 1;
    connectionWindows.set(socket, nextConnectionWindow);
  };
}

const STATE_PROOF_STATUS_CODES = Object.freeze({
  NODE_SYNCING: 503,
  STATE_PROOF_UNAVAILABLE: 503,
  STATE_PROOF_TOO_LARGE: 413,
});

// Maps a state proof request failure to its HTTP status; any other failure stays an internal error.
function stateProofRoute(answer) {
  try {
    return answer();
  } catch (error) {
    if (error instanceof StateProofRequestError) {
      throw new RequestError(STATE_PROOF_STATUS_CODES[error.code] ?? 400, error.code, error.message);
    }
    throw error;
  }
}

function requiredHexParameter(searchParams, name) {
  const text = searchParams.get(name);
  if (text === null || !/^(?:[0-9a-f]{2}){1,80}$/.test(text)) {
    throw new RequestError(400, "STATE_PROOF_BAD_KEY", `${name} must be lowercase hex of 1 to 80 bytes`);
  }
  return text;
}

function optionalFieldElementParameter(searchParams, name) {
  const text = searchParams.get(name);
  if (text === null) return null;
  try {
    return parseFieldElement(text, name);
  } catch {
    throw new RequestError(400, "STATE_PROOF_BAD_KEY", `${name} must be a canonical decimal field element`);
  }
}

function integerParameter(searchParams, name, { minimum, maximum, fallback }) {
  const text = searchParams.get(name);
  if (text === null) return fallback;
  const value = /^[0-9]{1,15}$/.test(text) ? Number(text) : NaN;
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new RequestError(400, "INVALID_PARAMETER", `${name} must be an integer from ${minimum} to ${maximum}`);
  }
  return value;
}

function fieldParameter(text, label) {
  try {
    return parseFieldElement(decodeURIComponent(text), label);
  } catch (error) {
    throw new RequestError(400, "INVALID_PARAMETER", error.message);
  }
}

async function readBody(request, maximumBytes) {
  const chunks = [];
  let byteCount = 0;
  for await (const chunk of request) {
    byteCount += chunk.length;
    if (byteCount > maximumBytes) throw new RequestError(413, "BODY_TOO_LARGE", "request body is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const OUTSPEND_STATUS_CODES = Object.freeze({
  NODE_SYNCING: 503,
  OUTSPEND_BAD_OUTPOINT: 400,
  OUTSPEND_OUT_OF_WINDOW: 404,
  TX_NOT_FOUND: 404,
});

// Maps an outspend or transaction lookup failure to its HTTP status; any other failure stays an internal error.
async function outspendRoute(service, answer) {
  if (!service) throw new RequestError(404, "NOT_FOUND", "this node does not answer outspend lookups");
  try {
    return await answer(service);
  } catch (error) {
    if (error instanceof OutspendRequestError) {
      throw new RequestError(OUTSPEND_STATUS_CODES[error.code] ?? 400, error.code, error.message);
    }
    throw error;
  }
}

function createGetRoutes({
  follower,
  network,
  mintReferralMode,
  proofKeySha256,
  publicApiUrl,
  feeEstimates,
  presignStore,
  getDigestStatus,
  getRelayStatus,
  getPresignForwardingStatus,
  anchorMempool,
  outspendService,
  merklePathCache,
}) {
  const read = (reader) => follower.read(reader);
  return [
    [
      /^\/status$/,
      () =>
        read((snapshot) =>
          statusView(snapshot, {
            network,
            referralMode: mintReferralMode,
            syncStoppedAtHeight: follower.stoppedAtHeight,
            scanAccStoppedAtHeight: follower.scanAccStoppedAtHeight ?? null,
            proofKeySha256,
            publicApiUrl,
            digest: getDigestStatus?.() ?? { state: "disabled" },
            relay: getRelayStatus?.() ?? { state: "disabled" },
            presignForwarding: getPresignForwardingStatus?.() ?? { state: "disabled" },
          }),
        ),
    ],
    [/^\/params$/, () => paramsView({ network, referralMode: mintReferralMode })],
    [
      /^\/outspend\/([0-9a-f]{64})\/([0-9]{1,10})$/,
      (match) => outspendRoute(outspendService, (service) => service.outspend(match[1], Number(match[2]))),
    ],
    [/^\/tx\/([0-9a-f]{64})$/, (match) => outspendRoute(outspendService, (service) => service.transaction(match[1]))],
    [
      /^\/state-proof$/,
      (match, searchParams) =>
        read((snapshot) => stateProofRoute(() => stateProofView(snapshot, searchParams.getAll("item")))),
    ],
    [
      /^\/buy-proof\/([0-9a-f]{64})\/([0-9]{1,4})$/,
      (match, searchParams) =>
        read((snapshot) =>
          stateProofRoute(() =>
            buyProofView(snapshot, {
              listingTxid: match[1],
              lotIndex: Number(match[2]),
              payerScriptHex: requiredHexParameter(searchParams, "payerScriptHex"),
              referrerPk: optionalFieldElementParameter(searchParams, "referrerPk"),
            }),
          ),
        ),
    ],
    [/^\/nodes$/, () => read(nodesView)],
    [
      /^\/status-view$/,
      () =>
        read((snapshot) =>
          statusViewRawView(snapshot, { network, referralMode: mintReferralMode, presignStore, anchorMempool }),
        ),
    ],
    [
      /^\/listings\/([0-9a-f]{64})\/presigs$/,
      (match) =>
        read((snapshot) => ({
          revealTxid: match[1],
          presigs: presignStore.listingPresigns(snapshot, match[1]),
        })),
    ],
    [
      /^\/fees$/,
      () => {
        if (!feeEstimates) throw new RequestError(404, "NOT_FOUND", "this node does not publish fee estimates");
        return feeEstimates();
      },
    ],
    [
      /^\/market\/lots$/,
      (match, searchParams) => {
        const options = {
          minPriceSats: integerParameter(searchParams, "minPrice", {
            minimum: 0,
            maximum: 2 ** 52,
            fallback: null,
          }),
          maxPriceSats: integerParameter(searchParams, "maxPrice", {
            minimum: 0,
            maximum: 2 ** 52,
            fallback: null,
          }),
          offset: integerParameter(searchParams, "offset", {
            minimum: 0,
            maximum: 2 ** 32,
            fallback: 0,
          }),
          limit: integerParameter(searchParams, "limit", {
            minimum: 1,
            maximum: MAX_LOTS_PER_PAGE,
            fallback: 100,
          }),
        };
        return read((snapshot) => marketLotsView(snapshot, { ...options, anchorMempool, network }));
      },
    ],
    [
      /^\/market\/price$/,
      (match, searchParams) => {
        const options = {
          historyFrom: integerParameter(searchParams, "historyFrom", {
            minimum: 0,
            maximum: 2 ** 32,
            fallback: null,
          }),
          historyLimit: integerParameter(searchParams, "historyLimit", {
            minimum: 1,
            maximum: MAX_PRICE_RECORDS_PER_VIEW,
            fallback: DEFAULT_PRICE_RECORDS_PER_VIEW,
          }),
        };
        return read((snapshot) => marketPriceView(snapshot, options));
      },
    ],
    [/^\/mint\/stage$/, () => read((snapshot) => mintStageView(snapshot, { network, referralMode: mintReferralMode }))],
    [
      /^\/explorer\/blocks$/,
      (match, searchParams) => {
        const limit = integerParameter(searchParams, "limit", {
          minimum: 1,
          maximum: EXPLORER_MAX_BLOCKS,
          fallback: EXPLORER_MAX_BLOCKS,
        });
        const cursor = searchParams.get("cursor");
        if (cursor !== null && !/^(0|[1-9][0-9]{0,9})$/.test(cursor)) {
          throw new RequestError(400, "INVALID_PARAMETER", "cursor must be a canonical block height");
        }
        return read((snapshot) => explorerBlocksView(snapshot, { cursor, limit }));
      },
    ],
    [
      /^\/explorer\/block\/([0-9]{1,10})$/,
      (match) =>
        read((snapshot) => {
          const result = explorerBlockView(snapshot, Number(match[1]));
          if (!result) throw new RequestError(404, "NOT_FOUND", "block was not found");
          return result;
        }),
    ],
    [
      /^\/explorer\/tx\/([0-9a-f]{64})$/,
      (match) =>
        read((snapshot) => {
          const result = explorerTransactionView(snapshot, match[1]);
          if (!result) throw new RequestError(404, "NOT_FOUND", "transaction was not found");
          return result;
        }),
    ],
    [
      /^\/explorer\/series$/,
      (match, searchParams) => {
        const metric = searchParams.get("metric") ?? "";
        const from = integerParameter(searchParams, "from", { minimum: 0, maximum: 2 ** 32, fallback: 0 });
        const to = integerParameter(searchParams, "to", { minimum: 0, maximum: 2 ** 32, fallback: from });
        const points = integerParameter(searchParams, "points", {
          minimum: 1,
          maximum: EXPLORER_MAX_POINTS,
          fallback: EXPLORER_MAX_POINTS,
        });
        if (to < from) throw new RequestError(400, "INVALID_PARAMETER", "to must be greater than or equal to from");
        return read((snapshot) => {
          const result = explorerSeriesView(snapshot, { metric, from, to, points });
          if (!result) throw new RequestError(400, "INVALID_METRIC", "metric is not supported");
          return result;
        });
      },
    ],
    [
      /^\/notes\/scan$/,
      (match, searchParams) => {
        const options = {
          fromHeight: integerParameter(searchParams, "fromHeight", {
            minimum: 0,
            maximum: 2 ** 32,
            fallback: 0,
          }),
          limit: integerParameter(searchParams, "limit", {
            minimum: 1,
            maximum: MAX_SCAN_BLOCKS_PER_PAGE,
            fallback: MAX_SCAN_BLOCKS_PER_PAGE,
          }),
        };
        return read((snapshot) => notesScanView(snapshot, options));
      },
    ],
    [
      /^\/merkle\/path\/([^/]+)$/,
      async (match) => {
        const commitment = fieldParameter(match[1], "commitment");
        // The cached tree is extended by one request at a time; the snapshot is taken inside that turn.
        return merklePathCache.run(async () => {
          const input = await read((snapshot) => merklePathInput(snapshot, commitment, merklePathCache.peek()));
          if (!input) throw new RequestError(404, "NOT_FOUND", "commitment is not in the note tree");
          const path = await merklePathCache.pathFor(input);
          return { height: input.height, commitment, ...path };
        });
      },
    ],
    [
      /^\/nullifiers\/([^/]+)$/,
      (match) => {
        const nullifier = fieldParameter(match[1], "nullifier");
        return read((snapshot) => nullifierView(snapshot, nullifier));
      },
    ],
    [
      /^\/notes\/scan-commitment\/([0-9]{1,10})$/,
      (match) =>
        read((snapshot) => {
          const result = scanCommitmentView(snapshot, Number(match[1]));
          if (!result) throw new RequestError(404, "NOT_FOUND", "this node holds no scanAcc at that height");
          return result;
        }),
    ],
    [
      /^\/digests\/([0-9]{1,10})$/,
      (match) => {
        const height = Number(match[1]);
        return read((snapshot) => digestsView(snapshot, height));
      },
    ],
  ];
}

// Throws the relay's refusal for these payload headers under the next block's rule state (relay-rule-gate.mjs).
async function enforceRelayRules(follower, headers) {
  const refusal = relayRuleRefusal(await currentRelayRuleState(follower), headers);
  if (refusal) throw new RequestError(refusal.status, refusal.code, refusal.message);
}

async function relay(request, relayTransaction, logInternalError, follower) {
  const rawTxHex = (await readBody(request, MAX_RELAY_TX_HEX_CHARS + 2)).trim().toLowerCase();
  if (rawTxHex.length > MAX_RELAY_TX_HEX_CHARS || !RAW_TX_HEX_PATTERN.test(rawTxHex)) {
    throw new RequestError(400, "INVALID_TRANSACTION", "body must be one raw transaction in hex");
  }
  // Fail-closed (Fable review round 2, N5): the relay forwards only a transaction whose payload headers it has read. A
  // transaction Bitcoin Core accepts always parses here, so this refuses only malformed input, never a valid relay.
  let headers;
  try {
    headers = payloadHeadersInRawTransaction(rawTxHex);
  } catch {
    throw new RequestError(400, "INVALID_TRANSACTION", "body must be one raw transaction in hex");
  }
  await enforceRelayRules(follower, headers);
  let txid;
  try {
    txid = await relayTransaction(rawTxHex);
  } catch (error) {
    // Only the Bitcoin node's own rejection reason is returned: it describes the transaction, not the sender or
    // this server. Any other failure is reported without detail.
    if (error instanceof RelayRejection) throw new RequestError(422, "RELAY_REJECTED", error.reason);
    logInternalError(`zerosats node: relay could not reach bitcoind: ${internalErrorText(error)}`);
    throw new RequestError(502, "RELAY_UNAVAILABLE", "the node could not reach its Bitcoin node");
  }
  return { txid };
}

async function relayJson(request, maximumBytes = MAX_RELAY_DRAFT_JSON_BYTES) {
  const text = await readBody(request, maximumBytes);
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("body must be an object");
    return value;
  } catch {
    throw new RequestError(400, "INVALID_JSON", "body must be a JSON object");
  }
}

// Codes that describe this node's own environment (its Bitcoin Core connection, its relay key files, or a Node.js
// system call), not the client's request. Their messages name local ports and paths, so they are logged, not returned.
const OPERATOR_ERROR_CODES = new Set([
  BITCOIND_RPC_TRANSPORT_ERROR,
  "RELAY_CARRIER_KEY_SOURCE_AMBIGUOUS",
  "RELAY_CARRIER_INDEX_MISSING",
]);
const NODE_SYSTEM_ERROR_CODE = /^(?:E[A-Z0-9]+|ERR_[A-Z0-9_]+)$/;

function isOperatorError(error) {
  return OPERATOR_ERROR_CODES.has(error.code) || NODE_SYSTEM_ERROR_CODE.test(error.code);
}

// Converts a relay service failure into the client's answer. Coded request failures keep their code and message;
// an operator-side failure is logged and answered with a generic 503.
const RELAY_NOT_STAKED_LOG_LINE =
  "zerosats node: relay refused: ZSAT_RELAY_NODE_PAYOUT_SCRIPT_HEX is not the payout script of a valid staked node";

// relayLog.notStakedLogged: the "not staked" line is written when the refusals start, not once per refused request.
function relayServiceError(error, logInternalError, relayLog = {}) {
  if (typeof error?.code !== "string") return error;
  // The relay wallet cannot fund this quote. The answer names the condition but not the wallet's UTXOs or balance.
  if (error.code === "INSUFFICIENT_NODE_FUNDS") {
    logInternalError(`zerosats node: relay wallet cannot fund a quote: ${error.message}`);
    return new RequestError(503, "INSUFFICIENT_NODE_FUNDS", "the relay node cannot fund a transaction right now");
  }
  // The stop-loss refuses new quotes (relay-loss-guard.mjs, which logs the reason and the amounts once). Wallets get the
  // answer they already handle as "this node cannot pay now, try another", without the node's limits.
  if (error.code === RELAY_OUTSTANDING_LIMIT || error.code === RELAY_LOSS_BUDGET_REACHED) {
    return new RequestError(503, "INSUFFICIENT_NODE_FUNDS", "the relay node cannot fund a transaction right now");
  }
  if (error.code === "NODE_SYNCING") return new RequestError(503, "NODE_SYNCING", error.message);
  // The operator's configured payout script is not a valid staked node's: no wallet may pay it. The code tells the
  // wallet this node cannot relay; the log tells the operator what to fix.
  if (error.code === "RELAY_NODE_NOT_STAKED") {
    if (!relayLog.notStakedLogged) logInternalError(RELAY_NOT_STAKED_LOG_LINE);
    relayLog.notStakedLogged = true;
    return new RequestError(503, "RELAY_NODE_NOT_STAKED", "this node cannot relay until its stake is valid");
  }
  if (isOperatorError(error)) {
    logInternalError(`zerosats node: relay service unavailable: ${internalErrorText(error)}`);
    return new RequestError(503, "RELAY_UNAVAILABLE", "the node relay is temporarily unavailable");
  }
  return new RequestError(error.code === "RATE_LIMITED" ? 429 : 422, error.code, error.message);
}

// HTTP status per presignature error code; any other code (ANCHOR_PRESIGN_INVALID) is 422.
const PRESIGN_ERROR_STATUS = Object.freeze({
  [PRESIGN_RATE_LIMITED]: 429,
  [PRESIGN_STORE_FULL]: 503,
  [LISTING_NOT_YET_CONFIRMED]: 409,
  [LISTING_CLOSED]: 409,
});

// POST /listings/presigs: { revealTxid, lotIndex, psbt }. Stored only after it verifies against the chain's lot. A
// presignature stored here for the first time is handed to onStored (M22: forwarded to the other nodes).
async function submitPresign(request, follower, presignStore, onStored) {
  const body = await relayJson(request);
  try {
    const result = await follower.read((snapshot) => presignStore.submit(snapshot, body));
    if (result?.stored === true) onStored(String(body.revealTxid).toLowerCase(), body.lotIndex);
    return result;
  } catch (error) {
    if (typeof error?.code === "string" && !isOperatorError(error)) {
      const status = PRESIGN_ERROR_STATUS[error.code] ?? 422;
      throw new RequestError(status, error.code, error.message);
    }
    throw error;
  }
}

// M22, POST /peer/presigs: { items: [{ revealTxid, lotIndex, psbt }, ...] } from another node, at most
// PEER_PRESIGN_BATCH items. Each item is verified like a seller's submission and answered on its own, in order, with
// { stored }, { stored: false, duplicate: true } or { error: code }; items over the peer budget get RATE_LIMITED. What
// arrives here is never forwarded again (one hop).
async function submitPeerPresigns(request, follower, presignStore) {
  const body = await relayJson(request, MAX_PEER_PRESIGN_JSON_BYTES);
  const items = body?.items;
  if (!Array.isArray(items) || items.length < 1 || items.length > PEER_PRESIGN_BATCH) {
    throw new RequestError(400, "INVALID_PEER_BATCH", `items must be an array of 1 to ${PEER_PRESIGN_BATCH} entries`);
  }
  return { results: await follower.read((snapshot) => presignStore.submitFromPeer(snapshot, items)) };
}

async function relayQuote(request, service, logInternalError, clientAddress, relayLog, follower) {
  if (!service?.enabled) throw new RequestError(503, "RELAY_DISABLED", "node-funded relay is disabled");
  const body = await relayJson(request);
  // A quote carries no payload yet: only the quiet period applies (relay quotes are for LIST and TRANSFER).
  if ((await currentRelayRuleState(follower))?.upgrade?.quietPeriod === true) {
    const refusal = quietPeriodRefusal(String(body.operation ?? "relay"));
    throw new RequestError(refusal.status, refusal.code, refusal.message);
  }
  try {
    const quote = await service.createQuote(body, clientAddress(request));
    relayLog.notStakedLogged = false;
    return quote;
  } catch (error) {
    // Any other refusal says nothing about the stake, so it neither repeats nor re-arms the line.
    throw relayServiceError(error, logInternalError, relayLog);
  }
}

async function submitRelayDraft(request, service, logInternalError, clientAddress, follower) {
  if (!service?.enabled) throw new RequestError(503, "RELAY_DISABLED", "node-funded relay is disabled");
  const body = await relayJson(request);
  if (typeof body.payloadHex === "string" && /^(?:[0-9a-f]{2})+$/i.test(body.payloadHex)) {
    await enforceRelayRules(follower, payloadHeaderAtStart(Buffer.from(body.payloadHex, "hex")));
  }
  try {
    return await service.submit(body, clientAddress(request));
  } catch (error) {
    throw relayServiceError(error, logInternalError);
  }
}

async function retryRelayReveal(request, service, logInternalError, clientAddress) {
  if (!service?.enabled || typeof service.retryReveal !== "function") {
    throw new RequestError(503, "RELAY_DISABLED", "node-funded relay retry is disabled");
  }
  const body = await relayJson(request, MAX_RELAY_CANCEL_JSON_BYTES);
  if (typeof body.quoteId !== "string" || body.quoteId.length < 1 || body.quoteId.length > 128) {
    throw new RequestError(400, "INVALID_QUOTE", "quoteId must be a nonempty string of at most 128 characters");
  }
  try {
    return await service.retryReveal(body.quoteId, clientAddress(request));
  } catch (error) {
    throw relayServiceError(error, logInternalError);
  }
}

async function cancelRelayQuote(request, service, logInternalError, clientAddress) {
  if (!service?.enabled || typeof service.cancelQuote !== "function") {
    throw new RequestError(503, "RELAY_DISABLED", "node-funded relay cancellation is disabled");
  }
  const body = await relayJson(request, MAX_RELAY_CANCEL_JSON_BYTES);
  if (typeof body.quoteId !== "string" || body.quoteId.length < 1 || body.quoteId.length > 128) {
    throw new RequestError(400, "INVALID_QUOTE", "quoteId must be a nonempty string of at most 128 characters");
  }
  try {
    return await service.cancelQuote(body.quoteId, clientAddress(request));
  } catch (error) {
    throw relayServiceError(error, logInternalError);
  }
}

/**
 * follower: a chain follower (chain-follower.mjs). relayTransaction(rawTxHex) hands the transaction to the local
 * Bitcoin node and resolves to its txid. Returns an http.Server that is not yet listening.
 */
// spec-upgrade-safety R3 (Fable review 2026-11-22, finding 5b): from the activation height of an upgrade this software
// does not implement, the node stops serving anything that depends on rules it cannot apply: new relay requests and
// LIST presignatures, relay reveal retries, the listing ladder and price, presignature reads, BUY and state proofs,
// note scans, Merkle paths, nullifier checks and the status view wallets build from. /status, /params, /fees, /nodes,
// the explorer and the Bitcoin outspend and transaction lookups stay open, as does cancelling a relay quote, so no
// client is left with a stuck quote.
const NEW_TRADING_PATHS = new Set(["/relay/tx", "/relay/quote", "/relay/submit", "/listings/presigs", "/peer/presigs"]);
const OUTDATED_REFUSED_PATHS = [
  ...NEW_TRADING_PATHS,
  "/relay/retry-reveal",
  "/market/lots",
  "/market/price",
  "/state-proof",
  "/notes/scan",
  "/status-view",
  "/mint/stage",
];
const OUTDATED_REFUSED_PREFIXES = ["/buy-proof/", "/merkle/path/", "/nullifiers/", "/notes/scan-commitment/"];

export function isRefusedWhenOutdated(pathname) {
  return (
    OUTDATED_REFUSED_PATHS.includes(pathname) ||
    OUTDATED_REFUSED_PREFIXES.some((prefix) => pathname.startsWith(prefix)) ||
    /^\/listings\/[0-9a-f]{64}\/presigs$/.test(pathname)
  );
}

async function refuseTradingWhenOutdated(follower) {
  const status = await follower.read((snapshot) =>
    snapshot?.nodeLedger ? nodeUpgradeView(snapshot.nodeLedger, snapshot.height ?? -1).status : "CURRENT",
  );
  if (status === "OUTDATED") {
    throw new RequestError(503, "NODE_OUTDATED", "this node runs outdated rules; upgrade the node software");
  }
}

export function createNodeApiServer({
  follower,
  network,
  mintReferralMode = undefined,
  relayTransaction,
  relayQuoteService = null,
  proofKeySha256,
  publicApiUrl = "",
  feeEstimates = null,
  getSyncStatus = () => null,
  getDigestStatus = () => ({ state: "disabled" }),
  getRelayStatus = () => ({ state: "disabled" }),
  presignStore = createPresignStore(),
  // M22: called with (listingTxid, lotIndex) when a seller's presignature is stored for the first time.
  onSellerPresignStored = () => {},
  getPresignForwardingStatus = () => ({ state: "disabled" }),
  logInternalError = (message) => process.stderr.write(`${message}\n`),
  anchorMempool = null,
  outspendService = null,
  // Which client a relay request counts against (client-address.mjs); by default the peer address.
  clientAddress = createClientAddressReader(),
}) {
  if (!follower || typeof follower.read !== "function") throw new TypeError("node API requires a chain follower");
  if (typeof clientAddress !== "function") throw new TypeError("node API requires a client address reader");
  if (typeof network !== "string" || network.length === 0) throw new TypeError("node API requires a network name");
  if (typeof relayTransaction !== "function") throw new TypeError("node API requires relayTransaction");
  if (typeof logInternalError !== "function") throw new TypeError("node API requires an internal error logger");
  if (!proofKeySha256 || typeof proofKeySha256 !== "object") {
    throw new TypeError("node API requires hashes of the loaded verification keys");
  }
  const relayLog = { notStakedLogged: false };
  const getRoutes = createGetRoutes({
    follower,
    network,
    mintReferralMode,
    proofKeySha256,
    publicApiUrl,
    feeEstimates,
    presignStore,
    getDigestStatus,
    getRelayStatus,
    getPresignForwardingStatus,
    anchorMempool,
    outspendService,
    merklePathCache: createMerklePathCache(),
  });
  // W1-2: explorer reads and state proofs have separate budgets, so explorer traffic cannot starve BUY proofs.
  const explorerRateLimit = createRequestRateLimiter({
    perConnection: EXPLORER_REQUESTS_PER_CONNECTION_PER_MINUTE,
    global: EXPLORER_REQUESTS_PER_MINUTE,
    code: "RATE_LIMITED",
    message: "explorer request rate limit exceeded",
  });
  const outspendRateLimit = createRequestRateLimiter({
    perConnection: OUTSPEND_REQUESTS_PER_CONNECTION_PER_MINUTE,
    global: OUTSPEND_REQUESTS_PER_MINUTE,
    code: "OUTSPEND_RATE_LIMITED",
    message: "outspend and transaction request rate limit exceeded",
  });
  const stateProofRateLimit = createRequestRateLimiter({
    perConnection: STATE_PROOF_REQUESTS_PER_CONNECTION_PER_MINUTE,
    global: STATE_PROOF_REQUESTS_PER_MINUTE,
    code: "STATE_PROOF_RATE_LIMITED",
    message: "state proof request rate limit exceeded",
  });
  // Serialized answers for the endpoints that return chain-wide snapshots, keyed by request and chain state.
  const responseCache = new Map();
  async function answerSnapshotRoute(handlerResult, key) {
    // The tip block hash is part of the key: a same-height reorg keeps height and may keep the state root.
    const state = await follower.read((snapshot) => {
      const tipHash = snapshot.blockRecords?.get(snapshot.height)?.hash ?? "";
      return `${snapshot.height}:${tipHash}:${snapshot.stateRoot}`;
    });
    const cacheKey = `${key}|${state}`;
    const hit = responseCache.get(cacheKey);
    if (hit && Date.now() - hit.at < RESPONSE_CACHE_MS) return hit.answer;
    const answer = serialize(200, await handlerResult(), MAX_SNAPSHOT_RESPONSE_BYTES);
    if (answer.statusCode === 200 && answer.text.length <= RESPONSE_CACHE_MAX_BYTES) {
      responseCache.delete(cacheKey);
      responseCache.set(cacheKey, { at: Date.now(), answer });
      while (responseCache.size > RESPONSE_CACHE_ENTRIES) responseCache.delete(responseCache.keys().next().value);
    }
    return answer;
  }
  return createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://node.invalid");
      if (request.method === "OPTIONS") {
        response.writeHead(204, CORS_HEADERS);
        response.end();
        return;
      }
      const syncStatus = getSyncStatus();
      if (syncStatus && url.pathname !== "/status") {
        throw new RequestError(
          503,
          "NODE_SYNCING",
          "node is waiting for Bitcoin Core to reach the replay start height",
        );
      }
      if (isRefusedWhenOutdated(url.pathname)) await refuseTradingWhenOutdated(follower);
      if (url.pathname === "/relay/tx") {
        if (request.method !== "POST") throw new RequestError(405, "METHOD_NOT_ALLOWED", "use POST");
        send(response, 200, await relay(request, relayTransaction, logInternalError, follower));
        return;
      }
      if (url.pathname === "/listings/presigs") {
        if (request.method !== "POST") throw new RequestError(405, "METHOD_NOT_ALLOWED", "use POST");
        send(response, 200, await submitPresign(request, follower, presignStore, onSellerPresignStored));
        return;
      }
      if (url.pathname === "/peer/presigs") {
        if (request.method !== "POST") throw new RequestError(405, "METHOD_NOT_ALLOWED", "use POST");
        send(response, 200, await submitPeerPresigns(request, follower, presignStore));
        return;
      }
      if (url.pathname === "/relay/quote") {
        if (request.method !== "POST") throw new RequestError(405, "METHOD_NOT_ALLOWED", "use POST");
        send(
          response,
          200,
          await relayQuote(request, relayQuoteService, logInternalError, clientAddress, relayLog, follower),
        );
        return;
      }
      if (url.pathname === "/relay/submit") {
        if (request.method !== "POST") throw new RequestError(405, "METHOD_NOT_ALLOWED", "use POST");
        send(
          response,
          200,
          await submitRelayDraft(request, relayQuoteService, logInternalError, clientAddress, follower),
        );
        return;
      }
      if (url.pathname === "/relay/retry-reveal") {
        if (request.method !== "POST") throw new RequestError(405, "METHOD_NOT_ALLOWED", "use POST");
        send(response, 200, await retryRelayReveal(request, relayQuoteService, logInternalError, clientAddress));
        return;
      }
      if (url.pathname === "/relay/cancel") {
        if (request.method !== "POST") throw new RequestError(405, "METHOD_NOT_ALLOWED", "use POST");
        send(response, 200, await cancelRelayQuote(request, relayQuoteService, logInternalError, clientAddress));
        return;
      }
      if (request.method !== "GET") throw new RequestError(405, "METHOD_NOT_ALLOWED", "use GET");
      if (url.pathname.startsWith("/explorer/")) explorerRateLimit(request.socket);
      if (url.pathname === "/state-proof" || url.pathname.startsWith("/buy-proof/"))
        stateProofRateLimit(request.socket);
      if (url.pathname.startsWith("/outspend/") || url.pathname.startsWith("/tx/")) outspendRateLimit(request.socket);
      if (url.pathname === "/status" && syncStatus) {
        send(response, 200, { syncing: true, progress: syncStatus, digest: getDigestStatus() });
        return;
      }
      for (const [pattern, handler] of getRoutes) {
        const match = pattern.exec(url.pathname);
        if (match) {
          if (SNAPSHOT_ROUTE_PATHS.has(url.pathname)) {
            sendSerialized(
              response,
              await answerSnapshotRoute(() => handler(match, url.searchParams), `${url.pathname}${url.search}`),
            );
            return;
          }
          send(response, 200, await handler(match, url.searchParams));
          return;
        }
      }
      throw new RequestError(404, "NOT_FOUND", "unknown endpoint");
    } catch (error) {
      sendError(response, error, logInternalError);
    }
  });
}
