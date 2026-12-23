import assert from "node:assert/strict";
import test from "node:test";
import { addMarketLotAndDigest, chainOf, commitmentFor, mintTxid, startNode } from "./helpers/node-api-fixture.mjs";
import { buildCommitmentSources } from "../node-api/chain-follower.mjs";
import { MAX_BUY_LOTS, MAX_LIST_LOTS } from "../../packages/zsat-core/src/params/consensus.mjs";
import { ruleVersionsFor } from "../../packages/zsat-core/src/params/rule-versions.mjs";

// Numeric leaves are listed per endpoint so adding a JSON number requires an explicit contract decision.
const NUMBER_FIELDS = {
  "/status": [
    "height",
    "ruleVersion",
    "market.openedAtHeight",
    "market.validNodeCount",
    "market.requiredNodes",
    "market.fallbackHeight",
    "market.candidateSinceHeight",
    "market.opensAtHeight",
    "stats.mintStartHeight",
    "stats.mintCloseHeight",
    "stats.mintedShares",
    "stats.validNodeCount",
    "stats.marketOpenHeight",
    "stats.blocksUntilMarketOpen",
    "syncStoppedAtHeight",
    "scanAccStoppedAtHeight",
    "presignForwarding.peerCount",
    "presignForwarding.unlistedPeers.count",
    "presignForwarding.unlistedPeers.delivered",
    "presignForwarding.unlistedPeers.queued",
    "presignForwarding.unlistedPeers.rejected",
    "presignForwarding.unlistedPeers.failing",
    "presignForwarding.peers[].delivered",
    "presignForwarding.peers[].queued",
    "presignForwarding.peers[].rejected",
    "presignForwarding.peers[].failures",
    "presignForwarding.dropped.oldest",
    "presignForwarding.dropped.expired",
    "presignForwarding.dropped.notConfirmed",
    "presignForwarding.pull.lastHeight",
    "presignForwarding.pull.requests",
    "presignForwarding.pull.stored",
    "digest.lastAttemptHeight",
    "digest.lastAcceptedHeight",
    "digest.deadlineHeight",
    "digest.blocksUntilDeadline",
    "digest.upgradeSignal.V",
    "digest.upgradeSignal.H",
    "referrers.*.registrationHeight",
    "referrers.*.changedAtHeight",
    "nodes.upgradeRequired.V",
    "nodes.upgradeRequired.H",
    "upgrade.runningVersion",
    "upgrade.requiredUpgrade.V",
    "upgrade.requiredUpgrade.H",
    "upgrade.lockedUpgrade.V",
    "upgrade.lockedUpgrade.H",
    "upgrade.proposalCount",
    "upgrade.proposals[].V",
    "upgrade.proposals[].H",
    "upgrade.proposals[].firstSignalHeight",
    "upgrade.proposals[].windowEndHeight",
    "upgrade.proposals[].closedHeight",
    "upgrade.proposals[].signalCount",
    "upgrade.proposals[].voteCount",
    "upgrade.proposals[].requiredVotes",
  ],
  "/status-view": [
    "version",
    "ruleVersion",
    "height",
    "mint.height",
    "mint.mintStartHeight",
    "mint.mintedShares",
    "mint.closeHeight",
    "mint.stages[].stage",
    "mint.stages[].priceSatsPerZsat",
    "mint.stages[].priceSatsPerShare",
    "mint.currentStage",
    "mint.soldInCurrentStage",
    "mint.totalSold",
    "market.openedAtHeight",
    "market.validNodeCount",
    "market.requiredNodes",
    "market.fallbackHeight",
    "market.candidateSinceHeight",
    "market.opensAtHeight",
    "market.currentPrice",
    "market.priceHistory[].price",
    "market.predictedListingHeight",
    "market.currentRefHeight",
    "market.previousRefHeight",
    "market.allowedRefHeights[]",
    "market.listings[].rulesVersion",
    "market.listings[].lots[].unitPriceSats",
    "market.listings[].lots[].lotIndex",
    "nodes.stakes[].height",
    "nodes.digests[].height",
    "nodes.digests[].runningVersion",
    "nodes.digestCount",
    "market.priceHistoryCount",
    "nodes.upgradeRequired.V",
    "nodes.upgradeRequired.H",
    "referrers[].[].qualification.shares",
  ],
  "/market/lots": ["height", "lotsDigestVersion", "total", "offset", "lots[].unitPriceSats", "lots[].lotIndex"],
  "/market/price": [
    "height",
    "currentPrice",
    "resetHeight",
    "nextEvaluationHeight",
    "timeoutPriceDropHeight",
    "priceDownTicksRemaining",
    "nextPriceDownAllowedHeight",
    "burnBpsAtPrice.*",
    "priceHistory[].price",
    "priceEvents[].price",
    "priceHistoryCount",
    "priceEventsCount",
  ],
  "/mint/stage": [
    "height",
    "mintStartHeight",
    "stages[].stage",
    "stages[].priceSatsPerZsat",
    "stages[].priceSatsPerShare",
    "currentStage",
    "soldInCurrentStage",
    "totalSold",
    "soldShares",
    "mintCloseHeight",
  ],
  "/notes/scan": [
    "height",
    "fromHeight",
    "nextHeight",
    "scanAccVersion",
    "blocks[].height",
    "blocks[].firstLeafIndex",
    "blocks[].leafCount",
    "blocks[].payloadDecodeFailureCount",
    "blocks[].newCommitments[].leafIndex",
    "blocks[].newCommitments[].txIndex",
    "blocks[].payloads[].txIndex",
    "blocks[].mints[].stage",
    "blocks[].mints[].rewardCredits",
  ],
  "/fees": ["targets.*.feeRateSatPerVb", "maxFeeRateSatPerVb"],
  "/digests/:height": ["height", "digests[].height", "digests[].runningVersion"],
  "/notes/scan-commitment/:height": ["version", "height"],
  "/merkle/path/:commitment": ["height", "leafIndex", "pathIndices[]"],
  "/nullifiers/:nullifier": ["height"],
  "/explorer/blocks": [
    "height",
    "confirmations",
    "blocks[].height",
    "blocks[].confirmations",
    "blocks[].timestamp",
    "blocks[].counts.*",
  ],
  "/explorer/block/:height": [
    "height",
    "confirmations",
    "timestamp",
    "counts.*",
    "transactions[].stage",
    "transactions[].entitlementCount",
  ],
  "/explorer/tx/:txid": ["height", "confirmations", "stage", "entitlementCount"],
  "/explorer/series": ["height", "confirmations", "bucketBlocks", "points[].height"],
};
const STRING_FIELDS = {
  "/status": ["referrers.*.payoutSeq", "stats.mintSoldAtomic", "stats.minimumStakeAtomic", "stats.minimumStakeZsat"],
  "/status-view": ["mint.mintSoldAtomic", "market.listings[].lots[].valueAtomic"],
  "/market/lots": ["lots[].priceSats", "lots[].valueAtomic"],
  "/market/price": ["openLotAtomicByPrice.*"],
  "/notes/scan": [
    "blocks[].stateRootGroupRoots.*",
    "blocks[].mints[].shares",
    "blocks[].mints[].totalPriceSats",
    "blocks[].mints[].allocatedAtomic",
    "blocks[].newCommitments[].commitment",
  ],
  "/merkle/path/:commitment": ["commitment", "root", "pathElements[]"],
  "/nullifiers/:nullifier": ["nullifier"],
  "/explorer/blocks": [
    "stats.issuedAtomic",
    "stats.circulatingAtomic",
    "stats.burnedAtomic",
    "stats.shieldedPoolAtomic",
    "stats.notesTotal",
    "stats.nullifiersTotal",
    "stats.priceSatsPerZsat",
    "stats.tradeVolumeSats",
    "stats.nodes",
    "blocks[].stats.issuedAtomic",
    "blocks[].stats.circulatingAtomic",
    "blocks[].stats.burnedAtomic",
    "blocks[].stats.shieldedPoolAtomic",
    "blocks[].stats.notesTotal",
    "blocks[].stats.nullifiersTotal",
    "blocks[].stats.priceSatsPerZsat",
    "blocks[].stats.tradeVolumeSats",
    "blocks[].stats.nodes",
    "nextCursor",
  ],
  "/explorer/block/:height": [
    "stats.issuedAtomic",
    "stats.circulatingAtomic",
    "stats.burnedAtomic",
    "stats.shieldedPoolAtomic",
    "stats.notesTotal",
    "stats.nullifiersTotal",
    "stats.priceSatsPerZsat",
    "stats.tradeVolumeSats",
    "stats.nodes",
    "transactions[].shares",
    "transactions[].paidSats",
    "transactions[].feeSats",
    "transactions[].count",
    "transactions[].totalPriceSats",
    "transactions[].burnAtomic",
    "transactions[].amountAtomic",
    "transactions[].lots[].amountAtomic",
    "transactions[].lots[].priceSats",
  ],
  "/explorer/tx/:txid": [
    "shares",
    "paidSats",
    "feeSats",
    "count",
    "totalPriceSats",
    "burnAtomic",
    "amountAtomic",
    "lots[].amountAtomic",
    "lots[].priceSats",
  ],
  "/explorer/series": ["points[].value"],
};
const NOT_EXERCISED = {
  "/status": {
    "digest.lastAttemptHeight": "Automatic DIGEST automation is not configured in this fixture.",
    "digest.lastAcceptedHeight": "Automatic DIGEST automation is not configured in this fixture.",
    "digest.deadlineHeight": "Automatic DIGEST automation is not configured in this fixture.",
    "digest.blocksUntilDeadline": "Automatic DIGEST automation is not configured in this fixture.",
    "nodes.upgradeRequired.V": "The fixture has no mandatory upgrade.",
    "nodes.upgradeRequired.H": "The fixture has no mandatory upgrade.",
  },
  "/status-view": {
    "market.priceHistory[].price": "The fixture has no market price history.",
    "nodes.stakes[].height": "The fixture contains no STAKE records.",
    "nodes.upgradeRequired.V": "The fixture has no mandatory upgrade.",
    "nodes.upgradeRequired.H": "The fixture has no mandatory upgrade.",
  },
  "/market/price": {
    "burnBpsAtPrice.*": "The API passes no historical price list to calculate this optional map.",
    "priceHistory[].price": "The fixture has no market price history.",
    "priceEvents[].price": "The fixture has no market price events.",
  },
  "/digests/:height": {
    "digests[].height":
      "digestsView returns the requested outer height; digest rows omit height in the current API implementation.",
  },
  "/explorer/block/:height": {
    "transactions[].feeSats": "The fixture block has only a MINT transaction.",
    "transactions[].count": "The fixture block has no VOUCHER_BUY transaction.",
    "transactions[].totalPriceSats": "The fixture block has no BUY transaction.",
    "transactions[].burnAtomic": "The fixture block has no LIST, BUY, or CANCEL transaction.",
    "transactions[].amountAtomic": "The fixture block has no STAKE or UNSTAKE transaction.",
    "transactions[].lots[].amountAtomic": "The fixture block has no market transaction.",
    "transactions[].lots[].priceSats": "The fixture block has no market transaction.",
  },
  "/explorer/tx/:txid": {
    feeSats: "The requested fixture transaction is a MINT.",
    count: "The requested fixture transaction is a MINT.",
    totalPriceSats: "The requested fixture transaction is a MINT.",
    burnAtomic: "The requested fixture transaction is a MINT.",
    amountAtomic: "The requested fixture transaction is a MINT.",
    "lots[].amountAtomic": "The requested fixture transaction is a MINT.",
  },
};

