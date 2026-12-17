import { parseStatusViewMapEntries } from "../../packages/zsat-core/src/status-view-raw.mjs";
import { areWalletRuleDocuments, isWalletLaunchPhase } from "./wallet-network-rules.mjs";
import { referrerPayoutSeq } from "../../packages/zsat-core/src/rules/referrer-payout-seq.mjs";
import { mintReferralFacts } from "../src/wallet-preview-browser.mjs";
import {
  attachAgreedDisplaySourceData,
  compareNoteScanBlocks,
  normalizeNoteScanBlocks,
} from "../src/note-scan-agreement.mjs";
import { BN254_SCALAR_MODULUS, NOTE_TREE_DEPTH } from "../../packages/zsat-core/src/params/consensus.mjs";
import { NOTE_CIPHERTEXT_HEX_LENGTH } from "../../packages/zsat-core/src/encoding/note-ciphertext.mjs";
import { getStateRootV2GroupNames } from "../../packages/zsat-core/src/state/state-root-v2.mjs";

export const MAX_NOTE_SCAN_RESPONSE_BYTES = 64 * 1024 * 1024;
export const MAX_SCAN_BLOCKS_PER_PAGE = 144;
export const MAX_NOTE_SCAN_JSON_DEPTH = 32;
export const MAX_NOTE_SCAN_BLOCK_WEIGHT_UNITS = 4_000_000;
export const MIN_NOTE_RECORD_OUTPUT_WEIGHT_UNITS = 36;
// Each leaf record needs a distinct minimum 9-byte serialized Bitcoin output (36 weight units).
export const MAX_NOTE_SCAN_RECORDS_PER_BLOCK =
  (MAX_NOTE_SCAN_BLOCK_WEIGHT_UNITS - (MAX_NOTE_SCAN_BLOCK_WEIGHT_UNITS % MIN_NOTE_RECORD_OUTPUT_WEIGHT_UNITS)) /
  MIN_NOTE_RECORD_OUTPUT_WEIGHT_UNITS;
export const MAX_NOTE_SCAN_PAYLOAD_HEX_LENGTH = 8_000_000;
export const MAX_NOTE_TREE_LEAVES = 1n << BigInt(NOTE_TREE_DEPTH);

function randomIndex(length, cryptoApi) {
  if (!Number.isSafeInteger(length) || length < 1 || length > 0xffffffff) {
    throw new RangeError("node endpoint count is outside the random selector range");
  }
  const range = 0x1_0000_0000;
  const limit = Math.floor(range / length) * length; // consensus-math-allow: unbiased non-monetary uint32 selection.
  const value = new Uint32Array(1);
  do {
    cryptoApi.getRandomValues(value);
  } while (value[0] >= limit);
  return value[0] % length;
}

// The node-check failures carry their name both as message (kept for callers matching it) and as code.
function nodeCheckError(code) {
  return Object.assign(new Error(code), { code });
}

// Up to three endpoints chosen at random. An early network may have only one to three nodes, so fewer is
// accepted and reported as agreedNodes; with none there is nothing to check against.
const MAX_AGREEING_ENDPOINTS = 3;

function chooseEndpoints(endpoints, cryptoApi) {
  if (!Array.isArray(endpoints) || endpoints.length < 1) {
    throw new RangeError("at least one node endpoint is required for status-root verification");
  }
  const remaining = [...endpoints];
  const selected = [];
  const count = endpoints.length < MAX_AGREEING_ENDPOINTS ? endpoints.length : MAX_AGREEING_ENDPOINTS;
  while (selected.length < count) {
    const index = randomIndex(remaining.length, cryptoApi);
    selected.push(remaining[index]);
    remaining.splice(index, 1);
  }
  return selected;
}

// Fable review round 2, N4: an endpoint's upgrade status as its answer shows it. A 503 NODE_OUTDATED answer is
// OUTDATED; a /status or /status-view answer reports its own upgrade.status, and one without the upgrade view comes
// from a release before rule version 2 (PRE_UPGRADE).
const UPGRADE_STATUSES = new Set(["CURRENT", "UPGRADE_REQUIRED", "OUTDATED"]);

