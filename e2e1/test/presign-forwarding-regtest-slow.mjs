// M22 end to end on regtest: three node processes on one bitcoind, each staked with its own key and sending its own
// DIGESTs with its apiUrl, so every node finds the others from the chain (valid market nodes). A seller's presignature
// sent to one node reaches the others in one hop; an invalid one goes nowhere; a node that was down fetches what it
// missed in catch-up after its restart. With ZSAT_TEST_OLD_RELEASE_DIR set (an a28947a89 tree with node_modules and
// build), the third node runs that older release, which has no /peer/presigs, so the fallback to one-by-one
// POST /listings/presigs runs against real code.
//
// The listing itself is a test overlay (helpers/presign-forwarding-regtest-loader.mjs) read only by the presignature
// store and the catch-up scan; building a real LIST needs an open market and is covered by the relay regtest test.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPoseidon } from "circomlibjs";
import { schnorr } from "@noble/curves/secp256k1.js";
import { p2tr, SigHash, Transaction } from "@scure/btc-signer";
import { createBitcoindRpc } from "../node-api/bitcoind-rpc.mjs";
import { buildAndBroadcastStake } from "../scripts/m3_strict_mini_stake_builder.mjs";
import { finalize, buildAnchorPresignPsbt } from "../wallet-api/psbt.mjs";
import { buildStake, prepareStake } from "../wallet-api/proof-transactions.mjs";
import { setWalletNetwork } from "../wallet-api/wallet-network.mjs";
import { signCarrierInput } from "../node-api/relay-wallet.mjs";
import { ATOMIC_PER_SHARE } from "../../packages/zsat-core/src/params/consensus.mjs";
import { lotSellerPresignSats } from "../../packages/zsat-core/src/rules/anchor-presign.mjs";
import { findBitcoind, freePort, startRegtestBitcoind, stopChild } from "./helpers/regtest-processes.mjs";

const bitcoindPath = await findBitcoind();
const oldReleaseDir = process.env.ZSAT_TEST_OLD_RELEASE_DIR ?? "";
const RPC_USER = "forwardtest";
const RPC_PASSWORD = "forwardtestsecret";
const NODE_SECRETS = ["31", "32", "33"].map((byte) => byte.repeat(32));
const LISTING = "e7".repeat(32);
const sellerSecret = new Uint8Array(32).fill(6);
const sellerKey = schnorr.getPublicKey(sellerSecret);
const anchorScriptHex = Buffer.from(p2tr(sellerKey).script).toString("hex");
const LOT_VALUE_ATOMIC = "100000000000000000";
const LISTINGS_JSON = JSON.stringify([
  {
    id: LISTING,
    lots: [0, 1, 2].map((lotIndex) => ({
      lotIndex,
      unitPriceSats: 120,
      valueAtomic: LOT_VALUE_ATOMIC,
      status: "open",
      anchorOutpoint: { txid: LISTING, vout: lotIndex },
      anchorScriptHex,
    })),
  },
]);

