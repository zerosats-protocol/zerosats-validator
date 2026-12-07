// JSON-RPC client for the local Bitcoin Core. Credentials come from a file holding "user:password": either the
// cookie bitcoind writes in its data directory or a file the operator writes for an rpcauth account. The file is
// reread when bitcoind rejects the current credentials (a restart renews the cookie). Never logs credentials.
import { readFile } from "node:fs/promises";

const RPC_TIMEOUT_MS = 60_000;

// Code for a failure to reach or read bitcoind at all (socket closed, timeout, cookie briefly missing on restart).
export const BITCOIND_RPC_TRANSPORT_ERROR = "BITCOIND_RPC_TRANSPORT";
// The user name bitcoind writes into its .cookie file.
const BITCOIND_COOKIE_USER = "__cookie__";

export class BitcoindRpcError extends Error {
  constructor(method, code, message, { cause } = {}) {
    super(`bitcoind ${method} failed: ${message}`, cause === undefined ? undefined : { cause });
    this.method = method;
    this.rpcMethod = method;
    this.code = code;
  }
}

export function createBitcoindRpc({ url, credentialsPath, fetchImpl = fetch }) {
  if (
    typeof url !== "string" ||
    !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):[0-9]{1,5}(?:\/wallet\/[A-Za-z0-9._-]+)?\/?$/.test(url)
  ) {
    throw new TypeError("bitcoind RPC must be reached on this machine (http://127.0.0.1:<port>)");
  }
  if (typeof credentialsPath !== "string" || credentialsPath.length === 0) {
    throw new TypeError("bitcoind credentials file path is required");
  }
  let authorization = null;
  let requestId = 0;

  async function loadAuthorization() {
    const credentials = (await readFile(credentialsPath, "utf8")).trim();
    if (!/^[^:\s]+:\S+$/.test(credentials)) {
      const error = new TypeError("bitcoind credentials file must hold user:password");
      // An empty file or a partial cookie is bitcoind rewriting it on restart; any other content is a configuration
      // mistake that retrying cannot fix.
      error.configurationError = credentials.length > 0 && !credentials.startsWith(BITCOIND_COOKIE_USER);
      throw error;
    }
    authorization = `Basic ${Buffer.from(credentials, "utf8").toString("base64")}`;
  }

  async function post(method, params) {
    requestId += 1;
    return fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization },
      body: JSON.stringify({ jsonrpc: "1.0", id: requestId, method, params }),
      signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    });
  }

  // Every failure to load credentials, send the request or read the reply becomes one BitcoindRpcError, so callers
  // treat a bitcoind restart (socket closed mid-reply, cookie deleted and rewritten) as one retryable kind.
  async function transport(method, step) {
    try {
      return await step();
    } catch (error) {
      if (error?.configurationError === true) throw error;
      throw new BitcoindRpcError(method, BITCOIND_RPC_TRANSPORT_ERROR, error?.message ?? String(error), {
        cause: error,
      });
    }
  }

  // exactNumbers keeps every JSON number as its source text, so BTC amounts never pass through a float.
  async function call(method, params = [], { exactNumbers = false } = {}) {
    if (authorization === null) await transport(method, loadAuthorization);
    let response = await transport(method, () => post(method, params));
    if (response.status === 401) {
      await transport(method, loadAuthorization);
      response = await transport(method, () => post(method, params));
    }
    const text = await transport(method, () => response.text());
    let body;
    try {
      body = exactNumbers
        ? JSON.parse(text, (key, value, context) => (typeof value === "number" ? context.source : value))
        : JSON.parse(text);
    } catch {
      throw new BitcoindRpcError(method, response.status, `HTTP ${response.status} without a JSON body`);
    }
    if (body.error) {
      // exactNumbers also turns the error code into text; callers compare RPC error codes as numbers.
      const code = Number.isSafeInteger(Number(body.error.code)) ? Number(body.error.code) : body.error.code;
      throw new BitcoindRpcError(method, code, body.error.message);
    }
    return body.result;
  }

  return {
    call,
    getBlockchainInfo: () => call("getblockchaininfo"),
    getBlockCount: () => call("getblockcount"),
    getBlockHash: (height) => call("getblockhash", [height]),
    getRawBlock: (hash) => call("getblock", [hash, 0]),
    // Verbosity 3 adds each input's prevout (value and script), so the node needs no UTXO index of its own.
    getBlockWithPrevouts: (hash) => call("getblock", [hash, 3], { exactNumbers: true }),
    sendRawTransaction: (rawTxHex) => call("sendrawtransaction", [rawTxHex]),
  };
}