// A node whose rule documents or phase two opening height are not this wallet's counts as OUTDATED.
function answerUpgradeStatus(body) {
  if (!areWalletRuleDocuments(body?.ruleDocuments) || !isWalletLaunchPhase(body?.launchPhase)) return "OUTDATED";
  const status = body?.upgrade?.status;
  return UPGRADE_STATUSES.has(status) ? status : "PRE_UPGRADE";
}

async function isOutdatedAnswer(response) {
  if (response?.status !== 503 || typeof response.json !== "function") return false;
  try {
    return (await response.json())?.error?.code === "NODE_OUTDATED";
  } catch {
    return false;
  }
}

// Answers that are compared once a CURRENT node answered: CURRENT and UPGRADE_REQUIRED nodes still apply the active
// rules, so their roots must match. Only OUTDATED and pre-upgrade nodes are left out (Fable review round 3, R2).
const COMPARABLE_STATUSES = new Set(["CURRENT", "UPGRADE_REQUIRED"]);

// Endpoints an earlier agreement check annotated with upgradeStatus: when any is CURRENT, only comparable ones are
// asked.
function preferCurrentEndpoints(endpoints) {
  if (!Array.isArray(endpoints)) return endpoints;
  if (!endpoints.some((endpoint) => endpoint?.upgradeStatus === "CURRENT")) return endpoints;
  return endpoints.filter((endpoint) => COMPARABLE_STATUSES.has(endpoint?.upgradeStatus));
}

// Fetches `path` from up to three endpoints chosen at random and requires the same snapshot (height and state root)
// from the ones it compares: the CURRENT answers when at least one exists, otherwise every answer. Non-CURRENT and
// pre-upgrade answers are then left out instead of failing the read (N4). Returns the compared bodies and, for every
// asked endpoint, its upgrade status.
async function fetchAgreedSnapshots({ endpoints, path, fetchImpl, cryptoApi }) {
  if (typeof fetchImpl !== "function") throw new TypeError("fetch is required for node status verification");
  if (!cryptoApi || typeof cryptoApi.getRandomValues !== "function") {
    throw new TypeError("Web Crypto is required to select node endpoints");
  }
  const selected = chooseEndpoints(preferCurrentEndpoints(endpoints), cryptoApi);
  const answers = await Promise.all(
    selected.map(async (endpoint) => {
      let response;
      try {
        response = await fetchImpl(new URL(path, endpoint.apiUrl), {
          method: "GET",
          cache: "no-store",
        });
      } catch {
        throw nodeCheckError("NODE_STATUS_UNAVAILABLE");
      }
      if (!response.ok) {
        if (await isOutdatedAnswer(response)) return { endpoint, body: null, upgradeStatus: "OUTDATED", refused: true };
        throw nodeCheckError("NODE_STATUS_UNAVAILABLE");
      }
      let body;
      try {
        body = await response.json();
      } catch {
        throw nodeCheckError("NODE_STATUS_MALFORMED");
      }
      return { endpoint, body, upgradeStatus: answerUpgradeStatus(body) };
    }),
  );
  const hasCurrent = answers.some((answer) => answer.upgradeStatus === "CURRENT");
  const compared = hasCurrent
    ? answers.filter((answer) => COMPARABLE_STATUSES.has(answer.upgradeStatus))
    : answers.filter((answer) => !answer.refused);
  if (compared.length === 0) throw nodeCheckError("NODE_STATUS_UNAVAILABLE");
  const bodies = compared.map((answer) => answer.body);
  // Every compared answer must be a snapshot, not only the first one the others are compared with.
  if (
    bodies.some((body) => !Number.isSafeInteger(body?.height) || !/^[0-9a-f]{64}$/i.test(String(body?.stateRoot ?? "")))
  ) {
    throw nodeCheckError("NODE_STATUS_MALFORMED");
  }
  const [reference, ...others] = bodies;
  if (others.some((body) => body.height !== reference.height || body.stateRoot !== reference.stateRoot)) {
    throw nodeCheckError("NODE_STATE_ROOT_MISMATCH");
  }
  return { bodies, answers, compared };
}