test(
  "slow regtest: three staked nodes forward a seller's presignature in one hop, and a restarted node catches up",
  { skip: bitcoindPath ? false : "skipped: bitcoind was not found in PATH or /opt/homebrew/bin" },
  async (t) => {
    const workspace = await mkdtemp(join(tmpdir(), "zsat-presign-forwarding-regtest-"));
    const datadir = join(workspace, "bitcoin");
    await mkdir(datadir);
    const credentialsPath = join(workspace, "rpc.credentials");
    await writeFile(credentialsPath, `${RPC_USER}:${RPC_PASSWORD}\n`, { mode: 0o600 });
    const rpcPort = await freePort();
    const rpcUrl = `http://127.0.0.1:${rpcPort}`;
    const nodes = [];
    let bitcoind;
    try {
      bitcoind = await startRegtestBitcoind({
        bitcoindPath,
        datadir,
        rpcPort,
        user: RPC_USER,
        password: RPC_PASSWORD,
      });
      const rpc = createBitcoindRpc({ url: rpcUrl, credentialsPath });
      await rpc.call("createwallet", ["miner"]);
      const minerRpc = createBitcoindRpc({ url: `${rpcUrl}/wallet/miner`, credentialsPath });
      const miningAddress = await minerRpc.call("getnewaddress", ["", "bech32"]);
      await minerRpc.call("generatetoaddress", [150, miningAddress]);
      const mine = (count = 1) => minerRpc.call("generatetoaddress", [count, miningAddress]);

      const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
      const seeds = await createSeedNotes(config, 3);
      const totalAtomic = seeds.reduce((sum, seed) => sum + BigInt(seed.valueAtomic), 0n);
      for (let index = 0; index < 3; index += 1) {
        const wallet = `node${index}`;
        await rpc.call("createwallet", [wallet]);
        const nodeWalletRpc = createBitcoindRpc({ url: `${rpcUrl}/wallet/${wallet}`, credentialsPath });
        for (let output = 0; output < 3; output += 1) {
          await minerRpc.call("sendtoaddress", [await nodeWalletRpc.call("getnewaddress", ["", "bech32"]), 0.5]);
        }
        const keyPath = join(workspace, `node-sign-${index}.key`);
        await writeFile(keyPath, `${NODE_SECRETS[index]}\n`, { mode: 0o600 });
        await writeFile(join(workspace, `carrier-index-${index}`), "zsat-relay-carrier-index-v1\nnext_index=0\n", {
          mode: 0o600,
        });
        const apiPort = await freePort();
        const older = index === 2 && oldReleaseDir !== "";
        nodes.push({
          index,
          older,
          apiPort,
          apiUrl: `http://127.0.0.1:${apiPort}`,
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
            ZSAT_RELAY_NODE_PAYOUT_SCRIPT_HEX: `0014${String(70 + index).repeat(20)}`,
            ZSAT_RELAY_QUOTES_FILE: join(workspace, `relay-quotes-${index}.json`),
            ZSAT_RELAY_CARRIER_SEED_HEX: String(42 + index).repeat(32),
            ZSAT_RELAY_CARRIER_INDEX_FILE: join(workspace, `carrier-index-${index}`),
            ZSAT_NODE_SIGN_KEY_FILE: keyPath,
            ZSAT_DIGEST_STATE_FILE: join(workspace, `digest-state-${index}.json`),
            ZSAT_PUBLIC_API_URL: `http://127.0.0.1:${apiPort}`,
            ZSAT_TEST_NOTE_COMMITMENTS: seeds.map((seed) => seed.commitment).join(","),
            ZSAT_TEST_NOTE_VALUE_ATOMIC: totalAtomic.toString(),
            ZSAT_TEST_MINTED_SHARES: String(totalAtomic / ATOMIC_PER_SHARE),
            ZSAT_TEST_LISTINGS_JSON: LISTINGS_JSON,
          },
        });
      }
      await mine();
      for (const node of nodes) startNodeProcess(node);
      for (const node of nodes) await waitForStatus(node, (status) => status.digest?.state === "no_stake");

      // Three stakes in one block, each proven against the same three seeded notes.
      const walletScriptHex = (await minerRpc.call("getaddressinfo", [miningAddress])).scriptPubKey;
      const stakeTxids = [];
      for (let index = 0; index < 3; index += 1) {
        const result = await sendStake({
          minerRpc,
          walletScriptHex,
          config,
          seed: seeds[index],
          leafCommitments: seeds.map((seed) => seed.commitment),
          nodeSecretHex: NODE_SECRETS[index],
          nodePayoutScriptHex: `0014${String(60 + index).repeat(20)}`,
        });
        stakeTxids.push(result.mined.txid);
      }
      await mine();
      // Each node sends a DIGEST with its apiUrl once it sees its stake; a block confirms them.
      for (let round = 0; ; round += 1) {
        const statuses = await Promise.all(nodes.map((node) => getStatus(node)));
        if (statuses.every((status) => status?.digest?.state === "ready" && status.stats?.validNodeCount === 3)) break;
        if (round >= 20) throw new Error(`DIGESTs not accepted: ${JSON.stringify(statuses.map((s) => s?.digest))}`);
        await sleep(3_000);
        await mine();
      }
      const [first, second, third] = nodes;
      await waitForStatus(first, (status) => status.presignForwarding?.peers?.length === 2);
      const firstPeers = (await getStatus(first)).presignForwarding.peers;
      assert.deepEqual(firstPeers.map((peer) => peer.apiUrl).sort(), [second.apiUrl, third.apiUrl].sort());

      // A seller reaches only the first node.
      assert.deepEqual(await postPresign(first, 0, presign(0)), { status: 200, body: { stored: true } });
      await waitForLots(second, [0]);
      await waitForLots(third, [0]);
      const afterForward = (await getStatus(first)).presignForwarding.peers;
      assert.deepEqual(
        afterForward.map(({ delivered, queued, rejected }) => [delivered, queued, rejected]),
        [
          [1, 0, 0],
          [1, 0, 0],
        ],
      );
      if (third.older) {
        assert.equal(afterForward.find((peer) => peer.apiUrl === third.apiUrl).olderRelease, true);
      }
      // One hop: the second node queued nothing for anyone.
      assert.deepEqual(
        (await getStatus(second)).presignForwarding.peers.map(({ queued, delivered }) => [queued, delivered]),
        [
          [0, 0],
          [0, 0],
        ],
      );

      // An invalid presignature is refused and never forwarded.
      assert.equal((await postPresign(first, 1, presign(1, SigHash.ALL))).status, 422);
      await sleep(4_000);
      assert.deepEqual(await heldLots(second), [0]);
      assert.deepEqual(await heldLots(third), [0]);

      // The second node is down while the seller sends lot 2; after its restart it fetches lots 0 and 2.
      await stopChild(second.process);
      assert.deepEqual(await postPresign(first, 2, presign(2)), { status: 200, body: { stored: true } });
      await waitForLots(third, [0, 2]);
      await waitForStatus(first, (status) =>
        status.presignForwarding.peers.some((peer) => peer.apiUrl === second.apiUrl && peer.failures > 0),
      );
      startNodeProcess(second);
      await waitForLots(second, [0, 2], 120_000);
      const secondStatus = await getStatus(second);
      assert.ok(secondStatus.presignForwarding.pull.stored >= 1, JSON.stringify(secondStatus.presignForwarding));
      t.diagnostic(
        [
          `stakes ${stakeTxids.map((txid) => txid.slice(0, 8)).join(",")}`,
          `third node ${third.older ? `older release (${oldReleaseDir})` : "this release"}`,
          `first node peers ${JSON.stringify(afterForward)}`,
          `second node after restart ${JSON.stringify(secondStatus.presignForwarding.pull)}`,
        ].join("; "),
      );
    } finally {
      for (const node of nodes) await stopChild(node.process);
      if (bitcoind) await stopChild(bitcoind.process);
      await rm(workspace, { recursive: true, force: true });
    }
  },
);

