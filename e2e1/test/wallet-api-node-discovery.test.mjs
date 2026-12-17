import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_NOTE_SCAN_JSON_DEPTH,
  MAX_NOTE_SCAN_RESPONSE_BYTES,
  MAX_SCAN_BLOCKS_PER_PAGE,
  fetchAgreedNoteScans,
  readAgreedReferrerPayoutSeq,
  verifyNodeEndpointAgreement,
} from "../wallet-api/node-discovery.mjs";
import { createStatusViewRaw } from "../../packages/zsat-core/src/status-view-raw.mjs";
import { createMarketLedger } from "../../packages/zsat-core/src/state/market-ledger.mjs";
import { createNodeLedger } from "../../packages/zsat-core/src/state/node-ledger.mjs";
import { readFile } from "node:fs/promises";
import { referrerPayoutSeq } from "../../packages/zsat-core/src/rules/referrer-payout-seq.mjs";
import { getStateRootV2GroupNames } from "../../packages/zsat-core/src/state/state-root-v2.mjs";
import { setWalletNetwork } from "../wallet-api/wallet-network.mjs";

setWalletNetwork("regtest");

const endpoints = [0, 1, 2, 3].map((index) => ({
  stakeId: String(index),
  apiUrl: `https://node-${index}.example`,
  lastDigestHeight: 100,
}));

const CURRENT_V1 = { ruleVersion: 1, upgrade: { status: "CURRENT", quietPeriod: false } };

function cryptoSequence(...values) {
  let index = 0;
  return {
    getRandomValues(target) {
      target[0] = values[index++ % values.length];
      return target;
    },
  };
}

test("node discovery returns one root when three sampled endpoints agree", async () => {
  const fetched = [];
  const result = await verifyNodeEndpointAgreement({
    endpoints,
    cryptoApi: cryptoSequence(0, 0, 0),
    fetchImpl: async (url) => {
      fetched.push(String(url));
      return {
        ok: true,
        json: async () => ({ height: 101, stateRoot: "ab".repeat(32), ...CURRENT_V1 }),
      };
    },
  });
  const { endpoints: endpointStatuses, comparedEndpoints, askedNodes, comparedNodes, tradeable, ...agreed } = result;
  assert.deepEqual(agreed, {
    height: 101,
    stateRoot: "ab".repeat(32),
    agreedNodes: 3,
    ruleVersion: 1,
    quietPeriod: false,
    allCurrent: true,
  });
  assert.deepEqual(
    endpointStatuses.map((endpoint) => endpoint.upgradeStatus),
    ["CURRENT", "CURRENT", "CURRENT"],
  );
  assert.equal(comparedEndpoints.length, 3);
  assert.deepEqual([askedNodes, comparedNodes, tradeable], [3, 3, true]);
  assert.equal(fetched.length, 3);
  assert.equal(new Set(fetched).size, 3);
});

test("node discovery fails closed when sampled endpoints disagree", async () => {
  let responseIndex = 0;
  await assert.rejects(
    verifyNodeEndpointAgreement({
      endpoints,
      cryptoApi: cryptoSequence(0, 0, 0),
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          height: 101,
          stateRoot: responseIndex++ === 2 ? "cd".repeat(32) : "ab".repeat(32),
          ...CURRENT_V1,
        }),
      }),
    }),
    { message: "NODE_STATE_ROOT_MISMATCH", code: "NODE_STATE_ROOT_MISMATCH" },
  );
});

