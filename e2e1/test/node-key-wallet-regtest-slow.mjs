// M6 end to end on regtest (design 5-节点密钥钱包派生设计.md, section 11 items 17-20, with the 4.3 change of 12-01 and
// Fable review 18 H-1). One bitcoind, real node processes, the real install-time key setup (node-key-setup.sh):
//
//   17  The wallet derives node key #0 from its seed and exports the activation code; node-key-setup.sh imports it;
//       the node's DIGESTs are accepted by replay; the wallet (from its seed, not the server's key file) signs the
//       UNSTAKE, replay accepts it, and the refund note appears at the unlock height.
//   18  Reinstall: the server's state directory is deleted, the same code is imported again, and the node goes on
//       signing DIGESTs for the same stake.
//   19  Two servers with the same key: both send a DIGEST at the same height; replay rejects only the second one and
//       both nodes simply report the accepted one.
//   20  A stranger stakes first with our public key. By default the node signs only for the earliest stake (his);
//       with ZSAT_NODE_STAKE_TXID it signs only for the listed stake (ours), and the state file that recorded his
//       stake is left alone and never re-issued for ours (H-1). Our key signs his UNSTAKE to remove him; after that
//       the default node serves our stake from that same state file and drops his DIGEST record (H-1).
//
// Starts bitcoind: run only through the shared regtest lock wrapper (scripts/helpers/regtest-lock-guard.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildPoseidon } from "circomlibjs";
import { schnorr } from "@noble/curves/secp256k1.js";
import { createBitcoindRpc } from "../node-api/bitcoind-rpc.mjs";
import { buildAndBroadcastStake } from "../scripts/m3_strict_mini_stake_builder.mjs";
import { regtestRuleState } from "../scripts/lib/regtest-rule-state.mjs";
import { assertRegtestLockHeld } from "../scripts/helpers/regtest-lock-guard.mjs";
import { finalize } from "../wallet-api/psbt.mjs";
import { buildStake, buildUnstake, prepareStake } from "../wallet-api/proof-transactions.mjs";
import { setWalletNetwork } from "../wallet-api/wallet-network.mjs";
import { signCarrierInput } from "../node-api/relay-wallet.mjs";
import { deriveNodeSigningSecretFromSeed, encodeNodeActivationCode } from "../src/wallet-browser.mjs";
import { nodeSignPublicKey, signNodeUnstake } from "../../packages/zsat-core/src/state/node-signatures.mjs";
import { deriveMarketNote } from "../../packages/zsat-core/src/rules/market-note.mjs";
import { ATOMIC_PER_SHARE, UNSTAKE_DELAY_BLOCKS } from "../../packages/zsat-core/src/params/consensus.mjs";
import { findBitcoind, freePort, startRegtestBitcoind, stopChild } from "./helpers/regtest-processes.mjs";

assertRegtestLockHeld();
const bitcoindPath = await findBitcoind();
const RPC_USER = "nodekeytest";
const RPC_PASSWORD = "nodekeytestsecret";
const CHECKOUT = resolve(import.meta.dirname, "../..");
const SETUP_SCRIPT = join(CHECKOUT, "deploy", "vps", "server", "node-key-setup.sh");
// The wallet: its seed gives node key #0. The stranger copies the public key from the chain; he never has the secret
// (the test passes it to the stake builder only because the builder computes nodeSignPk from a secret).
const WALLET_SEED_HEX = "5e".repeat(32);
const NODE_INDEX = 0;
const OUR_PAYOUT = `0014${"66".repeat(20)}`;
const STRANGER_PAYOUT = `0014${"99".repeat(20)}`;
// DIGEST interval 144 minus the default safety margin of 24 (digest-automation.mjs).
const DIGEST_DUE_BLOCKS = 120;
const MINE_BATCH_BLOCKS = 100;