function matchesPattern(path, pattern) {
  const pathParts = path.split(".");
  const patternParts = pattern.split(".");
  let pathIndex = 0;
  for (const patternPart of patternParts) {
    const isArray = patternPart !== "[]" && patternPart.endsWith("[]");
    const property = isArray ? patternPart.slice(0, -2) : patternPart;
    if (property !== "[]" && property !== "*" && pathParts[pathIndex] !== property) return false;
    if (property === "[]" || isArray) {
      const arrayIndex = property === "[]" ? pathParts[pathIndex] : pathParts[pathIndex + 1];
      if (!/^\d+$/.test(arrayIndex ?? "")) return false;
      pathIndex += property === "[]" ? 1 : 2;
    } else {
      if (pathParts[pathIndex] === undefined) return false;
      pathIndex += 1;
    }
  }
  return pathIndex === pathParts.length;
}

function inspect(value, path, endpoint, responseNumbers, observedFields) {
  if (typeof value === "number") {
    responseNumbers.push([endpoint, path]);
    const allowed = NUMBER_FIELDS[endpoint].some((pattern) => matchesPattern(path, pattern));
    assert.equal(allowed, true, `${endpoint} added undocumented numeric field ${path}`);
    assert.equal(Number.isSafeInteger(value), true, `${endpoint} ${path} must be a safe integer`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      observedFields.add(`${path}.${index}`);
      inspect(item, `${path}.${index}`, endpoint, responseNumbers, observedFields);
    });
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      const childPath = path ? `${path}.${key}` : key;
      observedFields.add(childPath);
      const expectedNumber = NUMBER_FIELDS[endpoint].some((pattern) => matchesPattern(childPath, pattern));
      if (expectedNumber) {
        assert.ok(
          child === null || Number.isSafeInteger(child),
          `${endpoint} ${childPath} must be a safe integer number or null`,
        );
      }
      const expectedString = STRING_FIELDS[endpoint]?.some((pattern) => matchesPattern(childPath, pattern));
      if (expectedString) {
        assert.ok(child === null || typeof child === "string", `${endpoint} ${childPath} must be a string or null`);
      }
      if (
        ["unitPriceSats", "price", "feeRateSatPerVb", "maxFeeRateSatPerVb"].includes(key) &&
        !childPath.includes("stateRootGroupRoots")
      ) {
        const isExpectedNumber = child === null || Number.isSafeInteger(child);
        assert.ok(isExpectedNumber, `${endpoint} ${childPath} must be a safe integer number`);
      }
      if (key === "payoutSeq" || key === "valueAtomic" || key.endsWith("Atomic")) {
        if (child !== null) assert.equal(typeof child, "string", `${endpoint} ${childPath} must be a decimal string`);
      }
      inspect(child, childPath, endpoint, responseNumbers, observedFields);
    }
    return;
  }
  const expectedString = STRING_FIELDS[endpoint]?.some((pattern) => matchesPattern(path, pattern));
  if (expectedString) {
    assert.ok(value === null || typeof value === "string", `${endpoint} ${path} must be a string or null`);
  }
  const isSupportedJsonPrimitive = value === null || ["string", "boolean"].includes(typeof value);
  assert.ok(isSupportedJsonPrimitive, `${endpoint} ${path} has JSON primitive type`);
}