test("node discovery requires the rule state and agreement on the rule version and quiet period", async () => {
  const agree = (bodies) => {
    let index = 0;
    return verifyNodeEndpointAgreement({
      endpoints,
      cryptoApi: cryptoSequence(0, 0, 0),
      fetchImpl: async () => {
        const body = bodies[index++];
        if (body === "OUTDATED_503") {
          return { ok: false, status: 503, json: async () => ({ error: { code: "NODE_OUTDATED" } }) };
        }
        return { ok: true, json: async () => ({ height: 101, stateRoot: "ab".repeat(32), ...body }) };
      },
    });
  };
  const v2 = { ruleVersion: 2, upgrade: { status: "CURRENT", quietPeriod: false } };
  const {
    endpoints: allStatuses,
    comparedEndpoints: _all,
    askedNodes: _a,
    comparedNodes: _c,
    tradeable: _t,
    ...allV2
  } = await agree([v2, v2, v2]);
  assert.deepEqual(allV2, {
    height: 101,
    stateRoot: "ab".repeat(32),
    agreedNodes: 3,
    ruleVersion: 2,
    quietPeriod: false,
    allCurrent: true,
  });
  assert.equal(allStatuses.length, 3);
  // Fable round 2, N4: with a CURRENT node left, a pre-upgrade node (no upgrade view) or an OUTDATED one is left out
  // and reported per endpoint instead of failing the check.
  const mixed = await agree([v2, v2, { ruleVersion: 1 }]);
  assert.equal(mixed.agreedNodes, 2);
  assert.equal(mixed.allCurrent, false);
  assert.deepEqual(
    mixed.endpoints.map((endpoint) => endpoint.upgradeStatus),
    ["CURRENT", "CURRENT", "PRE_UPGRADE"],
  );
  assert.deepEqual(
    mixed.comparedEndpoints.map((endpoint) => [endpoint.apiUrl, endpoint.upgradeStatus]),
    [
      [endpoints[0].apiUrl, "CURRENT"],
      [endpoints[1].apiUrl, "CURRENT"],
    ],
  );
  const outdatedRoot = {
    ruleVersion: 1,
    stateRoot: "cd".repeat(32),
    upgrade: { status: "OUTDATED", quietPeriod: false },
  };
  const withOutdated = await agree([v2, outdatedRoot, v2]);
  assert.equal(withOutdated.agreedNodes, 2);
  assert.equal(withOutdated.ruleVersion, 2);
  assert.deepEqual(
    withOutdated.endpoints.map((endpoint) => endpoint.upgradeStatus),
    ["CURRENT", "OUTDATED", "CURRENT"],
  );
  // With no CURRENT node, a node without the upgrade view still fails the check.
  await assert.rejects(agree([{ ruleVersion: 1 }, { ruleVersion: 1 }, { ruleVersion: 1 }]), {
    code: "NODE_RULE_STATE_MISSING",
  });
  await assert.rejects(agree([v2, v2, CURRENT_V1]), { code: "NODE_RULE_VERSION_MISMATCH" });
  const quiet = { ruleVersion: 1, upgrade: { status: "CURRENT", quietPeriod: true } };
  await assert.rejects(agree([quiet, CURRENT_V1, CURRENT_V1]), { code: "NODE_RULE_VERSION_MISMATCH" });
  assert.equal((await agree([quiet, quiet, quiet])).quietPeriod, true);
  // Only OUTDATED answers: nothing is CURRENT, so the outdated rule state is reported, not trusted for trading.
  const outdated = { ruleVersion: 1, upgrade: { status: "OUTDATED", quietPeriod: false } };
  assert.equal((await agree([outdated, outdated, outdated])).allCurrent, false);
});

test("R2: UPGRADE_REQUIRED nodes stay compared; one compared node of several is not tradeable", async () => {
  const agree = (bodies) => {
    let index = 0;
    return verifyNodeEndpointAgreement({
      endpoints,
      cryptoApi: cryptoSequence(0, 0, 0),
      fetchImpl: async () => ({ ok: true, json: async () => ({ height: 101, ...bodies[index++] }) }),
    });
  };
  const state = (status, stateRoot = "ab".repeat(32)) => ({
    stateRoot,
    ruleVersion: 1,
    upgrade: { status, quietPeriod: false },
  });
  // One node claims CURRENT on another root; two honest nodes are UPGRADE_REQUIRED: the roots are still compared.
  await assert.rejects(
    agree([state("CURRENT", "cd".repeat(32)), state("UPGRADE_REQUIRED"), state("UPGRADE_REQUIRED")]),
    {
      code: "NODE_STATE_ROOT_MISMATCH",
    },
  );
  const required = await agree([state("CURRENT"), state("UPGRADE_REQUIRED"), state("UPGRADE_REQUIRED")]);
  assert.deepEqual(
    [required.askedNodes, required.comparedNodes, required.tradeable, required.allCurrent],
    [3, 3, true, false],
  );
  // Two of three left out (OUTDATED, pre-upgrade): one node vouches alone, which is reported as not tradeable.
  const alone = await agree([
    state("CURRENT"),
    state("OUTDATED", "cd".repeat(32)),
    { stateRoot: "ef".repeat(32), ruleVersion: 1 },
  ]);
  assert.deepEqual([alone.askedNodes, alone.comparedNodes, alone.tradeable], [3, 1, false]);
  assert.deepEqual(
    alone.endpoints.map((endpoint) => endpoint.upgradeStatus),
    ["CURRENT", "OUTDATED", "PRE_UPGRADE"],
  );
  // A network with one node asked is tradeable on that node.
  const single = await verifyNodeEndpointAgreement({
    endpoints: endpoints.slice(0, 1),
    cryptoApi: cryptoSequence(0),
    fetchImpl: async () => ({ ok: true, json: async () => ({ height: 101, ...state("CURRENT") }) }),
  });
  assert.deepEqual([single.askedNodes, single.comparedNodes, single.tradeable], [1, 1, true]);
});

