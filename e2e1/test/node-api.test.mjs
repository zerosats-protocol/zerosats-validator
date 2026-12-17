import test from "node:test";
import { Transaction } from "@scure/btc-signer";
import { listNodeEndpoints } from "../../packages/zsat-core/src/rules/node-endpoints.mjs";
import { createClientAddressReader } from "../node-api/client-address.mjs";
import assert from "node:assert/strict";
import { Agent, get as httpGet } from "node:http";
import { readFile } from "node:fs/promises";
import { createMarketChainState } from "../../packages/zsat-core/src/state/market-chain-state.mjs";
import { createMarketLedger } from "../../packages/zsat-core/src/state/market-ledger.mjs";
import { markNullifiersSpent } from "../../packages/zsat-core/src/state/market-spent-nullifiers.mjs";
import { computeNoteTreeRoot } from "../../packages/zsat-core/src/rules/note-tree.mjs";
import {
  ATOMIC_PER_SHARE,
  BN254_SCALAR_MODULUS,
  GENESIS_RULE_VERSION,
  NETWORK_MINT_PARAMETERS,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { createChainFollower } from "../node-api/chain-follower.mjs";
import { BitcoindRpcError, BITCOIND_RPC_TRANSPORT_ERROR } from "../node-api/bitcoind-rpc.mjs";
import {
  MAX_API_RESPONSE_BYTES,
  MAX_RELAY_TX_HEX_CHARS,
  RelayRejection,
  createNodeApiServer,
} from "../node-api/server.mjs";
import { marketLotsView, mintStageView } from "../node-api/views.mjs";
import { lotsDigest } from "../src/lots-digest.mjs";
import { verifyStateProof } from "../../packages/zsat-core/src/state/state-proof.mjs";
import { protocolDestinations } from "../../packages/zsat-core/src/rules/protocol-destinations.mjs";
import { appendStateMmrValue, hashStateV2 } from "../../packages/zsat-core/src/state/state-root-v2.mjs";
import { createStateRootV2FixtureState } from "./helpers/state-root-v2-state.mjs";
import { loadFormalReplayProofKeySha256 } from "../src/formal-replay-callbacks.mjs";
import {
  blockHashFor,
  blockSourceFor,
  chainOf,
  commitmentFor,
  config,
  marketBlock,
  mint,
  mintBuyerCiphertextHex,
  mintOutputs,
  mintTxid,
  payerScriptHex,
  startNode,
  verifyMint,
} from "./helpers/node-api-fixture.mjs";
import { allowedListRefHeights, predictListingHeight } from "../../packages/zsat-core/src/rules/list-ref-heights.mjs";
import { listRefHeight, prepareList } from "../wallet-api/listing.mjs";
import { ruleVersionsFor } from "../../packages/zsat-core/src/params/rule-versions.mjs";

const RULE_VERSIONS = ruleVersionsFor("regtest");

function getThroughAgent(base, path, agent) {
  return new Promise((resolve, reject) => {
    const request = httpGet(`${base}${path}`, { agent }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        try {
          resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
        } catch (error) {
          reject(error);
        }
      });
    });
    request.on("error", reject);
  });
}

test("node API serves status, mint, note scan, merkle path, nullifier and digest views from the chain", async () => {
  const node = await startNode(chainOf(3));
  try {
    const status = await node.get("/status");
    assert.equal(status.status, 200);
    assert.equal(status.body.network, "regtest");
    assert.equal(status.body.height, 2);
    assert.equal(status.body.ruleVersion, GENESIS_RULE_VERSION);
    assert.equal(status.body.stateRoot, node.chainState.stateRoot);
    assert.equal(status.body.market.open, false);
    assert.equal(status.body.protocol.treasuryScriptHex, protocolDestinations("regtest").treasuryScriptHex);
    assert.deepEqual(Object.keys(status.body.protocol.proofKeySha256).sort(), ["claimOwner", "transfer2x2Referral"]);
    assert.deepEqual(status.body.protocol.proofKeySha256, await loadFormalReplayProofKeySha256("regtest"));
    assert.equal(status.body.stats.validNodeCount, 0);
    assert.equal(status.body.stats.mintedShares, 3);
    assert.equal(status.body.stats.mintSoldAtomic, (3n * ATOMIC_PER_SHARE).toString());
    assert.equal(status.body.stats.marketOpenHeight, null);
    assert.equal(status.body.stats.blocksUntilMarketOpen, null);
    assert.equal(status.body.syncStoppedAtHeight, null);

    const unconfirmed = await node.post(
      "/listings/presigs",
      JSON.stringify({ revealTxid: "ab".repeat(32), lotIndex: 0, psbt: "cHNidP8=" }),
    );
    assert.equal(unconfirmed.status, 409);
    assert.equal(unconfirmed.body.error.code, "LISTING_NOT_YET_CONFIRMED");

    const stage = await node.get("/mint/stage");
    assert.equal(stage.body.soldShares, 3);
    assert.equal(stage.body.mintSoldAtomic, (3n * ATOMIC_PER_SHARE).toString());
    assert.equal(status.body.stats.mintCloseHeight, stage.body.mintCloseHeight);
    assert.equal(status.body.stats.mintStartHeight, NETWORK_MINT_PARAMETERS.regtest.mintStartHeight);

    const scan = await node.get("/notes/scan?fromHeight=1&limit=1");
    assert.equal(scan.body.nextHeight, 2);
    assert.deepEqual(
      scan.body.blocks.map((block) => [block.height, block.firstLeafIndex, block.leafCount, block.payloads.length]),
      [[1, 1, 1, 1]],
    );
    assert.equal(scan.body.blocks[0].payloads[0].payloadHex, mint.payloadHex.toLowerCase());
    assert.deepEqual(scan.body.blocks[0].nullifiers, []);
    assert.deepEqual(scan.body.blocks[0].newCommitments, [
      {
        leafIndex: 1,
        commitment: commitmentFor(mintTxid(1, "a")),
        txid: mintTxid(1, "a"),
        type: "MINT",
        ciphertextHex: mintBuyerCiphertextHex,
        sourceData: { role: "buyer" },
        txIndex: 0,
      },
    ]);
    assert.deepEqual(scan.body.blocks[0].mints, [
      {
        txid: mintTxid(1, "a"),
        buyerPk: String(mint.buyerPk),
        rewardOwnerPk: null,
        rewardRole: null,
        rewardValueAtomic: null,
        rewardCredits: null,
        shares: "1",
        stage: 1,
        totalPriceSats: "90000",
        allocatedAtomic: ATOMIC_PER_SHARE.toString(),
        entitlementIds: [],
      },
    ]);
    assert.deepEqual(scan.body.blocks[0].claims, []);

    const leaves = [0, 1, 2].map((height) => commitmentFor(mintTxid(height, "a")));
    const path = await node.get(`/merkle/path/${leaves[1]}`);
    assert.equal(path.status, 200);
    assert.equal(path.body.leafIndex, 1);
    assert.equal(path.body.root, await computeNoteTreeRoot(leaves));
    assert.deepEqual(path.body.pathIndices.slice(0, 3), [1, 0, 0]);
    assert.equal(path.body.pathElements[0], leaves[0]);

    assert.deepEqual((await node.get("/nullifiers/123")).body, {
      height: 2,
      nullifier: "123",
      spent: false,
    });
    const digests = await node.get("/digests/1");
    assert.deepEqual(digests.body, {
      height: 1,
      localRoot: scan.body.blocks[0].stateRoot,
      digests: [],
    });
    assert.notEqual(scan.body.blocks[0].stateRoot, status.body.stateRoot);

    const lots = await node.get("/market/lots");
    assert.deepEqual(lots.body, {
      height: 2,
      blockHash: blockHashFor(2, "a"),
      lotsDigestVersion: 1,
      lotsDigest: lotsDigest({ network: "regtest", height: 2, blockHash: blockHashFor(2, "a"), lots: [] }),
      total: 0,
      offset: 0,
      lots: [],
    });
    const params = await node.get("/params");
    assert.equal(params.body.GENESIS_RULE_VERSION, GENESIS_RULE_VERSION);
    assert.equal(params.body.ATOMIC_PER_SHARE, ATOMIC_PER_SHARE.toString());
  } finally {
    await node.close();
  }
});

