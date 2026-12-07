// Process helpers for slow regtest tests: find bitcoind, start it, call its RPC, wait for the node API, stop children.
import { spawn } from "node:child_process";
import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, join } from "node:path";
import net from "node:net";
import { assertRegtestLockHeld } from "../../scripts/helpers/regtest-lock-guard.mjs";

// Every slow regtest test finds bitcoind here first, so this is where the shared regtest lock is required.
export async function findBitcoind() {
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

export async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  return address.port;
}

/** Starts a regtest bitcoind and returns { process, rpc(method, params) } once its RPC answers. */
export async function startRegtestBitcoind({ bitcoindPath, datadir, rpcPort, user, password, extraArgs = [] }) {
  let stderr = "";
  const child = spawn(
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
      `-rpcuser=${user}`,
      `-rpcpassword=${password}`,
      ...extraArgs,
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const authorization = `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
  async function rpc(method, params = [], wallet = null) {
    const response = await fetch(`http://127.0.0.1:${rpcPort}${wallet ? `/wallet/${wallet}` : ""}`, {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "1.0", id: 1, method, params }),
    });
    const body = await response.json();
    if (body.error) throw new Error(`bitcoind ${method} failed: ${body.error.message}`);
    return body.result;
  }
  const deadline = Date.now() + 30_000;
  let lastError;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`bitcoind exited early: ${stderr}`);
    try {
      await rpc("getblockchaininfo");
      return { process: child, rpc };
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`bitcoind RPC did not become ready: ${lastError?.message ?? "timeout"}; ${stderr}`);
}

/** Polls `GET <path>` on the node API until `accept(status, body)` is true. */
export async function waitForApi(port, path, accept, { child, stderr, timeoutMs = 60_000, intervalMs = 1_500 }) {
  const deadline = Date.now() + timeoutMs;
  let last = "no answer";
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`node exited early; stderr: ${stderr()}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}${path}`);
      const body = await response.json();
      if (accept(response.status, body)) return { status: response.status, body };
      // Keep the last real answer: a rate-limit refusal would hide why the expected answer has not come yet.
      if (response.status !== 429 || last === "no answer") {
        last = `HTTP ${response.status} ${JSON.stringify(body).slice(0, 200)}`;
      }
    } catch (error) {
      last = error.message;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`GET ${path} never matched: ${last}; stderr: ${stderr()}`);
}

export async function stopChild(child) {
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