test("agreed /status-view and /notes/scan reads skip OUTDATED and pre-upgrade nodes while one is CURRENT", async () => {
  const outdated503 = { ok: false, status: 503, json: async () => ({ error: { code: "NODE_OUTDATED" } }) };
  // /status-view: one node refuses with 503 NODE_OUTDATED, one is pre-upgrade; the CURRENT one answers.
  const views = [
    outdated503,
    { ok: true, json: async () => ({ height: 101, stateRoot: "cd".repeat(32), referrers: [] }) },
    {
      ok: true,
      json: async () => ({
        height: 101,
        stateRoot: "ab".repeat(32),
        ruleVersion: 2,
        upgrade: { status: "CURRENT", quietPeriod: false },
        referrers: [[referrerId, { payoutSeq: "3" }]],
      }),
    },
  ];
  let viewIndex = 0;
  const payout = await readAgreedReferrerPayoutSeq({
    endpoints,
    ownerId: referrerId,
    cryptoApi: cryptoSequence(0, 0, 0),
    fetchImpl: async () => views[viewIndex++],
  });
  // One comparable node out of three asked: the value is returned, and the read says it is not tradeable.
  assert.deepEqual(payout, {
    payoutSeq: "3",
    height: 101,
    stateRoot: "ab".repeat(32),
    agreedNodes: 1,
    askedNodes: 3,
    comparedNodes: 1,
    tradeable: false,
  });
  // Every node refusing: nothing is left to read.
  await assert.rejects(
    readAgreedReferrerPayoutSeq({
      endpoints,
      ownerId: referrerId,
      cryptoApi: cryptoSequence(0, 0, 0),
      fetchImpl: async () => outdated503,
    }),
    { code: "NODE_STATUS_UNAVAILABLE" },
  );
  // /notes/scan: endpoints annotated by the agreement check are narrowed to the CURRENT ones, and a 503
  // NODE_OUTDATED answer is left out of the comparison.
  const block = {
    height: 101,
    hash: "cd".repeat(32),
    stateRoot: "ab".repeat(32),
    previousNoteRoot: "0",
    frontier: Array(32).fill(null),
    stateRootGroupRoots: Object.fromEntries(getStateRootV2GroupNames().map((name) => [name, "ef".repeat(32)])),
    firstLeafIndex: 0,
    leafCount: 1,
    leaves: ["1"],
    noteRoot: "2",
    newCommitments: [{ leafIndex: 0, commitment: "1", type: "BUY", sourceData: { buyerPk: "5" } }],
    payloads: [],
    refunds: [],
    nullifiers: [],
    mints: [],
    claims: [],
  };
  const asked = [];
  const annotated = endpoints.slice(0, 3).map((endpoint, index) => ({
    ...endpoint,
    upgradeStatus: index === 2 ? "PRE_UPGRADE" : "CURRENT",
  }));
  const scans = await fetchAgreedNoteScans({
    endpoints: annotated,
    fromHeight: 101,
    limit: 1,
    cryptoApi: cryptoSequence(0),
    fetchImpl: async (url) => {
      asked.push(new URL(url).origin);
      if (asked.length === 1) return outdated503;
      return { ok: true, json: async () => ({ height: 101, blocks: [structuredClone(block)] }) };
    },
  });
  assert.equal(asked.includes(new URL(endpoints[2].apiUrl).origin), false);
  assert.equal(asked.length, 2);
  assert.equal(scans.agreedNodes, 1);
  assert.equal(scans.rootSource, "single-node");
  // Two asked, one compared (the other refused as OUTDATED): visible as not tradeable.
  assert.deepEqual([scans.askedNodes, scans.comparedNodes, scans.tradeable], [2, 1, false]);
});