const KEY_SETUP_RUNNER = `
set -euo pipefail
die() { printf 'STOP: %s\\n' "$1" >&2; exit 1; }
note() { printf '   %s\\n' "$1"; }
. "$SETUP_SCRIPT"
node_key_preflight
node_key_install
printf 'RESULT %s|%s|%s\\n' "$NODE_KEY_ORIGIN" "$NODE_KEY_INDEX" "$NODE_SIGN_PK"
`;

test(
  "slow regtest M6: wallet-derived node key, reinstall, two servers with one key, a stranger's stake with our key",
  { skip: bitcoindPath ? false : "skipped: bitcoind was not found in PATH or /opt/homebrew/bin" },
  async (t) => {
    const workspace = await mkdtemp(join(tmpdir(), "zsat-node-key-wallet-regtest-"));
    const datadir = join(workspace, "bitcoin");
    await mkdir(datadir);
    const credentialsPath = join(workspace, "rpc.credentials");
    await writeFile(credentialsPath, `${RPC_USER}:${RPC_PASSWORD}\n`, { mode: 0o600 });
    const rpcPort = await freePort();
    const rpcUrl = `http://127.0.0.1:${rpcPort}`;
    const nodes = [];
    let bitcoind;
    try {
      bitcoind = await startRegtestBitcoind({ bitcoindPath, datadir, rpcPort, user: RPC_USER, password: RPC_PASSWORD });
      const rpc = createBitcoindRpc({ url: rpcUrl, credentialsPath });
      await rpc.call("createwallet", ["miner"]);
      const minerRpc = createBitcoindRpc({ url: `${rpcUrl}/wallet/miner`, credentialsPath });
      const miningAddress = await minerRpc.call("getnewaddress", ["", "bech32"]);
      // Blocks are mined in batches: one generatetoaddress call for thousands of blocks outlasts the RPC client's
      // timeout on a busy machine (first run, 12-01: the 2,016-block UNSTAKE delay aborted).
      const mine = async (count = 1) => {
        for (let left = count; left > 0; left -= MINE_BATCH_BLOCKS) {
          await minerRpc.call("generatetoaddress", [Math.min(left, MINE_BATCH_BLOCKS), miningAddress]);
        }
      };
      await mine(150);
      const tip = () => rpc.getBlockCount();
      const mineTo = async (height) => {
        const current = await tip();
        assert.ok(height > current, `cannot mine to ${height}: the tip is already ${current}`);
        await mine(height - current);
      };
      const walletScriptHex = (await minerRpc.call("getaddressinfo", [miningAddress])).scriptPubKey;
      const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
      const [ourNote, strangerNote] = await createSeedNotes(config, 2);
      const totalAtomic = BigInt(ourNote.valueAtomic) + BigInt(strangerNote.valueAtomic);

      // ---- 17: the wallet derives key #0 and exports its activation code; install imports it.
      const ourSecret = deriveNodeSigningSecretFromSeed({
        seedHex: WALLET_SEED_HEX,
        network: "regtest",
        nodeIndex: NODE_INDEX,
      });
      const ourPk = nodeSignPublicKey(ourSecret);
      const activationCode = () =>
        encodeNodeActivationCode({ network: "regtest", nodeIndex: NODE_INDEX, secretHex: ourSecret });
      const serverA = await createServer(workspace, "a");
      const imported = await importActivationCode(serverA, activationCode());
      assert.deepEqual(imported, { origin: "wallet-v1", index: String(NODE_INDEX), pubkey: ourPk });

      const nodeA = await createNode({ rpc, minerRpc, rpcUrl, credentialsPath, workspace, server: serverA });
      nodes.push(nodeA);
      nodeA.env.ZSAT_TEST_NOTE_COMMITMENTS = [ourNote.commitment, strangerNote.commitment].join(",");
      nodeA.env.ZSAT_TEST_NOTE_VALUE_ATOMIC = totalAtomic.toString();
      nodeA.env.ZSAT_TEST_MINTED_SHARES = String(totalAtomic / ATOMIC_PER_SHARE);
      await mine();
      startNodeProcess(nodeA);
      await waitForStatus(nodeA, (status) => status.digest?.state === "no_stake");

      // ---- 20: the stranger stakes first with our public key and his own payout address.
      const stakeWith = async (seedNote, nodePayoutScriptHex, label) => {
        const result = await sendStake({
          minerRpc,
          walletScriptHex,
          config,
          seed: seedNote,
          leafCommitments: [ourNote.commitment, strangerNote.commitment],
          nodeSecretHex: ourSecret,
          nodePayoutScriptHex,
          label,
        });
        await mine();
        return result.mined.txid;
      };
      const strangerStake = await stakeWith(strangerNote, STRANGER_PAYOUT, "stranger's stake with our public key");
      // By default the node serves the earliest stake with its key: the stranger's.
      const strangerDigestHeight = await digestRound(nodeA, mine, strangerStake);
      const recordedForStranger = await readFile(serverA.digestState, "utf8");
      assert.equal(JSON.parse(recordedForStranger).accepted.stakeTxid, strangerStake);

      const ourStake = await stakeWith(ourNote, OUR_PAYOUT, "our stake with wallet node key #0");
      await mine(2);
      const defaultStatus = await synced(nodeA);
      assert.equal(defaultStatus.digest.stakeTxid, strangerStake, "the default node adds no second stake of its key");
      assert.deepEqual(await digestHeights(nodeA, ourStake), [], "no DIGEST for our stake without the list");

      // ZSAT_NODE_STAKE_TXID lists our stake: only it is served; the configured state file records the stranger's
      // stake, so it goes to no listed stake and is left byte for byte (H-1); ours gets digest-state-<txid>.json.
      await restartNode(nodeA, { ZSAT_NODE_STAKE_TXID: ourStake });
      const listedDigestHeight = await digestRound(nodeA, mine, ourStake);
      const listedStatus = await getStatus(nodeA);
      assert.deepEqual(
        listedStatus.digest.servedStakes.map((entry) => [entry.listedStakeTxid, entry.state]),
        [[ourStake, "ready"]],
      );
      assert.equal(await readFile(serverA.digestState, "utf8"), recordedForStranger);
      const ourStateFile = join(serverA.state, `digest-state-${ourStake}.json`);
      assert.equal(JSON.parse(await readFile(ourStateFile, "utf8")).accepted.stakeTxid, ourStake);
      await mine(3);
      assertQuiet((await synced(nodeA)).digest, listedDigestHeight);
      assert.deepEqual(await digestHeights(nodeA, strangerStake), [strangerDigestHeight]);

      // Our key signs the stranger's UNSTAKE (the staking page can do this for the operator).
      const strangerUnstake = await sendUnstake({
        minerRpc,
        walletScriptHex,
        config,
        stakeTxid: strangerStake,
        sig: signNodeUnstake(strangerStake, ourSecret),
        nodeSignPk: ourPk,
      });
      await mine();
      await synced(nodeA);
      assert.equal((await explorerTransaction(nodeA, strangerUnstake)).valid, true);
      const strangerAfterUnstake = await stakeRecord(nodeA, strangerStake);
      assert.equal(strangerAfterUnstake.unstakeRequestedHeight, nodeA.lastHeight);

      // Back to the default: the earliest active stake of our key is now ours, served from the configured file that
      // still records the stranger's DIGEST. The automation drops that record instead of re-issuing it (H-1).
      await restartNode(nodeA, { ZSAT_NODE_STAKE_TXID: undefined });
      await mine();
      await waitForStatus(nodeA, (status) => status.digest.stakeTxid === ourStake && status.digest.state === "ready");
      assert.match(nodeA.stderr, new RegExp(`discarded DIGEST state recorded for STAKE ${strangerStake}`));
      await mine(2);
      const afterDiscard = await synced(nodeA);
      assert.equal(afterDiscard.digest.stakeTxid, ourStake);
      assertQuiet(afterDiscard.digest, listedDigestHeight);
      const configuredAfterDiscard = JSON.parse(await readFile(serverA.digestState, "utf8"));
      assert.equal(configuredAfterDiscard.accepted, null);
      assert.equal(configuredAfterDiscard.pending, null);

      // ---- 18: reinstall. The server's state directory is gone; the same code is imported again.
      await stopChild(nodeA.process);
      await rm(serverA.root, { recursive: true, force: true });
      const reinstalled = await createServer(workspace, "a");
      Object.assign(serverA, reinstalled);
      assert.deepEqual(await importActivationCode(serverA, activationCode()), imported);
      await assert.rejects(stat(serverA.digestState), { code: "ENOENT" });
      startNodeProcess(nodeA);
      await waitForStatus(nodeA, (status) => status.digest?.stakeTxid === ourStake && status.digest.state === "ready");
      const reinstallDue = listedDigestHeight + DIGEST_DUE_BLOCKS;
      await mineTo(reinstallDue);
      assert.equal(await digestRound(nodeA, mine, ourStake), reinstallDue);

      // ---- 19: a second server with the same key (and its own relay wallet) serves the same stake.
      const serverB = await createServer(workspace, "b");
      assert.deepEqual(await importActivationCode(serverB, activationCode()), imported);
      const nodeB = await createNode({ rpc, minerRpc, rpcUrl, credentialsPath, workspace, server: serverB });
      nodes.push(nodeB);
      nodeB.env.ZSAT_TEST_NOTE_COMMITMENTS = nodeA.env.ZSAT_TEST_NOTE_COMMITMENTS;
      nodeB.env.ZSAT_TEST_NOTE_VALUE_ATOMIC = nodeA.env.ZSAT_TEST_NOTE_VALUE_ATOMIC;
      nodeB.env.ZSAT_TEST_MINTED_SHARES = nodeA.env.ZSAT_TEST_MINTED_SHARES;
      await mine();
      startNodeProcess(nodeB);
      const both = [nodeA, nodeB];
      for (const node of both) {
        await waitForStatus(node, (status) => status.digest?.stakeTxid === ourStake && status.digest.state === "ready");
      }
      const validNodesBefore = (await getStatus(nodeA)).stats.validNodeCount;
      const sameHeight = reinstallDue + DIGEST_DUE_BLOCKS;
      await mineTo(sameHeight);
      const pending = [];
      for (const node of both) {
        const status = await waitForStatus(
          node,
          (current) => current.digest.pendingTxid && current.digest.lastAttemptHeight === sameHeight,
        );
        pending.push(status.digest.pendingTxid);
      }
      assert.notEqual(pending[0], pending[1]);
      await mine();
      const confirmingBlock = await rpc.call("getblock", [await rpc.getBlockHash(sameHeight + 1)]);
      for (const txid of pending) assert.ok(confirmingBlock.tx.includes(txid), `DIGEST ${txid} was not mined`);
      for (const node of both) {
        await waitForStatus(
          node,
          (status) => status.digest.state === "ready" && status.digest.lastAcceptedHeight === sameHeight,
        );
      }
      const verdicts = [];
      for (const txid of pending) verdicts.push((await explorerTransaction(nodeA, txid)).valid);
      assert.deepEqual(verdicts.toSorted(), [false, true], "exactly one of the two same-height DIGESTs is accepted");
      assert.deepEqual(
        (await getJson(nodeA, `/digests/${sameHeight}`)).digests.map((digest) => digest.stakeTxid),
        [ourStake],
      );
      for (const node of both) {
        const status = await getStatus(node);
        assert.equal(status.digest.lastError, null, `node ${node.name}: ${JSON.stringify(status.digest)}`);
        assert.equal(status.stats.validNodeCount, validNodesBefore);
        assert.deepEqual(await stakeRecord(node, ourStake), await stakeRecord(nodeA, ourStake));
      }
      await stopChild(nodeB.process);

      // ---- 17 (end): the wallet signs the UNSTAKE from its seed; the refund note appears at the unlock height.
      const walletSecret = deriveNodeSigningSecretFromSeed({
        seedHex: WALLET_SEED_HEX,
        network: "regtest",
        nodeIndex: NODE_INDEX,
      });
      const ourUnstake = await sendUnstake({
        minerRpc,
        walletScriptHex,
        config,
        stakeTxid: ourStake,
        sig: signNodeUnstake(ourStake, walletSecret),
        nodeSignPk: ourPk,
      });
      await mine();
      await synced(nodeA);
      assert.equal((await explorerTransaction(nodeA, ourUnstake)).valid, true);
      const requested = await stakeRecord(nodeA, ourStake);
      assert.equal(requested.unlockHeight, nodeA.lastHeight + UNSTAKE_DELAY_BLOCKS);
      const refund = await deriveMarketNote({
        txid: ourStake,
        lotIndex: 0,
        valueAtomic: String(requested.stakeAtomic),
        ownerPk: ourNote.note.ownerPk,
        domain: config.nodes.unstake_rho_domain,
      });
      assert.equal((await fetch(`${nodeA.apiUrl}/merkle/path/${refund.commitment}`)).status, 404);
      await mineTo(requested.unlockHeight + 1);
      await waitForStatus(nodeA, () => true, 300_000);
      assert.equal((await fetch(`${nodeA.apiUrl}/merkle/path/${refund.commitment}`)).status, 200);
      assert.equal((await stakeRecord(nodeA, ourStake)).unstakeCompleted, true);

      t.diagnostic(
        [
          `our stake ${ourStake.slice(0, 8)} (key #${NODE_INDEX}, pk ${ourPk.slice(0, 8)})`,
          `stranger ${strangerStake.slice(0, 8)} DIGEST ${strangerDigestHeight}`,
          `stranger unstaked by ${strangerUnstake.slice(0, 8)}`,
          `listed DIGEST ${listedDigestHeight}, after reinstall ${reinstallDue}`,
          `same-height DIGESTs ${sameHeight}: ${JSON.stringify(verdicts)}`,
          `refund at ${requested.unlockHeight}`,
        ].join("; "),
      );
    } finally {
      for (const node of nodes) await stopChild(node.process);
      if (bitcoind) await stopChild(bitcoind.process);
      await rm(workspace, { recursive: true, force: true });
    }
  },
);

