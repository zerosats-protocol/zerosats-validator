import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { buildCommitmentSources, createChainFollower } from "../node-api/chain-follower.mjs";
import { BitcoindRpcError } from "../node-api/bitcoind-rpc.mjs";
import { exitAfterFatalFollowingError, runFollowingPollTick } from "../node-api/node-poll.mjs";
import { createStartupSyncController } from "../node-api/startup-sync.mjs";
import { checkExtractorDependencies, runExtractor } from "../src/extractor-runtime.mjs";
import { extractMarketBlocks } from "../src/market-chain-replay.mjs";
import { scanNotesForViewKeys } from "../src/market-settlement-browser.mjs";
import { decodeMarketPayloadBrowser, decodePayloadHeaderBrowser } from "../src/market-payload-browser.mjs";
import { ruleVersionsFor } from "../../packages/zsat-core/src/params/rule-versions.mjs";

const RULE_VERSIONS = ruleVersionsFor("regtest");

const fixture = JSON.parse(
  await readFile(new URL("./fixtures/stake-change-ciphertext-public.json", import.meta.url), "utf8"),
);
const stakeOwnerFixture = JSON.parse(
  await readFile(new URL("./fixtures/stake-change-owner.json", import.meta.url), "utf8"),
);
const stakeOwnerHistoryFixture = JSON.parse(
  await readFile(new URL("./fixtures/stake-change-owner-history.json", import.meta.url), "utf8"),
);

function normalizeDecodedValue(value) {
  if (value instanceof Uint8Array) {
    return { bytesHex: Array.from(value, (byte) => byte.toString(16).padStart(2, "0")).join("") };
  }
  if (Array.isArray(value)) return value.map(normalizeDecodedValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, normalizeDecodedValue(value[key])]),
    );
  }
  if (typeof value === "bigint") return value.toString();
  return value;
}

function decoderOutcome(decoder, payloadBytes) {
  try {
    return { ok: true, value: normalizeDecodedValue(decoder(payloadBytes)) };
  } catch (error) {
    return { ok: false, name: error.name, message: error.message };
  }
}

test("frontend STAKE payload creates ciphertext-bearing node commitment records for leaves 6 and 7", () => {
  const decoded = decodeMarketPayloadBrowser(fixture.payloadHex);
  assert.equal(decoded.type, "STAKE");
  assert.equal(decoded.encodingVersion, 2);

  const commitments = decoded.stakeProof.outputCommitments.map(String);
  const sources = buildCommitmentSources(
    [
      {
        txid: fixture.txid,
        type: "STAKE",
        accepted: true,
        txIndex: 0,
        outputCommitments: commitments,
      },
    ],
    [],
    [{ txid: fixture.txid, marketPayloadHex: fixture.payloadHex }],
    null,
    null,
    { maxRuleVersion: ruleVersionsFor("regtest").maxSupportedVersion },
  );

  assert.deepEqual(
    fixture.newCommitments.map(({ leafIndex, commitment }) => ({ leafIndex, commitment })),
    [
      { leafIndex: 6, commitment: commitments[0] },
      { leafIndex: 7, commitment: commitments[1] },
    ],
  );
  assert.equal(sources.get(commitments[0]).ciphertextHex, decoded.changeCiphertextHex);
  assert.equal(sources.get(commitments[1]).ciphertextHex, decoded.unstakeRecognitionCiphertextHex);
  assert.equal(sources.get(commitments[0]).payloadDecodeFailure, undefined);
});

