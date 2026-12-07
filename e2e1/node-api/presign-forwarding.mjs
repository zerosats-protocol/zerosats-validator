// M22: nodes forward sellers' anchor presignatures to each other, so a seller needs to reach only one node.
//
// Push, one hop: a presignature this node stored for the first time from a seller (POST /listings/presigs) is queued
// for every current peer and sent in batches to POST /peer/presigs. A presignature that came from a peer, or was
// fetched in catch-up, is never sent on, so each lot is forwarded at most (nodes - 1) times and nothing loops. A peer
// that answers 405 (or 404) for /peer/presigs runs an older release: it gets them one by one on POST /listings/presigs.
// Pull, catch-up: every PULL_INTERVAL_BLOCKS blocks (and once after start) the node asks peers, round robin, for the
// presignatures of open lots it lacks, on the existing GET /listings/:id/presigs. This covers a restart, a node that
// joins later and anything push lost.
//
// Peers are the current valid market nodes (stake active, newest DIGEST inside the interval) that publish an apiUrl,
// minus this node. A peer's apiUrl is written by its staker and may point anywhere, so there are hard limits: per
// resolved address (Fable: several stakes may name one host) requests and bytes per minute and one request at a time;
// per peer a queue of at most MAX_PEER_QUEUE lots (oldest dropped and counted) and a backoff that grows with
// consecutive failures, so new lots do not restart it. Outbound requests go through peer-http.mjs (public addresses
// only outside regtest, pinned IP, TLS verified); a peer's address is resolved at most every RESOLVED_ADDRESS_TTL_MS.
//
// Memory bounds: at most MAX_FORWARD_PEERS peers, each with at most MAX_PEER_QUEUE queued lots (a key and three small
// fields, about 250 bytes), so about 16 MB in the worst case; pulls hold one listing's presignatures at a time
// (MAX_PULL_RESPONSE_BYTES). Nothing is written to disk: after a restart the pull fills the gaps.
import { listNodeEndpoints } from "../../packages/zsat-core/src/rules/node-endpoints.mjs";
import { isBuyableLotStatus } from "../../packages/zsat-core/src/state/market-ledger.mjs";
import { LISTING_CLOSED, LISTING_NOT_YET_CONFIRMED, PRESIGN_RATE_LIMITED } from "../src/anchor-presign.mjs";
import { PEER_PRESIGN_BATCH, PRESIGN_STORE_FULL, PULLED_ITEMS_PER_CALL } from "./presig-store.mjs";
import { peerRequest, resolvePeerTarget } from "./peer-http.mjs";

export { PEER_PRESIGN_BATCH };
export const MAX_FORWARD_PEERS = 64;
export const MAX_PEER_QUEUE = 1_000;
// Per resolved address: stakes whose apiUrls resolve to one address share these and one request in flight.
export const PEER_REQUESTS_PER_MINUTE = 60;
export const PEER_BYTES_PER_MINUTE = 2_000_000;
// Wait after the 1st, 2nd, 3rd and every later consecutive failure of one peer.
export const PEER_BACKOFF_MS = Object.freeze([30_000, 120_000, 600_000, 1_800_000]);
export const MAX_FORWARD_AGE_MS = 24 * 3_600_000;
// A peer that has not replayed the LIST yet is asked again after each new block, at most this many times.
export const NOT_CONFIRMED_RETRY_BLOCKS = 12;
export const PULL_INTERVAL_BLOCKS = 6;
export const PULL_LISTINGS_PER_PEER = 50;
export const MAX_PULL_RESPONSE_BYTES = 512 * 1024;
// A peer found running an older release (405 or 404 on /peer/presigs) is asked on /peer/presigs again after this long.
export const LEGACY_REPROBE_MS = 6 * 3_600_000;
export const PEER_PATH = "/peer/presigs";
// /status lists at most this many peers in full; the others are only counted (Fable H-1: /status must stay small).
export const STATUS_LISTED_PEERS = 16;
export const INVALID_PEER_ANSWER = "INVALID_PEER_ANSWER";
export const RESOLVED_ADDRESS_TTL_MS = 5 * 60_000;
// A catch-up request waits at most this long in one round for its address to be free (Fable M-A): another stake on
// the same address, even a hostile one that fails at once, cannot make a round skip an honest peer.
export const PULL_HOST_WAIT_MS = 30_000;