test("explorer API pages block summaries, applies finality boundaries and keeps MINT fields public", async () => {
  const node = await startNode(chainOf(8));
  try {
    const firstPage = await node.get("/explorer/blocks?limit=2");
    assert.equal(firstPage.status, 200);
    assert.deepEqual(
      firstPage.body.blocks.map((block) => block.height),
      [7, 6],
    );
    assert.equal(firstPage.body.nextCursor, "6");
    assert.equal(firstPage.body.blocks[0].stats.issuedAtomic, (8n * ATOMIC_PER_SHARE).toString());
    assert.equal(firstPage.body.blocks[0].stateRoot, (await node.get("/explorer/block/7")).body.stateRoot);

    const nextPage = await node.get(`/explorer/blocks?cursor=${firstPage.body.nextCursor}&limit=2`);
    assert.deepEqual(
      nextPage.body.blocks.map((block) => block.height),
      [5, 4],
    );
    assert.equal((await node.get("/explorer/blocks?limit=51")).status, 400);
    // Fable full review 12-11 (2) H-1: a cursor far above the tip reads as the tip and answers at once.
    const farCursor = await node.get("/explorer/blocks?cursor=9999999999&limit=2");
    assert.equal(farCursor.status, 200);
    assert.deepEqual(
      farCursor.body.blocks.map((block) => block.height),
      [7, 6],
    );
    assert.equal(farCursor.body.nextCursor, "6");

    const unsettled = await node.get("/explorer/block/2");
    assert.equal(unsettled.body.final, false);
    assert.equal(unsettled.body.confirmations, 6);
    assert.equal(unsettled.body.transactions[0].txid, mintTxid(2, "a"));
    assert.equal(unsettled.body.transactions[0].type, "MINT");
    assert.equal(unsettled.body.transactions[0].valid, true);
    assert.equal(unsettled.body.transactions[0].shares, "1");
    assert.equal(unsettled.body.transactions[0].stage, 1);
    assert.equal(unsettled.body.transactions[0].hasReferrer, false);
    for (const forbidden of ["owner", "ownerPk", "note", "viewKey", "referrerPk", "rewardOwnerPk"]) {
      assert.equal(Object.hasOwn(unsettled.body.transactions[0], forbidden), false);
    }
    const settled = await node.get("/explorer/block/1");
    assert.equal(settled.body.final, true);
    assert.equal(settled.body.confirmations, 7);
    assert.equal((await node.get(`/explorer/tx/${mintTxid(2, "a")}`)).body.height, 2);
    assert.equal((await node.get(`/explorer/tx/${"ff".repeat(32)}`)).status, 404);
    assert.equal((await node.get("/explorer/block/99")).status, 404);

    const series = await node.get("/explorer/series?metric=issued&from=0&to=7&points=1");
    assert.deepEqual(series.body.points, [{ height: 0, value: (8n * ATOMIC_PER_SHARE).toString() }]);
    assert.equal((await node.get("/explorer/series?metric=issued&points=501")).status, 400);
    assert.equal((await node.get("/explorer/series?metric=owner")).status, 400);
  } finally {
    await node.close();
  }
});

test("explorer API enforces response size and per-connection request limits", async () => {
  const sizeNode = await startNode(chainOf(1));
  try {
    await sizeNode.follower.read((snapshot) => {
      snapshot.blockRecords.get(0).explorer.transactions.push({ oversized: "x".repeat(MAX_API_RESPONSE_BYTES) });
    });
    const oversized = await sizeNode.get("/explorer/block/0");
    assert.equal(oversized.status, 413);
    assert.equal(oversized.body.error.code, "RESPONSE_TOO_LARGE");
  } finally {
    await sizeNode.close();
  }

  const rateNode = await startNode(chainOf(1));
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  try {
    for (let requestCount = 0; requestCount < 60; requestCount += 1) {
      const response = await getThroughAgent(rateNode.base, "/explorer/series?metric=nodes", agent);
      assert.equal(response.status, 200);
    }
    const limited = await getThroughAgent(rateNode.base, "/explorer/series?metric=nodes", agent);
    assert.equal(limited.status, 429);
    assert.equal(limited.body.error.code, "RATE_LIMITED");
    // W1-2: state proofs have their own budget; an exhausted explorer budget does not refuse them.
    for (let requestCount = 0; requestCount < 60; requestCount += 1) {
      const proof = await getThroughAgent(rateNode.base, "/state-proof?item=scalars:*", agent);
      assert.equal(proof.status, 200);
    }
    const proofLimited = await getThroughAgent(rateNode.base, "/state-proof?item=scalars:*", agent);
    assert.equal(proofLimited.status, 429);
    assert.equal(proofLimited.body.error.code, "STATE_PROOF_RATE_LIMITED");
  } finally {
    agent.destroy();
    await rateNode.close();
  }
});

test("status exposes fixed mint start and close before the first MINT", async () => {
  const emptyStartBlock = {
    height: 0,
    hash: blockHashFor(0, "a"),
    previous_hash: "00".repeat(32),
    transactions: [],
  };
  const node = await startNode([emptyStartBlock]);
  try {
    const status = await node.get("/status");
    assert.equal(status.body.stats.mintStartHeight, NETWORK_MINT_PARAMETERS.regtest.mintStartHeight);
    assert.equal(status.body.stats.mintCloseHeight, NETWORK_MINT_PARAMETERS.regtest.durationBlocks);
    const statusView = await node.get("/status-view");
    assert.equal(statusView.body.mint.mintStartHeight, NETWORK_MINT_PARAMETERS.regtest.mintStartHeight);
    assert.equal(statusView.body.mint.closeHeight, NETWORK_MINT_PARAMETERS.regtest.durationBlocks);
    assert.equal(statusView.body.mint.mintedShares, 0);
  } finally {
    await node.close();
  }
});