export async function verifyNodeEndpointAgreement({
  endpoints,
  fetchImpl = globalThis.fetch,
  cryptoApi = globalThis.crypto,
}) {
  const {
    bodies: statuses,
    answers,
    compared,
  } = await fetchAgreedSnapshots({
    endpoints,
    path: "/status",
    fetchImpl,
    cryptoApi,
  });
  // spec-upgrade-safety R4/R5 (Fable review 2026-11-22, finding 3): the nodes must also agree on the rule version the
  // next block runs under and on the quiet period. A node without the upgrade view runs a release before rule
  // version 2 support and is not trusted to report either; it is left out when a CURRENT node answered (N4).
  if (
    statuses.some(
      (status) =>
        !Number.isSafeInteger(status.ruleVersion) ||
        !status.upgrade ||
        typeof status.upgrade !== "object" ||
        typeof status.upgrade.quietPeriod !== "boolean" ||
        typeof status.upgrade.status !== "string",
    )
  ) {
    throw nodeCheckError("NODE_RULE_STATE_MISSING");
  }
  const [reference] = statuses;
  if (
    statuses.some(
      (status) =>
        status.ruleVersion !== reference.ruleVersion || status.upgrade.quietPeriod !== reference.upgrade.quietPeriod,
    )
  ) {
    throw nodeCheckError("NODE_RULE_VERSION_MISMATCH");
  }
  const endpointStatuses = answers.map(({ endpoint, upgradeStatus }) =>
    Object.freeze({ stakeId: endpoint.stakeId, apiUrl: endpoint.apiUrl, upgradeStatus }),
  );
  return Object.freeze({
    height: reference.height,
    stateRoot: reference.stateRoot,
    agreedNodes: statuses.length,
    ruleVersion: reference.ruleVersion,
    quietPeriod: reference.upgrade.quietPeriod,
    // Every asked node runs the active rules; a wallet trades only when this is true.
    allCurrent: answers.every((answer) => answer.upgradeStatus === "CURRENT"),
    // Every asked endpoint with its upgrade status (CURRENT, UPGRADE_REQUIRED, OUTDATED or PRE_UPGRADE).
    endpoints: Object.freeze(endpointStatuses),
    askedNodes: answers.length,
    comparedNodes: compared.length,
    // R2: when several nodes were asked and only one could be compared, a single node vouches for the chain: a wallet
    // must not build trades on that, and should say so instead.
    tradeable: compared.length >= (answers.length < 2 ? answers.length : 2),
    // The compared endpoints, annotated, for the agreed /status-view and /notes/scan reads that follow.
    comparedEndpoints: Object.freeze(
      compared.map(({ endpoint, upgradeStatus }) => Object.freeze({ ...endpoint, upgradeStatus })),
    ),
  });
}

