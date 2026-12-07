import { assertRegtestLockHeld } from "../scripts/helpers/regtest-lock-guard.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, join } from "node:path";
import { tmpdir } from "node:os";
import net from "node:net";

const bitcoindPath = await findBitcoind();
const startHeightLoaderPath = new URL("./helpers/regtest-start-height-loader.mjs", import.meta.url).pathname;

test(
  "slow regtest waits below a future start height and starts after the checkpoint is available",
  {
    skip: bitcoindPath ? false : "skipped: bitcoind was not found in PATH or /opt/homebrew/bin",
  },
  async (t) => {
    const workspace = await mkdtemp(join(tmpdir(), "zsat-node-startup-regtest-"));
    const datadir = join(workspace, "bitcoin");
    const credentialsPath = join(workspace, "rpc.credentials");
    await mkdir(datadir);
    await writeFile(credentialsPath, "startuptest:startuptestsecret\n", {
      mode: 0o600,
    });
    const rpcPort = await freePort();
    const apiPort = await freePort();
    let bitcoind;
    let bitcoindStderr = "";
    let nodeProcess;
    let nodeStderr = "";
    try {
      const nodePath = new URL("../node-api/main.mjs", import.meta.url).pathname;
      nodeProcess = spawn(process.execPath, ["--experimental-loader", startHeightLoaderPath, nodePath], {
        cwd: new URL("..", import.meta.url).pathname,
        env: {
          ...process.env,
          ZSAT_NETWORK: "regtest",
          ZSAT_CONFIG: new URL("../config.json", import.meta.url).pathname,
          ZSAT_START_HEIGHT: "",
          ZSAT_POLL_SECONDS: "1",
          ZSAT_API_PORT: String(apiPort),
          ZSAT_API_HOST: "127.0.0.1",
          ZSAT_BITCOIND_RPC_URL: `http://127.0.0.1:${rpcPort}`,
          ZSAT_BITCOIND_CREDENTIALS: credentialsPath,
          ZSAT_RELAY_ENABLED: "false",
        },
        stdio: ["ignore", "ignore", "pipe"],
      });
      nodeProcess.stderr.setEncoding("utf8");
      nodeProcess.stderr.on("data", (chunk) => {
        nodeStderr += chunk;
      });
      const syncingStatus = await waitForSyncingStatus(apiPort, nodeProcess, () => nodeStderr);
      assert.equal(syncingStatus.syncing, true);
      assert.equal(syncingStatus.digest.state, "disabled");
      assert.equal(syncingStatus.progress.requiredStartHeight, 5);
      bitcoind = spawn(
        bitcoindPath,
        [
          `-datadir=${datadir}`,
          "-regtest=1",
          "-server=1",
          "-daemon=0",
          "-listen=0",
          "-discover=0",
          "-dnsseed=0",
          "-connect=",
          "-proxy=0",
          "-fallbackfee=0.00001000",
          "-rpcbind=127.0.0.1",
          "-rpcallowip=127.0.0.1",
          `-rpcport=${rpcPort}`,
          "-rpcuser=startuptest",
          "-rpcpassword=startuptestsecret",
        ],
        { stdio: ["ignore", "ignore", "pipe"] },
      );
      bitcoind.stderr.setEncoding("utf8");
      bitcoind.stderr.on("data", (chunk) => {
        bitcoindStderr += chunk;
      });
      await waitForRpc(rpcPort, bitcoind, () => bitcoindStderr);
      await callRpc(rpcPort, "createwallet", ["startuptest"]);
      const miningAddress = await callRpc(rpcPort, "getnewaddress");
      const genesisTipStatus = await waitForSyncingStatusAtBlocks(apiPort, nodeProcess, () => nodeStderr, 0);
      assert.equal(genesisTipStatus.progress.requiredStartHeight, 5);
      await callRpc(rpcPort, "generatetoaddress", [3, miningAddress]);
      const lowTipStatus = await waitForSyncingStatusAtBlocks(apiPort, nodeProcess, () => nodeStderr, 3);
      assert.equal(lowTipStatus.syncing, true);
      await callRpc(rpcPort, "generatetoaddress", [1, miningAddress]);
      const status = await waitForStatus(apiPort, nodeProcess, () => nodeStderr, 4);
      assert.equal(status.network, "regtest");
      assert.equal(status.digest.state, "disabled");
      assert.equal(status.stats.mintStartHeight, 5);
      assert.match(status.stateRoot, /^[0-9a-f]{64}$/);
    } finally {
      await stopChild(nodeProcess);
      await stopChild(bitcoind);
      await rm(workspace, { recursive: true, force: true });
    }
  },
);