const presignKey = (listingTxid, lotIndex) => `${listingTxid}:${lotIndex}`;

// An error code a peer sent, as this node keeps and shows it: what a peer answers is the peer's to choose, so anything
// that is not a short code (Fable H-1: a 60 KB string would land in /status) becomes INVALID_PEER_ANSWER.
const PEER_CODE_PATTERN = /^[A-Z0-9_]{1,64}$/;
const peerCode = (value) => (typeof value === "string" && PEER_CODE_PATTERN.test(value) ? value : INVALID_PEER_ANSWER);

// A release without /peer/presigs answers a POST there 405 METHOD_NOT_ALLOWED (its POST routes are a fixed list and
// any other path is treated as a GET); 404 NOT_FOUND is accepted too.
function isOlderReleaseAnswer(answer) {
  const code = answer.json?.error?.code;
  return (answer.status === 405 && code === "METHOD_NOT_ALLOWED") || (answer.status === 404 && code === "NOT_FOUND");
}
const isoOrNull = (milliseconds) => (milliseconds ? new Date(milliseconds).toISOString() : null);

/**
 * presignStore: the node's store (presig-store.mjs). allowPrivate: true only on regtest. ownStakeTxid() and ownApiUrl
 * name this node so it is not its own peer. listPeers(snapshot) gives the candidate peers (by default the valid market
 * nodes with an apiUrl, listNodeEndpoints). resolve(apiUrl) gives a peer's checked address (resolvePeerTarget).
 * request, now and log are for tests.
 */