test("node-funded relay quote and submit endpoints are disabled by default", async () => {
  const node = await startNode(chainOf(1));
  try {
    const quote = await node.post("/relay/quote", JSON.stringify({ operation: "TRANSFER" }));
    const submit = await node.post("/relay/submit", JSON.stringify({ quoteId: "quote" }));
    assert.equal(quote.status, 503);
    assert.equal(quote.body.error.code, "RELAY_DISABLED");
    assert.equal(submit.status, 503);
    assert.equal(submit.body.error.code, "RELAY_DISABLED");
  } finally {
    await node.close();
  }
});

test("node API forwards anonymous relay quotes and submits to the quote service", async () => {
  const calls = [];
  const relayQuoteService = {
    enabled: true,
    createQuote: async (body, connectionKey) => {
      calls.push(["quote", body.operation, connectionKey]);
      return { quoteId: "quote-id", expiresAt: 120_000 };
    },
    submit: async (body, connectionKey) => {
      calls.push(["submit", body.quoteId, connectionKey]);
      return { commitTxid: "11".repeat(32), revealTxid: "22".repeat(32) };
    },
    retryReveal: async (quoteId, connectionKey) => {
      calls.push(["retry", quoteId, connectionKey]);
      return { commitTxid: "11".repeat(32), revealTxid: "22".repeat(32) };
    },
    cancelQuote: async (quoteId, connectionKey) => {
      calls.push(["cancel", quoteId, connectionKey]);
      return { cancelled: true };
    },
  };
  const node = await startNode(chainOf(1), { relayQuoteService });
  try {
    const quote = await node.post("/relay/quote", JSON.stringify({ operation: "TRANSFER" }));
    const submit = await node.post("/relay/submit", JSON.stringify({ quoteId: "quote-id" }));
    const retry = await node.post("/relay/retry-reveal", JSON.stringify({ quoteId: "quote-id" }));
    const cancel = await node.post("/relay/cancel", JSON.stringify({ quoteId: "quote-id" }));
    assert.deepEqual(quote.body, { quoteId: "quote-id", expiresAt: 120_000 });
    assert.deepEqual(submit.body, {
      commitTxid: "11".repeat(32),
      revealTxid: "22".repeat(32),
    });
    assert.deepEqual(retry.body, submit.body);
    assert.equal(cancel.status, 200);
    assert.deepEqual(cancel.body, { cancelled: true });
    assert.deepEqual(
      calls.map(([operation, value]) => [operation, value]),
      [
        ["quote", "TRANSFER"],
        ["submit", "quote-id"],
        ["retry", "quote-id"],
        ["cancel", "quote-id"],
      ],
    );
  } finally {
    await node.close();
  }
});

test("node API follows a reorg to the same state as a node that only saw the new branch", async () => {
  const node = await startNode(chainOf(3));
  try {
    await node.get("/explorer/series?metric=issued&from=0&to=2&points=10");
    assert.equal(await node.follower.read((snapshot) => snapshot.explorerSeriesCache.size), 1);
    const oldLeaf = commitmentFor(mintTxid(2, "a"));
    assert.equal((await node.get(`/merkle/path/${oldLeaf}`)).status, 200);
    const fork = chainOf(4, (height) => (height >= 2 ? "c" : "a"));
    node.blockSource.chain = fork;
    await node.follower.sync();
    assert.equal(await node.follower.read((snapshot) => snapshot.explorerSeriesCache.size), 0);
    const fresh = await startNode(fork);
    try {
      const status = (await node.get("/status")).body;
      assert.equal(status.height, 3);
      assert.equal(status.stateRoot, (await fresh.get("/status")).body.stateRoot);
      assert.equal((await node.get(`/merkle/path/${oldLeaf}`)).status, 404);
      const newLeaf = await node.get(`/merkle/path/${commitmentFor(mintTxid(3, "c"))}`);
      assert.equal(newLeaf.body.leafIndex, 3);
      const scan = await node.get("/notes/scan?fromHeight=2");
      const freshScan = await fresh.get("/notes/scan?fromHeight=2");
      assert.deepEqual(
        scan.body.blocks.map((block) => [block.height, block.hash]),
        [
          [2, blockHashFor(2, "c")],
          [3, blockHashFor(3, "c")],
        ],
      );
      assert.deepEqual(
        scan.body.blocks.map(({ nullifiers, mints, claims }) => ({
          nullifiers,
          mints,
          claims,
        })),
        freshScan.body.blocks.map(({ nullifiers, mints, claims }) => ({
          nullifiers,
          mints,
          claims,
        })),
      );
      assert.deepEqual(
        scan.body.blocks.map(({ explorer }) => explorer),
        freshScan.body.blocks.map(({ explorer }) => explorer),
      );
    } finally {
      await fresh.close();
    }
  } finally {
    await node.close();
  }
});

test("a block that does not extend the applied tip is not applied; the next pass follows the reorg", async () => {
  const node = await startNode(chainOf(3));
  try {
    const applied = chainOf(3);
    const fork = chainOf(5, (height) => (height >= 2 ? "c" : "a"));
    // The reorg is not yet visible to the fork search, but the source already hands out the new branch's block 3.
    node.blockSource.chain = fork;
    node.blockSource.getBlockHash = async (height) => (height <= 2 ? applied[height].hash : fork[height].hash);
    await node.follower.sync();
    assert.equal((await node.get("/status")).body.height, 2);
    assert.equal((await node.get("/notes/scan?fromHeight=2")).body.blocks[0].hash, blockHashFor(2, "a"));
    node.blockSource.getBlockHash = async (height) => fork[height].hash;
    await node.follower.sync();
    const fresh = await startNode(fork);
    try {
      const status = (await node.get("/status")).body;
      assert.equal(status.height, 4);
      assert.equal(status.stateRoot, (await fresh.get("/status")).body.stateRoot);
    } finally {
      await fresh.close();
    }
  } finally {
    await node.close();
  }
});

test("node API rejects malformed parameters and unknown routes without stopping", async () => {
  const node = await startNode(chainOf(1));
  try {
    const badNullifier = await node.get("/nullifiers/abc");
    assert.equal(badNullifier.status, 400);
    assert.equal(badNullifier.body.error.code, "INVALID_PARAMETER");
    assert.equal((await node.get("/market/lots?limit=0")).status, 400);
    assert.equal((await node.get("/market/lots?limit=501")).status, 400);
    assert.equal((await node.get("/notes/scan?limit=145")).status, 400);
    const fieldOverflow = await node.get(`/nullifiers/${BN254_SCALAR_MODULUS}`);
    assert.equal(fieldOverflow.status, 400);
    assert.equal((await node.get("/merkle/path/999")).status, 404);
    assert.equal((await node.get("/nothing")).status, 404);
    assert.equal((await node.post("/status", "")).status, 405);
    assert.equal((await node.get("/status")).status, 200);
  } finally {
    await node.close();
  }
});