// A server: its state directory (node key, DIGEST state) and its /etc (node-key.meta), as install.sh lays them out.
async function createServer(workspace, name) {
  const root = join(workspace, `server-${name}`);
  const state = join(root, "state");
  const etc = join(root, "etc");
  await mkdir(state, { recursive: true, mode: 0o700 });
  await mkdir(etc, { recursive: true, mode: 0o755 });
  return {
    name,
    root,
    state,
    etc,
    key: join(state, "node-sign.key"),
    digestState: join(state, "digest-state.json"),
  };
}

// install.sh's key step: the downloaded activation code file goes through node-key-setup.sh (NODE_KEY_FILE).
async function importActivationCode(server, code) {
  const codeFile = join(server.root, "ZSAT-NODE-SECRET-regtest-0.txt");
  await writeFile(codeFile, `# SECRET: Zerosats node signing key.\n${code}\n`, { mode: 0o600 });
  const result = spawnSync("bash", ["-c", KEY_SETUP_RUNNER], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      SETUP_SCRIPT,
      STATE: server.state,
      ETC: server.etc,
      APP: CHECKOUT,
      NETWORK: "regtest",
      NODE_BIN: process.execPath,
      NODE_KEY_RUN_AS: "",
      NODE_KEY_TTY: join(server.root, "no-terminal"),
      NODE_KEY_FILE: codeFile,
      SUDO_UID: String(process.getuid()),
    },
  });
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  assert.equal(`${result.stdout}${result.stderr}`.includes(code), false, "the activation code was printed");
  await assert.rejects(stat(codeFile), { code: "ENOENT" });
  const groups = /^RESULT (?<origin>[^|]*)\|(?<index>[^|]*)\|(?<pubkey>.*)$/m.exec(result.stdout)?.groups;
  return groups ? { ...groups } : null;
}

