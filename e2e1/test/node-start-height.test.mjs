import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { createStartupSyncController } from "../node-api/startup-sync.mjs";
import { createNodeApiServer } from "../node-api/server.mjs";
import { createChainFollower } from "../node-api/chain-follower.mjs";
import { BitcoindRpcError, createBitcoindRpc } from "../node-api/bitcoind-rpc.mjs";

const cliPath = new URL("../node-api/print-mint-start-height.mjs", import.meta.url);

test("start height command prints the frozen regtest height", () => {
  const result = runCli(["--network", "regtest"]);
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "0\n");
  assert.equal(result.stderr, "");
});

test("start height command prints frozen signet and identifies unfrozen mainnet", () => {
  const signetResult = runCli(["--network", "signet"]);
  assert.equal(signetResult.status, 0);
  assert.equal(signetResult.stdout, "330980\n");
  assert.equal(signetResult.stderr, "");

  const mainnetResult = runCli(["--network", "mainnet"]);
  assert.notEqual(mainnetResult.status, 0);
  assert.equal(mainnetResult.stdout, "");
  assert.match(mainnetResult.stderr, /MINT_START_HEIGHT_NOT_FROZEN/);
});

test("start height command rejects missing and unsupported networks", () => {
  for (const args of [[], ["--network", "devnet"]]) {
    const result = runCli(args);
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /--network/);
  }
});