test("relay forwards one raw transaction and refuses anything else", async () => {
  // Real transactions: the relay refuses what it cannot parse (fail-closed, Fable review round 2, N5).
  const rawTransaction = (byte) => {
    const tx = new Transaction({ allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true });
    tx.addOutput({ script: Buffer.from("51", "hex"), amount: 330n });
    tx.addInput({ txid: byte.repeat(32), index: 0, finalScriptWitness: [Buffer.alloc(64, 1)] });
    return tx.hex;
  };
  const [accepted, rejectedTx, unreachableTx] = ["11", "22", "33"].map(rawTransaction);
  const relayed = [];
  const node = await startNode(chainOf(1), {
    relayTransaction: async (rawTxHex) => {
      relayed.push(rawTxHex);
      if (rawTxHex === rejectedTx) throw new RelayRejection("bad-txns-inputs-missingorspent");
      if (rawTxHex === unreachableTx) throw new Error("connect ECONNREFUSED 127.0.0.1:38332");
      return "ab".repeat(32);
    },
  });
  try {
    assert.deepEqual((await node.post("/relay/tx", `${accepted.toUpperCase()}\n`)).body, {
      txid: "ab".repeat(32),
    });
    assert.deepEqual(relayed, [accepted]);
    const rejected = await node.post("/relay/tx", rejectedTx);
    assert.equal(rejected.status, 422);
    assert.deepEqual(rejected.body.error, {
      code: "RELAY_REJECTED",
      message: "bad-txns-inputs-missingorspent",
    });
    const unavailable = await node.post("/relay/tx", unreachableTx);
    assert.equal(unavailable.status, 502);
    assert.deepEqual(unavailable.body.error, {
      code: "RELAY_UNAVAILABLE",
      message: "the node could not reach its Bitcoin node",
    });
    // The hidden cause reaches the operator log, not the client.
    assert.equal(node.internalErrors.length, 1);
    assert.match(
      node.internalErrors[0],
      /^zerosats node: relay could not reach bitcoind: Error: connect ECONNREFUSED 127\.0\.0\.1:38332\n\s+at /,
    );
    // Hex that is not a transaction never reaches Bitcoin Core.
    assert.equal((await node.post("/relay/tx", "0200ab")).status, 400);
    assert.equal((await node.post("/relay/tx", "abc")).status, 400);
    assert.equal((await node.post("/relay/tx", "zz")).status, 400);
    assert.equal((await node.post("/relay/tx", "00".repeat(MAX_RELAY_TX_HEX_CHARS / 2 + 2))).status, 413);
    assert.equal((await node.get("/relay/tx")).status, 405);
    assert.equal(relayed.length, 3);
  } finally {
    await node.close();
  }
});
test("an uncoded relay quote failure is logged with its stack and answered without detail", async () => {
  const relayQuoteService = {
    enabled: true,
    createQuote: async () => {
      throw new TypeError("wallet listunspent returned no amount");
    },
    submit: async () => {
      const coded = new Error("quote expired");
      coded.code = "QUOTE_EXPIRED";
      throw coded;
    },
  };
  const node = await startNode(chainOf(1), { relayQuoteService });
  try {
    const quote = await node.post("/relay/quote", JSON.stringify({ operation: "TRANSFER" }));
    assert.equal(quote.status, 500);
    assert.deepEqual(quote.body, {
      error: { code: "INTERNAL_ERROR", message: "the node could not answer this request" },
    });
    assert.equal(node.internalErrors.length, 1);
    assert.match(
      node.internalErrors[0],
      /^zerosats node: internal error: TypeError: wallet listunspent returned no amount\n\s+at /,
    );
    // A coded failure is the client's answer and is not logged as internal.
    const submit = await node.post("/relay/submit", JSON.stringify({ quoteId: "quote-id" }));
    assert.equal(submit.status, 422);
    assert.deepEqual(submit.body.error, { code: "QUOTE_EXPIRED", message: "quote expired" });
    assert.equal(node.internalErrors.length, 1);
  } finally {
    await node.close();
  }
});

test("operator-side relay failures are logged and answered with a generic 503", async () => {
  const transport = new BitcoindRpcError(
    "listunspent",
    BITCOIND_RPC_TRANSPORT_ERROR,
    "connect ECONNREFUSED 127.0.0.1:38332",
  );
  const journalWrite = Object.assign(
    new Error("ENOSPC: no space left on device, open '/srv/zsat/relay-journal.json'"),
    {
      code: "ENOSPC",
      syscall: "open",
    },
  );
  const missingIndex = Object.assign(new Error("RELAY_CARRIER_INDEX_MISSING: restore the index file from backup"), {
    code: "RELAY_CARRIER_INDEX_MISSING",
  });
  const relayQuoteService = {
    enabled: true,
    createQuote: async () => {
      throw transport;
    },
    submit: async () => {
      throw journalWrite;
    },
    retryReveal: async () => {
      throw missingIndex;
    },
  };
  const node = await startNode(chainOf(1), { relayQuoteService });
  try {
    const answers = [
      await node.post("/relay/quote", JSON.stringify({ operation: "TRANSFER" })),
      await node.post("/relay/submit", JSON.stringify({ quoteId: "quote-id" })),
      await node.post("/relay/retry-reveal", JSON.stringify({ quoteId: "quote-id" })),
    ];
    for (const answer of answers) {
      assert.equal(answer.status, 503);
      assert.deepEqual(answer.body, {
        error: { code: "RELAY_UNAVAILABLE", message: "the node relay is temporarily unavailable" },
      });
    }
    assert.equal(node.internalErrors.length, 3);
    assert.match(
      node.internalErrors[0],
      /^zerosats node: relay service unavailable: .*ECONNREFUSED 127\.0\.0\.1:38332/,
    );
    assert.match(
      node.internalErrors[1],
      /^zerosats node: relay service unavailable: Error: ENOSPC: .*relay-journal\.json/,
    );
    assert.match(
      node.internalErrors[2],
      /^zerosats node: relay service unavailable: Error: RELAY_CARRIER_INDEX_MISSING/,
    );
  } finally {
    await node.close();
  }
});