test("M3 v21 and M4 v28 fixture STAKE outputs retain their mapped ciphertexts", async () => {
  const fixtureCases = [
    ["M3 v21", "m3-strict-mini-final-v21", 176],
    ["M4 v28", "m4-one-fifth-v28", 346],
  ];
  for (const [label, fixtureName] of fixtureCases) {
    const fixtureDirectory = resolve("fixtures", fixtureName);
    const config = JSON.parse(await readFile(resolve(fixtureDirectory, "config-mini.json"), "utf8"));
    const fileNames = (await readdir(fixtureDirectory)).filter((name) => /^chain-[0-9]{6}\.bin$/.test(name)).sort();
    const blocks = extractMarketBlocks(
      fileNames.map((name, height) => ({ height, path: resolve(fixtureDirectory, name) })),
      config.protocol.bitcoin_regtest_genesis_hash,
    );
    let matched = false;
    for (const block of blocks) {
      for (const transaction of block.transactions) {
        const payloadHex = transaction.marketPayloadHex ?? transaction.zsat_payload_hex;
        if (typeof payloadHex !== "string" || payloadHex.length < 16) continue;
        if (decodePayloadHeaderBrowser(payloadHex.slice(0, 16)).type !== "STAKE") continue;
        const decoded = decodeMarketPayloadBrowser(payloadHex);
        const commitments = decoded.stakeProof.outputCommitments.map(String);
        const sources = buildCommitmentSources(
          [{ txid: transaction.txid, type: "STAKE", accepted: true, outputCommitments: commitments }],
          [],
          [{ txid: transaction.txid, marketPayloadHex: payloadHex }],
          null,
          null,
          { maxRuleVersion: ruleVersionsFor("regtest").maxSupportedVersion },
        );
        assert.equal(sources.get(commitments[0]).ciphertextHex, decoded.changeCiphertextHex, label);
        assert.equal(sources.get(commitments[1]).ciphertextHex, decoded.unstakeRecognitionCiphertextHex, label);
        matched = true;
        break;
      }
      if (matched) break;
    }
    assert.equal(matched, true, `${label} fixture must contain a decodable STAKE`);
  }
});

test("consensus and browser payload decoders match for every M3, M4 and frontend payload", async () => {
  const consensusDecoder = (await import("../../packages/zsat-core/src/encoding/zsat-payload.mjs")).decodeZsatPayload;
  const browserDecoder = (await import("../src/market-payload-browser.mjs")).decodeZsatPayloadBrowser;
  assert.equal(typeof consensusDecoder, "function");
  assert.equal(typeof browserDecoder, "function");

  const payloads = [fixture.payloadHex];
  const fixtureCases = [
    ["m3-strict-mini-final-v21", 176],
    ["m4-one-fifth-v28", 349],
  ];
  for (const [fixtureName, expectedPayloadCount] of fixtureCases) {
    const fixtureDirectory = resolve("fixtures", fixtureName);
    const config = JSON.parse(await readFile(resolve(fixtureDirectory, "config-mini.json"), "utf8"));
    const fileNames = (await readdir(fixtureDirectory)).filter((name) => /^chain-[0-9]{6}\.bin$/.test(name)).sort();
    const blocks = extractMarketBlocks(
      fileNames.map((name, height) => ({ height, path: resolve(fixtureDirectory, name) })),
      config.protocol.bitcoin_regtest_genesis_hash,
    );
    const fixturePayloads = [];
    for (const block of blocks) {
      for (const transaction of block.transactions) {
        const payloadHex = transaction.marketPayloadHex ?? transaction.zsat_payload_hex;
        if (typeof payloadHex === "string" && payloadHex.length > 0) fixturePayloads.push(payloadHex);
      }
    }
    assert.equal(fixturePayloads.length, expectedPayloadCount, `${fixtureName} payload coverage count`);
    payloads.push(...fixturePayloads);
  }

  assert.equal(payloads.length, 526);
  for (const payloadHex of payloads) {
    const payloadBytes = Uint8Array.from(payloadHex.match(/.{2}/g), (byte) => Number.parseInt(byte, 16));
    assert.deepEqual(
      decoderOutcome(browserDecoder, payloadBytes),
      decoderOutcome(consensusDecoder, payloadBytes),
      `browser decoder must match consensus for ${payloadHex.slice(0, 16)}`,
    );
  }
});

test("commitments with no ciphertext or source data count as unrecognized", async () => {
  const result = await scanNotesForViewKeys({
    requireCommittedRoots: false,
    blocks: [
      {
        height: 1,
        firstLeafIndex: 0,
        leafCount: 1,
        leaves: ["123"],
        payloads: [],
        newCommitments: [{ leafIndex: 0, commitment: "123", txid: null, type: "UNKNOWN" }],
      },
    ],
    viewKeys: [],
  });
  assert.equal(result.unrecognizedCommitmentCount, 1);
});

