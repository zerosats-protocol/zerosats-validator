// Commit replacement recovery on a real regtest chain: a wallet replaces a commit with bumpfee, and the node's
// GET /outspend and GET /tx find the replacement, first in the mempool and then confirmed.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { findBitcoind, freePort, startRegtestBitcoind, stopChild, waitForApi } from "./helpers/regtest-processes.mjs";

const bitcoindPath = await findBitcoind();
const RPC_USER = "outspendtest";
const RPC_PASSWORD = "outspendtestsecret";
const WALLET = "outspendtest";

test(
  "slow regtest: /outspend and /tx find a bumpfee replacement of a commit in the mempool and after it confirms",
  { skip: bitcoindPath ? false : "skipped: bitcoind was not found in PATH or /opt/homebrew/bin" },
  async () => {
    const workspace = await mkdtemp(join(tmpdir(), "zsat-outspend-regtest-"));
    const datadir = join(workspace, "bitcoin");
    const credentialsPath = join(workspace, "rpc.credentials");
    await mkdir(datadir);
    await writeFile(credentialsPath, `${RPC_USER}:${RPC_PASSWORD}\n`, { mode: 0o600 });
    const rpcPort = await freePort();
    const apiPort = await freePort();
    let bitcoind;
    let nodeProcess;
    let nodeStderr = "";
    try {
      bitcoind = await startRegtestBitcoind({ bitcoindPath, datadir, rpcPort, user: RPC_USER, password: RPC_PASSWORD });
      const rpc = bitcoind.rpc;
      await rpc("createwallet", [WALLET]);
      const minerAddress = await rpc("getnewaddress", [], WALLET);
      await rpc("generatetoaddress", [101, minerAddress]);

      nodeProcess = spawn(process.execPath, [new URL("../node-api/main.mjs", import.meta.url).pathname], {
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
          // The node keeps its carrier origin index on disk, as mainnet requires.
          ZSAT_ORIGIN_INDEX_FILE: join(workspace, "origin-index.sqlite"),
        },
        stdio: ["ignore", "ignore", "pipe"],
      });
      nodeProcess.stderr.setEncoding("utf8");
      nodeProcess.stderr.on("data", (chunk) => {
        nodeStderr += chunk;
      });
      const apiOptions = { child: nodeProcess, stderr: () => nodeStderr };
      await waitForApi(apiPort, "/status", (status, body) => status === 200 && body.height >= 101, apiOptions);

      // A commit stand-in: a replaceable payment to a P2TR "carrier" address, then the wallet's fee bump.
      const carrierAddress = await rpc("getnewaddress", ["", "bech32m"], WALLET);
      const carrierScriptHex = (await rpc("getaddressinfo", [carrierAddress], WALLET)).scriptPubKey;
      const commitTxid = await rpc("sendtoaddress", [carrierAddress, 0.0005, "", "", false, true], WALLET);
      const commit = await rpc("getrawtransaction", [commitTxid, true]);
      const funding = { txid: commit.vin[0].txid, vout: commit.vin[0].vout };
      const { txid: replacementTxid } = await rpc("bumpfee", [commitTxid], WALLET);
      assert.notEqual(replacementTxid, commitTxid);

      const inMempool = await waitForApi(
        apiPort,
        `/outspend/${funding.txid}/${funding.vout}`,
        (status, body) => status === 200 && body.spendingTxid === replacementTxid,
        apiOptions,
      );
      assert.deepEqual(inMempool.body, {
        spent: true,
        spendingTxid: replacementTxid,
        vin: 0,
        confirmations: 0,
        height: null,
      });
      const mempoolTx = await (await fetch(`http://127.0.0.1:${apiPort}/tx/${replacementTxid}`)).json();
      assert.equal(mempoolTx.confirmations, 0);
      // The raw transaction is the replacement itself: the wallet can recompute its txid and outputs.
      assert.equal(mempoolTx.rawTransactionHex, (await rpc("getrawtransaction", [replacementTxid, true])).hex);
      const carrierOutputs = mempoolTx.outputs.filter((output) => output.scriptHex === carrierScriptHex);
      assert.deepEqual(
        carrierOutputs.map(({ sats }) => sats),
        ["50000"],
      );

      await rpc("generatetoaddress", [1, minerAddress]);
      const confirmed = await waitForApi(
        apiPort,
        `/outspend/${funding.txid}/${funding.vout}`,
        (status, body) => status === 200 && body.confirmations === 1,
        apiOptions,
      );
      assert.deepEqual(confirmed.body, {
        spent: true,
        spendingTxid: replacementTxid,
        vin: 0,
        confirmations: 1,
        height: 102,
      });
      const confirmedTx = await (await fetch(`http://127.0.0.1:${apiPort}/tx/${replacementTxid}`)).json();
      assert.deepEqual([confirmedTx.confirmations, confirmedTx.height], [1, 102], JSON.stringify(confirmedTx));
      assert.equal(confirmedTx.outputs.find((output) => output.scriptHex === carrierScriptHex)?.sats, "50000");

      // The replaced commit never confirmed: its carrier outpoint has no spend and no coin.
      const replaced = await fetch(`http://127.0.0.1:${apiPort}/outspend/${commitTxid}/0`);
      assert.equal(replaced.status, 404);
      assert.equal((await replaced.json()).error.code, "OUTSPEND_OUT_OF_WINDOW");
      const missingTx = await fetch(`http://127.0.0.1:${apiPort}/tx/${commitTxid}`);
      assert.equal(missingTx.status, 404);
      assert.equal((await missingTx.json()).error.code, "TX_NOT_FOUND");
    } finally {
      await stopChild(nodeProcess);
      await stopChild(bitcoind?.process);
      await rm(workspace, { recursive: true, force: true });
    }
  },
);