// A node process for a server: its own relay wallet (four confirmed coins), carrier key, ports and state files.
async function createNode({ rpc, minerRpc, rpcUrl, credentialsPath, workspace, server }) {
  const wallet = `relay-${server.name}`;
  await rpc.call("createwallet", [wallet]);
  const walletRpc = createBitcoindRpc({ url: `${rpcUrl}/wallet/${wallet}`, credentialsPath });
  for (let output = 0; output < 4; output += 1) {
    await minerRpc.call("sendtoaddress", [await walletRpc.call("getnewaddress", ["", "bech32"]), 0.5]);
  }
  const carrierIndex = join(workspace, `carrier-index-${server.name}`);
  await writeFile(carrierIndex, "zsat-relay-carrier-index-v1\nnext_index=0\n", { mode: 0o600 });
  const apiPort = await freePort();
  return {
    name: server.name,
    apiUrl: `http://127.0.0.1:${apiPort}`,
    lastHeight: null,
    rpc,
    env: {
      ...process.env,
      ZSAT_NETWORK: "regtest",
      ZSAT_CONFIG: new URL("../config.json", import.meta.url).pathname,
      ZSAT_POLL_SECONDS: "1",
      ZSAT_API_PORT: String(apiPort),
      ZSAT_API_HOST: "127.0.0.1",
      ZSAT_BITCOIND_RPC_URL: `${rpcUrl}/wallet/${wallet}`,
      ZSAT_BITCOIND_CREDENTIALS: credentialsPath,
      ZSAT_RELAY_ENABLED: "true",
      ZSAT_RELAY_NODE_PAYOUT_SCRIPT_HEX: OUR_PAYOUT,
      ZSAT_RELAY_QUOTES_FILE: join(workspace, `relay-quotes-${server.name}.json`),
      ZSAT_RELAY_CARRIER_SEED_HEX: (server.name === "a" ? "42" : "43").repeat(32),
      ZSAT_RELAY_CARRIER_INDEX_FILE: carrierIndex,
      ZSAT_NODE_SIGN_KEY_FILE: server.key,
      ZSAT_DIGEST_STATE_FILE: server.digestState,
      ZSAT_PUBLIC_API_URL: `http://127.0.0.1:${apiPort}`,
    },
  };
}