test("a relay wallet that cannot fund a quote answers 503 INSUFFICIENT_NODE_FUNDS without wallet details", async () => {
  const relayQuoteService = {
    enabled: true,
    createQuote: async () => {
      throw Object.assign(new Error("node wallet needs two unlocked confirmed UTXOs, found 1"), {
        code: "INSUFFICIENT_NODE_FUNDS",
      });
    },
  };
  const node = await startNode(chainOf(1), { relayQuoteService });
  try {
    const quote = await node.post("/relay/quote", JSON.stringify({ operation: "TRANSFER" }));
    assert.equal(quote.status, 503);
    assert.deepEqual(quote.body, {
      error: { code: "INSUFFICIENT_NODE_FUNDS", message: "the relay node cannot fund a transaction right now" },
    });
    assert.deepEqual(node.internalErrors, [
      "zerosats node: relay wallet cannot fund a quote: node wallet needs two unlocked confirmed UTXOs, found 1",
    ]);
    // A node started without a relay status reports the relay as disabled.
    assert.deepEqual((await node.get("/status")).body.relay, { state: "disabled" });
  } finally {
    await node.close();
  }
});

test("a paused relay answers as a node without funds and never shows its limits", async () => {
  for (const [code, status, answer] of [
    ["RELAY_OUTSTANDING_LIMIT", 503, "INSUFFICIENT_NODE_FUNDS"],
    ["RELAY_LOSS_BUDGET_REACHED", 503, "INSUFFICIENT_NODE_FUNDS"],
    ["NODE_SYNCING", 503, "NODE_SYNCING"],
    ["NULLIFIER_ALREADY_SPENT", 422, "NULLIFIER_ALREADY_SPENT"],
  ]) {
    const relayQuoteService = {
      enabled: true,
      createQuote: async () => {
        throw Object.assign(new Error("internal wording"), { code });
      },
    };
    const node = await startNode(chainOf(1), { relayQuoteService });
    try {
      const quote = await node.post("/relay/quote", JSON.stringify({ operation: "TRANSFER" }));
      assert.deepEqual([quote.status, quote.body.error.code], [status, answer]);
      if (answer === "INSUFFICIENT_NODE_FUNDS") {
        assert.equal(quote.body.error.message, "the relay node cannot fund a transaction right now");
      }
    } finally {
      await node.close();
    }
  }
});

test("behind a proxy that names the client, relay limits are counted per client, not per proxy", async () => {
  const connectionKeys = [];
  const relayQuoteService = {
    enabled: true,
    createQuote: async (body, connectionKey) => {
      connectionKeys.push(connectionKey);
      return { quoteId: "quote-id", expiresAt: 120_000 };
    },
  };
  const quoteRequest = JSON.stringify({ operation: "TRANSFER" });
  const proxied = await startNode(chainOf(1), {
    relayQuoteService,
    clientAddress: createClientAddressReader({ proxyHeader: "x-real-ip" }),
  });
  try {
    await proxied.post("/relay/quote", quoteRequest, { "x-real-ip": "203.0.113.7" });
    await proxied.post("/relay/quote", quoteRequest, { "x-real-ip": "2001:db8::9" });
    // Not one address: the proxy's own (loopback) address is used.
    await proxied.post("/relay/quote", quoteRequest, { "x-real-ip": "203.0.113.7, 198.51.100.1" });
    await proxied.post("/relay/quote", quoteRequest);
  } finally {
    await proxied.close();
  }
  assert.deepEqual(connectionKeys.slice(0, 2), ["203.0.113.7", "2001:db8::9"]);
  assert.match(connectionKeys[2], /^(::ffff:)?127\.0\.0\.1$|^::1$/);
  assert.equal(connectionKeys[3], connectionKeys[2]);

  // Without the setting the header is ignored: a client cannot choose its own key.
  connectionKeys.length = 0;
  const direct = await startNode(chainOf(1), { relayQuoteService });
  try {
    await direct.post("/relay/quote", quoteRequest, { "x-real-ip": "203.0.113.7" });
  } finally {
    await direct.close();
  }
  assert.match(connectionKeys[0], /^(::ffff:)?127\.0\.0\.1$|^::1$/);
});

test("a relay node whose payout script is not staked answers 503 RELAY_NODE_NOT_STAKED", async () => {
  let staked = false;
  const relayQuoteService = {
    enabled: true,
    createQuote: async () => {
      if (staked) return { quoteId: "quote-1" };
      throw Object.assign(new Error("this node's relay payout script is not a valid staked node's"), {
        code: "RELAY_NODE_NOT_STAKED",
      });
    },
  };
  const node = await startNode(chainOf(1), { relayQuoteService });
  const notStakedLine =
    "zerosats node: relay refused: ZSAT_RELAY_NODE_PAYOUT_SCRIPT_HEX is not the payout script of a valid staked node";
  try {
    const quote = await node.post("/relay/quote", JSON.stringify({ operation: "TRANSFER" }));
    assert.equal(quote.status, 503);
    assert.deepEqual(quote.body, {
      error: { code: "RELAY_NODE_NOT_STAKED", message: "this node cannot relay until its stake is valid" },
    });
    assert.deepEqual(node.internalErrors, [notStakedLine]);

    // Further refusals for the same reason answer the wallet but do not repeat the operator's log line.
    assert.equal((await node.post("/relay/quote", JSON.stringify({ operation: "TRANSFER" }))).status, 503);
    assert.deepEqual(node.internalErrors, [notStakedLine]);

    // Once a quote succeeds, a later refusal is a new event and is logged again.
    staked = true;
    assert.equal((await node.post("/relay/quote", JSON.stringify({ operation: "TRANSFER" }))).status, 200);
    staked = false;
    assert.equal((await node.post("/relay/quote", JSON.stringify({ operation: "TRANSFER" }))).status, 503);
    assert.deepEqual(node.internalErrors, [notStakedLine, notStakedLine]);
  } finally {
    await node.close();
  }
});

test("a block source failure stops following but the data API keeps serving the last height", async () => {
  const node = await startNode(chainOf(2));
  try {
    node.blockSource.chain = [...chainOf(2), { ...marketBlock(5, "a"), hash: blockHashFor(2, "a") }];
    await assert.rejects(node.follower.sync(), /block source returned the wrong block for 2/);
    const status = (await node.get("/status")).body;
    assert.equal(status.height, 1);
    assert.equal(status.syncStoppedAtHeight, 1);
    assert.equal(node.follower.stoppedReason, "block source returned the wrong block for 2");
    assert.equal(JSON.stringify(status).includes("wrong block"), false);
    await assert.rejects(node.follower.sync(), /chain follower stopped/);
  } finally {
    await node.close();
  }
});