test("payload decoder failures are logged by the node and counted by node records and wallet scans", async () => {
  const txid = "aa".repeat(32);
  const previousWarn = console.warn;
  const loggedWarnings = [];
  console.warn = (message) => loggedWarnings.push(String(message));
  let sources;
  try {
    sources = buildCommitmentSources(
      [{ txid, type: "STAKE", accepted: true, outputCommitments: ["456"], txIndex: 0 }],
      [],
      [{ txid, marketPayloadHex: "not-hex" }],
      null,
      null,
      { maxRuleVersion: ruleVersionsFor("regtest").maxSupportedVersion },
    );
  } finally {
    console.warn = previousWarn;
  }
  assert.equal(sources.payloadDecodeFailureCount, 1);
  assert.deepEqual(loggedWarnings, [`commitment payload could not be decoded for ${txid}`]);
  assert.equal(sources.get("456").payloadDecodeFailure, true);

  const scan = await scanNotesForViewKeys({
    requireCommittedRoots: false,
    blocks: [
      {
        height: 2,
        firstLeafIndex: 0,
        leafCount: 1,
        leaves: ["456"],
        payloads: [{ txid, payloadHex: "not-hex" }],
        newCommitments: [{ leafIndex: 0, commitment: "456", txid, type: "STAKE" }],
      },
    ],
    viewKeys: [],
  });
  assert.equal(scan.unrecognizedCommitmentCount, 1);
  assert.deepEqual(scan.warnings, [{ txid, reason: "PAYLOAD_DECODE_FAILED" }]);
});

test("unexpected following errors log code and message and exit with status 1", async () => {
  let caughtError;
  try {
    runExtractor({
      args: [],
      cwd: ".",
      spawn: () => ({ status: 2, stderr: "ModuleNotFoundError: No module named 'embit'" }),
    });
  } catch (error) {
    caughtError = error;
  }
  assert.equal(caughtError.code, "EXTRACTOR_FAILED");
  assert.match(caughtError.message, /ModuleNotFoundError/);
  let pollCleared = false;
  let serverClosed = false;
  let exitStatus;
  const logs = [];
  await runFollowingPollTick({
    followerSync: async () => {
      throw new Error("unexpected replay error");
    },
    digestPoll: async () => {},
    onChainRetry: () => assert.fail("unexpected following errors are fatal"),
    onChainFatal: (error) =>
      exitAfterFatalFollowingError(error, {
        clearPoll: () => {
          pollCleared = true;
        },
        closeServer: (callback) => {
          serverClosed = true;
          callback();
        },
        exit: (status) => {
          exitStatus = status;
        },
        log: (message) => logs.push(message),
      }),
    onDigestError: () => assert.fail("digest poll must not run after fatal following error"),
  });
  assert.equal(pollCleared, true);
  assert.equal(serverClosed, true);
  assert.equal(exitStatus, 1);
  assert.match(logs[0], /code=FOLLOWING_FAILED message=unexpected replay error/);
});

test("CHAIN_SYNC_ERROR logs a retry and leaves the poll timer active", async () => {
  let pollCleared = false;
  let fatalCount = 0;
  let retryMessage = "";
  const result = await runFollowingPollTick({
    followerSync: async () => {
      throw Object.assign(new Error("raw block linkage mismatch"), { code: "CHAIN_SYNC_ERROR" });
    },
    digestPoll: async () => assert.fail("digest poll waits for a successful chain sync"),
    onChainRetry: (error) => {
      retryMessage = error.message;
    },
    onChainFatal: () => {
      fatalCount += 1;
    },
    onDigestError: () => {},
  });
  assert.equal(result, "chain-retry");
  assert.equal(retryMessage, "raw block linkage mismatch");
  assert.equal(fatalCount, 0);
  assert.equal(pollCleared, false);
});

test("transient Bitcoin RPC failures remain retryable during normal following", async () => {
  let retryCount = 0;
  let fatalCount = 0;
  const result = await runFollowingPollTick({
    followerSync: async () => {
      throw new BitcoindRpcError("getblock", -28, "Loading block index");
    },
    digestPoll: async () => assert.fail("digest poll waits for a successful sync"),
    onChainRetry: () => {
      retryCount += 1;
    },
    onChainFatal: () => {
      fatalCount += 1;
    },
    onDigestError: () => {},
  });
  assert.equal(result, "chain-retry");
  assert.equal(retryCount, 1);
  assert.equal(fatalCount, 0);
});