test("agreed note scans compare committed roots and identification data across nodes", async () => {
  const baseBlock = {
    height: 101,
    hash: "cd".repeat(32),
    stateRoot: "ab".repeat(32),
    previousNoteRoot: "0",
    frontier: Array(32).fill(null),
    stateRootGroupRoots: Object.fromEntries(getStateRootV2GroupNames().map((name) => [name, "ef".repeat(32)])),
    firstLeafIndex: 0,
    leafCount: 1,
    leaves: ["1"],
    noteRoot: "2",
    newCommitments: [
      {
        leafIndex: 0,
        commitment: "1",
        type: "BUY",
        sourceData: { buyerPk: "5" },
      },
    ],
    payloads: [],
    refunds: [],
    nullifiers: [],
    mints: [],
    claims: [],
  };
  const result = await fetchAgreedNoteScans({
    endpoints: endpoints.slice(0, 2),
    fromHeight: 101,
    limit: 1,
    cryptoApi: cryptoSequence(0),
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        height: 101,
        blocks: [
          {
            ...structuredClone(baseBlock),
            proxyUnknownField: "ignored",
            newCommitments: [{ ...baseBlock.newCommitments[0], proxyUnknownField: "ignored" }],
          },
        ],
      }),
    }),
  });
  assert.equal(result.identificationSource, "multi-node");
  assert.equal(result.rootSource, "agreed");
  assert.deepEqual(result.agreedNodeScans, [[baseBlock]]);
  assert.equal(Object.hasOwn(result.blocks[0], "proxyUnknownField"), false);
  assert.equal(Object.hasOwn(result.blocks[0].newCommitments[0], "proxyUnknownField"), false);
  let mismatchResponseIndex = 0;
  await assert.rejects(
    fetchAgreedNoteScans({
      endpoints: endpoints.slice(0, 2),
      fromHeight: 101,
      limit: 1,
      cryptoApi: cryptoSequence(0),
      fetchImpl: async () => ({
        ok: true,
        json: async () => {
          mismatchResponseIndex += 1;
          const block = structuredClone(baseBlock);
          if (mismatchResponseIndex === 2) block.newCommitments[0].ciphertextHex = "aa".repeat(176);
          return { height: 101, blocks: [block] };
        },
      }),
    }),
    { code: "NOTE_SCAN_IDENTIFICATION_MISMATCH" },
  );
  for (const { mutate, expectedCode } of [
    { mutate: (block) => (block.nullifiers = ["1"]), expectedCode: "NOTE_SCAN_IDENTIFICATION_MISMATCH" },
    {
      mutate: (block) => (block.payloads = [{ txid: "ab".repeat(32), txIndex: 0, payloadHex: "00" }]),
      expectedCode: "NOTE_SCAN_IDENTIFICATION_MISMATCH",
    },
    { mutate: (block) => (block.hash = "11".repeat(32)), expectedCode: "NOTE_SCAN_ROOT_MISMATCH" },
  ]) {
    let responseIndex = 0;
    await assert.rejects(
      fetchAgreedNoteScans({
        endpoints: endpoints.slice(0, 2),
        fromHeight: 101,
        limit: 1,
        cryptoApi: cryptoSequence(0),
        fetchImpl: async () => ({
          ok: true,
          json: async () => {
            responseIndex += 1;
            const block = structuredClone(baseBlock);
            if (responseIndex === 2) mutate(block);
            return { height: 101, blocks: [block] };
          },
        }),
      }),
      { code: expectedCode },
    );
  }
  const single = await fetchAgreedNoteScans({
    endpoints: endpoints.slice(0, 1),
    fromHeight: 101,
    limit: 1,
    cryptoApi: cryptoSequence(0),
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ height: 101, blocks: [baseBlock] }),
    }),
  });
  assert.equal(single.identificationSource, "single-node");
  assert.equal(single.rootSource, "single-node");
  assert.deepEqual(single.agreedNodeScans, []);
  const unanchoredBlock = structuredClone(baseBlock);
  delete unanchoredBlock.noteRoot;
  await assert.rejects(
    fetchAgreedNoteScans({
      endpoints: endpoints.slice(0, 1),
      fromHeight: 101,
      limit: 1,
      cryptoApi: cryptoSequence(0),
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({ height: 101, blocks: [unanchoredBlock] }),
      }),
    }),
    { code: "NOTE_SCAN_ROOT_MISMATCH" },
  );
  let retryFetchCount = 0;
  const retryResult = await fetchAgreedNoteScans({
    endpoints: Array.from({ length: 9 }, (_, index) => ({
      apiUrl: `https://retry-${index}.example`,
    })),
    fromHeight: 101,
    limit: 1,
    cryptoApi: cryptoSequence(0),
    fetchImpl: async () => ({
      ok: true,
      json: async () => {
        retryFetchCount += 1;
        const block = structuredClone(baseBlock);
        if (retryFetchCount === 1) block.nullifiers = ["1"];
        return { height: retryFetchCount < 4 ? 101 : 102, blocks: [block] };
      },
    }),
  });
  assert.equal(retryResult.agreedNodes, 3);
  assert.equal(retryFetchCount, 6);
  assert.deepEqual(retryResult.blocks, [baseBlock]);
  let prefixFetchCount = 0;
  const commonPrefix = await fetchAgreedNoteScans({
    endpoints: endpoints.slice(0, 2),
    fromHeight: 101,
    limit: 2,
    cryptoApi: cryptoSequence(0),
    fetchImpl: async () => {
      prefixFetchCount += 1;
      return {
        ok: true,
        json: async () => ({
          height: prefixFetchCount === 1 ? 102 : 101,
          blocks: prefixFetchCount === 1 ? [baseBlock, { ...baseBlock, height: 102 }] : [baseBlock],
        }),
      };
    },
  });
  assert.equal(commonPrefix.blocks.length, 1);
  await assert.rejects(
    fetchAgreedNoteScans({
      endpoints: endpoints.slice(0, 1),
      fromHeight: 101,
      limit: MAX_SCAN_BLOCKS_PER_PAGE + 1,
      cryptoApi: cryptoSequence(0),
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({ height: 101, blocks: Array(MAX_SCAN_BLOCKS_PER_PAGE + 1).fill({}) }),
      }),
    }),
    { code: "NOTE_SCAN_ROOT_MISMATCH" },
  );
  await assert.rejects(
    fetchAgreedNoteScans({
      endpoints: endpoints.slice(0, 1),
      fromHeight: 101,
      limit: 1,
      cryptoApi: cryptoSequence(0),
      fetchImpl: async () => ({
        ok: true,
        body: {
          getReader: () => ({
            read: async () => ({ done: false, value: { byteLength: MAX_NOTE_SCAN_RESPONSE_BYTES + 1 } }),
            cancel: async () => {},
          }),
        },
      }),
    }),
    { code: "NOTE_SCAN_RESPONSE_TOO_LARGE" },
  );
  let deepValue = 1;
  for (let depth = 0; depth <= MAX_NOTE_SCAN_JSON_DEPTH; depth += 1) deepValue = [deepValue];
  await assert.rejects(
    fetchAgreedNoteScans({
      endpoints: endpoints.slice(0, 1),
      fromHeight: 101,
      limit: 1,
      cryptoApi: cryptoSequence(0),
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({ height: 101, blocks: [], unknownNested: deepValue }),
      }),
    }),
    { code: "NODE_STATUS_MALFORMED" },
  );
});