test("a follower started from a checkpoint refuses a reorg that reaches below the checkpoint", async () => {
  const chain = chainOf(2);
  const chainState = await createMarketChainState({
    config,
    claimAware: false,
    verifyMint,
  });
  await chainState.apply(chain[0]);
  await chainState.apply(chain[1]);
  assert.throws(() => createChainFollower({ chainState, blockSource: blockSourceFor(chain) }), /invalid hash/);
  const follower = createChainFollower({
    chainState,
    blockSource: blockSourceFor(chainOf(3, () => "d")),
    checkpointHash: chain[1].hash,
  });
  await assert.rejects(follower.sync(), /reorg reaches below the checkpoint at height 1/);
  const emptySource = createChainFollower({
    chainState,
    blockSource: blockSourceFor([]),
    checkpointHash: chain[1].hash,
  });
  await assert.rejects(emptySource.sync(), /reorg reaches below the checkpoint at height -1/);
  assert.equal(chainState.height, 1);
});

test("market lots are ordered by unit price, then listing txid, then lot index", () => {
  const listing = (id, lots) => ({
    id,
    nodePayoutScriptHex: "5120" + "77".repeat(32),
    lots: lots.map(([lotIndex, unitPriceSats, status = "open"]) => ({
      lotIndex,
      unitPriceSats,
      priceSats: BigInt(unitPriceSats) * 1000n,
      valueAtomic: "1000",
      status,
    })),
  });
  const snapshot = {
    height: 9,
    ledger: {
      listings: new Map([
        [
          "bb".repeat(32),
          listing("bb".repeat(32), [
            [0, 80],
            [1, 70],
            [2, 60, "sold"],
          ]),
        ],
        [
          "aa".repeat(32),
          listing("aa".repeat(32), [
            [1, 80],
            [0, 80],
            [2, 90, "upgrade_expired"],
          ]),
        ],
      ]),
    },
  };
  const view = marketLotsView(snapshot, { offset: 0, limit: 10 });
  assert.deepEqual(
    view.lots.map((lot) => [lot.listingTxid.slice(0, 2), lot.lotIndex, lot.unitPriceSats]),
    [
      ["bb", 1, 70],
      ["aa", 0, 80],
      ["aa", 1, 80],
      ["bb", 0, 80],
      ["aa", 2, 90],
    ],
  );
  assert.equal(view.total, 5);
  const filtered = marketLotsView(snapshot, {
    minPriceSats: 75,
    maxPriceSats: 85,
    offset: 1,
    limit: 2,
  });
  assert.deepEqual(
    filtered.lots.map((lot) => [lot.listingTxid.slice(0, 2), lot.lotIndex]),
    [
      ["aa", 1],
      ["bb", 0],
    ],
  );
  assert.equal(filtered.total, 3);
});

test("market lots carry the listing's assigned stake txid next to its node payout script", () => {
  const assignedScriptHex = "5120" + "77".repeat(32);
  const fallbackScriptHex = "0014" + "55".repeat(20);
  const lot = { lotIndex: 0, unitPriceSats: 80, priceSats: 80000n, valueAtomic: "1000", status: "open" };
  const snapshot = {
    height: 9,
    ledger: {
      listings: new Map([
        [
          "aa".repeat(32),
          {
            id: "aa".repeat(32),
            assignedStakeTxid: "11".repeat(32),
            nodePayoutScriptHex: assignedScriptHex,
            lots: [lot],
          },
        ],
        [
          "bb".repeat(32),
          { id: "bb".repeat(32), assignedStakeTxid: null, nodePayoutScriptHex: fallbackScriptHex, lots: [lot] },
        ],
      ]),
    },
  };
  const view = marketLotsView(snapshot, { offset: 0, limit: 10 });
  assert.deepEqual(
    view.lots.map((row) => [row.listingTxid, row.assignedStakeTxid, row.nodePayoutScriptHex]),
    [
      ["aa".repeat(32), "11".repeat(32), assignedScriptHex],
      ["bb".repeat(32), null, fallbackScriptHex],
    ],
  );
});

