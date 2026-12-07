import { assertRegtestLockHeld } from "../scripts/helpers/regtest-lock-guard.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, join } from "node:path";
import { tmpdir } from "node:os";
import net from "node:net";
import test from "node:test";
import { createBitcoindRpc } from "../node-api/bitcoind-rpc.mjs";
import { createNodeApiServer } from "../node-api/server.mjs";
import { scanNotesForViewKeys } from "../src/market-settlement-browser.mjs";
import { ATOMIC_PER_ZSAT } from "../../packages/zsat-core/src/params/consensus.mjs";
import { h2TestSecret } from "../scripts/helpers/h2-test-secrets.mjs";
import { loadM4NoteScanFixture } from "./helpers/m4-note-scan-fixture.mjs";

const bitcoindPath = await findBitcoind();
const H2_VIEW_SEED_HEX = "08e2c3".padEnd(64, "0");

test(
  "slow regtest browser-wallet STAKE change and delayed market notes scan across source blocks",
  {
    skip: bitcoindPath ? false : "skipped: bitcoind was not found in PATH or /opt/homebrew/bin",
  },
  async (context) => {
    const workspace = await mkdtemp(join(tmpdir(), "zsat-note-scan-cross-block-regtest-"));
    const fixtureDirectory = join(workspace, "fixture");
    const datadir = join(workspace, "bitcoin");
    const credentialsPath = join(workspace, "rpc.credentials");
    const rpcPort = await freePort();
    const p2pPort = await freePort();
    const generatorPath = new URL("../scripts/h2_one_fifth_regtest.mjs", import.meta.url).pathname;
    let bitcoind;
    let apiServer;
    try {
      const generator = spawn(process.execPath, [generatorPath], {
        cwd: new URL("..", import.meta.url).pathname,
        env: {
          ...process.env,
          BITCOIND: bitcoindPath,
          Z1_H2_COVERAGE_SMOKE: "1",
          Z1_H2_BROWSER_STAKE_CHANGE_LIST: "1",
          Z1_H2_DATADIR: datadir,
          Z1_H2_FIXTURE_DIR: fixtureDirectory,
          Z1_H2_RPCPORT: String(rpcPort),
          Z1_H2_P2PPORT: String(p2pPort),
        },
        stdio: ["ignore", "ignore", "pipe"],
      });
      let generatorError = "";
      generator.stderr.setEncoding("utf8");
      generator.stderr.on("data", (chunk) => {
        generatorError = `${generatorError}${chunk}`.slice(-8_000);
      });
      const exitCode = await new Promise((resolveExit, reject) => {
        generator.once("error", reject);
        generator.once("close", resolveExit);
      });
      assert.equal(exitCode, 0, `real regtest fixture generation must succeed: ${generatorError}`);

      await writeFile(credentialsPath, "crossblock:crossblocksecret\n", {
        mode: 0o600,
      });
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
          "-txindex=1",
          `-port=${p2pPort}`,
          "-rpcbind=127.0.0.1",
          "-rpcallowip=127.0.0.1",
          `-rpcport=${rpcPort}`,
          "-rpcuser=crossblock",
          "-rpcpassword=crossblocksecret",
        ],
        { stdio: "ignore" },
      );
      const rpc = createBitcoindRpc({
        url: `http://127.0.0.1:${rpcPort}`,
        credentialsPath,
      });
      await waitForRpc(rpc, bitcoind);

      const { report, apiView, replay } = await loadM4NoteScanFixture({
        fixtureDirectory,
      });
      assert.equal(report.marketReplayStateRoot, report.finalStateRoot);
      const snapshot = {
        height: apiView.height,
        blockRecords: new Map(apiView.blocks.map((block) => [block.height, block])),
      };
      apiServer = createNodeApiServer({
        follower: {
          stoppedAtHeight: null,
          read: async (reader) => reader(snapshot),
        },
        network: "regtest",
        relayTransaction: async () => "unused",
        proofKeySha256: {},
      });
      await new Promise((resolveListen, reject) => {
        apiServer.once("error", reject);
        apiServer.listen(0, "127.0.0.1", resolveListen);
      });
      const blocks = await fetchAllScanBlocks(apiServer.address().port);
      assert.ok(blocks.length > 0, "regtest node API must return per-block /notes/scan records");
      const seedHex = Buffer.from(h2TestSecret(50)).toString("hex");
      const firstBlock = blocks[0];
      const initialExpectedStart = {
        height: firstBlock.height - 1,
        leafCount: firstBlock.firstLeafIndex,
        noteRoot: firstBlock.previousNoteRoot,
      };
      const scan = await scanNotesForViewKeys({
        blocks,
        viewKeys: [],
        seedHex,
        expectedStart: initialExpectedStart,
      });
      assert.equal(scan.unrecognizedCommitmentCount, 0);

      const stake = report.stakes[0];
      assert.ok(stake, "M4 plan must include the first node STAKE");
      const stakeBlocks = blocks.filter((block) => block.height <= stake.height);
      const stakeChangeScan = await scanNotesForViewKeys({
        blocks,
        viewKeys: [],
        seedHex: H2_VIEW_SEED_HEX,
        changeOwnerPk: String(stake.changeOwnerPk),
        changeViewKeyIndexes: [1],
        expectedStart: initialExpectedStart,
        spendKeys: [
          {
            ownerPk: String(stake.changeOwnerPk),
            spendSecret: String(
              report.claimBatches.find((owner) => String(owner.ownerPk) === String(stake.changeOwnerPk))?.spendSecret,
            ),
          },
        ],
      });
      const stakeChangeNotes = stakeChangeScan.notes.filter(
        (note) => note.change === true && String(note.commitment) === String(stake.changeCommitment),
      );
      const expectedInputAtomic = 120_000n * ATOMIC_PER_ZSAT;
      const expectedStakeAtomic = 100_000n * ATOMIC_PER_ZSAT;
      const expectedStakeChangeAtomic = expectedInputAtomic - expectedStakeAtomic;
      const stakeBlock = stakeBlocks.find((block) => block.height === stake.height);
      const stakeChangeRecord = stakeBlock?.newCommitments.find(
        (record) => String(record.commitment) === String(stake.changeCommitment),
      );
      assert.equal(stakeChangeScan.unrecognizedCommitmentCount, 0);
      assert.equal(typeof stakeChangeRecord?.ciphertextHex, "string");
      assert.equal(stakeChangeRecord.ciphertextHex.length, 352);
      assert.equal(stakeChangeNotes.length, 1, `STAKE change from ${stake.txid} must be recoverable from the seed`);
      assert.equal(BigInt(stake.stakeAtomic), expectedStakeAtomic);
      assert.equal(expectedStakeChangeAtomic, 2_000_000_000_000n);
      assert.equal(BigInt(stake.changeNote.value), expectedStakeChangeAtomic);
      assert.equal(BigInt(stake.stakeAtomic) + BigInt(stake.changeNote.value), expectedInputAtomic);
      assert.equal(BigInt(stakeChangeNotes[0].value), expectedStakeChangeAtomic);
      assert.equal(stakeChangeNotes[0].spent, true, "the scanned STAKE change note must be spent by LIST");
      const stakeChangeList = report.coverage.stakeChangeList;
      assert.ok(stakeChangeList, "M4 coverage must include a STAKE change LIST");
      assert.equal(stakeChangeList.noteCommitment, stake.changeCommitment);
      assert.equal(stakeChangeList.valueAtomic, expectedStakeChangeAtomic.toString());
      assert.equal(stakeChangeList.nullifiers.includes(stakeChangeNotes[0].nullifier), true);
      assert.equal(stakeChangeList.accepted, true);
      const stakeChangeListEvent = replay.events.find(
        (event) => String(event.txid).toLowerCase() === String(stakeChangeList.txid).toLowerCase(),
      );
      assert.equal(stakeChangeListEvent?.type, "LIST");
      assert.equal(stakeChangeListEvent?.accepted, true);
      const stakeChangeListingRecord = replay.ledger.listings.get(stakeChangeList.txid);
      assert.equal(stakeChangeListingRecord?.lots.length, 1);
      assert.equal(stakeChangeListingRecord?.lots[0].valueAtomic, expectedStakeChangeAtomic.toString());

      const buyerNotes = scan.notes.filter((note) => note.kind === "BUY");
      assert.equal(buyerNotes.length, 4);
      const buysByTxid = new Map(
        replay.events
          .filter((event) => event.type === "BUY" && event.accepted === true)
          .map((event) => [String(event.txid).toLowerCase(), event]),
      );
      const buyerBalanceAtomic = buyerNotes.reduce((total, note) => {
        const buy = buysByTxid.get(String(note.txid).toLowerCase());
        assert.ok(buy, `scanned BUY ${note.txid} must match an accepted replay event`);
        assert.equal(String(note.value), String(buy.valueAtomic));
        return total + BigInt(note.value);
      }, 0n);
      const expectedBuyerBalanceAtomic = buyerNotes.reduce((total, note) => {
        const buy = buysByTxid.get(String(note.txid).toLowerCase());
        assert.ok(buy, `scanned BUY ${note.txid} must match an accepted replay event`);
        return total + BigInt(buy.valueAtomic);
      }, 0n);
      assert.equal(buyerBalanceAtomic, expectedBuyerBalanceAtomic);
      assert.equal(buyerBalanceAtomic, 2_181_818_181_824n);

      const releaseNotes = stakeChangeScan.notes.filter((note) => note.kind === "UNSTAKE");
      assert.equal(releaseNotes.length, 1);
      const releasedStake = report.stakes.find(
        (stake) => String(stake.txid) === String(report.coverage.unstake.stakeTxid),
      );
      assert.ok(releasedStake);
      assert.equal(releasedStake.stakeAtomic, String(100_000n * ATOMIC_PER_ZSAT));
      assert.equal(String(releaseNotes[0].value), String(releasedStake.stakeAtomic));
      assert.equal(report.coverage.unstake.refundNotePresentAt, report.coverage.unstake.request.unlockHeight);
      context.diagnostic(
        JSON.stringify({
          stakeTxid: stake.txid,
          stakeChangeAtomic: stakeChangeNotes[0].value,
          stakeChangeZsat: (BigInt(stakeChangeNotes[0].value) / ATOMIC_PER_ZSAT).toString(),
          stakeChangeListTxid: stakeChangeList.txid,
          stakeChangeListLotAtomic: stakeChangeListingRecord.lots[0].valueAtomic,
          buyerBalanceAtomic: buyerBalanceAtomic.toString(),
          buyTxids: buyerNotes.map((note) => note.txid),
          unstakeReleaseTxid: releaseNotes[0].txid,
          unstakeReleaseAtomic: releaseNotes[0].value,
        }),
      );
    } finally {
      if (apiServer?.listening) {
        await new Promise((resolveClose, reject) => {
          apiServer.close((error) => (error ? reject(error) : resolveClose()));
        });
      }
      if (bitcoind) {
        try {
          const rpc = createBitcoindRpc({
            url: `http://127.0.0.1:${rpcPort}`,
            credentialsPath,
          });
          await rpc.call("stop");
        } catch {
          await stopChild(bitcoind);
        }
      }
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

async function freePort() {
  const server = net.createServer();
  await new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const { port } = server.address();
  await new Promise((resolveClose, reject) => {
    server.close((error) => (error ? reject(error) : resolveClose()));
  });
  return port;
}

async function waitForRpc(rpc, child) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error("regtest bitcoind exited before RPC became ready");
    try {
      await rpc.call("getblockchaininfo");
      return;
    } catch {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
    }
  }
  throw new Error("regtest bitcoind RPC did not become ready");
}

async function fetchAllScanBlocks(port) {
  const blocks = [];
  let fromHeight = 0;
  while (true) {
    const response = await fetch(`http://127.0.0.1:${port}/notes/scan?fromHeight=${fromHeight}&limit=144`);
    assert.equal(response.status, 200);
    const page = await response.json();
    blocks.push(...page.blocks);
    if (page.nextHeight === null) break;
    fromHeight = page.nextHeight;
  }
  return blocks;
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise((resolveExit) => child.once("exit", resolveExit));
}