test("note scan common prefixes reject active truncation and preserve honest empty or lagging responses", async () => {
  const blockAt = (height) => ({
    height,
    hash: height.toString(16).padStart(2, "0").repeat(32),
    stateRoot: "ab".repeat(32),
    previousNoteRoot: "0",
    frontier: Array(32).fill(null),
    stateRootGroupRoots: Object.fromEntries(getStateRootV2GroupNames().map((name) => [name, "ef".repeat(32)])),
    firstLeafIndex: 0,
    leafCount: 0,
    leaves: [],
    noteRoot: "2",
    newCommitments: [],
    payloads: [],
    refunds: [],
    nullifiers: [],
    mints: [],
    claims: [],
  });
  const groupEndpoints = Array.from({ length: 6 }, (_, index) => ({ apiUrl: `https://liveness-${index}.example` }));
  let responseCount = 0;
  const firstGroup = await fetchAgreedNoteScans({
    endpoints: groupEndpoints,
    fromHeight: 101,
    limit: 2,
    cryptoApi: cryptoSequence(0),
    fetchImpl: async () => {
      responseCount += 1;
      if (responseCount <= 3) {
        return { ok: true, json: async () => ({ height: 102, blocks: [blockAt(101)] }) };
      }
      return { ok: true, json: async () => ({ height: 102, blocks: [blockAt(101), blockAt(102)] }) };
    },
  });
  assert.equal(firstGroup.agreedNodes, 3);
  assert.equal(firstGroup.blocks.length, 2);
  assert.equal(responseCount, 6);

  let emptyAndFullResponses = 0;
  const switchedGroup = await fetchAgreedNoteScans({
    endpoints: groupEndpoints,
    fromHeight: 101,
    limit: 2,
    cryptoApi: cryptoSequence(0),
    fetchImpl: async () => {
      emptyAndFullResponses += 1;
      const hasBlocks = emptyAndFullResponses !== 1;
      return {
        ok: true,
        json: async () => ({ height: 102, blocks: hasBlocks ? [blockAt(101), blockAt(102)] : [] }),
      };
    },
  });
  assert.equal(switchedGroup.agreedNodes, 3);
  assert.equal(switchedGroup.rootSource, "agreed");
  assert.equal(switchedGroup.blocks.length, 2);
  assert.equal(emptyAndFullResponses, 6);

  let allFailedResponses = 0;
  await assert.rejects(
    fetchAgreedNoteScans({
      endpoints: groupEndpoints,
      fromHeight: 101,
      limit: 2,
      cryptoApi: cryptoSequence(0),
      fetchImpl: async () => {
        allFailedResponses += 1;
        return { ok: true, json: async () => ({ height: 102, blocks: [] }) };
      },
    }),
    { code: "NOTE_SCAN_ROOT_MISMATCH", message: "NOTE_SCAN_ROOT_MISMATCH" },
  );
  assert.equal(allFailedResponses, 6);

  let honestLagResponses = 0;
  const honestLag = await fetchAgreedNoteScans({
    endpoints: endpoints.slice(0, 2),
    fromHeight: 101,
    limit: 2,
    cryptoApi: cryptoSequence(0),
    fetchImpl: async () => {
      const isLaggingNode = honestLagResponses++ === 0;
      return {
        ok: true,
        json: async () => ({
          height: isLaggingNode ? 101 : 102,
          blocks: isLaggingNode ? [blockAt(101)] : [blockAt(101), blockAt(102)],
        }),
      };
    },
  });
  assert.equal(honestLag.blocks.length, 1);
  assert.equal(honestLag.rootSource, "agreed");

  const emptyPage = await fetchAgreedNoteScans({
    endpoints: endpoints.slice(0, 2),
    fromHeight: 101,
    limit: 2,
    cryptoApi: cryptoSequence(0),
    fetchImpl: async () => ({ ok: true, json: async () => ({ height: 100, blocks: [] }) }),
  });
  assert.deepEqual(emptyPage.blocks, []);
  assert.equal(emptyPage.agreedNodes, 2);
});