test("DIGEST_RPC_ERROR records error state without stopping following or later poll ticks", async () => {
  let syncCount = 0;
  let exitStatus = null;
  let digestPollCount = 0;
  const digestStatus = { state: "waiting", lastError: null };
  const runTick = () =>
    runFollowingPollTick({
      followerSync: async () => {
        syncCount += 1;
      },
      digestPoll: async () => {
        digestPollCount += 1;
        if (digestPollCount === 1) {
          throw Object.assign(new Error("bitcoind RPC unavailable"), { code: "DIGEST_RPC_ERROR" });
        }
      },
      onChainRetry: () => assert.fail("chain sync must succeed"),
      onChainFatal: () => {
        exitStatus = 1;
      },
      onDigestError: (error) => {
        digestStatus.state = "error";
        digestStatus.lastError = error.code;
      },
    });
  assert.equal(await runTick(), "synced");
  assert.deepEqual(digestStatus, { state: "error", lastError: "DIGEST_RPC_ERROR" });
  assert.equal(await runTick(), "synced");
  assert.equal(syncCount, 2);
  assert.equal(exitStatus, null);
});

test("startup follower sync retries Bitcoin RPC errors and then continues", async () => {
  let syncCount = 0;
  const retryReasons = [];
  const controller = createStartupSyncController({
    rpc: {
      getBlockchainInfo: async () => ({
        initialblockdownload: false,
        blocks: 1,
        headers: 1,
        verificationprogress: 1,
      }),
      getBlockHash: async () => "00".repeat(32),
    },
    follower: {
      setCheckpointHash: () => {},
      sync: async () => {
        syncCount += 1;
        if (syncCount === 1) throw new BitcoindRpcError("getblock", -28, "Loading block index");
      },
    },
    replayStartHeight: 0,
    onRetry: (reason) => retryReasons.push(reason),
  });
  await controller.poll();
  assert.equal(controller.isReady, false);
  await controller.poll();
  assert.equal(controller.isReady, true);
  assert.equal(syncCount, 2);
  assert.deepEqual(retryReasons, ["bitcoind getblock failed: Loading block index"]);
});

function createRetryTestFollower(getMarketBlock) {
  const chainState = {
    height: -1,
    ledger: {
      noteCommitments: [],
      refundLedger: [],
      noteTreeRoot: "root",
      mintedAtomic: 0n,
      circulatingAtomic: 0n,
      burnedAtomic: 0n,
      spentNullifiers: new Set(),
    },
    nodeLedger: { ruleVersions: RULE_VERSIONS, stakes: new Map() },
    lastBlockEvents: [],
    stateRoot: "state-root",
    async apply(block) {
      this.height = block.height;
    },
    async rollbackTo(height) {
      this.height = height;
    },
  };
  const block = {
    height: 0,
    hash: "01".repeat(32),
    previous_hash: null,
    transactions: [],
  };
  const blockSource = {
    getTipHeight: async () => 0,
    getBlockHash: async () => block.hash,
    getMarketBlock,
  };
  return createChainFollower({ chainState, blockSource });
}

test("real chain follower retries a transient Bitcoin RPC failure without latching", async () => {
  const firstError = new BitcoindRpcError("getblock", -28, "Loading block index");
  let blockCalls = 0;
  const follower = createRetryTestFollower(async () => {
    blockCalls += 1;
    if (blockCalls === 1) throw firstError;
    return {
      height: 0,
      hash: "01".repeat(32),
      previous_hash: null,
      transactions: [],
    };
  });
  await assert.rejects(follower.sync(), (error) => error === firstError);
  assert.equal(follower.stoppedReason, null);
  assert.equal(await follower.sync(), 0);
  assert.equal(follower.height, 0);
  assert.equal(blockCalls, 2);
});

test("real chain follower retries CHAIN_SYNC_ERROR without latching", async () => {
  const firstError = Object.assign(new Error("block linkage changed"), { code: "CHAIN_SYNC_ERROR" });
  let blockCalls = 0;
  const follower = createRetryTestFollower(async () => {
    blockCalls += 1;
    if (blockCalls === 1) throw firstError;
    return {
      height: 0,
      hash: "01".repeat(32),
      previous_hash: null,
      transactions: [],
    };
  });
  await assert.rejects(follower.sync(), (error) => error === firstError);
  assert.equal(follower.stoppedReason, null);
  assert.equal(await follower.sync(), 0);
  assert.equal(follower.height, 0);
  assert.equal(blockCalls, 2);
});

