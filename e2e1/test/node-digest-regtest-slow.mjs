import { assertRegtestLockHeld } from "../scripts/helpers/regtest-lock-guard.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, join } from "node:path";
import { tmpdir } from "node:os";
import net from "node:net";
import { buildPoseidon } from "circomlibjs";
import { schnorr } from "@noble/curves/secp256k1.js";
import { createBitcoindRpc } from "../node-api/bitcoind-rpc.mjs";
import { buildAndBroadcastStake } from "../scripts/m3_strict_mini_stake_builder.mjs";
import { finalize } from "../wallet-api/psbt.mjs";
import { buildStake, prepareStake } from "../wallet-api/proof-transactions.mjs";
import { setWalletNetwork } from "../wallet-api/wallet-network.mjs";
import { signCarrierInput } from "../node-api/relay-wallet.mjs";
import { ATOMIC_PER_SHARE } from "../../packages/zsat-core/src/params/consensus.mjs";
const bitcoindPath = await findBitcoind();
const testSecretHex = "31".repeat(32);
// ZSAT_TEST_RELEASE_DIR runs the node from another tree (with node_modules and build), to show what it does here.
const releaseRoot = process.env.ZSAT_TEST_RELEASE_DIR
  ? join(process.env.ZSAT_TEST_RELEASE_DIR, "e2e1")
  : new URL("..", import.meta.url).pathname;
const options = { skip: bitcoindPath ? false : "skipped: bitcoind was not found in PATH or /opt/homebrew/bin" };

test(
  "slow regtest auto-sends replay-accepted DIGESTs, replaces an unconfirmed fee, and sends at the 120-block interval",
  options,
  (t) => runDigestScenario(t, { relayEnabled: true }),
);

// Mainnet launches with the relay off; its nodes must still send their DIGESTs or no node is valid.
test("slow regtest with the relay off: the same DIGESTs, after a wait for funds", options, (t) =>
  runDigestScenario(t, { relayEnabled: false }),
);