test("start height command works through /tmp and /private/tmp symlink paths", async () => {
  const directory = await mkdtemp("/tmp/zsv-start-height-link-");
  try {
    const linkedCliPath = join(directory, "print-mint-start-height.mjs");
    await symlink(cliPath.pathname, linkedCliPath);
    const invokedPaths = [linkedCliPath, linkedCliPath.replace(/^\/tmp\//, "/private/tmp/")];

    for (const invokedPath of invokedPaths) {
      const result = spawnSync(process.execPath, [invokedPath, "--network", "regtest"], { encoding: "utf8" });
      assert.equal(result.status, 0);
      assert.equal(result.stdout, "0\n");
      assert.equal(result.stderr, "");
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("importing start height CLI has no output or filesystem effects", () => {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `import(${JSON.stringify(cliPath.href)})`], {
    encoding: "utf8",
  });

  assert.equal(result.status, 0);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "");
});

test("startup sync waits through IBD and a low tip, then binds checkpoint and replays", async () => {
  const states = [
    {
      initialblockdownload: true,
      blocks: 2,
      headers: 5,
      verificationprogress: 0.4,
    },
    {
      initialblockdownload: false,
      blocks: 3,
      headers: 3,
      verificationprogress: 1,
    },
    {
      initialblockdownload: false,
      blocks: 4,
      headers: 4,
      verificationprogress: 1,
    },
  ];
  const calls = [];
  const rpc = {
    async getBlockchainInfo() {
      return states.shift();
    },
    async getBlockCount() {
      return 4;
    },
    async getBlockHash(height) {
      calls.push(["checkpoint", height]);
      return "a".repeat(64);
    },
  };
  const follower = {
    checkpoint: null,
    syncCount: 0,
    setCheckpointHash(hash) {
      this.checkpoint = hash;
    },
    async sync() {
      this.syncCount += 1;
    },
  };
  const controller = createStartupSyncController({
    rpc,
    follower,
    replayStartHeight: 5,
  });

  assert.deepEqual(await controller.poll(), {
    syncing: true,
    initialblockdownload: true,
    blocks: 2,
    headers: 5,
    verificationprogress: 0.4,
    requiredStartHeight: 5,
  });
  assert.equal(follower.syncCount, 0);
  assert.deepEqual(await controller.poll(), {
    syncing: true,
    initialblockdownload: false,
    blocks: 3,
    headers: 3,
    verificationprogress: 1,
    requiredStartHeight: 5,
  });
  assert.equal(follower.syncCount, 0);

  assert.equal(await controller.poll(), null);
  assert.deepEqual(calls, [["checkpoint", 4]]);
  assert.equal(follower.checkpoint, "a".repeat(64));
  assert.equal(follower.syncCount, 1);
  assert.equal(controller.isReady, true);
});

test("the node is ready only after the end of its replay has been recorded", async () => {
  const steps = [];
  let recordFailure = new Error("disk full");
  const controller = createStartupSyncController({
    rpc: {
      getBlockchainInfo: async () => ({ initialblockdownload: false, blocks: 9, headers: 9, verificationprogress: 1 }),
      getBlockHash: async () => "a".repeat(64),
    },
    follower: { height: 9, setCheckpointHash() {}, sync: async () => steps.push("sync") },
    replayStartHeight: 5,
    onSynced: async (height) => {
      steps.push(["record", height, controller.isReady]);
      if (recordFailure) throw recordFailure;
    },
  });
  await assert.rejects(controller.poll(), /disk full/);
  assert.equal(controller.isReady, false);
  recordFailure = null;
  assert.equal(await controller.poll(), null);
  assert.equal(controller.isReady, true);
  assert.deepEqual(steps, ["sync", ["record", 9, false], "sync", ["record", 9, false]]);
});

test("startup sync reports retrying when bitcoind is unavailable", async () => {
  const controller = createStartupSyncController({
    rpc: {
      async getBlockchainInfo() {
        // fetch reports an unreachable bitcoind as a TypeError whose cause carries the socket code.
        throw new TypeError("connection refused", { cause: { code: "ECONNREFUSED" } });
      },
      async getBlockHash() {
        return "a".repeat(64);
      },
    },
    follower: { async sync() {}, setCheckpointHash() {} },
    replayStartHeight: 5,
  });

  assert.deepEqual(await controller.poll(), {
    syncing: true,
    initialblockdownload: null,
    blocks: null,
    headers: null,
    verificationprogress: null,
    requiredStartHeight: 5,
  });
});

test("startup sync calls onReady once when the first replay attempt fails", async () => {
  let onReadyCount = 0;
  let syncCount = 0;
  const controller = createStartupSyncController({
    rpc: {
      async getBlockchainInfo() {
        return {
          initialblockdownload: false,
          blocks: 4,
          headers: 4,
          verificationprogress: 1,
        };
      },
      async getBlockHash() {
        return "a".repeat(64);
      },
    },
    follower: {
      setCheckpointHash() {},
      async sync() {
        syncCount += 1;
        if (syncCount === 1) throw new BitcoindRpcError("getblock", -1, "temporary sync failure");
      },
    },
    replayStartHeight: 5,
    async onReady() {
      onReadyCount += 1;
    },
  });

  assert.notEqual(await controller.poll(), null);
  assert.equal(controller.isReady, false);
  assert.equal(await controller.poll(), null);
  assert.equal(onReadyCount, 1);
  assert.equal(syncCount, 2);
  assert.equal(controller.isReady, true);
});

test("signet mint start height is frozen at the consensus height", async () => {
  const { getMintStartHeight, resolveMintReplayStartHeight } = await import(
    "../../packages/zsat-core/src/params/consensus.mjs"
  );
  const { initialScanStart } = await import("../src/market-settlement-browser.mjs");
  assert.equal(getMintStartHeight("signet"), 330_980);
  assert.equal(resolveMintReplayStartHeight("signet"), 330_980);
  for (const network of ["signet", "regtest"]) {
    const scanStart = await initialScanStart(network);
    const replayStart = resolveMintReplayStartHeight(network);
    const cliResult = runCli(["--network", network]);
    assert.equal(scanStart.height + 1, replayStart);
    assert.equal(replayStart, Number(cliResult.stdout.trim()));
  }
});

test("node exits before bitcoind wait when relay configuration is missing", () => {
  const mainPath = new URL("../node-api/main.mjs", import.meta.url);
  const configPath = new URL("../config.json", import.meta.url);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("ZSAT_")));
  Object.assign(env, {
    ZSAT_NETWORK: "regtest",
    ZSAT_CONFIG: configPath.pathname,
    ZSAT_POLL_SECONDS: "1",
    ZSAT_API_PORT: "19091",
    ZSAT_API_HOST: "127.0.0.1",
    ZSAT_BITCOIND_RPC_URL: "http://127.0.0.1:1",
    ZSAT_BITCOIND_CREDENTIALS: "/missing/credentials",
    ZSAT_RELAY_ENABLED: "true",
    ZSAT_DIGEST_STATE_FILE: join(tmpdir(), "zsv-node-start-height", "digest-state.json"),
    ZSAT_RELAY_CARRIER_INDEX_FILE: join(tmpdir(), "zsv-node-start-height", "carrier-index"),
  });
  const result = spawnSync(process.execPath, [mainPath.pathname], {
    cwd: new URL("..", import.meta.url).pathname,
    encoding: "utf8",
    env,
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /ZSAT_RELAY_NODE_PAYOUT_SCRIPT_HEX is not set/);
  assert.doesNotMatch(result.stderr, /waiting for bitcoind/);
});

test("follower refuses replay before its checkpoint is bound", async () => {
  const follower = createChainFollower({
    chainState: {
      height: 4,
      ledger: { noteCommitments: [] },
      apply: async () => {},
      rollbackTo: async () => {},
    },
    blockSource: {
      async getTipHeight() {
        return 4;
      },
      async getBlockHash() {
        return "b".repeat(64);
      },
      async getMarketBlock() {
        throw new Error("no blocks expected");
      },
    },
    deferCheckpointHash: true,
  });

  await assert.rejects(follower.sync(), /waiting for its checkpoint hash/);
  follower.setCheckpointHash("b".repeat(64));
  assert.equal(await follower.sync(), 4);
});

test("syncing status stays public while data endpoints return NODE_SYNCING", async (t) => {
  const progress = {
    syncing: true,
    initialblockdownload: false,
    blocks: 3,
    headers: 8,
    verificationprogress: 0.5,
    requiredStartHeight: 5,
  };
  const server = createNodeApiServer({
    follower: {
      async read() {
        throw new Error("syncing route should not read follower");
      },
    },
    network: "regtest",
    relayTransaction: async () => "unused",
    proofKeySha256: {},
    getSyncStatus: () => progress,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();
  const origin = `http://127.0.0.1:${address.port}`;

  const statusResponse = await fetch(`${origin}/status`);
  assert.equal(statusResponse.status, 200);
  assert.deepEqual(await statusResponse.json(), {
    syncing: true,
    progress,
    digest: { state: "disabled" },
  });
  const dataResponse = await fetch(`${origin}/nodes`);
  assert.equal(dataResponse.status, 503);
  assert.deepEqual(await dataResponse.json(), {
    error: {
      code: "NODE_SYNCING",
      message: "node is waiting for Bitcoin Core to reach the replay start height",
    },
  });
});

function runCli(args) {
  return spawnSync(process.execPath, [cliPath.pathname, ...args], {
    encoding: "utf8",
  });
}

// A follower that latched on a non-retryable error would report "stopped" on every later poll, so startup surfaces
// the error instead of retrying forever in the syncing state.
test("startup sync rejects a non-retryable first replay error instead of retrying", async () => {
  const controller = createStartupSyncController({
    rpc: {
      async getBlockchainInfo() {
        return { initialblockdownload: false, blocks: 4, headers: 4, verificationprogress: 1 };
      },
      async getBlockHash() {
        return "a".repeat(64);
      },
    },
    follower: {
      setCheckpointHash() {},
      async sync() {
        throw new Error("replay rejected a block");
      },
    },
    replayStartHeight: 5,
    async onReady() {},
  });
  await assert.rejects(controller.poll(), /replay rejected a block/);
  assert.equal(controller.isReady, false);
});

test("startup sync keeps retrying while bitcoind restarts and its RPC socket closes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "zsat-startup-rpc-"));
  const credentialsPath = join(directory, "credentials");
  await writeFile(credentialsPath, "zsatnode:secret");
  let bitcoindUp = false;
  const rpc = createBitcoindRpc({
    url: "http://127.0.0.1:38332",
    credentialsPath,
    fetchImpl: async (target, init) => {
      if (!bitcoindUp) throw new TypeError("fetch failed", { cause: { code: "UND_ERR_SOCKET" } });
      const { method } = JSON.parse(init.body);
      const result =
        method === "getblockchaininfo"
          ? { initialblockdownload: false, blocks: 4, headers: 4, verificationprogress: 1 }
          : "a".repeat(64);
      return { status: 200, text: async () => JSON.stringify({ result, error: null }) };
    },
  });
  let syncCount = 0;
  const controller = createStartupSyncController({
    rpc,
    follower: {
      setCheckpointHash() {},
      async sync() {
        syncCount += 1;
      },
    },
    replayStartHeight: 5,
    async onReady() {},
  });
  assert.notEqual(await controller.poll(), null);
  assert.notEqual(await controller.poll(), null);
  assert.equal(controller.isReady, false);
  bitcoindUp = true;
  assert.equal(await controller.poll(), null);
  assert.equal(controller.isReady, true);
  assert.equal(syncCount, 1);
  await rm(directory, { recursive: true, force: true });
});
