// The node process itself refuses the relay on mainnet: by its configured network, and by the chain bitcoind is on.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BITCOIN_CHAINS } from "../node-api/bitcoin-chain.mjs";
import { E2E_ROOT as e2eRoot, runNode, startBitcoindStandIn } from "./helpers/node-process.mjs";

async function relayNodeEnv(directory, url) {
  const credentials = join(directory, "credentials");
  await writeFile(credentials, "user:password", { mode: 0o600 });
  await writeFile(join(directory, "carrier-index"), "zsat-relay-carrier-index-v1\nnext_index=0\n", { mode: 0o600 });
  return {
    ZSAT_NETWORK: "regtest",
    ZSAT_CONFIG: join(e2eRoot, "config.json"),
    ZSAT_POLL_SECONDS: "1",
    ZSAT_API_PORT: "19093",
    ZSAT_API_HOST: "127.0.0.1",
    ZSAT_BITCOIND_RPC_URL: url,
    ZSAT_BITCOIND_CREDENTIALS: credentials,
    ZSAT_RELAY_ENABLED: "true",
    ZSAT_RELAY_NODE_PAYOUT_SCRIPT_HEX: `5120${"11".repeat(32)}`,
    ZSAT_RELAY_QUOTES_FILE: join(directory, "quotes.json"),
    ZSAT_RELAY_CARRIER_SEED_HEX: "22".repeat(32),
    ZSAT_RELAY_CARRIER_INDEX_FILE: join(directory, "carrier-index"),
    ZSAT_DIGEST_STATE_FILE: join(directory, "digest-state.json"),
  };
}

test("a mainnet node with the relay enabled refuses to start", async () => {
  const { code, stderr } = await runNode({ ZSAT_NETWORK: "mainnet", ZSAT_RELAY_ENABLED: "true" });
  assert.equal(code, 1);
  assert.match(stderr, /ZSAT_RELAY_ENABLED is refused on mainnet: .*double relay/);
  const relayOff = await runNode({ ZSAT_NETWORK: "mainnet", ZSAT_RELAY_ENABLED: "false" });
  assert.match(relayOff.stderr, /ZSAT_CONFIG is not set/);
});

test("a relay node connected to a mainnet bitcoind refuses to start, whatever its configured network", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "zsv-relay-mainnet-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bitcoind = await startBitcoindStandIn(t);
  const env = await relayNodeEnv(directory, bitcoind.url);

  // The chain check (bitcoin-chain.test.mjs) refuses first; assertRelayAllowedOnNetwork judges the genesis block again.
  bitcoind.answers = BITCOIN_CHAINS.mainnet;
  const refused = await runNode(env, "retrying");
  assert.match(refused.stderr, /BITCOIN_CHAIN_MISMATCH/);
  assert.equal(refused.code, 1);

  // The same node gets past that check on its own chain: it goes on to questions this stand-in cannot answer.
  bitcoind.answers = BITCOIN_CHAINS.regtest;
  const allowed = await runNode(env, "no ");
  assert.doesNotMatch(allowed.stderr, /refused on mainnet|BITCOIN_CHAIN_MISMATCH/);
  assert.match(allowed.stderr, /in this stand-in/);
});