const referrerId = "12345";
// Three /status-view answers at one snapshot; each element is that node's referrer record (undefined: no record).
function statusViews(...referrerRecords) {
  let responseIndex = 0;
  const fetched = [];
  const fetchImpl = async (url) => {
    fetched.push(String(url));
    const record = referrerRecords[responseIndex++];
    return {
      ok: true,
      json: async () => ({
        height: 101,
        stateRoot: "ab".repeat(32),
        referrers: record === undefined ? [] : [[referrerId, record]],
      }),
    };
  };
  return { fetchImpl, fetched };
}

test("payoutSeq is read from three nodes' status views and returned when they agree", async () => {
  const { fetchImpl, fetched } = statusViews({ payoutSeq: 2 }, { payoutSeq: "2" }, { payoutSeq: 2 });
  const result = await readAgreedReferrerPayoutSeq({
    endpoints,
    ownerId: referrerId,
    cryptoApi: cryptoSequence(0, 0, 0),
    fetchImpl,
  });
  assert.deepEqual(result, {
    payoutSeq: "2",
    height: 101,
    stateRoot: "ab".repeat(32),
    agreedNodes: 3,
    askedNodes: 3,
    comparedNodes: 3,
    tradeable: true,
  });
  assert.deepEqual(
    fetched.map((url) => new URL(url).pathname),
    ["/status-view", "/status-view", "/status-view"],
  );
  assert.equal(new Set(fetched).size, 3);
});

test("payoutSeq reads the real raw status view Map encoding", async () => {
  const ledger = createMarketLedger();
  ledger.referrers.set(referrerId, { payoutSeq: "1" });
  const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
  const nodeLedger = createNodeLedger(config);
  const raw = createStatusViewRaw({
    ledger,
    nodeLedger,
    height: 100,
    stateRoot: "ab".repeat(32),
    network: "regtest",
  });
  assert.deepEqual(raw.referrers, [[referrerId, { payoutSeq: "1" }]]);
  const result = await readAgreedReferrerPayoutSeq({
    endpoints: endpoints.slice(0, 3),
    ownerId: referrerId,
    cryptoApi: cryptoSequence(0),
    fetchImpl: async () => ({ ok: true, json: async () => raw }),
  });
  assert.equal(result.payoutSeq, "1");
});

test("a referrer no node has registered reads as payoutSeq 0", async () => {
  const { fetchImpl } = statusViews(undefined, undefined, undefined);
  const result = await readAgreedReferrerPayoutSeq({
    endpoints,
    ownerId: referrerId,
    cryptoApi: cryptoSequence(0),
    fetchImpl,
  });
  assert.equal(result.payoutSeq, "0");
});

test("referrer payout sequence defaults missing records and missing fields to zero", () => {
  assert.equal(referrerPayoutSeq(undefined), 0n);
  assert.equal(referrerPayoutSeq({}), 0n);
  assert.equal(referrerPayoutSeq({ payoutSeq: undefined }), 0n);
  assert.equal(referrerPayoutSeq({ payoutSeq: null }), 0n);
});

test("referrer payout sequence rejects noncanonical and negative values", () => {
  for (const payoutSeq of ["-1", "1.5", "abc", {}]) {
    assert.throws(() => referrerPayoutSeq({ payoutSeq }), TypeError);
  }
  assert.equal(referrerPayoutSeq({ payoutSeq: 0 }), 0n);
  assert.equal(referrerPayoutSeq({ payoutSeq: 1n }), 1n);
  assert.equal(referrerPayoutSeq({ payoutSeq: "12" }), 12n);
});

test("payoutSeq reading fails closed on a disagreeing value, a different snapshot or a malformed value", async () => {
  await assert.rejects(
    readAgreedReferrerPayoutSeq({
      endpoints,
      ownerId: referrerId,
      cryptoApi: cryptoSequence(0),
      fetchImpl: statusViews({ payoutSeq: 1 }, { payoutSeq: 1 }, { payoutSeq: 2 }).fetchImpl,
    }),
    { code: "REFERRER_PAYOUT_SEQ_MISMATCH" },
  );
  let responseIndex = 0;
  await assert.rejects(
    readAgreedReferrerPayoutSeq({
      endpoints,
      ownerId: referrerId,
      cryptoApi: cryptoSequence(0),
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          height: 101 + (responseIndex++ === 1 ? 1 : 0),
          stateRoot: "ab".repeat(32),
          referrers: [],
        }),
      }),
    }),
    { message: "NODE_STATE_ROOT_MISMATCH", code: "NODE_STATE_ROOT_MISMATCH" },
  );
  await assert.rejects(
    readAgreedReferrerPayoutSeq({
      endpoints,
      ownerId: referrerId,
      cryptoApi: cryptoSequence(0),
      fetchImpl: statusViews({ payoutSeq: "1" }, { payoutSeq: "1" }, { payoutSeq: "-1" }).fetchImpl,
    }),
    { message: "NODE_STATUS_MALFORMED", code: "NODE_STATUS_MALFORMED" },
  );
  for (const payoutSeq of ["-1", "1.5", "abc", {}]) {
    await assert.rejects(
      readAgreedReferrerPayoutSeq({
        endpoints: endpoints.slice(0, 1),
        ownerId: referrerId,
        cryptoApi: cryptoSequence(0),
        fetchImpl: statusViews({ payoutSeq }).fetchImpl,
      }),
      { code: "NODE_STATUS_MALFORMED" },
    );
  }
  for (const record of [{}, { payoutSeq: undefined }, { payoutSeq: null }]) {
    const { fetchImpl } = statusViews(record);
    const result = await readAgreedReferrerPayoutSeq({
      endpoints: endpoints.slice(0, 1),
      ownerId: referrerId,
      cryptoApi: cryptoSequence(0),
      fetchImpl,
    });
    assert.equal(result.payoutSeq, "0");
  }
});