test("node API JSON number fields follow the documented number contract", async () => {
  const fees = async () => ({
    targets: Object.fromEntries(
      [1, 3, 6].map((target) => [
        target,
        {
          feeRateSatPerVb: target,
          exactSatPerVb: String(target),
          estimated: false,
        },
      ]),
    ),
    maxFeeRateSatPerVb: 1_000,
  });
  const node = await startNode(chainOf(3), { feeEstimates: fees });
  addMarketLotAndDigest(node);
  try {
    const stateRootBeforeScan = node.chainState.stateRoot;
    const commitment = commitmentFor(mintTxid(1, "a"));
    const requests = [
      ["/status", "/status"],
      ["/status-view", "/status-view"],
      ["/market/lots", "/market/lots"],
      ["/market/price", "/market/price"],
      ["/mint/stage", "/mint/stage"],
      ["/notes/scan", "/notes/scan?fromHeight=1&limit=1"],
      ["/fees", "/fees"],
      ["/digests/:height", "/digests/1"],
      ["/notes/scan-commitment/:height", "/notes/scan-commitment/1"],
      ["/merkle/path/:commitment", `/merkle/path/${commitment}`],
      ["/nullifiers/:nullifier", "/nullifiers/123"],
      ["/explorer/blocks", "/explorer/blocks?limit=2"],
      ["/explorer/block/:height", "/explorer/block/1"],
      ["/explorer/tx/:txid", `/explorer/tx/${mintTxid(1, "a")}`],
      ["/explorer/series", "/explorer/series?metric=issued&from=0&to=2&points=10"],
    ];
    const responseNumbers = [];
    const observedFields = new Set();
    for (const [endpoint, path] of requests) {
      const response = await node.get(path);
      assert.equal(response.status, 200, `${path} response status`);
      inspect(response.body, "", endpoint, responseNumbers, observedFields);
    }
    assert.ok(responseNumbers.some(([, path]) => path.endsWith("unitPriceSats")));
    assert.ok([...observedFields].some((path) => matchesPattern(path, "market.listings[].lots[].valueAtomic")));
    for (const [endpoint, fields] of Object.entries({ ...NUMBER_FIELDS, ...STRING_FIELDS })) {
      for (const pattern of fields) {
        const exercised = [...observedFields].some((path) => matchesPattern(path, pattern));
        const reason = NOT_EXERCISED[endpoint]?.[pattern];
        assert.ok(exercised || reason, `${endpoint} ${pattern} has no response instance or NOT_EXERCISED reason`);
        if (reason) assert.equal(exercised, false, `${endpoint} ${pattern} is exercised; remove it from NOT_EXERCISED`);
      }
    }
    assert.equal(
      node.chainState.stateRoot,
      stateRootBeforeScan,
      "read-only API scans leave the consensus state root unchanged",
    );
  } finally {
    await node.close();
  }
});