function startNodeProcess(node) {
  const root = node.older ? join(oldReleaseDir, "e2e1") : new URL("..", import.meta.url).pathname;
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
    node.stderr = `${node.stderr}${chunk}`.slice(-20_000);
  });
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

async function waitForStatus(node, predicate, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    if (node.process.exitCode !== null) throw new Error(`node ${node.index} exited; stderr: ${node.stderr}`);
    last = await getStatus(node);
    if (last && predicate(last)) return last;
    await sleep(500);
  }
  throw new Error(`node ${node.index} status never matched: ${JSON.stringify(last)?.slice(0, 2000)}; ${node.stderr}`);
}

async function heldLots(node) {
  const response = await fetch(`${node.apiUrl}/listings/${LISTING}/presigs`);
  if (response.status !== 200) return null;
  return (await response.json()).presigs.map((entry) => entry.lotIndex);
}

async function waitForLots(node, lots, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    if (node.process.exitCode !== null) throw new Error(`node ${node.index} exited; stderr: ${node.stderr}`);
    try {
      last = await heldLots(node);
    } catch (error) {
      last = error.message;
    }
    if (JSON.stringify(last) === JSON.stringify(lots)) return;
    await sleep(500);
  }
  throw new Error(`node ${node.index} holds ${JSON.stringify(last)}, expected ${JSON.stringify(lots)}; ${node.stderr}`);
}

