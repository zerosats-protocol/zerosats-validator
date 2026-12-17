// A node refuses to go on with another phase two opening height once either height has been reached, and an operator's
// release makes it replay from the mint start before it serves anything.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openOpeningHeightRecord, parseReplayForOpeningHeight } from "../node-api/opening-height-record.mjs";
import { BITCOIN_CHAINS } from "../node-api/bitcoin-chain.mjs";
import { DEFAULT_BLOCK_BATCH_SIZE } from "../node-api/bitcoind-block-source.mjs";
import { chainOfEmptyBlocks } from "./helpers/empty-bitcoin-blocks.mjs";
import { E2E_ROOT, startBitcoindStandIn } from "./helpers/node-process.mjs";

async function directoryFor(t) {
  const directory = await fs.mkdtemp(join(tmpdir(), "zsv-opening-height-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

const recordOf = (openingHeight, highestProcessedHeight) => ({
  version: 1,
  network: "mainnet",
  openingHeight,
  highestProcessedHeight,
});

async function recordIn(t) {
  const filePath = join(await directoryFor(t), "opening-height.json");
  const open = (openingHeight, replayFor = null) =>
    openOpeningHeightRecord({ filePath, network: "mainnet", openingHeight, replayFor, fs, log: () => {} });
  return {
    open,
    write: (value) => fs.writeFile(filePath, typeof value === "string" ? value : JSON.stringify(value)),
    read: async () => JSON.parse(await fs.readFile(filePath, "utf8")),
  };
}

test("a node without a record starts, and the record keeps the highest processed block", async (t) => {
  const file = await recordIn(t);
  const record = await file.open(null);
  assert.deepEqual([record.isNew, record.replaying], [true, null]);
  await record.recordProcessed(100);
  // After a reorg the chain is shorter for a while; the blocks above were processed all the same.
  await record.recordProcessed(98);
  assert.deepEqual(await file.read(), recordOf(null, 100));
  const again = await file.open(null);
  assert.deepEqual([again.isNew, again.replaying], [false, null]);
});

test("an opening height may change only while neither the old nor the new one has been reached", async (t) => {
  const file = await recordIn(t);
  const cases = [
    // recorded height, highest processed block, this release's height, starts
    [null, 100, 101, true],
    [null, 100, 100, false],
    [null, 100, 50, false],
    [101, 100, 200, true],
    [101, 100, null, true],
    [100, 100, 200, false],
    [100, 100, null, false],
    [200, 100, 100, false],
    [100, 100, 100, true],
  ];
  for (const [recorded, highest, opening, starts] of cases) {
    await file.write(recordOf(recorded, highest));
    const label = `${recorded} -> ${opening} at ${highest}`;
    if (starts) {
      const record = await file.open(opening);
      assert.equal(record.replaying, null, label);
      await record.recordProcessed(highest);
      assert.deepEqual(await file.read(), recordOf(opening, highest), label);
      continue;
    }
    await assert.rejects(file.open(opening), { code: "OPENING_HEIGHT_CHANGED" }, label);
    assert.deepEqual(await file.read(), recordOf(recorded, highest), label);
  }
  await file.write(recordOf(null, 100));
  await assert.rejects(file.open(50), {
    message:
      "OPENING_HEIGHT_CHANGED: this node processed blocks up to 100 with phase two opening at none, and this release " +
      "opens it at 50: from block 50 on its results may differ from the other nodes'. Check that this is the right " +
      "release, then set ZSAT_REPLAY_FOR_OPENING_HEIGHT=50 to replay",
  });
});

test("the release names this release's height, and holds until its replay is complete", async (t) => {
  const file = await recordIn(t);
  await file.write(recordOf(null, 100));
  for (const [opening, replayFor] of [
    [50, 51],
    [null, 50],
  ]) {
    await assert.rejects(file.open(opening, replayFor), { code: "OPENING_HEIGHT_REPLAY_REFUSED" });
  }
  const record = await file.open(50, 50);
  assert.deepEqual(record.replaying, { from: null, to: 50 });
  // Nothing is written yet: stopped halfway, the node refuses again without the release.
  assert.deepEqual(await file.read(), recordOf(null, 100));
  await assert.rejects(file.open(50), { code: "OPENING_HEIGHT_CHANGED" });
  await record.recordProcessed(99);
  assert.equal(record.replaying, null);
  assert.deepEqual(await file.read(), recordOf(50, 99));
  // The setting may stay in the node's environment afterwards.
  assert.equal((await file.open(50, 50)).replaying, null);
});

test("a damaged record stops the node, with or without the release", async (t) => {
  const file = await recordIn(t);
  const { highestProcessedHeight, ...incomplete } = recordOf(null, 100);
  for (const damaged of [
    "",
    "{",
    "null",
    "[]",
    incomplete,
    { ...recordOf(null, 100), extra: 1 },
    { ...recordOf(null, 100), version: 2 },
    { ...recordOf(null, 100), network: "signet" },
    recordOf("50", 100),
    recordOf(0, 100),
    recordOf(undefined, 100),
    recordOf(null, null),
    recordOf(null, "100"),
    recordOf(null, -1),
  ]) {
    await file.write(damaged);
    for (const replayFor of [null, 50]) {
      await assert.rejects(file.open(50, replayFor), { code: "OPENING_HEIGHT_RECORD_INVALID" });
    }
  }
});

test("a record that cannot be read stops the node: only a missing file is a new node", async (t) => {
  const unreadable = { filePath: await directoryFor(t), network: "mainnet", openingHeight: 50, fs, log: () => {} };
  await assert.rejects(openOpeningHeightRecord(unreadable), { code: "EISDIR" });
});

test("the release setting is a height or empty", () => {
  assert.equal(parseReplayForOpeningHeight(undefined), null);
  assert.equal(parseReplayForOpeningHeight(""), null);
  assert.equal(parseReplayForOpeningHeight("50"), 50);
  for (const value of ["0", "-1", "050", "5.5", "true", " 50"]) {
    assert.throws(() => parseReplayForOpeningHeight(value), { name: "TypeError" });
  }
});

// The node program on mainnet's network (helpers/filled-mainnet-loader.mjs) and a stand-in for bitcoind with a chain of
// empty blocks. A test may start it with any opening height, which no release can have while a blocker is listed.
const REGISTER = `data:text/javascript,${encodeURIComponent(
  `import { register } from "node:module"; register(${JSON.stringify(
    new URL("./helpers/filled-mainnet-loader.mjs", import.meta.url).href,
  )});`,
)}`;

// The node applies blocks batch by batch while it catches up; the chain is a little longer than one batch.
const TIP = DEFAULT_BLOCK_BATCH_SIZE + 1;

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function run(t, args, env) {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("ZSAT_")));
  const child = spawn(process.execPath, ["--import", REGISTER, ...args], {
    cwd: E2E_ROOT,
    env: { ...inherited, ...env },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const node = { stderr: "" };
  child.stderr.on("data", (chunk) => (node.stderr += chunk));
  node.closed = new Promise((resolve) => child.once("close", resolve));
  node.stop = async () => {
    child.kill("SIGKILL");
    await node.closed;
  };
  // The exit code; null for a node that is still running after 20 seconds, which is then stopped.
  node.exitCode = async () => {
    const deadline = setTimeout(() => child.kill("SIGKILL"), 20_000);
    const code = await node.closed;
    clearTimeout(deadline);
    return code;
  };
  node.hasExited = () => child.exitCode !== null;
  t.after(node.stop);
  return node;
}

test("the node program refuses, replays when released, and says so until it is done", async (t) => {
  const directory = await directoryFor(t);
  const file = (name) => join(directory, name);
  const bitcoind = await startBitcoindStandIn(t);
  const chain = chainOfEmptyBlocks(BITCOIN_CHAINS.mainnet.genesisHash, TIP + 1);
  const serve = (tip) =>
    (bitcoind.answers = { ...BITCOIN_CHAINS.mainnet, blocks: tip, chain: "main", rawBlocks: chain });
  serve(TIP);
  await run(t, ["test/helpers/filled-mainnet-config.mjs"], { ZSAT_TEST_CONFIG_OUT: file("config.json") }).closed;
  await fs.writeFile(file("credentials"), "user:password", { mode: 0o600 });
  await fs.writeFile(file("node-sign.key"), `${"31".repeat(32)}\n`, { mode: 0o600 });
  const port = await freePort();
  const start = (openingHeight, settings = {}) =>
    run(t, ["node-api/main.mjs"], {
      ZSAT_NETWORK: "mainnet",
      ZSAT_CONFIG: file("config.json"),
      ZSAT_PUBLIC_API_URL: "https://node.example",
      ZSAT_POLL_SECONDS: "1",
      ZSAT_API_PORT: String(port),
      ZSAT_API_HOST: "127.0.0.1",
      ZSAT_BITCOIND_RPC_URL: bitcoind.url,
      ZSAT_BITCOIND_CREDENTIALS: file("credentials"),
      ZSAT_ORIGIN_INDEX_FILE: file("origin-index.sqlite"),
      ZSAT_NODE_SIGN_KEY_FILE: file("node-sign.key"),
      ZSAT_DIGEST_STATE_FILE: file("digest-state.json"),
      ZSAT_RELAY_CARRIER_INDEX_FILE: file("relay-carrier-index.json"),
      ...(openingHeight === null ? {} : { ZSAT_TEST_PHASE_TWO_HEIGHT: String(openingHeight) }),
      ZSAT_TEST_NO_PHASE_TWO_BLOCKERS: "1",
      ...settings,
    });
  const get = async (path) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`);
    return { status: response.status, body: await response.json() };
  };
  const statusWhen = async (node, isExpected) => {
    const deadline = Date.now() + 20_000;
    while (!node.hasExited() && Date.now() < deadline) {
      const answer = await get("/status").catch(() => null);
      if (answer && isExpected(answer.body)) return answer.body;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.fail(node.stderr);
  };
  const isSynced = (height) => (body) => !body.syncing && body.height === height;
  const recorded = async () => JSON.parse(await fs.readFile(file("origin-index.sqlite.opening-height.json"), "utf8"));

  const otherDigestState = file(`digest-state-${"41".repeat(32)}.json`);
  const saveDigestState = () => fs.writeFile(otherDigestState, "{}\n", { mode: 0o600 });
  // Without a record the node cannot tell which ledger a saved DIGEST is from.
  await saveDigestState();
  const unrecorded = start(null);
  await statusWhen(unrecorded, isSynced(TIP));
  await assert.rejects(fs.readFile(otherDigestState), { code: "ENOENT" });
  assert.deepEqual(await recorded(), recordOf(null, TIP));
  await unrecorded.stop();

  // Another stake's saved DIGEST, which an ordinary start leaves alone.
  await saveDigestState();
  const first = start(null);
  await statusWhen(first, isSynced(TIP));
  assert.deepEqual(await recorded(), recordOf(null, TIP));
  serve(TIP + 1);
  await statusWhen(first, isSynced(TIP + 1));
  assert.deepEqual(await recorded(), recordOf(null, TIP + 1));
  await first.stop();
  assert.equal(await fs.readFile(otherDigestState, "utf8"), "{}\n");

  const refused = start(4);
  assert.equal(await refused.exitCode(), 1);
  assert.match(refused.stderr, /OPENING_HEIGHT_CHANGED: /);
  const wrongRelease = start(4, { ZSAT_REPLAY_FOR_OPENING_HEIGHT: "5" });
  assert.equal(await wrongRelease.exitCode(), 1);
  assert.match(wrongRelease.stderr, /OPENING_HEIGHT_REPLAY_REFUSED: /);

  // What the old ledger left for DIGESTs is discarded. bitcoind holds back the blocks after the first batch, so the
  // replay is seen under way with that batch applied, long past the opening height.
  await fs.writeFile(file("digest-state.json"), "{}\n", { mode: 0o600 });
  bitcoind.answers.holdBlocksFrom = DEFAULT_BLOCK_BATCH_SIZE + 1;
  const released = start(4, { ZSAT_REPLAY_FOR_OPENING_HEIGHT: "4" });
  const replaying = await statusWhen(released, (body) => body.syncing && bitcoind.heldRequests > 0);
  assert.deepEqual(replaying.progress.openingHeightReplay, {
    reason: "replaying from the mint start because the phase two opening height changed",
    from: null,
    to: 4,
  });
  for (const path of ["/status-view", "/notes/scan", "/state-proof"]) {
    const { status, body } = await get(path);
    assert.deepEqual([status, body.error.code], [503, "NODE_SYNCING"], path);
  }
  assert.match(released.stderr, /phase two opening height changed from none to 4/);
  for (const path of [file("digest-state.json"), otherDigestState]) {
    await assert.rejects(fs.readFile(path), { code: "ENOENT" });
  }
  assert.deepEqual(await recorded(), recordOf(null, TIP + 1));

  serve(TIP + 1);
  const done = await statusWhen(released, isSynced(TIP + 1));
  assert.equal("progress" in done, false);
  assert.equal(done.launchPhase.phaseTwoOpeningHeight, 4);
  assert.deepEqual(await recorded(), recordOf(4, TIP + 1));
  await released.stop();

  await fs.writeFile(file("origin-index.sqlite.opening-height.json"), "{}");
  const damaged = start(4);
  assert.equal(await damaged.exitCode(), 1);
  assert.match(damaged.stderr, /OPENING_HEIGHT_RECORD_INVALID: /);
});