function startNodeProcess(node) {
  const root = new URL("..", import.meta.url).pathname;
  node.stderr = "";
  node.process = spawn(
    process.execPath,
    [
      "--experimental-loader",
      new URL("./helpers/presign-forwarding-regtest-loader.mjs", import.meta.url).pathname,
      join(root, "node-api", "main.mjs"),
    ],
    { cwd: root, env: node.env, stdio: ["ignore", "ignore", "pipe"] },
  );
  node.process.stderr.setEncoding("utf8");
  node.process.stderr.on("data", (chunk) => {
    node.stderr = `${node.stderr}${chunk}`.slice(-200_000);
  });
}

async function restartNode(node, envChanges) {
  await stopChild(node.process);
  for (const [name, value] of Object.entries(envChanges)) {
    if (value === undefined) delete node.env[name];
    else node.env[name] = value;
  }
  startNodeProcess(node);
}

async function getStatus(node) {
  try {
    const response = await fetch(`${node.apiUrl}/status`);
    if (response.status !== 200) return null;
    const status = await response.json();
    return status.syncing === true ? null : status;
  } catch {
    return null;
  }
}

// Waits until the node has followed the chain tip and `predicate` holds; records the tip in node.lastHeight.
async function waitForStatus(node, predicate, timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    if (node.process.exitCode !== null)
      throw new Error(`node ${node.name} exited; stderr: ${node.stderr.slice(-5000)}`);
    const chainTip = await node.rpc.getBlockCount();
    last = await getStatus(node);
    if (last && last.height === chainTip) {
      node.lastHeight = chainTip;
      if (predicate(last)) return last;
    }
    await sleep(500);
  }
  throw new Error(
    `node ${node.name} status never matched: ${JSON.stringify(last?.digest ?? last)?.slice(0, 2000)}; ` +
      node.stderr.slice(-5000),
  );
}