async function postPresign(node, lotIndex, psbt) {
  const response = await fetch(`${node.apiUrl}/listings/presigs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ revealTxid: LISTING, lotIndex, psbt }),
  });
  return { status: response.status, body: await response.json() };
}

function presign(lotIndex, sighash = SigHash.SINGLE_ANYONECANPAY) {
  const built = buildAnchorPresignPsbt(
    {
      txid: LISTING,
      index: lotIndex,
      witnessUtxo: { scriptHex: anchorScriptHex, amountSats: "330" },
      tapInternalKey: sellerKey,
      sighashType: sighash,
      estimatedWitnessBytes: 67,
    },
    { scriptHex: anchorScriptHex, amountSats: lotSellerPresignSats(120, LOT_VALUE_ATOMIC).toString() },
  );
  const tx = Transaction.fromPSBT(Buffer.from(built.psbt, "base64"));
  tx.sign(sellerSecret, [sighash]);
  return Buffer.from(tx.toPSBT()).toString("base64");
}

async function createSeedNotes(config, count) {
  const poseidon = await buildPoseidon();
  const hashField = (...values) => poseidon.F.toObject(poseidon(values.map(BigInt))).toString();
  const valueAtomic = (BigInt(config.nodes.stake_atomic_zsat) * 2n).toString();
  const credits = "2";
  return Array.from({ length: count }, (unused, index) => {
    const spendSecret = String(23456 + index);
    const ownerPk = hashField(spendSecret);
    const rho = String(888 + index);
    const commitment = hashField("0", valueAtomic, credits, ownerPk, rho);
    return {
      note: { assetId: "0", value: valueAtomic, valueAtomic, credits, ownerPk, rho, s: "0", commitment },
      spendSecret,
      commitment,
      valueAtomic,
    };
  });
}

async function sendStake({
  minerRpc,
  walletScriptHex,
  config,
  seed,
  leafCommitments,
  nodeSecretHex,
  nodePayoutScriptHex,
}) {
  setWalletNetwork("regtest");
  const build = new URL("../build/transfer2x2-referral/", import.meta.url).pathname;
  const verificationKeyPath = join(build, "verification_key.json");
  const verificationKey = JSON.parse(await readFile(verificationKeyPath, "utf8"));
  const carrierSecretKey = new Uint8Array(32);
  carrierSecretKey[31] = 19;
  const fundingCoins = async () => {
    const rows = await minerRpc.call("listunspent", [1, 9_999_999, [], true], { exactNumbers: true });
    const selected = rows.filter((row) => row.scriptPubKey === walletScriptHex).slice(0, 2);
    if (selected.length !== 2) throw new Error(`need two confirmed stake funding coins, found ${selected.length}`);
    return selected.map((row) => ({
      txid: row.txid,
      index: Number(row.vout),
      scriptHex: row.scriptPubKey,
      amountSats: btcToSats(row.amount).toString(),
    }));
  };
  const broadcast = async (draft) => {
    const commitSigned = await minerRpc.call("walletprocesspsbt", [draft.commitPsbt, true, "DEFAULT", true]);
    const revealSigned = await minerRpc.call("walletprocesspsbt", [draft.revealPsbt, true, "DEFAULT", true]);
    const commit = finalize(commitSigned.psbt);
    const reveal = finalize(signCarrierInput(revealSigned.psbt, carrierSecretKey));
    const commitTxid = await minerRpc.call("sendrawtransaction", [commit.rawTransactionHex]);
    const revealTxid = await minerRpc.call("sendrawtransaction", [reveal.rawTransactionHex]);
    return { commitTxid, txid: revealTxid };
  };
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
    fundingCoins,
    buildStake,
    prepareStake,
    pubSchnorr: schnorr.getPublicKey,
    secret: () => carrierSecretKey,
    broadcast,
    label: "presign forwarding regtest stake",
  });
}

function btcToSats(value) {
  const [whole, fractional = ""] = String(value).split(".");
  return BigInt(whole) * 100_000_000n + BigInt(fractional.padEnd(8, "0"));
}

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