test("real chain follower latches a non-retryable error", async () => {
  const follower = createRetryTestFollower(async () => {
    throw new Error("invalid block source response");
  });
  await assert.rejects(follower.sync(), /invalid block source response/);
  assert.equal(follower.stoppedReason, "invalid block source response");
  assert.equal(follower.stoppedAtHeight, -1);
  await assert.rejects(follower.sync(), /chain follower stopped: invalid block source response/);
});

test("startup becomes ready after a real follower recovers from its first Bitcoin RPC error", async () => {
  const firstError = new BitcoindRpcError("getblock", -28, "Loading block index");
  let blockCalls = 0;
  const follower = createRetryTestFollower(async () => {
    blockCalls += 1;
    if (blockCalls === 1) throw firstError;
    return {
      height: 0,
      hash: "01".repeat(32),
      previous_hash: null,
      transactions: [],
    };
  });
  const controller = createStartupSyncController({
    rpc: {
      getBlockchainInfo: async () => ({
        initialblockdownload: false,
        blocks: 1,
        headers: 1,
        verificationprogress: 1,
      }),
      getBlockHash: async () => "00".repeat(32),
    },
    follower,
    replayStartHeight: 0,
  });
  await controller.poll();
  assert.equal(controller.isReady, false);
  assert.equal(follower.stoppedReason, null);
  await controller.poll();
  assert.equal(controller.isReady, true);
  assert.equal(follower.height, 0);
  assert.equal(blockCalls, 2);
});

test("block linkage changes map to CHAIN_SYNC_ERROR and leave the process running", async () => {
  let caughtError;
  try {
    runExtractor({
      args: [],
      cwd: ".",
      spawn: () => ({ status: 3, stderr: "CHAIN_SYNC_ERROR: raw block linkage mismatch at height 10" }),
    });
  } catch (error) {
    caughtError = error;
  }
  assert.equal(caughtError.code, "CHAIN_SYNC_ERROR");
  assert.equal(caughtError.message, "raw block linkage mismatch at height 10");
  let fatalCount = 0;
  let retryCount = 0;
  const result = await runFollowingPollTick({
    followerSync: async () => {
      throw caughtError;
    },
    digestPoll: async () => {},
    onChainRetry: () => {
      retryCount += 1;
    },
    onChainFatal: () => {
      fatalCount += 1;
    },
    onDigestError: () => {},
  });
  assert.equal(result, "chain-retry");
  assert.equal(fatalCount, 0);
  assert.equal(retryCount, 1);
});