const synced = (node) => waitForStatus(node, () => true);

// A node that is not re-issuing anything: ready, nothing pending, no error, its last accepted DIGEST unchanged. Before
// the H-1 fix a state file with another stake's accepted DIGEST made it re-issue that DIGEST every block instead.
function assertQuiet(digest, lastAcceptedHeight) {
  assert.equal(digest.state, "ready", JSON.stringify(digest));
  assert.equal(digest.pendingTxid, null, JSON.stringify(digest));
  assert.equal(digest.lastError, null, JSON.stringify(digest));
  assert.equal(digest.lastAcceptedHeight, lastAcceptedHeight, JSON.stringify(digest));
}

// One DIGEST for `stakeTxid`: wait until pending, mine a block, wait until replay accepts it; returns its height.
async function digestRound(node, mine, stakeTxid) {
  const pending = await waitForStatus(
    node,
    (status) => status.digest?.stakeTxid === stakeTxid && typeof status.digest.pendingTxid === "string",
  );
  const height = pending.digest.lastAttemptHeight;
  await mine();
  await waitForStatus(
    node,
    (status) =>
      status.digest.stakeTxid === stakeTxid &&
      status.digest.state === "ready" &&
      status.digest.lastAcceptedHeight === height,
  );
  return height;
}

async function getJson(node, path) {
  const response = await fetch(`${node.apiUrl}${path}`);
  if (response.status !== 200) throw new Error(`${path} returned HTTP ${response.status}`);
  return response.json();
}