test("/notes/scan sourceData matches the documented per-record shape", () => {
  const otherTypes = ["CLAIM", "STAKE", "LIST", "TRANSFER", "VOUCHER_BUY"];
  const events = [
    { type: "MINT", txid: "01", buyerNoteCommitment: "101", accepted: true },
    {
      type: "BUY",
      txid: "02",
      listingId: "aa".repeat(32),
      lotIndex: 0,
      valueAtomic: "7",
      noteCommitment: "102",
      accepted: true,
    },
    { type: "UNSTAKE_RELEASE", stakeTxid: "03", noteCommitment: "103", accepted: true },
    ...otherTypes.map((type, index) => ({
      type,
      txid: `0${index + 4}`,
      noteCommitment: String(104 + index),
      accepted: true,
    })),
  ];
  const listings = new Map([
    [
      "aa".repeat(32),
      {
        sellerRefundPk: "123",
        sellerRefundViewPkHex: "ab".repeat(32),
        sellerRecognitionCiphertextHex: "cd",
        lots: [{ valueAtomic: "7" }],
      },
    ],
  ]);
  const refunds = [
    {
      listingTxid: "aa".repeat(32),
      lotIndex: 0,
      spendingTxid: "05".repeat(32),
      commitment: "200",
    },
  ];
  const stakes = new Map([["03", { unstakeRefundPk: "456", stakeAtomic: "8" }]]);
  const sources = buildCommitmentSources(events, refunds, [], stakes, listings, {
    maxRuleVersion: ruleVersionsFor("regtest").maxSupportedVersion,
  });
  const expectedFields = {
    MINT: ["role"],
    BUY: ["listingTxid", "lotIndex"],
    UNSTAKE_RELEASE: ["stakeAtomic", "unstakeRefundPk"],
    CLAIM: [],
    STAKE: [],
    LIST: [],
    TRANSFER: [],
    VOUCHER_BUY: [],
    REFUND: [
      "listingTxid",
      "lotIndex",
      "sellerRecognitionCiphertextHex",
      "sellerRefundPk",
      "sellerRefundViewPkHex",
      "shareTableAtomic",
    ],
  };
  for (const [type, fields] of Object.entries(expectedFields)) {
    const record = [...sources.values()].find((source) => source.type === type);
    assert.ok(record, `${type} record must be represented`);
    const actualFields = Object.keys(record.sourceData ?? {}).sort();
    assert.deepEqual(actualFields, [...fields].sort(), `${type} sourceData fields`);
    if (type === "BUY") {
      assert.equal(typeof record.sourceData.lotIndex, "number");
      assert.ok(record.sourceData.lotIndex < MAX_BUY_LOTS);
    }
    if (type === "REFUND") {
      assert.equal(typeof record.sourceData.lotIndex, "number");
      assert.ok(record.sourceData.lotIndex < MAX_BUY_LOTS);
      assert.ok(Array.isArray(record.sourceData.shareTableAtomic));
      assert.ok(record.sourceData.shareTableAtomic.length <= MAX_LIST_LOTS);
      assert.ok(record.sourceData.shareTableAtomic.every((value) => typeof value === "string"));
    }
    for (const field of fields) {
      if (field !== "lotIndex" && field !== "shareTableAtomic") {
        assert.equal(typeof record.sourceData[field], "string", `${type}.${field} JSON type`);
      }
    }
  }
  assert.deepEqual(sources.get("200").sourceData.shareTableAtomic, ["7"]);
});
