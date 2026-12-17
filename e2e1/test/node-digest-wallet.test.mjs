// Which node configurations can pay for automatic DIGESTs, read from /status of real node processes that are still
// waiting for bitcoind: the relay switch must not decide it, only the carrier key does.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NETWORK_MINT_PARAMETERS } from "../../packages/zsat-core/src/params/consensus.mjs";
import { BITCOIN_CHAINS } from "../node-api/bitcoin-chain.mjs";
import { runNode, startBitcoindStandIn } from "./helpers/node-process.mjs";

const e2eRoot = new URL("..", import.meta.url).pathname;

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

// The variables deploy/vps/server/install.sh writes for a signet server, with a bitcoind that does not answer.
async function installedSignetEnv(directory) {
  const file = (name) => join(directory, name);
  await writeFile(file("credentials"), "user:password", { mode: 0o600 });
  await writeFile(file("node-sign.key"), `${"31".repeat(32)}\n`, { mode: 0o600 });
  await writeFile(file("relay-carrier.key"), `zsat-relay-carrier-v1\nseed=${"42".repeat(32)}\nnext_index=0\n`, {
    mode: 0o600,
  });
  await writeFile(file("relay-carrier-index.json"), "zsat-relay-carrier-index-v1\nnext_index=0\n", { mode: 0o600 });
  return {
    ZSAT_NETWORK: "signet",
    ZSAT_CONFIG: join(e2eRoot, "config.signet.json"),
    ZSAT_API_HOST: "127.0.0.1",
    ZSAT_API_PORT: String(await freePort()),
    ZSAT_BITCOIND_RPC_URL: "http://127.0.0.1:1/wallet/zsat-relay",
    ZSAT_BITCOIND_CREDENTIALS: file("credentials"),
    ZSAT_POLL_SECONDS: "15",
    ZSAT_CLIENT_ADDRESS_HEADER: "x-real-ip",
    ZSAT_RELAY_ENABLED: "true",
    ZSAT_RELAY_NODE_PAYOUT_SCRIPT_HEX: `5120${"11".repeat(32)}`,
    ZSAT_RELAY_CARRIER_KEY_FILE: file("relay-carrier.key"),
    ZSAT_RELAY_CARRIER_INDEX_FILE: file("relay-carrier-index.json"),
    ZSAT_RELAY_QUOTES_FILE: file("relay-quotes.json"),
    ZSAT_NODE_SIGN_KEY_FILE: file("node-sign.key"),
    ZSAT_DIGEST_STATE_FILE: file("digest-state.json"),
    ZSAT_PRESIGN_STATE_FILE: file("presign-state.json"),
  };
}

// The node's /status.digest, or its stderr when it refuses to start.
async function startNode(t, overrides) {
  const directory = await mkdtemp(join(tmpdir(), "zsv-digest-wallet-"));
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("ZSAT_")));
  const env = { ...inherited, ...(await installedSignetEnv(directory)), ...overrides };
  for (const [name, value] of Object.entries(overrides)) if (value === null) delete env[name];
  const child = spawn(process.execPath, ["node-api/main.mjs"], {
    cwd: e2eRoot,
    env,
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const closed = new Promise((resolve) => child.once("close", resolve));
  t.after(async () => {
    child.kill("SIGKILL");
    await closed;
    await rm(directory, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${env.ZSAT_API_PORT}`;
  while (child.exitCode === null) {
    const status = await fetch(`${origin}/status`).catch(() => null);
    if (status) {
      return { digest: (await status.json()).digest };
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await closed;
  return { exitCode: child.exitCode, stderr };
}

test("with the relay off, a node with its keys can still send DIGESTs", async (t) => {
  const relayOn = await startNode(t, {});
  const relayOff = await startNode(t, {
    ZSAT_RELAY_ENABLED: "false",
    ZSAT_RELAY_NODE_PAYOUT_SCRIPT_HEX: null,
    ZSAT_RELAY_QUOTES_FILE: null,
  });
  assert.notEqual(relayOn.digest.state, "unavailable");
  assert.equal(relayOn.digest.lastError, null);
  assert.deepEqual(relayOff.digest, relayOn.digest);
});

test("without a carrier key DIGESTs are unavailable with the relay off, and the relay refuses to start", async (t) => {
  const noCarrierKey = { ZSAT_RELAY_CARRIER_KEY_FILE: null };
  const relayOff = await startNode(t, { ...noCarrierKey, ZSAT_RELAY_ENABLED: "false" });
  assert.equal(relayOff.digest.state, "unavailable");
  const relayOn = await startNode(t, noCarrierKey);
  assert.equal(relayOn.exitCode, 1);
  assert.match(relayOn.stderr, /relay carrier signing requires ZSAT_RELAY_CARRIER_KEY_FILE/);
});

test("with the relay off, the node restores its DIGEST state once bitcoind answers", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "zsv-digest-restore-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bitcoind = await startBitcoindStandIn(t);
  bitcoind.answers = { ...BITCOIN_CHAINS.signet, blocks: NETWORK_MINT_PARAMETERS.signet.mintStartHeight };
  const env = { ...(await installedSignetEnv(directory)), ZSAT_BITCOIND_RPC_URL: bitcoind.url, ZSAT_POLL_SECONDS: "1" };
  for (const name of ["ZSAT_RELAY_NODE_PAYOUT_SCRIPT_HEX", "ZSAT_RELAY_QUOTES_FILE"]) delete env[name];
  // A state from another chain: restoring it says that it is discarded.
  await writeFile(env.ZSAT_DIGEST_STATE_FILE, "{}\n", { mode: 0o600 });
  const discarded = "discarded DIGEST state because its network, genesis, or recorded tip does not match";
  const { stderr } = await runNode({ ...env, ZSAT_RELAY_ENABLED: "false" }, discarded);
  assert.ok(stderr.includes(discarded), stderr);
});