test("malformed referrer Map encoding has a typed error; absent owner defaults to zero", async () => {
  await assert.rejects(
    readAgreedReferrerPayoutSeq({
      endpoints: endpoints.slice(0, 1),
      ownerId: referrerId,
      cryptoApi: cryptoSequence(0),
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          height: 101,
          stateRoot: "ab".repeat(32),
          referrers: {},
        }),
      }),
    }),
    { code: "NODE_STATUS_MALFORMED" },
  );
  const absent = statusViews(undefined);
  assert.equal(
    (
      await readAgreedReferrerPayoutSeq({
        endpoints: endpoints.slice(0, 1),
        ownerId: referrerId,
        cryptoApi: cryptoSequence(0),
        fetchImpl: absent.fetchImpl,
      })
    ).payoutSeq,
    "0",
  );
});

test("an early network with one or two nodes is checked against all of them; none is refused", async () => {
  for (const nodeCount of [1, 2]) {
    const fewEndpoints = endpoints.slice(0, nodeCount);
    const fetchedStatus = [];
    const status = await verifyNodeEndpointAgreement({
      endpoints: fewEndpoints,
      cryptoApi: cryptoSequence(0),
      fetchImpl: async (url) => {
        fetchedStatus.push(String(url));
        return {
          ok: true,
          json: async () => ({ height: 101, stateRoot: "ab".repeat(32), ...CURRENT_V1 }),
        };
      },
    });
    const {
      endpoints: _statuses,
      comparedEndpoints: _compared,
      askedNodes: _asked,
      comparedNodes: _n,
      tradeable: _ok,
      ...agreedStatus
    } = status;
    assert.deepEqual(agreedStatus, {
      height: 101,
      stateRoot: "ab".repeat(32),
      agreedNodes: nodeCount,
      ruleVersion: 1,
      quietPeriod: false,
      allCurrent: true,
    });
    assert.equal(new Set(fetchedStatus).size, nodeCount);
    const { fetchImpl, fetched } = statusViews(...Array(nodeCount).fill({ payoutSeq: 1 }));
    const payout = await readAgreedReferrerPayoutSeq({
      endpoints: fewEndpoints,
      ownerId: referrerId,
      cryptoApi: cryptoSequence(0),
      fetchImpl,
    });
    assert.deepEqual(payout, {
      payoutSeq: "1",
      height: 101,
      stateRoot: "ab".repeat(32),
      agreedNodes: nodeCount,
      askedNodes: nodeCount,
      comparedNodes: nodeCount,
      tradeable: true,
    });
    assert.equal(new Set(fetched).size, nodeCount);
  }
  // Two nodes still have to agree.
  await assert.rejects(
    readAgreedReferrerPayoutSeq({
      endpoints: endpoints.slice(0, 2),
      ownerId: referrerId,
      cryptoApi: cryptoSequence(0),
      fetchImpl: statusViews({ payoutSeq: 1 }, { payoutSeq: 2 }).fetchImpl,
    }),
    { code: "REFERRER_PAYOUT_SEQ_MISMATCH" },
  );
  const noNodes = {
    endpoints: [],
    cryptoApi: cryptoSequence(0),
    fetchImpl: async () => assert.fail("no fetch"),
  };
  const noNodeError = {
    name: "RangeError",
    message: "at least one node endpoint is required for status-root verification",
  };
  await assert.rejects(verifyNodeEndpointAgreement(noNodes), noNodeError);
  await assert.rejects(readAgreedReferrerPayoutSeq({ ...noNodes, ownerId: referrerId }), noNodeError);
});