test("notes scan refund events preserve refunds MMR append order across independent replays", async () => {
  const refundLeaves = [
    {
      listingId: "11".repeat(32),
      lotIndex: 1,
      spendingTxid: "21".repeat(32),
      cause: "cancel",
      valueAtomic: "100",
      commitment: "301",
    },
    {
      listingId: "12".repeat(32),
      lotIndex: 0,
      spendingTxid: "22".repeat(32),
      cause: "expired",
      valueAtomic: "200",
      commitment: "302",
    },
  ];
  const chain = [{ height: 0, hash: "a0".repeat(32), transactions: [], refundLeaves }];
  async function replay() {
    const chainState = {
      height: -1,
      ledger: { ...createStateRootV2FixtureState(), listings: new Map() },
      nodeLedger: { ruleVersions: RULE_VERSIONS },
      get stateRoot() {
        return hashStateV2(this.ledger);
      },
      async apply(block) {
        for (const refundLeaf of block.refundLeaves) {
          appendStateMmrValue("refunds", this.ledger.refundLedger, refundLeaf);
        }
        this.height = block.height;
      },
      async rollbackTo(height) {
        this.ledger.refundLedger = [];
        this.height = height;
      },
    };
    const follower = createChainFollower({
      chainState,
      blockSource: blockSourceFor(chain),
    });
    await follower.sync();
    const server = createNodeApiServer({
      follower,
      network: "regtest",
      relayTransaction: async () => "00".repeat(32),
      proofKeySha256: await loadFormalReplayProofKeySha256("regtest"),
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/notes/scan?fromHeight=0&limit=1`);
    const body = await response.json();
    await new Promise((resolve) => server.close(resolve));
    return {
      body,
      leaves: chainState.ledger.refundLedger,
      stateRoot: chainState.stateRoot,
    };
  }

  const firstReplay = await replay();
  const secondReplay = await replay();
  const firstRefunds = firstReplay.body.blocks[0].refunds;
  assert.deepEqual(firstRefunds, secondReplay.body.blocks[0].refunds);
  assert.equal(firstReplay.body.blocks[0].stateRoot, firstReplay.stateRoot);
  assert.equal(firstReplay.stateRoot, secondReplay.stateRoot);
  assert.deepEqual(
    firstRefunds,
    firstReplay.leaves.map(({ listingId, lotIndex, spendingTxid, commitment }) => ({
      listingTxid: listingId,
      lotIndex,
      spendingTxid,
      commitment,
    })),
  );
});

test("notes scan nullifiers, MINTs, and CLAIMs are replaced with the forked block records", async () => {
  const mintTxidValue = "51".repeat(32);
  const fakeSpendEvents = [];
  markNullifiersSpent({
    ledger: createMarketLedger(),
    nullifiers: [99n],
    events: fakeSpendEvents,
    event: {
      type: "TRANSFER",
      txid: "60".repeat(32),
      height: 1,
      txIndex: 0,
      accepted: true,
    },
  });
  const initialBranch = [
    {
      height: 0,
      hash: blockHashFor(0, "a"),
      previous_hash: "00".repeat(32),
      transactions: [],
      events: [
        {
          type: "MINT",
          txid: mintTxidValue,
          txIndex: 0,
          accepted: true,
          buyerPk: "123",
          mintedShares: 4,
          stage: 2,
          totalPriceSats: "44000",
          allocatedAtomic: "400000000",
          rewardOwnerPk: "456",
          rewardRole: "node",
          rewardValueAtomic: "4000",
          rewardCredits: "1",
          entitlementIds: ["entitlement-1"],
        },
      ],
    },
    {
      height: 1,
      hash: blockHashFor(1, "a"),
      previous_hash: blockHashFor(0, "a"),
      transactions: [],
      events: [
        ...fakeSpendEvents,
        {
          type: "STAKE",
          txid: "61".repeat(32),
          txIndex: 1,
          accepted: true,
          nullifiers: [101n],
        },
        {
          type: "TRANSFER",
          txid: "64".repeat(32),
          txIndex: 2,
          accepted: true,
          nullifiers: [102n],
        },
        {
          type: "CLAIM",
          txid: "62".repeat(32),
          txIndex: 3,
          accepted: true,
          records: ["entitlement-1"],
          claimNote: {
            assetId: 0,
            ownerPk: "123",
            buyerKeyIndex: "4",
            commitment: "777",
            rho: "888",
            valueAtomic: "400000000",
            credits: 4,
          },
        },
      ],
    },
  ];
  const chainState = {
    height: -1,
    ledger: { ...createStateRootV2FixtureState(), listings: new Map() },
    nodeLedger: { ruleVersions: RULE_VERSIONS },
    lastBlockEvents: [],
    get stateRoot() {
      return hashStateV2(this.ledger);
    },
    async apply(block) {
      this.lastBlockEvents = block.events;
      this.height = block.height;
    },
    async rollbackTo(height) {
      this.height = height;
    },
  };
  const source = blockSourceFor(initialBranch);
  const follower = createChainFollower({ chainState, blockSource: source });
  await follower.sync();
  const originalMintBlock = await follower.read(({ blockRecords }) => blockRecords.get(0));
  assert.deepEqual(originalMintBlock.nullifiers, []);
  assert.deepEqual(originalMintBlock.mints, [
    {
      txid: mintTxidValue,
      buyerPk: "123",
      rewardOwnerPk: "456",
      rewardRole: "node",
      rewardValueAtomic: "4000",
      rewardCredits: "1",
      shares: "4",
      stage: 2,
      totalPriceSats: "44000",
      allocatedAtomic: "400000000",
      entitlementIds: ["entitlement-1"],
    },
  ]);
  assert.deepEqual(originalMintBlock.claims, []);
  const originalBlock = await follower.read(({ blockRecords }) => blockRecords.get(1));
  assert.deepEqual(originalBlock.nullifiers, ["99", "101", "102"]);
  assert.deepEqual(originalBlock.mints, []);
  assert.deepEqual(originalBlock.claims, [
    {
      txid: "62".repeat(32),
      entitlementIds: ["entitlement-1"],
      note: {
        assetId: 0,
        ownerPk: "123",
        buyerKeyIndex: "4",
        commitment: "777",
        rho: "888",
        valueAtomic: "400000000",
        credits: 4,
      },
    },
  ]);

  source.chain = [
    initialBranch[0],
    {
      ...initialBranch[1],
      hash: blockHashFor(1, "b"),
      previous_hash: blockHashFor(0, "a"),
      events: [
        {
          type: "TRANSFER",
          txid: "63".repeat(32),
          txIndex: 0,
          accepted: true,
          nullifiers: [999n],
        },
      ],
    },
  ];
  await follower.sync();
  const forkedBlock = await follower.read(({ blockRecords }) => blockRecords.get(1));
  assert.deepEqual(forkedBlock.nullifiers, ["999"]);
  assert.deepEqual(forkedBlock.mints, []);
  assert.deepEqual(forkedBlock.claims, []);
  assert.equal(forkedBlock.hash, blockHashFor(1, "b"));
});

test("GET /mint/stage before the first block answers zero sold and the opening stage", async () => {
  const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
  const chainState = await createMarketChainState({
    config,
    claimAware: false,
    verifyMint: async () => true,
  });
  const stage = mintStageView({ height: -1, ledger: chainState.ledger }, { network: "regtest" });
  assert.equal(stage.height, -1);
  assert.equal(stage.soldShares, 0);
  assert.equal(stage.mintSoldAtomic, "0");
  assert.equal(stage.mintCloseHeight, null);
  assert.deepEqual(stage.stages[0], {
    stage: 1,
    priceSatsPerZsat: 10,
    priceSatsPerShare: 90_000,
  });
  assert.equal(stage.stages.length, 21);
});

test("GET /status-view is public chain state; buildStatusView adds only the wallet's own config and keys", async () => {
  const { buildStatusView, verifyStatusViewAgainstParams } = await import("../src/consensus-browser.mjs");
  const node = await startNode(chainOf(3));
  try {
    const raw = await node.get("/status-view");
    const status = await node.get("/status");
    assert.equal(raw.status, 200);
    assert.equal(status.status, 200);
    assert.equal(raw.body.version, 1);
    assert.equal(raw.body.network, "regtest");
    assert.equal(raw.body.height, 2);
    assert.equal(raw.body.stateRoot, node.chainState.stateRoot);
    assert.equal(raw.body.mint.mintedShares, 3);
    assert.equal(raw.body.mint.mintStartHeight, NETWORK_MINT_PARAMETERS.regtest.mintStartHeight);
    assert.equal(raw.body.mint.mintSoldAtomic, (3n * ATOMIC_PER_SHARE).toString());
    assert.equal(raw.body.mint.mintStartHeight, status.body.stats.mintStartHeight);
    assert.equal(raw.body.mint.mintStartHeight, NETWORK_MINT_PARAMETERS.regtest.mintStartHeight);
    assert.equal(raw.body.market.open, false);
    assert.equal(raw.body.market.predictedListingHeight, 4);
    assert.deepEqual(raw.body.market.allowedRefHeights, []);
    assert.equal(raw.body.market.currentRefHeight, null);
    assert.equal(raw.body.market.previousRefHeight, null);
    // No configuration, keys or anything client-specific comes from the node.
    for (const field of ["config", "proofKeys", "protocol"]) assert.equal(field in raw.body, false, field);
    const transferKey = JSON.parse(
      await readFile(new URL("../build/transfer2x2-referral/verification_key.json", import.meta.url), "utf8"),
    );
    const proofKeys = { transfer: transferKey };
    const view = buildStatusView(raw.body, { network: "regtest", config, proofKeys });
    assert.equal(view.config, config);
    assert.equal(view.proofKeys, proofKeys);
    assert.equal(view.height, 2);
    assert.deepEqual(view.market.allowedRefHeights, []);
    assert.equal(view.market.currentRefHeight, null);
    assert.equal(view.market.previousRefHeight, null);
    assert.equal(view.mint.mintedShares, 3);
    assert.ok(view.referrers instanceof Map);
    assert.ok(view.referralBindings instanceof Map);
    assert.equal(verifyStatusViewAgainstParams(view, "regtest"), true);
    // The builders take it as is: a MINT fee preview reads its mint state and config.
    const { previewFees } = await import("../src/wallet-preview-browser.mjs");
    const { setWalletNetwork } = await import("../wallet-api/wallet-network.mjs");
    setWalletNetwork("regtest");
    const mintPreview = previewFees({ operation: "MINT", feeRateSatVb: 1, estimatedVsize: 400, statusView: view });
    assert.equal(mintPreview.networkFeeSats, 400);
    assert.throws(() => buildStatusView({ ...raw.body, network: "signet" }, { network: "regtest", config }), /signet/);
    assert.throws(() => buildStatusView({ ...raw.body, version: 2 }, { network: "regtest", config }), /version 1/);
    assert.throws(() => verifyStatusViewAgainstParams(view, "signet"), /not for signet/);
    // A verification key other than the pinned one is refused.
    const wrongKeys = buildStatusView(raw.body, {
      network: "regtest",
      config,
      proofKeys: { transfer: { protocol: "x" } },
    });
    assert.throws(() => verifyStatusViewAgainstParams(wrongKeys, "regtest"), { code: "STATUS_VIEW_MISMATCH" });
  } finally {
    await node.close();
  }
});

test("LIST refHeight uses the shared checkpoint rule and rejects missing status fields explicitly", async () => {
  assert.equal(predictListingHeight(2), 4);
  assert.throws(() => predictListingHeight(Number.MAX_SAFE_INTEGER - 1), {
    name: "RangeError",
    message: "predicted LIST inclusion height exceeds the safe integer range",
  });
  assert.deepEqual(allowedListRefHeights([], 1), []);
  assert.deepEqual(allowedListRefHeights([{ height: 0, price: 120 }], 1), [0]);
  assert.deepEqual(allowedListRefHeights([{ height: 0 }, { height: 6 }, { height: 12 }, { height: 18 }], 19), [12, 18]);
  assert.equal(listRefHeight({ market: { allowedRefHeights: [0] } }), 0);
  assert.equal(listRefHeight({ market: { allowedRefHeights: [18, 12] } }), 18);
  assert.equal(listRefHeight({ market: { allowedRefHeights: [12, 18] } }), 18);
  assert.throws(() => listRefHeight({ market: {} }), {
    code: "LIST_REF_HEIGHTS_MISSING",
    message: "LIST statusView.market.allowedRefHeights is required",
  });
  assert.throws(() => listRefHeight({ market: { allowedRefHeights: [] } }), {
    code: "LIST_REF_HEIGHT_UNAVAILABLE",
    message: "LIST statusView has no legal refHeight for the predicted listing height",
  });
  await assert.rejects(
    prepareList({
      lots: [{ valueAtomic: "1000000000000000", unitPriceSats: 120 }],
      anchorSigningPubKeyHex: "11".repeat(32),
      feeRateSatVb: 1,
      feeMode: "self",
      statusView: { config: { market: {} }, market: { open: true, priceHistory: [] } },
    }),
    {
      code: "LIST_REF_HEIGHTS_MISSING",
      message: "LIST statusView.market.allowedRefHeights is required",
    },
  );
});

test("GET /nodes lists the node endpoints the chain records, from the same function wallets use", async () => {
  const node = await startNode(chainOf(3));
  try {
    const nodes = await node.get("/nodes");
    assert.equal(nodes.status, 200);
    assert.equal(nodes.body.height, 2);
    // No STAKE on this chain, so no node has published an endpoint yet.
    assert.deepEqual(nodes.body.nodes, []);
    assert.deepEqual(nodes.body.nodes, listNodeEndpoints(node.chainState));
    const wrongMethod = await node.post("/nodes", "{}");
    assert.equal(wrongMethod.status, 405);
  } finally {
    await node.close();
  }
});

test("the node serves state proofs at its followed tip with the tip blockHash, and refuses bad requests", async () => {
  const chain = chainOf(3);
  const node = await startNode(chain);
  try {
    const status = (await node.get("/status")).body;
    assert.equal(status.height, 2);
    assert.equal(status.blockHash, chain[2].hash.toLowerCase());
    const statusRaw = (await node.get("/status-view")).body;
    assert.deepEqual(
      [statusRaw.height, statusRaw.blockHash, statusRaw.stateRoot],
      [2, status.blockHash, status.stateRoot],
    );

    const listingKey = encodeURIComponent(JSON.stringify(["listing", "ab".repeat(32)]));
    const proof = await node.get(`/state-proof?item=scalars:*&item=upgrade:*&item=lots:${listingKey}`);
    assert.equal(proof.status, 200);
    assert.deepEqual(
      [proof.body.height, proof.body.blockHash, proof.body.stateRoot],
      [2, status.blockHash, status.stateRoot],
    );
    const verified = verifyStateProof(proof.body);
    assert.equal(verified.ok, true);
    assert.equal(verified.items[0].content.stakeRecordCount, 0);
    assert.deepEqual(verified.items[1].content, { upgradeRequired: false, upgradeStatus: null });
    assert.deepEqual([verified.items[2].present, verified.items[2].value], [false, null]);

    const buyProof = await node.get(`/buy-proof/${"ab".repeat(32)}/0?payerScriptHex=0014${"44".repeat(20)}`);
    assert.equal(buyProof.status, 200);
    assert.deepEqual(
      buyProof.body.items.map(({ group, present }) => [group, present ?? null]),
      [
        ["lots", false],
        ["lots", false],
        ["referral-bindings", false],
        ["upgrade", null],
        ["scalars", null],
      ],
    );
    assert.equal(verifyStateProof(buyProof.body).ok, true);

    const refusals = [
      ["/state-proof?item=price:*", 400, "STATE_PROOF_UNKNOWN_GROUP"],
      ["/state-proof?item=referrers:oops", 400, "STATE_PROOF_BAD_KEY"],
      ["/state-proof", 400, "STATE_PROOF_BAD_KEY"],
      [
        `/state-proof?${Array.from({ length: 33 }, () => "item=scalars:*").join("&")}`,
        400,
        "STATE_PROOF_TOO_MANY_ITEMS",
      ],
      [`/buy-proof/${"ab".repeat(32)}/0`, 400, "STATE_PROOF_BAD_KEY"],
      [`/buy-proof/${"ab".repeat(32)}/0?payerScriptHex=00&referrerPk=01`, 400, "STATE_PROOF_BAD_KEY"],
    ];
    for (const [path, statusCode, code] of refusals) {
      const answer = await node.get(path);
      assert.deepEqual([path, answer.status, answer.body.error.code], [path, statusCode, code]);
    }
    assert.deepEqual(node.internalErrors, []);
  } finally {
    await node.close();
  }
});