/** Fetches the same note scan range from selected nodes and returns ready-to-scan agreed block records. */
export async function fetchAgreedNoteScans({
  endpoints,
  fromHeight,
  limit,
  fetchImpl = globalThis.fetch,
  cryptoApi = globalThis.crypto,
}) {
  if (!Number.isSafeInteger(fromHeight) || fromHeight < 0) throw new TypeError("fromHeight must be nonnegative");
  if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError("limit must be positive");
  if (typeof fetchImpl !== "function") throw new TypeError("fetch is required for node scan verification");
  // N4: endpoints annotated by verifyNodeEndpointAgreement are narrowed to the CURRENT ones when any is CURRENT.
  endpoints = preferCurrentEndpoints(endpoints);
  const selected = chooseEndpoints(endpoints, cryptoApi);
  const path = `/notes/scan?fromHeight=${fromHeight}&limit=${limit}`;
  const fullGroups = (endpoints.length - (endpoints.length % MAX_AGREEING_ENDPOINTS)) / MAX_AGREEING_ENDPOINTS;
  const attemptCount = endpoints.length < MAX_AGREEING_ENDPOINTS ? 1 : fullGroups < 3 ? fullGroups : 3;
  const attemptedEndpointUrls = new Set(selected.map(({ apiUrl }) => apiUrl));
  let lastError;
  for (let attempt = 0; attempt < attemptCount; attempt += 1) {
    const attemptEndpoints =
      attempt === 0
        ? selected
        : chooseEndpoints(
            endpoints.filter(({ apiUrl }) => !attemptedEndpointUrls.has(apiUrl)),
            cryptoApi,
          );
    for (const { apiUrl } of attemptEndpoints) attemptedEndpointUrls.add(apiUrl);
    try {
      const answers = await Promise.all(
        attemptEndpoints.map(async ({ apiUrl }) => {
          let response;
          try {
            response = await fetchImpl(new URL(path, apiUrl), {
              method: "GET",
              cache: "no-store",
            });
          } catch {
            throw nodeCheckError("NODE_STATUS_UNAVAILABLE");
          }
          if (!response.ok) {
            // An OUTDATED node refuses note scans (503 NODE_OUTDATED); it is left out while another node answers.
            if (await isOutdatedAnswer(response)) return null;
            throw nodeCheckError("NODE_STATUS_UNAVAILABLE");
          }
          try {
            const body = await readBoundedJson(response);
            if (!Number.isSafeInteger(body?.height) || !Array.isArray(body.blocks)) {
              throw nodeCheckError("NODE_STATUS_MALFORMED");
            }
            const blockLimit = limit < MAX_SCAN_BLOCKS_PER_PAGE ? limit : MAX_SCAN_BLOCKS_PER_PAGE;
            if (body.blocks.length > blockLimit) throw nodeCheckError("NOTE_SCAN_ROOT_MISMATCH");
            // A node keeps no record below its replay start height, so a page may begin after fromHeight. The scan's
            // first-block anchor (leaf 0 or expectedStart) catches any block skipped this way.
            let expectedHeight = body.blocks[0]?.height;
            if (body.blocks.length > 0 && !(Number.isSafeInteger(expectedHeight) && expectedHeight >= fromHeight)) {
              throw nodeCheckError("NOTE_SCAN_ROOT_MISMATCH");
            }
            for (const block of body.blocks) {
              validateNoteScanBlock(block);
              if (block.height !== expectedHeight) throw nodeCheckError("NOTE_SCAN_ROOT_MISMATCH");
              expectedHeight += 1;
            }
            return body;
          } catch (error) {
            if (
              error?.code === "NODE_STATUS_MALFORMED" ||
              error?.code === "NOTE_SCAN_ROOT_MISMATCH" ||
              error?.code === "NOTE_SCAN_RESPONSE_TOO_LARGE"
            ) {
              throw error;
            }
            throw nodeCheckError("NODE_STATUS_MALFORMED");
          }
        }),
      );
      const scans = answers.filter((scan) => scan !== null);
      if (scans.length === 0) throw nodeCheckError("NODE_STATUS_UNAVAILABLE");
      const commonLength = scans.reduce(
        (shortest, scan) => (scan.blocks.length < shortest ? scan.blocks.length : shortest),
        scans[0].blocks.length,
      );
      const firstTruncatedHeight = commonLength === 0 ? fromHeight : scans[0].blocks[commonLength - 1].height + 1;
      const hasDifferentScanLengths = scans.some((scan) => scan.blocks.length !== commonLength);
      if (commonLength === 0 && hasDifferentScanLengths) {
        throw nodeCheckError("NOTE_SCAN_ROOT_MISMATCH");
      }
      const requestedBlockCount = limit < MAX_SCAN_BLOCKS_PER_PAGE ? limit : MAX_SCAN_BLOCKS_PER_PAGE;
      // A node may end a page early because the next block would not fit its response budget. It says so by naming
      // the next block it will serve (nextHeight); a short page that does not name it is still a mismatch.
      if (
        commonLength < requestedBlockCount &&
        scans.some(
          (scan) =>
            scan.blocks.length === commonLength &&
            scan.height >= firstTruncatedHeight &&
            (commonLength === 0 || scan.nextHeight !== firstTruncatedHeight),
        )
      ) {
        throw nodeCheckError("NOTE_SCAN_ROOT_MISMATCH");
      }
      const comparedBlocks = normalizeNoteScanBlocks(scans[0].blocks.slice(0, commonLength));
      for (const scan of scans.slice(1)) {
        compareNoteScanBlocks(comparedBlocks, scan.blocks.slice(0, commonLength), nodeCheckError);
      }
      const referenceBlocks = attachAgreedDisplaySourceData(
        comparedBlocks,
        scans.map((scan) => scan.blocks.slice(0, commonLength)),
      );
      return Object.freeze({
        blocks: referenceBlocks,
        agreedNodeScans: scans.slice(1).map((scan) => normalizeNoteScanBlocks(scan.blocks.slice(0, commonLength))),
        identificationSource: scans.length > 1 ? "multi-node" : "single-node",
        rootSource: scans.length > 1 ? "agreed" : "single-node",
        agreedNodes: scans.length,
        askedNodes: answers.length,
        comparedNodes: scans.length,
        tradeable: scans.length >= (answers.length < 2 ? answers.length : 2),
      });
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

async function readBoundedJson(response) {
  let text;
  if (response.body?.getReader) {
    const reader = response.body.getReader();
    const chunks = [];
    let byteCount = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      byteCount += value.byteLength;
      if (byteCount > MAX_NOTE_SCAN_RESPONSE_BYTES) {
        try {
          await reader.cancel();
        } catch (error) {
          throw Object.assign(nodeCheckError("NOTE_SCAN_RESPONSE_TOO_LARGE"), { cause: error });
        }
        throw nodeCheckError("NOTE_SCAN_RESPONSE_TOO_LARGE");
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(byteCount);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } else {
    if (typeof response.text === "function") {
      text = await response.text();
    } else if (typeof response.json === "function") {
      text = JSON.stringify(await response.json());
    } else {
      throw nodeCheckError("NODE_STATUS_MALFORMED");
    }
    if (new TextEncoder().encode(text).byteLength > MAX_NOTE_SCAN_RESPONSE_BYTES) {
      throw nodeCheckError("NOTE_SCAN_RESPONSE_TOO_LARGE");
    }
  }
  try {
    const body = JSON.parse(text);
    assertJsonDepthLimit(body);
    return body;
  } catch {
    throw nodeCheckError("NODE_STATUS_MALFORMED");
  }
}

function assertJsonDepthLimit(rootValue) {
  const pending = [{ value: rootValue, depth: 0 }];
  while (pending.length > 0) {
    const current = pending.pop();
    if (current.depth > MAX_NOTE_SCAN_JSON_DEPTH) throw nodeCheckError("NODE_STATUS_MALFORMED");
    if (Array.isArray(current.value)) {
      for (const child of current.value) pending.push({ value: child, depth: current.depth + 1 });
    } else if (current.value !== null && typeof current.value === "object") {
      for (const key of Object.keys(current.value)) {
        pending.push({ value: current.value[key], depth: current.depth + 1 });
      }
    }
  }
}

export function validateNoteScanBlock(block) {
  if (
    !Number.isSafeInteger(block?.height) ||
    !/^[0-9a-f]{64}$/.test(String(block.hash ?? "")) ||
    !/^[0-9a-f]{64}$/.test(String(block.stateRoot ?? "")) ||
    !/^(0|[1-9][0-9]*)$/.test(String(block.noteRoot ?? "")) ||
    !/^(0|[1-9][0-9]*)$/.test(String(block.previousNoteRoot ?? "")) ||
    !Number.isSafeInteger(block.firstLeafIndex) ||
    block.firstLeafIndex < 0 ||
    !Number.isSafeInteger(block.leafCount) ||
    block.leafCount < 0 ||
    !Array.isArray(block.frontier) ||
    !Array.isArray(block.leaves) ||
    !Array.isArray(block.newCommitments) ||
    !Array.isArray(block.payloads) ||
    !Array.isArray(block.refunds) ||
    !Array.isArray(block.nullifiers) ||
    !Array.isArray(block.mints) ||
    !Array.isArray(block.claims) ||
    block.leaves.length > MAX_NOTE_SCAN_RECORDS_PER_BLOCK ||
    block.newCommitments.length > MAX_NOTE_SCAN_RECORDS_PER_BLOCK ||
    block.payloads.length > MAX_NOTE_SCAN_RECORDS_PER_BLOCK ||
    block.refunds.length > MAX_NOTE_SCAN_RECORDS_PER_BLOCK ||
    block.nullifiers.length > MAX_NOTE_SCAN_RECORDS_PER_BLOCK ||
    block.mints.length > MAX_NOTE_SCAN_RECORDS_PER_BLOCK ||
    block.claims.length > MAX_NOTE_SCAN_RECORDS_PER_BLOCK ||
    block.leaves.length !== block.leafCount ||
    block.leaves.length !== block.newCommitments.length ||
    block.frontier.length !== NOTE_TREE_DEPTH ||
    block.stateRootGroupRoots === null ||
    typeof block.stateRootGroupRoots !== "object" ||
    Array.isArray(block.stateRootGroupRoots)
  ) {
    throw nodeCheckError("NOTE_SCAN_ROOT_MISMATCH");
  }
  if (BigInt(block.firstLeafIndex) + BigInt(block.leafCount) > MAX_NOTE_TREE_LEAVES) {
    throw nodeCheckError("NOTE_SCAN_ROOT_MISMATCH");
  }
  if (Object.keys(block.stateRootGroupRoots).sort().join("\0") !== getStateRootV2GroupNames().sort().join("\0")) {
    throw nodeCheckError("NOTE_SCAN_ROOT_MISMATCH");
  }
  for (const groupRoot of Object.values(block.stateRootGroupRoots)) {
    if (!/^[0-9a-f]{64}$/.test(groupRoot)) throw nodeCheckError("NOTE_SCAN_ROOT_MISMATCH");
  }
  for (const field of [
    block.noteRoot,
    block.previousNoteRoot,
    ...block.leaves,
    ...block.frontier.filter((v) => v !== null),
  ]) {
    if (!/^(0|[1-9][0-9]*)$/.test(String(field)) || BigInt(field) >= BN254_SCALAR_MODULUS) {
      throw nodeCheckError("NOTE_SCAN_ROOT_MISMATCH");
    }
  }
  const totalPayloadHexLength = block.payloads.reduce((total, payload) => {
    if (typeof payload?.payloadHex !== "string" || !/^(?:[0-9a-f]{2})*$/.test(payload.payloadHex)) {
      throw nodeCheckError("NOTE_SCAN_ROOT_MISMATCH");
    }
    return total + payload.payloadHex.length;
  }, 0);
  if (totalPayloadHexLength > MAX_NOTE_SCAN_PAYLOAD_HEX_LENGTH) {
    throw nodeCheckError("NOTE_SCAN_ROOT_MISMATCH");
  }
  if (
    block.newCommitments.some(
      (record, offset) =>
        typeof record?.commitment !== "string" ||
        !/^(0|[1-9][0-9]*)$/.test(record.commitment) ||
        BigInt(record.commitment) >= BN254_SCALAR_MODULUS ||
        record.leafIndex !== block.firstLeafIndex + offset ||
        String(record.commitment) !== String(block.leaves[offset]) ||
        (record.ciphertextHex !== undefined &&
          !new RegExp(`^[0-9a-f]{${NOTE_CIPHERTEXT_HEX_LENGTH}}$`).test(record.ciphertextHex)),
    )
  )
    throw nodeCheckError("NOTE_SCAN_ROOT_MISMATCH");
  if (
    block.nullifiers.some(
      (nullifier) =>
        typeof nullifier !== "string" ||
        !/^(0|[1-9][0-9]*)$/.test(nullifier) ||
        BigInt(nullifier) >= BN254_SCALAR_MODULUS,
    )
  )
    throw nodeCheckError("NOTE_SCAN_ROOT_MISMATCH");
}

/**
 * The facts a "btc-10pct" MINT pays its referrer from (mintReferralFacts: the payer's binding and the referrer entries
 * involved), as up to three nodes report them from /status-view. One node could otherwise name its own script as the
 * referrer's and take the referrer's 10% (review 23 M-1): the nodes asked must agree on the snapshot and on the facts,
 * or nothing is returned (code MINT_REFERRAL_FACTS_MISMATCH). Pass the result to buildMint as confirmedMintReferral.
 */
export async function readAgreedMintReferral({
  endpoints,
  payerScriptHex,
  referrerPk = null,
  fetchImpl = globalThis.fetch,
  cryptoApi = globalThis.crypto,
}) {
  if (typeof payerScriptHex !== "string" || !/^(?:[0-9a-f]{2})+$/i.test(payerScriptHex)) {
    throw new TypeError("payerScriptHex must be the MINT carrier funding script");
  }
  if (referrerPk !== null && !/^\d+$/.test(String(referrerPk))) {
    throw new TypeError("referrerPk must be a decimal field element");
  }
  const { bodies: views, answers } = await fetchAgreedSnapshots({
    endpoints,
    path: "/status-view",
    fetchImpl,
    cryptoApi,
  });
  const facts = views.map((view) => {
    let parsed;
    try {
      parsed = {
        referrers: parseStatusViewMapEntries(view?.referrers, "referrers"),
        referralBindings: parseStatusViewMapEntries(view?.referralBindings, "referralBindings"),
      };
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      throw nodeCheckError("NODE_STATUS_MALFORMED");
    }
    return mintReferralFacts(parsed, { payerScriptHex, referrerPk });
  });
  if (facts.some((value) => value !== facts[0])) {
    throw Object.assign(new Error("the nodes asked report different referrer entries or bindings for this MINT"), {
      code: "MINT_REFERRAL_FACTS_MISMATCH",
    });
  }
  return Object.freeze({
    facts: facts[0],
    height: views[0].height,
    stateRoot: views[0].stateRoot,
    agreedNodes: views.length,
    askedNodes: answers.length,
    comparedNodes: views.length,
    tradeable: views.length >= (answers.length < 2 ? answers.length : 2),
  });
}

/**
 * A referrer's payoutSeq as up to three nodes report it (from /status-view, which names no client). A CLAIM that
 * registers or changes a payout script binds this number into its proof, so one wrong node would make the user pay for
 * an invalid CLAIM: the nodes asked must agree on the snapshot and on the value, or nothing is returned. agreedNodes
 * says how many were asked, so the interface can say when only one node confirmed it.
 */
export async function readAgreedReferrerPayoutSeq({
  endpoints,
  ownerId,
  fetchImpl = globalThis.fetch,
  cryptoApi = globalThis.crypto,
}) {
  if (!/^\d+$/.test(String(ownerId ?? ""))) throw new TypeError("ownerId must be a decimal field element");
  const { bodies: views, answers } = await fetchAgreedSnapshots({
    endpoints,
    path: "/status-view",
    fetchImpl,
    cryptoApi,
  });
  const payoutSeqs = views.map((view) => {
    let referrers;
    try {
      referrers = parseStatusViewMapEntries(view?.referrers, "referrers");
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      throw nodeCheckError("NODE_STATUS_MALFORMED");
    }
    const record = referrers.get(String(ownerId));
    try {
      return referrerPayoutSeq(record).toString();
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      throw nodeCheckError("NODE_STATUS_MALFORMED");
    }
  });
  if (payoutSeqs.some((payoutSeq) => payoutSeq !== payoutSeqs[0])) {
    throw Object.assign(new Error("the nodes asked report different payoutSeq values for this referrer"), {
      code: "REFERRER_PAYOUT_SEQ_MISMATCH",
    });
  }
  return Object.freeze({
    payoutSeq: payoutSeqs[0],
    height: views[0].height,
    stateRoot: views[0].stateRoot,
    agreedNodes: views.length,
    // Fable review round 4: a read that only one of several asked nodes answered comparably is visible as such.
    askedNodes: answers.length,
    comparedNodes: views.length,
    tradeable: views.length >= (answers.length < 2 ? answers.length : 2),
  });
}