async function runDigestScenario(t, { relayEnabled }) {
  const workspace = await mkdtemp(join(tmpdir(), "zsat-node-digest-regtest-"));
  const datadir = join(workspace, "bitcoin");
  await mkdir(datadir);
  const credentialsPath = join(workspace, "rpc.credentials");
  const keyPath = join(workspace, "node-sign.key");
  await writeFile(credentialsPath, "digesttest:digesttestsecret\n", { mode: 0o600 });
  await writeFile(keyPath, `${testSecretHex}\n`, { mode: 0o600 });
  // Seed mode refuses to start without its index file: the first start needs it provisioned at 0.
  await writeFile(join(workspace, "carrier-index"), "zsat-relay-carrier-index-v1\nnext_index=0\n", { mode: 0o600 });
  const rpcPort = await freePort();
  const apiPort = await freePort();
  const rpcUrl = `http://127.0.0.1:${rpcPort}`;
  let bitcoind;
  let nodeProcess;
  let nodeStderr = "";
  let bitcoindStderr = "";
  const rpc = createBitcoindRpc({ url: rpcUrl, credentialsPath });
  try {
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
        "-rpcuser=digesttest",
        "-rpcpassword=digesttestsecret",
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    bitcoind.stderr.setEncoding("utf8");
    bitcoind.stderr.on("data", (chunk) => {
      bitcoindStderr += chunk;
    });
    await waitForRpc(rpc, bitcoind, () => bitcoindStderr, join(datadir, "regtest", "debug.log"));
    await rpc.call("createwallet", ["digest-test"]);
    const walletRpc = createBitcoindRpc({ url: `${rpcUrl}/wallet/digest-test`, credentialsPath });
    const miningAddress = await walletRpc.call("getnewaddress", ["", "bech32"]);
    await walletRpc.call("generatetoaddress", [110, miningAddress]);
    const configPath = new URL("../config.json", import.meta.url).pathname;
    const config = JSON.parse(await readFile(configPath, "utf8"));
    const { note, spendSecret, commitment, valueAtomic } = await createSeedNote(config);
    const mintedShares = Number(BigInt(valueAtomic) / ATOMIC_PER_SHARE);
    const nodeArguments = [
      "--experimental-loader",
      new URL("./helpers/regtest-start-height-loader.mjs", import.meta.url).pathname,
      join(releaseRoot, "node-api", "main.mjs"),
    ];
    nodeProcess = spawn(process.execPath, nodeArguments, {
      cwd: releaseRoot,
      env: {
        ...process.env,
        ZSAT_NETWORK: "regtest",
        ZSAT_CONFIG: new URL("../config.json", import.meta.url).pathname,
        ZSAT_POLL_SECONDS: "1",
        ZSAT_API_PORT: String(apiPort),
        ZSAT_API_HOST: "127.0.0.1",
        ZSAT_BITCOIND_RPC_URL: `${rpcUrl}/wallet/digest-test`,
        ZSAT_BITCOIND_CREDENTIALS: credentialsPath,
        ZSAT_RELAY_ENABLED: String(relayEnabled),
        ...(relayEnabled
          ? {
              ZSAT_RELAY_NODE_PAYOUT_SCRIPT_HEX: `0014${"77".repeat(20)}`,
              ZSAT_RELAY_QUOTES_FILE: join(workspace, "relay-quotes.json"),
            }
          : {}),
        ZSAT_RELAY_CARRIER_SEED_HEX: "42".repeat(32),
        ZSAT_RELAY_CARRIER_INDEX_FILE: join(workspace, "carrier-index"),
        ZSAT_NODE_SIGN_KEY_FILE: keyPath,
        ZSAT_DIGEST_STATE_FILE: join(workspace, "digest-state.json"),
        ZSAT_PUBLIC_API_URL: `http://127.0.0.1:${apiPort}`,
        ZSAT_TEST_SEED_DIGEST_NOTE: "true",
        ZSAT_TEST_NOTE_COMMITMENT: commitment,
        ZSAT_TEST_NOTE_VALUE_ATOMIC: valueAtomic,
        ZSAT_TEST_MINTED_SHARES: String(mintedShares),
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    nodeProcess.stderr.setEncoding("utf8");
    nodeProcess.stderr.on("data", (chunk) => {
      nodeStderr += chunk;
    });

    await waitForDigestStatus(apiPort, nodeProcess, nodeStderr, (status) => status.state === "no_stake");
    const stakeResult = await buildAndSendStake({
      walletRpc,
      walletAddress: miningAddress,
      config,
      note,
      spendSecret,
      nodePayoutScriptHex: `0014${"66".repeat(20)}`,
      // Every coin locked: the wallet has nothing to pay the first DIGEST with.
      beforeMining: relayEnabled ? undefined : () => lockAllCoins(walletRpc),
    });
    const stakeTxid = stakeResult.mined.txid;
    if (!relayEnabled) {
      const unfunded = await waitForDigestStatus(
        apiPort,
        nodeProcess,
        nodeStderr,
        (status) => status.stakeTxid === stakeTxid && status.state === "error",
      );
      assert.equal(unfunded.lastError, "DIGEST_INSUFFICIENT_FUNDS");
      assert.equal((await getStatus(apiPort)).stats.validNodeCount, 0);
      await walletRpc.call("lockunspent", [true]);
      // One attempt per block: the next one brings the next attempt.
      await walletRpc.call("generatetoaddress", [1, miningAddress]);
    }
    const firstPending = await waitForDigestStatus(
      apiPort,
      nodeProcess,
      nodeStderr,
      (status) => status.pendingTxid && status.stakeTxid === stakeTxid,
    );
    const firstDigestHeight = firstPending.lastAttemptHeight;
    assert.equal(firstPending.stakeTxid, stakeTxid);
    assert.equal(firstPending.state, "pending");
    const savedDigestState = JSON.parse(await readFile(join(workspace, "digest-state.json"), "utf8"));
    assert.equal(savedDigestState.network, "regtest");
    assert.equal(savedDigestState.genesisHash, await rpc.getBlockHash(0));
    assert.equal(savedDigestState.tipHeight, firstPending.lastAttemptHeight);
    assert.equal(savedDigestState.tipHash, await rpc.getBlockHash(firstPending.lastAttemptHeight));
    const firstMempoolEntry = await walletRpc.call("getmempoolentry", [firstPending.pendingTxid], {
      exactNumbers: true,
    });

    const miningDescriptor = (await walletRpc.call("getaddressinfo", [miningAddress])).desc;
    await walletRpc.call("generateblock", [miningDescriptor, []]);
    const replacement = await waitForDigestStatus(
      apiPort,
      nodeProcess,
      nodeStderr,
      (status) => status.pendingTxid && status.pendingTxid !== firstPending.pendingTxid,
    );
    assert.notEqual(replacement.pendingTxid, firstPending.pendingTxid);
    assert.equal(replacement.lastAttemptHeight, firstDigestHeight + 1);
    const replacementMempoolEntry = await walletRpc.call("getmempoolentry", [replacement.pendingTxid], {
      exactNumbers: true,
    });
    assert.ok(btcToSats(replacementMempoolEntry.fees.base) > btcToSats(firstMempoolEntry.fees.base));
    assert.equal((await walletRpc.call("getrawmempool")).includes(firstPending.pendingTxid), false);

    const acceptedDigestHeight = replacement.lastAttemptHeight;
    await walletRpc.call("generatetoaddress", [1, miningAddress]);
    const firstAccepted = await waitForDigestStatus(
      apiPort,
      nodeProcess,
      nodeStderr,
      (status) => status.state === "ready" && status.lastAcceptedHeight === acceptedDigestHeight,
    );
    assert.equal(firstAccepted.pendingTxid, null);
    assert.equal(firstAccepted.stakeTxid, stakeTxid);

    const currentHeight = await rpc.getBlockCount();
    const nextDigestHeight = acceptedDigestHeight + 120;
    await walletRpc.call("generatetoaddress", [nextDigestHeight - currentHeight, miningAddress]);
    const secondPending = await waitForDigestStatus(
      apiPort,
      nodeProcess,
      nodeStderr,
      (status) => status.pendingTxid && status.lastAttemptHeight === nextDigestHeight,
    );
    assert.equal(secondPending.lastAttemptHeight - firstAccepted.lastAcceptedHeight, 120);

    await walletRpc.call("generatetoaddress", [1, miningAddress]);
    const secondAccepted = await waitForDigestStatus(
      apiPort,
      nodeProcess,
      nodeStderr,
      (status) => status.state === "ready" && status.lastAcceptedHeight === nextDigestHeight,
    );
    const apiStatus = await getStatus(apiPort);
    const replayDigestView = await getJson(`http://127.0.0.1:${apiPort}/digests/${nextDigestHeight}`);
    assert.equal(secondAccepted.pendingTxid, null);
    assert.equal(apiStatus.digest.lastAcceptedHeight, nextDigestHeight);
    assert.equal(apiStatus.stats.validNodeCount, 1);
    assert.deepEqual(apiStatus.relay, { state: relayEnabled ? "ready" : "disabled" });
    if (!relayEnabled) await assertNoRelayQuotes(apiPort);
    // The reveal spends one coin of the node's bitcoind wallet and the carrier output of its commit, which spends only
    // wallet coins: the wallet pays every sat of a DIGEST.
    const { pendingTxid } = secondPending;
    const reveal = await walletRpc.call("gettransaction", [pendingTxid, true, true]);
    const ownInputs = async (transaction) => {
      const owned = [];
      for (const input of transaction.decoded.vin) {
        const parent = await walletRpc.call("gettransaction", [input.txid, true, true]);
        const { address } = parent.decoded.vout[input.vout].scriptPubKey;
        owned.push({ txid: input.txid, ismine: (await walletRpc.call("getaddressinfo", [address])).ismine });
      }
      return owned;
    };
    const revealInputs = await ownInputs(reveal);
    const carrierInputs = revealInputs.filter(({ ismine }) => !ismine);
    assert.equal(revealInputs.length, 2);
    assert.equal(carrierInputs.length, 1, "the node's wallet paid the reveal");
    const commit = await walletRpc.call("gettransaction", [carrierInputs[0].txid, true, true]);
    assert.ok(
      (await ownInputs(commit)).every(({ ismine }) => ismine),
      "the node's wallet paid the commit",
    );
    assert.equal(apiStatus.publicApiUrl, `http://127.0.0.1:${apiPort}`);
    assert.equal(apiStatus.digest.stakeTxid, stakeTxid);
    assert.equal(JSON.stringify(apiStatus).includes(testSecretHex), false);
    assert.equal(replayDigestView.digests.length, 1);
    assert.equal(replayDigestView.digests[0].stakeTxid, stakeTxid);
    assert.equal(replayDigestView.digests[0].matchesLocalRoot, true);
    t.diagnostic(
      [
        `first DIGEST txid=${replacement.pendingTxid} height=${acceptedDigestHeight}`,
        `first DIGEST accepted by replay=${firstAccepted.lastAcceptedHeight === acceptedDigestHeight}`,
        `hasRecentDigest evidence: /status.stats.validNodeCount=${apiStatus.stats.validNodeCount}`,
        `RBF old txid=${firstPending.pendingTxid} feeRate=${formatFeeRate(firstMempoolEntry)}`,
        `RBF replacement txid=${replacement.pendingTxid} feeRate=${formatFeeRate(replacementMempoolEntry)}`,
        `second DIGEST txid=${secondPending.pendingTxid} height=${nextDigestHeight}`,
        `second DIGEST accepted by replay=${replayDigestView.digests[0].matchesLocalRoot}`,
      ].join("; "),
    );
  } finally {
    await stopChild(nodeProcess);
    await stopChild(bitcoind);
    await rm(workspace, { recursive: true, force: true });
  }
}

async function createSeedNote(config) {
  const poseidon = await buildPoseidon();
  const hashField = (...values) => poseidon.F.toObject(poseidon(values.map(BigInt))).toString();
  const spendSecret = "23456";
  const ownerPk = hashField(spendSecret);
  const rho = "888";
  const salt = "0";
  const valueAtomic = (BigInt(config.nodes.stake_atomic_zsat) * 2n).toString();
  const credits = "2";
  const commitment = hashField("0", valueAtomic, credits, ownerPk, rho);
  return {
    note: { assetId: "0", value: valueAtomic, valueAtomic, credits, ownerPk, rho, s: salt, commitment },
    spendSecret,
    commitment,
    valueAtomic,
  };
}

async function lockAllCoins(walletRpc) {
  const coins = await walletRpc.call("listunspent", [0]);
  await walletRpc.call("lockunspent", [false, coins.map(({ txid, vout }) => ({ txid, vout }))]);
}

async function assertNoRelayQuotes(port) {
  const response = await fetch(`http://127.0.0.1:${port}/relay/quote`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ operation: "TRANSFER", outputs: [], nullifiers: ["1"] }),
  });
  assert.notEqual(response.status, 200);
  assert.equal((await response.json()).error?.code, "RELAY_DISABLED");
}