export function createPresignForwarder({
  presignStore,
  allowPrivate = false,
  ownStakeTxid = () => null,
  ownApiUrl = "",
  listPeers = listNodeEndpoints,
  resolve = (apiUrl) => resolvePeerTarget({ apiUrl, allowPrivate }),
  request = peerRequest,
  pullHostWaitMs = PULL_HOST_WAIT_MS,
  now = Date.now,
  log = () => {},
}) {
  let peers = new Map();
  // Per resolved address: the minute budget and whether a request is in flight.
  const hosts = new Map();
  let height = null;
  let overCapLogged = false;
  // Set by stop() at shutdown: nothing new is queued, granted or sent after it.
  let stopped = false;
  const dropped = { oldest: 0, expired: 0, notConfirmed: 0 };
  const pullState = { lastHeight: null, round: 0, running: false, requests: 0, stored: 0 };

  function newPeer({ stakeId, apiUrl }) {
    return {
      stakeId,
      apiUrl,
      queue: new Map(),
      delivered: 0,
      rejected: 0,
      failures: 0,
      backoffUntil: 0,
      lastError: null,
      legacySince: null,
      busy: false,
      target: null,
    };
  }

  function hostFor(address) {
    let host = hosts.get(address);
    if (!host) {
      host = { busy: false, waiters: [], windowStart: now(), requestsInWindow: 0, bytesInWindow: 0 };
      hosts.set(address, host);
    }
    return host;
  }

  /** Called after every synced poll: the current peers and height from the chain. */
  function refresh(snapshot) {
    height = snapshot.height;
    let endpoints = [];
    try {
      endpoints = listPeers(snapshot);
    } catch {
      endpoints = [];
    }
    const own = ownStakeTxid() ?? null;
    const wanted = endpoints.filter(({ stakeId, apiUrl }) => stakeId !== own && apiUrl !== ownApiUrl);
    if (wanted.length > MAX_FORWARD_PEERS && !overCapLogged) {
      overCapLogged = true;
      log(`presignature forwarding: ${wanted.length} peers, forwarding to the first ${MAX_FORWARD_PEERS} by stake id`);
    }
    const next = new Map();
    for (const endpoint of wanted.slice(0, MAX_FORWARD_PEERS)) {
      const existing = peers.get(endpoint.stakeId);
      if (existing && existing.apiUrl !== endpoint.apiUrl) {
        // A new address is a new server: its old failures and release say nothing about it.
        existing.apiUrl = endpoint.apiUrl;
        existing.failures = 0;
        existing.backoffUntil = 0;
        existing.legacySince = null;
        existing.target = null;
      }
      next.set(endpoint.stakeId, existing ?? newPeer(endpoint));
    }
    peers = next;
    // Hosts no peer resolves to any more are forgotten (at most one per peer is kept).
    const inUse = new Set([...peers.values()].map((peer) => peer.target?.address));
    for (const [address, host] of hosts) if (!inUse.has(address) && !host.busy) hosts.delete(address);
  }

  // Hands the address to the next waiting catch-up, if any, or marks it free.
  function releaseHost(host) {
    const next = stopped ? undefined : host.waiters.shift();
    if (next) next(true);
    else host.busy = false;
  }

  // Takes the address, waiting in line up to `waitMs`; false if it stayed busy that long.
  function acquireHost(host, waitMs) {
    if (stopped) return Promise.resolve(false);
    if (!host.busy) {
      host.busy = true;
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const index = host.waiters.indexOf(take);
        if (index >= 0) host.waiters.splice(index, 1);
        resolve(false);
      }, waitMs);
      // The wait never holds the process open (shutdown ends it through stop() anyway).
      timer.unref?.();
      function take(granted) {
        clearTimeout(timer);
        resolve(granted);
      }
      host.waiters.push(take);
    });
  }

  // The peer's checked address, resolved again after RESOLVED_ADDRESS_TTL_MS; null after a failure (recorded).
  async function targetFor(peer) {
    if (peer.target && now() - peer.target.at < RESOLVED_ADDRESS_TTL_MS) return peer.target;
    try {
      const { address, family } = await resolve(peer.apiUrl);
      peer.target = { address, family, at: now() };
      return peer.target;
    } catch (error) {
      fail(peer, typeof error?.code === "string" ? error.code : "PEER_DNS_FAILED");
      return null;
    }
  }

  /** A seller's presignature this node just stored for the first time: queue it for every peer. */
  function enqueue(listingTxid, lotIndex) {
    if (stopped) return;
    const key = presignKey(String(listingTxid).toLowerCase(), lotIndex);
    for (const peer of peers.values()) {
      if (peer.queue.has(key)) continue;
      if (peer.queue.size >= MAX_PEER_QUEUE) {
        peer.queue.delete(peer.queue.keys().next().value);
        dropped.oldest += 1;
      }
      peer.queue.set(key, { enqueuedAt: now(), waitUntilHeight: null, notConfirmedTries: 0 });
    }
  }

  // The per-address minute budget: whether one more request of `bytes` fits, and charging it when it does.
  function admit(host, bytes) {
    const current = now();
    if (current - host.windowStart >= 60_000) {
      host.windowStart = current;
      host.requestsInWindow = 0;
      host.bytesInWindow = 0;
    }
    if (host.requestsInWindow + 1 > PEER_REQUESTS_PER_MINUTE) return false;
    if (host.bytesInWindow + bytes > PEER_BYTES_PER_MINUTE) return false;
    host.requestsInWindow += 1;
    host.bytesInWindow += bytes;
    return true;
  }

  function fail(peer, code) {
    peer.failures += 1;
    peer.backoffUntil = now() + PEER_BACKOFF_MS[Math.min(peer.failures, PEER_BACKOFF_MS.length) - 1];
    peer.lastError = { code: peerCode(code), at: now() };
  }

  function succeed(peer) {
    peer.failures = 0;
    peer.backoffUntil = 0;
  }

  // Up to `limit` queued lots that are due, with their PSBTs. Expired lots and lots this node no longer holds a
  // presignature for (closed and swept) leave the queue here.
  function dueItems(peer, limit) {
    const items = [];
    const current = now();
    for (const [key, entry] of peer.queue) {
      if (items.length >= limit) break;
      if (current - entry.enqueuedAt > MAX_FORWARD_AGE_MS) {
        peer.queue.delete(key);
        dropped.expired += 1;
        continue;
      }
      if (entry.waitUntilHeight !== null && (height ?? -1) < entry.waitUntilHeight) continue;
      const separator = key.indexOf(":");
      const listingTxid = key.slice(0, separator);
      const lotIndex = Number(key.slice(separator + 1));
      const psbt = presignStore.presignFor(listingTxid, lotIndex);
      if (psbt === null) {
        peer.queue.delete(key);
        continue;
      }
      items.push({ key, revealTxid: listingTxid, lotIndex, psbt });
    }
    return items;
  }

  // One lot's answer from a peer. Returns "busy" when the peer could not take it now (it stays queued).
  function settle(peer, item, result) {
    if (result?.stored === true || result?.duplicate === true) {
      peer.delivered += 1;
      peer.queue.delete(item.key);
      return "done";
    }
    const code = peerCode(result?.error);
    if (code === LISTING_CLOSED) {
      peer.queue.delete(item.key);
      return "done";
    }
    if (code === LISTING_NOT_YET_CONFIRMED) {
      const entry = peer.queue.get(item.key);
      if (entry) {
        entry.notConfirmedTries += 1;
        if (entry.notConfirmedTries > NOT_CONFIRMED_RETRY_BLOCKS) {
          peer.queue.delete(item.key);
          dropped.notConfirmed += 1;
        } else {
          entry.waitUntilHeight = (height ?? 0) + 1;
        }
      }
      return "waiting";
    }
    if (code === PRESIGN_RATE_LIMITED || code === PRESIGN_STORE_FULL) return "busy";
    // The peer verified the lot against its own chain and refused it: its chain state differs from ours.
    peer.rejected += 1;
    peer.lastError = { code: peerCode(code), at: now() };
    peer.queue.delete(item.key);
    return "done";
  }

  const answerCode = (answer) =>
    answer.json?.error?.code === undefined ? `HTTP_${Number(answer.status) | 0}` : peerCode(answer.json.error.code);

  async function send(peer, host, target, items, legacy) {
    const json = legacy
      ? { revealTxid: items[0].revealTxid, lotIndex: items[0].lotIndex, psbt: items[0].psbt }
      : { items: items.map(({ revealTxid, lotIndex, psbt }) => ({ revealTxid, lotIndex, psbt })) };
    const bytes = Buffer.byteLength(JSON.stringify(json));
    if (stopped || !admit(host, bytes)) return;
    let answer;
    try {
      answer = await request({
        apiUrl: peer.apiUrl,
        path: legacy ? "/listings/presigs" : PEER_PATH,
        method: "POST",
        json,
        allowPrivate,
        resolved: target,
      });
    } catch (error) {
      fail(peer, typeof error?.code === "string" ? error.code : "PEER_NETWORK_ERROR");
      return;
    }
    host.bytesInWindow += Math.max(0, (answer.bytes ?? 0) - bytes);
    if (!legacy && isOlderReleaseAnswer(answer)) {
      peer.legacySince = now();
      log(`presignature forwarding: ${peer.apiUrl} has no ${PEER_PATH}; sending one by one`);
      return;
    }
    let results;
    if (legacy) {
      if (answer.status === 200) results = [answer.json];
      else if (answer.status === 429 || answer.status >= 500) return fail(peer, answerCode(answer));
      else results = [{ error: answerCode(answer) }];
    } else {
      results = answer.json?.results;
      if (answer.status !== 200 || !Array.isArray(results) || results.length !== items.length) {
        return fail(peer, answer.status === 200 ? INVALID_PEER_ANSWER : answerCode(answer));
      }
    }
    const outcomes = items.map((item, index) => settle(peer, item, results[index]));
    if (outcomes.includes("busy")) fail(peer, PRESIGN_RATE_LIMITED);
    else succeed(peer);
  }

  /**
   * Starts one request for every idle peer that has due lots and budget; resolves when those requests finish. The
   * node calls it every second.
   */
  function pump() {
    if (stopped) return Promise.resolve();
    const started = [];
    for (const peer of peers.values()) {
      if (peer.busy || now() < peer.backoffUntil || peer.queue.size === 0) continue;
      peer.busy = true;
      started.push(
        pushTo(peer).finally(() => {
          peer.busy = false;
        }),
      );
    }
    return Promise.all(started).then(() => undefined);
  }

  // One batch for one peer, if its address has no request in flight and budget left.
  async function pushTo(peer) {
    const target = await targetFor(peer);
    if (!target || stopped) return;
    const host = hostFor(target.address);
    if (host.busy) return;
    if (peer.legacySince !== null && now() - peer.legacySince >= LEGACY_REPROBE_MS) peer.legacySince = null;
    const legacy = peer.legacySince !== null;
    const items = dueItems(peer, legacy ? 1 : PEER_PRESIGN_BATCH);
    if (items.length === 0) return;
    host.busy = true;
    try {
      await send(peer, host, target, items, legacy);
    } finally {
      releaseHost(host);
    }
  }

  // Open listings with a lot this node holds no presignature for, oldest first, at most `limit`, each with the lot
  // indexes it lacks.
  function missingListings(snapshot, limit) {
    const missing = [];
    for (const [listingTxid, listing] of snapshot.ledger?.listings ?? []) {
      if (missing.length >= limit) break;
      const lacking = (listing.lots ?? [])
        .filter((lot) => isBuyableLotStatus(lot.status) && !presignStore.hasPresign(listingTxid, lot.lotIndex))
        .map((lot) => lot.lotIndex);
      if (lacking.length > 0) missing.push({ listingTxid, lacking });
    }
    return missing;
  }

  // From a peer's catch-up answer, only the lots this node lacks, each once (Fable M-3): at most the listing's own
  // lot count, whatever the peer sent.
  function wantedItems(listingTxid, lacking, presigs) {
    const wanted = new Set(lacking);
    const items = [];
    for (const entry of presigs) {
      if (wanted.size === 0) break;
      if (!wanted.delete(entry?.lotIndex)) continue;
      items.push({ revealTxid: listingTxid, lotIndex: entry.lotIndex, psbt: entry?.psbt });
    }
    return items;
  }

  async function pullFromPeer(peer, listings, read) {
    // A peer in backoff does not take its address (Fable M-A); its listings wait for the next round.
    if (peer.busy || listings.length === 0 || now() < peer.backoffUntil) return;
    peer.busy = true;
    let host = null;
    try {
      const target = await targetFor(peer);
      if (!target) return;
      const candidate = hostFor(target.address);
      // Another stake may use the same address: wait in line for it rather than skip this round.
      if (!(await acquireHost(candidate, pullHostWaitMs))) return;
      host = candidate;
      for (const { listingTxid, lacking } of listings) {
        if (stopped || now() < peer.backoffUntil || !admit(host, 0)) return;
        let answer;
        try {
          answer = await request({
            apiUrl: peer.apiUrl,
            path: `/listings/${listingTxid}/presigs`,
            method: "GET",
            allowPrivate,
            resolved: target,
            maxResponseBytes: MAX_PULL_RESPONSE_BYTES,
          });
        } catch (error) {
          fail(peer, typeof error?.code === "string" ? error.code : "PEER_NETWORK_ERROR");
          return;
        }
        pullState.requests += 1;
        host.bytesInWindow += answer.bytes ?? 0;
        if (answer.status === 429 || answer.status >= 500) {
          fail(peer, answerCode(answer));
          return;
        }
        succeed(peer);
        const presigs = answer.status === 200 && Array.isArray(answer.json?.presigs) ? answer.json.presigs : [];
        const items = wantedItems(listingTxid, lacking, presigs);
        // Verified a few at a time, yielding between steps, so a large answer never blocks the event loop for long.
        for (let start = 0; start < items.length; start += PULLED_ITEMS_PER_CALL) {
          const chunk = items.slice(start, start + PULLED_ITEMS_PER_CALL);
          // Read before adding: two peers' rounds run at once, and `x += await` would add to a stale value.
          const stored = await read((snapshot) => presignStore.storePulled(snapshot, chunk));
          pullState.stored += stored;
          await new Promise((resolve) => setImmediate(resolve));
        }
      }
    } finally {
      if (host) releaseHost(host);
      peer.busy = false;
    }
  }

  /**
   * Catch-up, when due: asks peers round robin for the presignatures of open lots this node lacks. `read` runs a
   * function on the follower's current snapshot. Resolves when the round ends; a round already running is not doubled.
   */
  async function pull(read) {
    if (stopped || pullState.running || height === null || peers.size === 0) return;
    if (pullState.lastHeight !== null && height < pullState.lastHeight + PULL_INTERVAL_BLOCKS) return;
    pullState.running = true;
    pullState.lastHeight = height;
    const round = pullState.round;
    pullState.round += 1;
    try {
      const peerList = [...peers.values()];
      const missing = await read((snapshot) => missingListings(snapshot, peerList.length * PULL_LISTINGS_PER_PEER));
      const assigned = peerList.map(() => []);
      missing.forEach((listing, index) => assigned[(index + round) % peerList.length].push(listing));
      await Promise.all(peerList.map((peer, index) => pullFromPeer(peer, assigned[index], read)));
    } finally {
      pullState.running = false;
    }
  }

  /**
   * Shutdown: no new queueing, grants or requests from now on; every catch-up waiting for an address ends as not
   * granted at once, so no wait timer keeps running. A request already in flight ends on its own time limit.
   */
  function stop() {
    stopped = true;
    for (const host of hosts.values()) {
      for (const take of host.waiters.splice(0)) take(false);
    }
  }

  return Object.freeze({
    refresh,
    enqueue,
    pump,
    pull,
    stop,
    /**
     * The forwarding state for /status: per peer, what was delivered, what waits, what was refused, the last error.
     * At most STATUS_LISTED_PEERS peers are listed; peerCount and unlistedPeers cover the rest.
     */
    get status() {
      const all = [...peers.values()];
      const unlisted = all.slice(STATUS_LISTED_PEERS);
      const sum = (field) => unlisted.reduce((total, peer) => total + (field(peer) ?? 0), 0);
      return {
        state: "enabled",
        peerCount: all.length,
        unlistedPeers: {
          count: unlisted.length,
          delivered: sum((peer) => peer.delivered),
          queued: sum((peer) => peer.queue.size),
          rejected: sum((peer) => peer.rejected),
          failing: unlisted.filter((peer) => peer.failures > 0).length,
        },
        peers: all.slice(0, STATUS_LISTED_PEERS).map((peer) => ({
          stakeId: peer.stakeId,
          apiUrl: peer.apiUrl,
          delivered: peer.delivered,
          queued: peer.queue.size,
          rejected: peer.rejected,
          failures: peer.failures,
          backoffUntil: isoOrNull(peer.backoffUntil > now() ? peer.backoffUntil : 0),
          olderRelease: peer.legacySince !== null,
          lastError: peer.lastError ? { code: peer.lastError.code, at: isoOrNull(peer.lastError.at) } : null,
        })),
        dropped: { ...dropped },
        pull: { lastHeight: pullState.lastHeight, requests: pullState.requests, stored: pullState.stored },
      };
    },
  });
}