async function stakeRecord(node, stakeTxid) {
  const view = await getJson(node, "/status-view");
  const stake = view.nodes.stakes.find((entry) => entry.stakeTxid === stakeTxid);
  assert.ok(stake, `stake ${stakeTxid} is not in /status-view`);
  return stake;
}

// Heights of the accepted DIGESTs of a stake, from the node's status view.
async function digestHeights(node, stakeTxid) {
  const view = await getJson(node, "/status-view");
  return view.nodes.digests
    .filter((digest) => digest.stakeTxid === stakeTxid)
    .map((digest) => digest.height)
    .sort((left, right) => left - right);
}

async function explorerTransaction(node, txid) {
  return getJson(node, `/explorer/tx/${txid}`);
}

async function createSeedNotes(config, count) {
  const poseidon = await buildPoseidon();
  const hashField = (...values) => poseidon.F.toObject(poseidon(values.map(BigInt))).toString();
  const valueAtomic = (BigInt(config.nodes.stake_atomic_zsat) * 2n).toString();
  const credits = "2";
  return Array.from({ length: count }, (unused, index) => {
    const spendSecret = String(34567 + index);
    const ownerPk = hashField(spendSecret);
    const rho = String(999 + index);
    const commitment = hashField("0", valueAtomic, credits, ownerPk, rho);
    return {
      note: { assetId: "0", value: valueAtomic, valueAtomic, credits, ownerPk, rho, s: "0", commitment },
      spendSecret,
      commitment,
      valueAtomic,
    };
  });
}

const CARRIER_SECRET = (() => {
  const secret = new Uint8Array(32);
  secret[31] = 19;
  return secret;
})();

async function confirmedCoins(minerRpc, walletScriptHex, count) {
  const rows = await minerRpc.call("listunspent", [1, 9_999_999, [], true], { exactNumbers: true });
  const selected = rows.filter((row) => row.scriptPubKey === walletScriptHex).slice(0, count);
  if (selected.length !== count) throw new Error(`need ${count} confirmed funding coins, found ${selected.length}`);
  return selected.map((row) => ({
    txid: row.txid,
    index: Number(row.vout),
    scriptHex: row.scriptPubKey,
    amountSats: btcToSats(row.amount).toString(),
  }));
}