test("an unavailable node fails the check with code NODE_STATUS_UNAVAILABLE", async () => {
  await assert.rejects(
    verifyNodeEndpointAgreement({
      endpoints,
      cryptoApi: cryptoSequence(0),
      fetchImpl: async () => ({ ok: false, json: async () => ({}) }),
    }),
    { message: "NODE_STATUS_UNAVAILABLE", code: "NODE_STATUS_UNAVAILABLE" },
  );
});

test("an unreachable node, a non-JSON answer and a null body each fail with a code", async () => {
  const run = (fetchImpl) =>
    verifyNodeEndpointAgreement({
      endpoints,
      cryptoApi: cryptoSequence(0),
      fetchImpl,
    });
  await assert.rejects(
    run(async () => {
      throw new TypeError("fetch failed");
    }),
    { code: "NODE_STATUS_UNAVAILABLE" },
  );
  await assert.rejects(
    run(async () => ({
      ok: true,
      json: async () => {
        throw new SyntaxError("Unexpected token <");
      },
    })),
    { code: "NODE_STATUS_MALFORMED" },
  );
  let responseIndex = 0;
  await assert.rejects(
    run(async () => ({
      ok: true,
      json: async () => (responseIndex++ === 1 ? null : { height: 101, stateRoot: "ab".repeat(32) }),
    })),
    { code: "NODE_STATUS_MALFORMED" },
  );
});

// A node has no record below its replay start height, so a first scan from height 0 starts at that height.
test("agreed note scans accept a page that begins at the node's replay start height", async () => {
  const startHeight = 329_281;
  const block = {
    height: startHeight,
    hash: "cd".repeat(32),
    stateRoot: "ab".repeat(32),
    previousNoteRoot: "0",
    frontier: Array(32).fill(null),
    stateRootGroupRoots: Object.fromEntries(getStateRootV2GroupNames().map((name) => [name, "ef".repeat(32)])),
    firstLeafIndex: 0,
    leafCount: 0,
    leaves: [],
    noteRoot: "0",
    newCommitments: [],
    payloads: [],
    refunds: [],
    nullifiers: [],
    mints: [],
    claims: [],
  };
  const fetchImpl = async () => new Response(JSON.stringify({ height: startHeight, blocks: [block] }));
  const result = await fetchAgreedNoteScans({
    endpoints: [{ stakeId: "aa".repeat(32), apiUrl: "http://node-a.test", lastDigestHeight: 1 }],
    fromHeight: 0,
    limit: 144,
    fetchImpl,
  });
  assert.deepEqual(
    result.blocks.map((row) => row.height),
    [startHeight],
  );
  assert.equal(result.agreedNodes, 1);
  // A page may not begin before the requested height.
  await assert.rejects(
    fetchAgreedNoteScans({
      endpoints: [{ stakeId: "aa".repeat(32), apiUrl: "http://node-a.test", lastDigestHeight: 1 }],
      fromHeight: startHeight + 1,
      limit: 144,
      fetchImpl,
    }),
    { code: "NOTE_SCAN_ROOT_MISMATCH" },
  );
});

test("a note scan page that ends early is accepted only when the node names the next block it will serve", async () => {
  const blockAt = (height) => ({
    height,
    hash: height.toString(16).padStart(2, "0").repeat(32),
    stateRoot: "ab".repeat(32),
    previousNoteRoot: "0",
    frontier: Array(32).fill(null),
    stateRootGroupRoots: Object.fromEntries(getStateRootV2GroupNames().map((name) => [name, "ef".repeat(32)])),
    firstLeafIndex: 0,
    leafCount: 0,
    leaves: [],
    noteRoot: "2",
    newCommitments: [],
    payloads: [],
    refunds: [],
    nullifiers: [],
    mints: [],
    claims: [],
  });
  const fetchPage = (nextHeight) => async () => ({
    ok: true,
    json: async () => ({ height: 105, nextHeight, blocks: [blockAt(101)] }),
  });
  const page = await fetchAgreedNoteScans({
    endpoints: endpoints.slice(0, 1),
    fromHeight: 101,
    limit: 4,
    cryptoApi: cryptoSequence(0),
    fetchImpl: fetchPage(102),
  });
  assert.equal(page.blocks.length, 1);
  await assert.rejects(
    fetchAgreedNoteScans({
      endpoints: endpoints.slice(0, 1),
      fromHeight: 101,
      limit: 4,
      cryptoApi: cryptoSequence(0),
      fetchImpl: fetchPage(null),
    }),
    { code: "NOTE_SCAN_ROOT_MISMATCH" },
  );
  // An empty page that only points at its own start is no progress and is never accepted.
  await assert.rejects(
    fetchAgreedNoteScans({
      endpoints: endpoints.slice(0, 1),
      fromHeight: 101,
      limit: 4,
      cryptoApi: cryptoSequence(0),
      fetchImpl: async () => ({ ok: true, json: async () => ({ height: 105, nextHeight: 101, blocks: [] }) }),
    }),
    { code: "NOTE_SCAN_ROOT_MISMATCH" },
  );
});