async function buildAndSendStake({
  walletRpc,
  walletAddress,
  config,
  note,
  spendSecret,
  nodePayoutScriptHex,
  beforeMining = async () => {},
}) {
  setWalletNetwork("regtest");
  const verificationKeyPath = new URL("../build/transfer2x2-referral/verification_key.json", import.meta.url).pathname;
  const verificationKey = JSON.parse(await readFile(verificationKeyPath, "utf8"));
  const configPath = new URL("../config.json", import.meta.url).pathname;
  const proofPath = new URL(
    "../build/transfer2x2-referral/transfer2x2-referral_js/transfer2x2-referral.wasm",
    import.meta.url,
  ).pathname;
  const zkeyPath = new URL("../build/transfer2x2-referral/transfer2x2-referral-local-test.zkey", import.meta.url)
    .pathname;
  const carrierSecretKey = new Uint8Array(32);
  carrierSecretKey[31] = 19;
  const walletScriptHex = (await walletRpc.call("getaddressinfo", [walletAddress])).scriptPubKey;
  const fundingCoins = async () => {
    const rows = await walletRpc.call("listunspent", [1, 9_999_999, [], true], { exactNumbers: true });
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
    const commitSigned = await walletRpc.call("walletprocesspsbt", [draft.commitPsbt, true, "DEFAULT", true]);
    const revealSigned = await walletRpc.call("walletprocesspsbt", [draft.revealPsbt, true, "DEFAULT", true]);
    const carrierSignedReveal = signCarrierInput(revealSigned.psbt, carrierSecretKey);
    const commit = finalize(commitSigned.psbt);
    const reveal = finalize(carrierSignedReveal);
    const commitTxid = await walletRpc.call("sendrawtransaction", [commit.rawTransactionHex]);
    const revealTxid = await walletRpc.call("sendrawtransaction", [reveal.rawTransactionHex]);
    return { commitTxid, txid: revealTxid };
  };
  const proofFiles = {
    configPath,
    wasmPath: proofPath,
    zkeyPath,
    verificationKeyPath,
  };
  const result = await buildAndBroadcastStake({
    ...proofFiles,
    note,
    spendSecret,
    leafCommitments: [note.commitment],
    stakeAtomic: config.nodes.stake_atomic_zsat,
    nodePayoutScriptHex,
    nodeSecretHex: testSecretHex,
    config,
    // A fresh regtest chain runs rule version 1 (genesis); builders take the header version from the status view.
    statusView: { config, ruleVersion: 1, proofKeys: { stake: verificationKey } },
    wallet: { scriptHex: walletScriptHex },
    fundingCoins,
    buildStake,
    prepareStake,
    pubSchnorr: schnorr.getPublicKey,
    secret: () => carrierSecretKey,
    broadcast,
    label: "automatic DIGEST regtest stake",
  });
  await beforeMining();
  await walletRpc.call("generatetoaddress", [1, await walletRpc.call("getnewaddress", ["", "bech32"])]);
  return result;
}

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