async function broadcastDraft(minerRpc, draft) {
  const commitSigned = await minerRpc.call("walletprocesspsbt", [draft.commitPsbt, true, "DEFAULT", true]);
  const revealSigned = await minerRpc.call("walletprocesspsbt", [draft.revealPsbt, true, "DEFAULT", true]);
  const commit = finalize(commitSigned.psbt);
  const reveal = finalize(signCarrierInput(revealSigned.psbt, CARRIER_SECRET));
  const commitTxid = await minerRpc.call("sendrawtransaction", [commit.rawTransactionHex]);
  const revealTxid = await minerRpc.call("sendrawtransaction", [reveal.rawTransactionHex]);
  return { commitTxid, txid: revealTxid };
}

async function sendStake({
  minerRpc,
  walletScriptHex,
  config,
  seed,
  leafCommitments,
  nodeSecretHex,
  nodePayoutScriptHex,
  label,
}) {
  setWalletNetwork("regtest");
  const build = new URL("../build/transfer2x2-referral/", import.meta.url).pathname;
  const verificationKeyPath = join(build, "verification_key.json");
  const verificationKey = JSON.parse(await readFile(verificationKeyPath, "utf8"));
  return buildAndBroadcastStake({
    configPath: new URL("../config.json", import.meta.url).pathname,
    wasmPath: join(build, "transfer2x2-referral_js", "transfer2x2-referral.wasm"),
    zkeyPath: join(build, "transfer2x2-referral-local-test.zkey"),
    verificationKeyPath,
    note: seed.note,
    spendSecret: seed.spendSecret,
    leafCommitments,
    stakeAtomic: config.nodes.stake_atomic_zsat,
    nodePayoutScriptHex,
    nodeSecretHex,
    config,
    statusView: { config, ruleVersion: 1, proofKeys: { stake: verificationKey } },
    wallet: { scriptHex: walletScriptHex },
    fundingCoins: () => confirmedCoins(minerRpc, walletScriptHex, 2),
    buildStake,
    prepareStake,
    pubSchnorr: schnorr.getPublicKey,
    secret: () => CARRIER_SECRET,
    broadcast: (draft) => broadcastDraft(minerRpc, draft),
    label,
  });
}

// An UNSTAKE request signed with the node key, as scripts/h2_one_fifth_regtest.mjs builds it. Returns the reveal txid.
async function sendUnstake({ minerRpc, walletScriptHex, config, stakeTxid, sig, nodeSignPk }) {
  setWalletNetwork("regtest");
  const marker = {
    sats: String(config.market.p2a_marker_sats ?? config.mint.p2a_marker_sats),
    scriptHex: String(config.market.p2a_marker_script ?? config.mint.p2a_marker_script),
  };
  const [fundingUtxo, carrierFundingUtxo] = await confirmedCoins(minerRpc, walletScriptHex, 2);
  const carrierSigningPubKeyHex = Buffer.from(schnorr.getPublicKey(CARRIER_SECRET)).toString("hex");
  const carrierCommitSats = BigInt(config.market.carrier_commit_sats ?? 50_000);
  const maximumChangeSats = BigInt(fundingUtxo.amountSats) + carrierCommitSats - BigInt(marker.sats);
  const createDraft = (changeSats) =>
    buildUnstake({
      stakeTxid,
      sig,
      outputs: [marker, { sats: changeSats, scriptHex: fundingUtxo.scriptHex }],
      fundingUtxos: [fundingUtxo],
      carrierFundingUtxo,
      carrierSigningPubKeyHex,
      feeRateSatVb: 1,
      statusView: { ...regtestRuleState(), config, nodes: { stakes: [{ stakeTxid, nodeSignPk }] } },
    });
  const provisional = createDraft((maximumChangeSats - 1_000n).toString());
  const changeSats = maximumChangeSats - BigInt(provisional.estimatedVsize);
  const draft = createDraft(changeSats.toString());
  return (await broadcastDraft(minerRpc, draft)).txid;
}

function btcToSats(value) {
  const [whole, fractional = ""] = String(value).split(".");
  return BigInt(whole) * 100_000_000n + BigInt(fractional.padEnd(8, "0"));
}

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
