// A node refuses to start on a bitcoind that is on another chain than its network runs on.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BITCOIN_CHAINS, assertBitcoinChainMatchesNetwork } from "../node-api/bitcoin-chain.mjs";
import { BitcoindRpcError } from "../node-api/bitcoind-rpc.mjs";
import { createStartupSyncController } from "../node-api/startup-sync.mjs";
import { NETWORK_MINT_PARAMETERS } from "../../packages/zsat-core/src/params/consensus.mjs";
import regtestConfig from "../config.json" with { type: "json" };
import rehearsalConfig from "../config.rehearsal.json" with { type: "json" };
import signetConfig from "../config.signet.json" with { type: "json" };
import { E2E_ROOT, runNode, startBitcoindStandIn } from "./helpers/node-process.mjs";

test("every network names its Bitcoin chain, with the genesis block its configuration names", () => {
  assert.deepEqual(Object.keys(BITCOIN_CHAINS).sort(), Object.keys(NETWORK_MINT_PARAMETERS).sort());
  for (const config of [regtestConfig, signetConfig, rehearsalConfig]) {
    const { network, bitcoin_regtest_genesis_hash: genesisHash } = config.protocol;
    assert.equal(BITCOIN_CHAINS[network].genesisHash, genesisHash);
  }
});

test("a chain is accepted only when both its name and its genesis block are the network's", () => {
  for (const [network, own] of Object.entries(BITCOIN_CHAINS)) {
    assert.doesNotThrow(() => assertBitcoinChainMatchesNetwork(network, own));
    for (const other of Object.values(BITCOIN_CHAINS)) {
      if (other.chain === own.chain) continue;
      for (const bitcoind of [other, { ...own, chain: other.chain }, { ...own, genesisHash: other.genesisHash }]) {
        assert.throws(() => assertBitcoinChainMatchesNetwork(network, bitcoind), /^Error: BITCOIN_CHAIN_MISMATCH: /);
      }
    }
    // Testnet, and a bitcoind that does not say.
    for (const chain of ["test", "testnet4", undefined]) {
      assert.throws(() => assertBitcoinChainMatchesNetwork(network, { ...own, chain }), /BITCOIN_CHAIN_MISMATCH/);
    }
  }
  for (const network of ["testnet", "", undefined]) {
    assert.throws(() => assertBitcoinChainMatchesNetwork(network, BITCOIN_CHAINS.signet), /no Bitcoin chain is known/);
  }
});

test("the chain is checked before it is synced, and a busy bitcoind is asked again", async () => {
  let genesisAnswers = [new BitcoindRpcError("Loading block index", -28), BITCOIN_CHAINS.mainnet.genesisHash];
  const checked = [];
  const controller = createStartupSyncController({
    rpc: {
      getBlockchainInfo: async () => ({
        chain: "main",
        initialblockdownload: true,
        blocks: 0,
        headers: 0,
        verificationprogress: 0,
      }),
      getBlockHash: async () => {
        const answer = genesisAnswers.shift();
        if (answer instanceof Error) throw answer;
        return answer;
      },
    },
    follower: { sync: async () => {}, setCheckpointHash() {} },
    replayStartHeight: 5,
    verifyChain: (bitcoind) => {
      checked.push(bitcoind);
      assertBitcoinChainMatchesNetwork("signet", bitcoind);
    },
  });
  assert.equal((await controller.poll()).syncing, true);
  assert.deepEqual(checked, []);
  await assert.rejects(controller.poll(), /BITCOIN_CHAIN_MISMATCH/);
  assert.deepEqual(checked, [BITCOIN_CHAINS.mainnet]);
  // A refused chain is not remembered as checked.
  genesisAnswers = [BITCOIN_CHAINS.mainnet.genesisHash];
  await assert.rejects(controller.poll(), /BITCOIN_CHAIN_MISMATCH/);
});

test("the node program starts with a signet server's settings on signet, and exits on any other chain", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "zsv-chain-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bitcoind = await startBitcoindStandIn(t);
  const file = (name) => join(directory, name);
  const secretFile = (name, text) => writeFile(file(name), text, { mode: 0o600 });
  await secretFile("rpc.credentials", "user:password");
  await secretFile("node-sign.key", `${"1".padStart(64, "0")}\n`);
  await secretFile("relay-carrier-index.json", "zsat-relay-carrier-index-v1\nnext_index=0\n");
  // The settings deploy/vps/server/install.sh writes, but for the carrier key file, which a seed stands in for.
  const env = {
    ZSAT_NETWORK: "signet",
    ZSAT_CONFIG: join(E2E_ROOT, "config.signet.json"),
    ZSAT_API_HOST: "127.0.0.1",
    ZSAT_API_PORT: "19094",
    ZSAT_BITCOIND_RPC_URL: `${bitcoind.url}/wallet/zsat-hot`,
    ZSAT_BITCOIND_CREDENTIALS: file("rpc.credentials"),
    ZSAT_POLL_SECONDS: "1",
    ZSAT_CLIENT_ADDRESS_HEADER: "x-real-ip",
    ZSAT_RELAY_ENABLED: "true",
    ZSAT_RELAY_NODE_PAYOUT_SCRIPT_HEX: `5120${"11".repeat(32)}`,
    ZSAT_RELAY_CARRIER_SEED_HEX: "22".repeat(32),
    ZSAT_RELAY_CARRIER_INDEX_FILE: file("relay-carrier-index.json"),
    ZSAT_RELAY_QUOTES_FILE: file("relay-quotes.json"),
    ZSAT_NODE_SIGN_KEY_FILE: file("node-sign.key"),
    ZSAT_DIGEST_STATE_FILE: file("digest-state.json"),
    ZSAT_PRESIGN_STATE_FILE: file("presign-state.json"),
    ZSAT_PUBLIC_API_URL: "https://node.example",
  };
  const synced = { blocks: NETWORK_MINT_PARAMETERS.signet.mintStartHeight };
  bitcoind.answers = { ...BITCOIN_CHAINS.signet, ...synced };
  const own = await runNode(env, "in this stand-in");
  assert.match(own.stderr, /in this stand-in/);
  assert.doesNotMatch(own.stderr, /BITCOIN_CHAIN_MISMATCH/);
  // Signet has no launch phases, so it has no opening height to replay for.
  const replayFor = await runNode({ ...env, ZSAT_REPLAY_FOR_OPENING_HEIGHT: "500000" }, "in this stand-in");
  assert.equal(replayFor.code, 1);
  assert.match(replayFor.stderr, /ZSAT_REPLAY_FOR_OPENING_HEIGHT does not apply to signet/);

  for (const other of ["mainnet", "regtest"]) {
    // Still downloading blocks: the node does not wait for the wrong chain to finish.
    bitcoind.answers = { ...BITCOIN_CHAINS[other], initialblockdownload: true };
    for (const relay of ["true", "false"]) {
      const refused = await runNode({ ...env, ZSAT_RELAY_ENABLED: relay }, "retrying");
      assert.match(refused.stderr, /BITCOIN_CHAIN_MISMATCH: ZSAT_NETWORK=signet needs a bitcoind on signet/);
      assert.equal(refused.code, 1);
    }
  }
});