function btcToSats(value) {
  const [whole, fractional = ""] = String(value).split(".");
  return BigInt(whole) * 100_000_000n + BigInt(fractional.padEnd(8, "0"));
}

async function waitForRpc(rpc, child, stderr, debugLogPath) {
  const deadline = Date.now() + 30_000;
  let lastError;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      const debugLogTail = await readDebugLogTail(debugLogPath);
      const errorMessage = [
        "bitcoind exited before RPC became ready",
        `stderr: ${stderr()}`,
        `debug.log tail: ${debugLogTail}`,
      ].join("; ");
      throw new Error(errorMessage);
    }
    try {
      await rpc.call("getblockchaininfo");
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error(
    `bitcoind RPC did not become ready: ${lastError?.message ?? "timeout"}; stderr: ${stderr()}; ` +
      `debug.log tail: ${await readDebugLogTail(debugLogPath)}`,
  );
}

async function readDebugLogTail(path) {
  try {
    const contents = await readFile(path, "utf8");
    return contents.split("\n").slice(-30).join("\n");
  } catch (error) {
    if (error?.code === "ENOENT") return "(not created)";
    throw error;
  }
}

async function getStatus(port) {
  const response = await fetch(`http://127.0.0.1:${port}/status`);
  if (response.status !== 200) throw new Error(`/status returned HTTP ${response.status}`);
  return response.json();
}

async function getJson(url) {
  const response = await fetch(url);
  if (response.status !== 200) throw new Error(`request ${url} returned HTTP ${response.status}`);
  return response.json();
}

function formatFeeRate(entry) {
  const milliSatsPerVbyte = (btcToSats(entry.fees.base) * 1000n) / BigInt(entry.vsize);
  const wholeSatsPerVbyte = milliSatsPerVbyte / 1000n;
  const fractionalMilliSats = String(milliSatsPerVbyte % 1000n).padStart(3, "0");
  return `${wholeSatsPerVbyte}.${fractionalMilliSats} sat/vB`;
}

async function waitForDigestStatus(port, child, stderr, predicate) {
  const deadline = Date.now() + 120_000;
  let lastStatus;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`node exited early; stderr: ${stderr}`);
    try {
      const status = await getStatus(port);
      lastStatus = status.digest;
      if (status.syncing !== true && predicate(status.digest)) return status.digest;
    } catch (error) {
      lastStatus = error.message;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`node DIGEST status did not reach expected state: ${JSON.stringify(lastStatus)}; stderr: ${stderr}`);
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