test("extractor reports block linkage mismatch with its reserved exit status and prefix", () => {
  const scriptPath = new URL("../scripts/extract_chain_transactions.py", import.meta.url).pathname;
  const rawBlockPath = new URL("../fixtures/m3-strict-mini-final-v10/chain-000000.bin", import.meta.url).pathname;
  const result = spawnSync(
    "python3",
    [
      scriptPath,
      "--block",
      "0",
      rawBlockPath,
      "--genesis-hash",
      "00".repeat(32),
      "--first-block-previous-hash",
      "ff".repeat(32),
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 3);
  assert.match(result.stderr, /^CHAIN_SYNC_ERROR: raw block at height 0 does not link to the given previous hash\n$/);
});

test("extractor rejects invalid JSON as EXTRACTOR_FAILED", () => {
  assert.throws(() => runExtractor({ args: [], cwd: ".", spawn: () => ({ status: 0, stdout: "{", stderr: "" }) }), {
    code: "EXTRACTOR_FAILED",
  });
});

test("extractor dependency check identifies missing modules and accepts ok", () => {
  assert.throws(
    () =>
      checkExtractorDependencies({
        cwd: ".",
        spawn: () => ({ status: 1, stdout: "", stderr: "No module named 'embit'" }),
      }),
    { code: "EXTRACTOR_DEPENDENCY_MISSING", message: /pip install -r e2e1\/requirements.txt.*embit/ },
  );
  assert.doesNotThrow(() =>
    checkExtractorDependencies({ cwd: ".", spawn: () => ({ status: 0, stdout: "ok\n", stderr: "" }) }),
  );
});

test("extractor --self-check prints ok after importing its Python dependencies", () => {
  const scriptPath = new URL("../scripts/extract_chain_transactions.py", import.meta.url).pathname;
  const result = spawnSync("python3", [scriptPath, "--self-check"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "ok\n");
});

test("9-byte MINT decode failure is recorded while the follower advances and the wallet scan warns", async () => {
  const txid = "bb".repeat(32);
  const hashes = ["01".repeat(32), "02".repeat(32)];
  const ledger = {
    noteCommitments: [],
    refundLedger: [],
    noteTreeRoot: "root",
    mintedAtomic: 0n,
    circulatingAtomic: 0n,
    burnedAtomic: 0n,
    spentNullifiers: new Set(),
  };
  const chainState = {
    height: -1,
    ledger,
    nodeLedger: { ruleVersions: RULE_VERSIONS, stakes: new Map() },
    lastBlockEvents: [],
    stateRoot: "state-root",
    async apply(block) {
      this.height = block.height;
      if (block.height === 0) {
        ledger.noteCommitments.push("789");
        this.lastBlockEvents = [{ type: "STAKE", txid, txIndex: 0, accepted: true, outputCommitments: ["789"] }];
      } else {
        this.lastBlockEvents = [];
      }
    },
    async rollbackTo(height) {
      this.height = height;
      ledger.noteCommitments.length = 0;
    },
  };
  const blocks = [
    {
      height: 0,
      hash: hashes[0],
      previous_hash: null,
      transactions: [{ txid, marketPayloadHex: "5a5341540101000105" }],
    },
    { height: 1, hash: hashes[1], previous_hash: hashes[0], transactions: [] },
  ];
  const blockSource = {
    async getTipHeight() {
      return 1;
    },
    async getBlockHash(height) {
      return hashes[height];
    },
    async getMarketBlock(height) {
      return blocks[height];
    },
  };
  const follower = createChainFollower({ chainState, blockSource });
  const previousWarn = console.warn;
  console.warn = () => {};
  let height;
  let blockRecord;
  try {
    height = await follower.sync();
    blockRecord = await follower.read(({ blockRecords }) => blockRecords.get(0));
  } finally {
    console.warn = previousWarn;
  }
  assert.equal(height, 1);
  assert.equal(follower.height, 1);
  assert.equal(blockRecord.payloadDecodeFailureCount, 1);
  assert.equal(blockRecord.newCommitments[0].payloadDecodeFailure, true);

  const scan = await scanNotesForViewKeys({
    requireCommittedRoots: false,
    blocks: [
      {
        ...blockRecord,
        hash: undefined,
        stateRoot: undefined,
        noteRoot: undefined,
      },
    ],
    viewKeys: [],
  });
  assert.equal(scan.unrecognizedCommitmentCount, 1);
  assert.deepEqual(scan.warnings, [{ txid, reason: "PAYLOAD_DECODE_FAILED" }]);
});

test("all short payload forms throw only RangeError or TypeError", async () => {
  const { decodeZsatPayload } = await import("../../packages/zsat-core/src/encoding/zsat-payload.mjs");
  const { PAYLOAD_TYPES, encodePayloadHeader } = await import(
    "../../packages/zsat-core/src/encoding/payload-envelope.mjs"
  );
  assert.equal(Object.keys(PAYLOAD_TYPES).length, 14);
  for (const typeId of Object.values(PAYLOAD_TYPES)) {
    const header = encodePayloadHeader(typeId);
    for (let bodyByte = 0; bodyByte <= 255; bodyByte += 1) {
      for (let length = 8; length <= 12; length += 1) {
        const payload = new Uint8Array(length);
        payload.set(header);
        if (length >= 9) payload[8] = bodyByte;
        try {
          decodeZsatPayload(payload);
        } catch (error) {
          assert.ok(error instanceof RangeError || error instanceof TypeError, error.name);
        }
      }
    }
  }
});

test("seed-derived CLAIM owner recognizes real STAKE change leaf 6 only", async () => {
  const { deriveWalletIdentitySpendSecret, deriveOperationalViewSecretFromSeed } = await import(
    "../src/market-key-derivation-primitives-browser.mjs"
  );
  const { deriveBuyerOneTimeKeyFromSeed } = await import("../src/market-settlement-browser.mjs");
  const { poseidonHash } = await import("../../packages/zsat-core/src/rules/note-primitives.mjs");
  const identitySpendSecret = await deriveWalletIdentitySpendSecret({ seedHex: stakeOwnerFixture.seedHex });
  const ownerPk = String(await poseidonHash([identitySpendSecret.spendSecret]));
  const persistedClaim = stakeOwnerFixture.blocks[0].claims[0].note;
  const persistedSpendKey = await deriveBuyerOneTimeKeyFromSeed({
    seedHex: stakeOwnerFixture.seedHex,
    keyIndex: persistedClaim.buyerKeyIndex,
  });
  const viewKeys = Array.from({ length: 22 }, (_, offset) => {
    const index = offset + 1;
    return {
      index,
      secretHex: deriveOperationalViewSecretFromSeed({
        seedHex: stakeOwnerFixture.seedHex,
        keyIndex: index,
        purpose: "note scan",
      }),
    };
  });
  const result = await scanNotesForViewKeys({
    requireCommittedRoots: false,
    blocks: [stakeOwnerFixture.blocks[1]],
    viewKeys,
    ownerPk,
    seedHex: stakeOwnerFixture.seedHex,
    changeOwnerPk: ownerPk,
    changeViewKeyIndexes: [1, 2],
    spendKeys: [
      { ownerPk, spendSecret: identitySpendSecret.spendSecret },
      { ownerPk: String(persistedSpendKey.buyerPk), spendSecret: persistedSpendKey.buyerSpendSecret },
    ],
    nextMintKeyIndex: 0,
  });
  const changeLeaf = stakeOwnerFixture.blocks[1].newCommitments.find((entry) => entry.leafIndex === 6);
  const unstakeLeaf = stakeOwnerFixture.blocks[1].newCommitments.find((entry) => entry.leafIndex === 7);
  const changeNote = result.notes.find((note) => note.commitment === changeLeaf.commitment);
  const unstakeNote = result.notes.find((note) => note.commitment === unstakeLeaf.commitment);

  assert.ok(changeNote);
  assert.equal(changeNote.change, true);
  assert.equal(changeNote.value, "10000000000000");
  assert.equal(changeNote.spent, false);
  assert.equal(unstakeNote, undefined);
  assert.equal(result.unrecognizedCommitmentCount, 0);
  assert.equal(
    result.notes.filter((note) => note.spent === false).reduce((sum, note) => sum + BigInt(note.value), 0n),
    100000n * 100000000n,
  );
});

test("node-supplied ownerPk cannot make another wallet recognize a STAKE change", async () => {
  const { deriveOperationalViewSecretFromSeed, deriveWalletIdentitySpendSecret } = await import(
    "../src/market-key-derivation-primitives-browser.mjs"
  );
  const { poseidonHash } = await import("../../packages/zsat-core/src/rules/note-primitives.mjs");
  const otherSeedHex = stakeOwnerFixture.otherSeedHex;
  const otherSpendSecret = await deriveWalletIdentitySpendSecret({ seedHex: otherSeedHex });
  const otherOwnerPk = String(await poseidonHash([otherSpendSecret.spendSecret]));
  const otherViewKeys = [1, 2].map((index) => ({
    index,
    secretHex: deriveOperationalViewSecretFromSeed({
      seedHex: stakeOwnerFixture.seedHex,
      keyIndex: index,
      purpose: "note scan",
    }),
  }));
  const stakeBlock = structuredClone(stakeOwnerFixture.blocks[1]);
  stakeBlock.newCommitments[0].ownerPk = stakeOwnerFixture.blocks[0].claims[0].note.ownerPk;
  const result = await scanNotesForViewKeys({
    requireCommittedRoots: false,
    blocks: [stakeBlock],
    viewKeys: otherViewKeys,
    ownerPk: otherOwnerPk,
    seedHex: otherSeedHex,
    changeOwnerPk: otherOwnerPk,
    changeViewKeyIndexes: [1, 2],
  });

  assert.equal(result.notes.length, 0);
});

// Restoring from height 0: MINT, the CLAIM and the STAKE that spends it arrive in one scan call with no caller spend
// keys, so the CLAIM's one-time owner must come from the seed before the STAKE block is scanned.
test("one scan from height 0 recognizes the STAKE change without caller spend keys", async () => {
  const { deriveOperationalViewSecretFromSeed, deriveWalletIdentitySpendSecret } = await import(
    "../src/market-key-derivation-primitives-browser.mjs"
  );
  const { poseidonHash } = await import("../../packages/zsat-core/src/rules/note-primitives.mjs");
  const { seedHex, blocks } = stakeOwnerHistoryFixture;
  const identitySpendSecret = await deriveWalletIdentitySpendSecret({ seedHex });
  const ownerPk = String(await poseidonHash([identitySpendSecret.spendSecret]));
  const viewKeys = Array.from({ length: 22 }, (_, offset) => ({
    index: offset + 1,
    secretHex: deriveOperationalViewSecretFromSeed({ seedHex, keyIndex: offset + 1, purpose: "note scan" }),
  }));
  assert.deepEqual(
    blocks.map((block) => block.height),
    [107, 108, 109, 12097, 12098, 12099, 12100, 12101, 12102],
  );

  // This historical scan fixture predates the complete root envelope; root verification has dedicated tests.
  const scanBlocks = blocks.map(({ hash, stateRoot, noteRoot, ...block }) => block);
  const result = await scanNotesForViewKeys({
    requireCommittedRoots: false,
    blocks: scanBlocks,
    viewKeys,
    ownerPk,
    seedHex,
    changeOwnerPk: ownerPk,
    changeViewKeyIndexes: [1, 2],
    spendKeys: [],
    nextMintKeyIndex: 0,
  });

  const stakeBlock = blocks.find((block) => block.height === 12102);
  const changeLeaf = stakeBlock.newCommitments.find((entry) => entry.leafIndex === 6);
  const changeNote = result.notes.find((note) => note.commitment === changeLeaf.commitment);
  assert.ok(changeNote);
  assert.equal(changeNote.change, true);
  assert.equal(changeNote.value, "10000000000000");
  assert.equal(changeNote.spent, false);
  assert.equal(result.notes.filter((note) => note.commitment === stakeBlock.newCommitments[1].commitment).length, 0);
  assert.equal(
    result.notes.filter((note) => note.spent === false).reduce((sum, note) => sum + BigInt(note.value), 0n),
    100000n * 100000000n,
  );
  assert.equal(result.unrecognizedCommitmentCount, 0);
});

// X1: a CLAIM note is credited only when the block's own leaf list contains it, as for every other note type.
test("a CLAIM note the block does not list as a leaf is not credited", async () => {
  const { deriveOperationalViewSecretFromSeed, deriveWalletIdentitySpendSecret } = await import(
    "../src/market-key-derivation-primitives-browser.mjs"
  );
  const { poseidonHash } = await import("../../packages/zsat-core/src/rules/note-primitives.mjs");
  const { seedHex, blocks } = stakeOwnerHistoryFixture;
  const identitySpendSecret = await deriveWalletIdentitySpendSecret({ seedHex });
  const ownerPk = String(await poseidonHash([identitySpendSecret.spendSecret]));
  const viewKeys = [1, 2].map((index) => ({
    index,
    secretHex: deriveOperationalViewSecretFromSeed({ seedHex, keyIndex: index, purpose: "note scan" }),
  }));
  const claimBlock = blocks.find((block) => block.height === 12097);
  const scan = async (block) => {
    const { hash, stateRoot, noteRoot, ...scanBlock } = block;
    return scanNotesForViewKeys({
      requireCommittedRoots: false,
      blocks: [scanBlock],
      viewKeys,
      ownerPk,
      seedHex,
      changeOwnerPk: ownerPk,
      changeViewKeyIndexes: [1, 2],
      spendKeys: [],
      nextMintKeyIndex: 0,
    });
  };
  const claimCommitment = claimBlock.claims[0].note.commitment;
  const genuine = await scan(claimBlock);
  assert.equal(genuine.notes.filter((note) => note.commitment === claimCommitment).length, 1);

  // The node lists the claim note but not as a leaf of this block: the leaf record names another transaction.
  const forged = structuredClone(claimBlock);
  forged.newCommitments.find((record) => record.type === "CLAIM").txid = "ee".repeat(32);
  const result = await scan(forged);
  assert.equal(result.notes.filter((note) => note.commitment === claimCommitment).length, 0);
});
