import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { Agent, get as httpGet } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";
import { createNodeShutdown, SHUTDOWN_GRACE_MILLISECONDS } from "../node-api/node-shutdown.mjs";

function fakeServer() {
  const calls = [];
  let closeCallback = null;
  return {
    calls,
    finishClose: () => closeCallback(),
    close(callback) {
      calls.push("close");
      closeCallback = callback;
    },
    closeAllConnections() {
      calls.push("closeAllConnections");
    },
  };
}

function harness() {
  const exits = [];
  const timers = [];
  const shutdown = createNodeShutdown({
    exit: (code) => exits.push(code),
    setTimer: (callback, milliseconds) => {
      timers.push({ callback, milliseconds });
      return { unref() {} };
    },
  });
  return { shutdown, exits, timers };
}

test("a signal before the node is initialized exits at once with code 0", () => {
  const { shutdown, exits, timers } = harness();
  shutdown.handleSignal();
  assert.deepEqual(exits, [0]);
  assert.equal(timers.length, 0);
  assert.equal(shutdown.stopping, true);
});

test("the first signal stops polling, closes every connection and exits when the server has closed", async () => {
  const { shutdown, exits, timers } = harness();
  const server = fakeServer();
  let pollCleared = 0;
  shutdown.attach({ server, clearPoll: () => pollCleared++ });
  shutdown.handleSignal();
  assert.equal(pollCleared, 1);
  assert.deepEqual(server.calls, ["close", "closeAllConnections"]);
  assert.deepEqual(exits, []);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].milliseconds, SHUTDOWN_GRACE_MILLISECONDS);
  server.finishClose();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(exits, [0]);
});

test("shutdown waits for the state flush before it exits", async () => {
  const { shutdown, exits } = harness();
  const server = fakeServer();
  let finishFlush;
  shutdown.attach({ server, clearPoll: () => {}, flush: () => new Promise((resolve) => (finishFlush = resolve)) });
  shutdown.handleSignal();
  server.finishClose();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(exits, []);
  finishFlush();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(exits, [0]);
});

test("the grace timer exits when the server never finishes closing", () => {
  const { shutdown, exits, timers } = harness();
  shutdown.attach({ server: fakeServer(), clearPoll: () => {} });
  shutdown.handleSignal();
  timers[0].callback();
  assert.deepEqual(exits, [0]);
});

test("a second signal exits at once without closing the server again", () => {
  const { shutdown, exits } = harness();
  const server = fakeServer();
  shutdown.attach({ server, clearPoll: () => {} });
  shutdown.handleSignal();
  shutdown.handleSignal();
  assert.deepEqual(server.calls, ["close", "closeAllConnections"]);
  assert.deepEqual(exits, [0]);
});

function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function getStatus(port, agent) {
  return new Promise((resolve, reject) => {
    const request = httpGet({ host: "127.0.0.1", port, path: "/status", agent }, (response) => {
      response.resume();
      response.on("end", () => resolve(response.statusCode));
    });
    request.on("error", reject);
  });
}

test("a node with a pending request and a keep-alive poller exits with code 0 within 2 s of SIGTERM", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "zsat-node-shutdown-"));
  const credentialsPath = join(workspace, "rpc.credentials");
  await writeFile(credentialsPath, "shutdowntest:shutdowntestsecret\n", { mode: 0o600 });
  const apiPort = await freePort();
  // No bitcoind listens on this port: the node keeps serving /status while it waits for one.
  const unusedRpcPort = await freePort();
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  let stderr = "";
  const child = spawn(process.execPath, [new URL("../node-api/main.mjs", import.meta.url).pathname], {
    cwd: new URL("..", import.meta.url).pathname,
    env: {
      ...process.env,
      ZSAT_NETWORK: "regtest",
      ZSAT_CONFIG: new URL("../config.json", import.meta.url).pathname,
      ZSAT_POLL_SECONDS: "1",
      ZSAT_API_PORT: String(apiPort),
      ZSAT_API_HOST: "127.0.0.1",
      ZSAT_BITCOIND_RPC_URL: `http://127.0.0.1:${unusedRpcPort}`,
      ZSAT_BITCOIND_CREDENTIALS: credentialsPath,
      ZSAT_RELAY_ENABLED: "false",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  let polling = true;
  try {
    const deadline = Date.now() + 30_000;
    let ready = false;
    while (!ready && Date.now() < deadline) {
      ready = await getStatus(apiPort, agent).then(
        (status) => status === 200,
        () => false,
      );
      if (!ready) await new Promise((resolve) => setTimeout(resolve, 200));
    }
    assert.equal(ready, true, `node API did not start: ${stderr}`);
    const poller = (async () => {
      while (polling) {
        await getStatus(apiPort, agent).catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    })();
    // A request whose headers are still arriving keeps its connection active, so server.close() alone waits for it.
    const pendingRequest = net.connect(apiPort, "127.0.0.1");
    pendingRequest.on("error", () => {});
    await new Promise((resolve) => pendingRequest.once("connect", resolve));
    pendingRequest.write("GET /status HTTP/1.1\r\nHost: 127.0.0.1\r\n");
    await new Promise((resolve) => setTimeout(resolve, 500));
    const signalledAt = Date.now();
    child.kill("SIGTERM");
    const result = await Promise.race([
      exited,
      new Promise((resolve) => setTimeout(() => resolve({ timedOut: true }), 2_000)),
    ]);
    const elapsedMilliseconds = Date.now() - signalledAt;
    polling = false;
    pendingRequest.destroy();
    await poller;
    assert.deepEqual(result, { code: 0, signal: null }, `node did not exit in time: ${stderr}`);
    assert.ok(elapsedMilliseconds < 2_000);
  } finally {
    polling = false;
    agent.destroy();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await exited;
    }
    await rm(workspace, { recursive: true, force: true });
  }
});
