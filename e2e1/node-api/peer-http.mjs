// M22: the node's only outbound HTTP to other nodes (presignature forwarding and catch-up). A peer's apiUrl is written
// on chain by whoever staked, so it may name any host: the hostname is resolved first, every resolved address must be
// public (outside regtest), and the request connects to that one resolved address, so a second DNS answer cannot move
// it (DNS rebinding). Redirects are never followed, TLS certificates are verified against the hostname, every request
// has a time limit and every response a size limit.
// DNS (Fable M-1) goes through dns.promises.Resolver (c-ares, not getaddrinfo), so a slow or hanging DNS server never
// takes libuv's thread pool from file writes; at most MAX_CONCURRENT_RESOLVES lookups run at once, each query has its
// own timeout, and the request's total time limit counts the wait for a lookup slot and the lookup itself.
import { Resolver } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";

export const PEER_REQUEST_TIMEOUT_MS = 10_000;
export const MAX_PEER_RESPONSE_BYTES = 64 * 1024;
export const PEER_ADDRESS_PRIVATE = "PEER_ADDRESS_PRIVATE";
export const PEER_DNS_FAILED = "PEER_DNS_FAILED";
export const PEER_RESPONSE_TOO_LARGE = "PEER_RESPONSE_TOO_LARGE";
export const PEER_TIMEOUT = "PEER_TIMEOUT";
export const PEER_NETWORK_ERROR = "PEER_NETWORK_ERROR";
export const PEER_PORT_REFUSED = "PEER_PORT_REFUSED";
export const MAX_CONCURRENT_RESOLVES = 2;
export const RESOLVER_QUERY_TIMEOUT_MS = 3_000;
export const RESOLVER_TRIES = 2;

const coded = (code, message) => Object.assign(new Error(message), { code });

// Addresses a node never connects to on signet or mainnet: loopback, private, shared (CGNAT), link-local,
// documentation, benchmarking, multicast, reserved and unspecified ranges, and IPv6 forms that embed an IPv4 address.
// IPv4 and IPv6 rules live in separate lists: a BlockList matches IPv4 addresses against an IPv4-mapped IPv6 rule, so
// IPv4-mapped addresses (::ffff:a.b.c.d) are refused by their text instead.
const NON_PUBLIC_V4 = new BlockList();
const NON_PUBLIC_V6 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
]) {
  NON_PUBLIC_V4.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 96],
  ["64:ff9b::", 96],
  ["100::", 64],
  ["2001::", 32],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
]) {
  NON_PUBLIC_V6.addSubnet(network, prefix, "ipv6");
}

/**
 * A lookup(hostname, { timeoutMs }) on c-ares: A and AAAA answers as [{ address, family }], cancelled at timeoutMs.
 * `servers` replaces the system DNS servers (tests).
 */
export function createResolverLookup({ servers = null } = {}) {
  return async (hostname, { timeoutMs = PEER_REQUEST_TIMEOUT_MS } = {}) => {
    const resolver = new Resolver({ timeout: RESOLVER_QUERY_TIMEOUT_MS, tries: RESOLVER_TRIES });
    if (servers) resolver.setServers(servers);
    const timer = setTimeout(() => resolver.cancel(), Math.max(1, timeoutMs));
    timer.unref?.();
    try {
      const [v4, v6] = await Promise.allSettled([resolver.resolve4(hostname), resolver.resolve6(hostname)]);
      const answers = [
        ...(v4.status === "fulfilled" ? v4.value.map((address) => ({ address, family: 4 })) : []),
        ...(v6.status === "fulfilled" ? v6.value.map((address) => ({ address, family: 6 })) : []),
      ];
      if (answers.length === 0) throw v4.reason ?? v6.reason ?? new Error("no address");
      return answers;
    } finally {
      clearTimeout(timer);
    }
  };
}
const systemLookup = createResolverLookup();