async function findBitcoind() {
  assertRegtestLockHeld();
  const candidates = [
    ...String(process.env.PATH ?? "")
      .split(delimiter)
      .map((directory) => join(directory, "bitcoind")),
    "/opt/homebrew/bin/bitcoind",
  ];
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch (error) {
      if (error?.code !== "ENOENT" && error?.code !== "EACCES") throw error;
    }
  }
  return null;
}

async function waitForSyncingStatusAtBlocks(port, child, stderr, requiredBlocks) {
  const deadline = Date.now() + 60_000;
  let lastError;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`node exited early; stderr: ${stderr()}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/status`);
      if (response.status === 200) {
        const status = await response.json();
        if (status.syncing === true && status.progress.blocks === requiredBlocks) return status;
        lastError = new Error(`/status did not remain syncing at blocks ${requiredBlocks}`);
      } else {
        lastError = new Error(`/status returned HTTP ${response.status}`);
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`node /status did not remain syncing: ${lastError?.message ?? "timeout"}; stderr: ${stderr()}`);
}

async function waitForSyncingStatus(port, child, stderr) {
  const deadline = Date.now() + 60_000;
  let lastError;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`node exited early; stderr: ${stderr()}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/status`);
      if (response.status === 200) {
        const status = await response.json();
        if (status.syncing === true) return status;
        lastError = new Error("/status did not report syncing");
      } else {
        lastError = new Error(`/status returned HTTP ${response.status}`);
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`node /status did not report syncing: ${lastError?.message ?? "timeout"}; stderr: ${stderr()}`);
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  return address.port;
}

async function waitForRpc(port, child, stderr) {
  const deadline = Date.now() + 30_000;
  let lastError;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`bitcoind exited early: ${stderr()}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}`, {
        method: "POST",
        headers: {
          authorization: `Basic ${Buffer.from("startuptest:startuptestsecret").toString("base64")}`,
        },
        body: JSON.stringify({
          jsonrpc: "1.0",
          id: 1,
          method: "getblockchaininfo",
          params: [],
        }),
      });
      if (response.ok) return;
      lastError = new Error(`RPC returned HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`bitcoind RPC did not become ready: ${lastError?.message ?? "timeout"}; ${stderr()}`);
}

async function callRpc(port, method, params = []) {
  const response = await fetch(`http://127.0.0.1:${port}`, {
    method: "POST",
    headers: {
      authorization: `Basic ${Buffer.from("startuptest:startuptestsecret").toString("base64")}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "1.0", id: 2, method, params }),
  });
  const body = await response.json();
  if (body.error) throw new Error(`bitcoind ${method} failed: ${body.error.message}`);
  return body.result;
}

async function waitForStatus(port, child, stderr, minimumHeight) {
  const deadline = Date.now() + 60_000;
  let lastError;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`node exited early; stderr: ${stderr()}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/status`);
      if (response.status === 200) {
        const status = await response.json();
        if (status.syncing !== true && status.height >= minimumHeight) return status;
        lastError = new Error(`/status is syncing or below height ${minimumHeight}`);
      } else {
        lastError = new Error(`/status returned HTTP ${response.status}`);
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`node /status did not return HTTP 200: ${lastError?.message ?? "timeout"}; stderr: ${stderr()}`);
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  const exited = await new Promise((resolve) => {
    const timeout = setTimeout(() => resolve(false), 5_000);
    child.once("exit", () => {
      clearTimeout(timeout);
      resolve(true);
    });
  });
  if (exited) return;
  child.kill("SIGKILL");
  await new Promise((resolve) => child.once("exit", resolve));
}