// At most MAX_CONCURRENT_RESOLVES lookups at once; a waiter whose deadline passes gives up its turn.
let activeResolves = 0;
const resolveWaiters = [];
async function withResolveSlot(deadline, run) {
  while (activeResolves >= MAX_CONCURRENT_RESOLVES) {
    await new Promise((resolve) => resolveWaiters.push(resolve));
  }
  if (Date.now() >= deadline) {
    resolveWaiters.shift()?.();
    throw coded(PEER_TIMEOUT, "no DNS lookup slot before the request's time limit");
  }
  activeResolves += 1;
  try {
    return await run();
  } finally {
    activeResolves -= 1;
    resolveWaiters.shift()?.();
  }
}

// Rejects with PEER_TIMEOUT when `promise` has not settled by `deadline`.
function beforeDeadline(promise, deadline, what) {
  let timer;
  const expired = new Promise((resolve, reject) => {
    timer = setTimeout(
      () => reject(coded(PEER_TIMEOUT, `${what} did not finish within the time limit`)),
      Math.max(0, deadline - Date.now()),
    );
    timer.unref?.();
  });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

/** Whether `address` (an IP literal) is a public unicast address. */
export function isPublicAddress(address) {
  const family = isIP(address);
  if (family === 0) return false;
  if (family === 4) return !NON_PUBLIC_V4.check(address, "ipv4");
  if (/^(?:0{0,4}:){0,5}:?ffff:/i.test(address) || /^::ffff:/i.test(address)) return false;
  return !NON_PUBLIC_V6.check(address, "ipv6");
}

/**
 * The one address to connect to for `hostname`: an IP literal as given, otherwise the first DNS answer. With
 * allowPrivate false (signet, mainnet) every answer must be public, or the request is refused before any connection.
 */
export async function resolvePeerAddress(hostname, { allowPrivate, lookup = systemLookup, timeoutMs }) {
  const bare = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  let answers;
  if (isIP(bare) !== 0) {
    answers = [{ address: bare, family: isIP(bare) }];
  } else {
    try {
      answers = await lookup(bare, { timeoutMs });
    } catch (error) {
      throw coded(PEER_DNS_FAILED, `could not resolve ${bare}: ${error?.code ?? error?.message ?? "error"}`);
    }
  }
  if (!Array.isArray(answers) || answers.length === 0) throw coded(PEER_DNS_FAILED, `${bare} has no address`);
  if (!allowPrivate && answers.some(({ address }) => !isPublicAddress(address))) {
    throw coded(PEER_ADDRESS_PRIVATE, `${bare} resolves to an address that is not public`);
  }
  return { address: answers[0].address, family: answers[0].family };
}

// The real transport: Node's http/https with the resolved address pinned through `lookup`. The hostname stays in the
// URL, so TLS uses it for SNI and verifies the certificate against it (rejectUnauthorized is Node's default, true).
function nodeTransport({ url, address, family, method, body, timeoutMs, maxResponseBytes }) {
  return new Promise((resolve, reject) => {
    const client = url.protocol === "https:" ? https : http;
    const pinnedLookup = (hostname, options, callback) => {
      if (options?.all) callback(null, [{ address, family }]);
      else callback(null, address, family);
    };
    const request = client.request(
      url,
      {
        method,
        agent: false,
        lookup: pinnedLookup,
        headers: {
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json", "content-length": body.length }),
        },
      },
      (response) => {
        const chunks = [];
        let received = 0;
        response.on("data", (chunk) => {
          received += chunk.length;
          if (received > maxResponseBytes) {
            request.destroy(coded(PEER_RESPONSE_TOO_LARGE, `the peer answered more than ${maxResponseBytes} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () =>
          resolve({ status: response.statusCode, text: Buffer.concat(chunks).toString("utf8"), bytes: received }),
        );
        response.on("error", reject);
      },
    );
    const timer = setTimeout(
      () => request.destroy(coded(PEER_TIMEOUT, `the peer did not answer within ${timeoutMs} ms`)),
      timeoutMs,
    );
    request.on("error", (error) => reject(error));
    request.on("close", () => clearTimeout(timer));
    if (body !== undefined) request.write(body);
    request.end();
  });
}

// The scheme and port a peer request may use: https outside regtest, and port 443 or an unprivileged port (1024 and
// up; our nodes use 8443) so a staker cannot point nodes at well-known services such as SMTP or SSH.
function checkPeerUrl(url, allowPrivate) {
  if (url.protocol !== "https:" && !(allowPrivate && url.protocol === "http:")) {
    throw coded(PEER_ADDRESS_PRIVATE, "peer requests use https outside regtest");
  }
  const port = url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port);
  if (!allowPrivate && port !== 443 && port < 1024) {
    throw coded(PEER_PORT_REFUSED, `peer port ${port} is neither 443 nor 1024 or above`);
  }
}

// The address for `url` within `deadline`: a lookup slot, the lookup, and the public-address check.
function resolveWithin(url, { allowPrivate, lookup, deadline }) {
  return beforeDeadline(
    withResolveSlot(deadline, () =>
      resolvePeerAddress(url.hostname, { allowPrivate, lookup, timeoutMs: deadline - Date.now() }),
    ),
    deadline,
    "the DNS lookup",
  );
}

/**
 * The address a peer's apiUrl resolves to, checked like a request would check it: { address, family }. The forwarder
 * resolves first so that peers on one address share one budget, then passes the result to peerRequest as `resolved`.
 */
export async function resolvePeerTarget({
  apiUrl,
  allowPrivate,
  lookup = systemLookup,
  timeoutMs = PEER_REQUEST_TIMEOUT_MS,
}) {
  const url = new URL(apiUrl);
  checkPeerUrl(url, allowPrivate);
  return resolveWithin(url, { allowPrivate, lookup, deadline: Date.now() + timeoutMs });
}

/**
 * One request to a peer node: `apiUrl` is its on-chain origin, `path` a fixed API path. Resolves to
 * { status, json, bytes } (json is null when the answer is not JSON); network, DNS, address, size and time failures
 * reject with a coded error. `resolved` is an address from resolvePeerTarget (checked again here); without it the
 * hostname is resolved. `transport` and `lookup` are for tests.
 */
export async function peerRequest({
  apiUrl,
  path,
  method = "GET",
  json = undefined,
  allowPrivate,
  resolved = null,
  lookup = systemLookup,
  transport = nodeTransport,
  timeoutMs = PEER_REQUEST_TIMEOUT_MS,
  maxResponseBytes = MAX_PEER_RESPONSE_BYTES,
}) {
  const url = new URL(path, apiUrl);
  checkPeerUrl(url, allowPrivate);
  // One deadline for the whole request: waiting for a lookup slot, the lookup, connecting and reading the answer.
  const deadline = Date.now() + timeoutMs;
  let target = resolved;
  if (target) {
    if (!allowPrivate && !isPublicAddress(target.address)) {
      throw coded(PEER_ADDRESS_PRIVATE, "the resolved peer address is not public");
    }
  } else {
    target = await resolveWithin(url, { allowPrivate, lookup, deadline });
  }
  const { address, family } = target;
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) throw coded(PEER_TIMEOUT, "the DNS lookup used up the request's time limit");
  const body = json === undefined ? undefined : Buffer.from(JSON.stringify(json), "utf8");
  let answer;
  try {
    answer = await transport({ url, address, family, method, body, timeoutMs: remainingMs, maxResponseBytes });
  } catch (error) {
    if (typeof error?.code === "string" && error.code.startsWith("PEER_")) throw error;
    throw coded(PEER_NETWORK_ERROR, `peer request failed: ${error?.code ?? error?.message ?? "error"}`);
  }
  let parsed = null;
  try {
    parsed = JSON.parse(answer.text);
  } catch {
    parsed = null;
  }
  return { status: answer.status, json: parsed, bytes: (body?.length ?? 0) + (answer.bytes ?? answer.text.length) };
}
