// The relay's loss guard end to end: two real node processes (node-api/main.mjs), each with
// its own stake and its own bitcoind. The two bitcoinds are not connected; the test carries transactions and blocks
// across, so "the other node's reveal has not arrived yet" is a state it can hold instead of a race it has to win.
//   1. The note's other spend has arrived: the second node refuses and spends nothing.
//   2. It has not arrived (the residual risk): both nodes pay, the loser books the loss, and its budget then holds.
//   3. A reveal that never broadcasts: the carrier is swept once the note is spent, not 1,008 blocks later.
//   4. A stranger's payload that names the node but spends no voucher does not turn its credited relays into losses.
//   5. An upgrade from a release that never settled its advances, one of whose reveals has left the mempool for good:
//      the node cancels it, and cancels a relay of its own whose commit vanished as well.
// ZSAT_TEST_PREVIOUS_RELEASE_DIR is the release 5 upgrades from; without it, this one writes the older journal format.
// ZSAT_TEST_RELEASE_DIR runs the nodes from another tree (with node_modules and build), to show what it does here.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createBitcoindRpc } from "../node-api/bitcoind-rpc.mjs";
import {
  RELAY_CANCEL_REVEAL_BLOCKS,
  RELAY_COMMITTED_TIMEOUT_BLOCKS,
  RELAY_MISSING_REVEAL_BLOCKS,
} from "../node-api/relay-quotes.mjs";
import { createPrivateRelayQuoteRequest, createPrivateRelaySubmitDraft } from "../wallet-api/relay-draft.mjs";
import { schnorr } from "@noble/curves/secp256k1.js";
import { createListingSpendProof } from "../src/listing-proof.mjs";
import { createKnownNoteSpendProof } from "../src/transfer-proof.mjs";
import { decodeCanonicalBinaryPayload } from "../src/market-payload.mjs";
import { decodeMarketPayloadBrowser } from "../src/market-payload-browser.mjs";
import {
  ANCHOR_REFUND_SATS_PER_SHARE,
  ATOMIC_PER_SHARE,
  P2A_MARKER_SATS,
  P2A_MARKER_SCRIPT_HEX,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { btcToSats, createSeedNotes, sendSelfPaidPayload, sendStake } from "./helpers/regtest-stake.mjs";
import { findBitcoind, freePort, startRegtestBitcoind, stopChild } from "./helpers/regtest-processes.mjs";

const bitcoindPath = await findBitcoind();
const releaseRoot = process.env.ZSAT_TEST_RELEASE_DIR
  ? join(process.env.ZSAT_TEST_RELEASE_DIR, "e2e1")
  : new URL("..", import.meta.url).pathname;
const RPC_USER = "lossguard";
const RPC_PASSWORD = "lossguardsecret";
const FINAL_CONFIRMATIONS = 6;
// 20,000 ZSAT, above the minimum lot price at the opening price of 10 sats.
const LOT_VALUE_ATOMIC = "2000000000000";
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const options = { skip: bitcoindPath ? false : "skipped: bitcoind was not found in PATH or /opt/homebrew/bin" };

test("slow regtest: two nodes relay the same notes; the loser pays nothing, or books one bounded loss", options, (t) =>
  withTwoNodes(t, { noteCount: 5 }, transferScenario),
);

test("slow regtest: a LIST relayed through two nodes costs the second one nothing, or one bounded loss", options, (t) =>
  withTwoNodes(t, { noteCount: 4, nodeEnv: { ZSAT_TEST_MARKET_OPEN: "1" } }, (scenario) =>
    refusedThenLost({
      ...scenario,
      label: "LIST",
      draftsOf: (note) => listDraftsOfOneNote({ ...scenario, note }),
      spendThroughA: async (note, drafts) => {
        const submitted = await post(scenario.a, "/relay/submit", drafts.a);
        assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
      },
    }),
  ),
);

// A STAKE always pays its own fees, so no node relays one; it can still spend the note a node is asked to relay.
test(
  "slow regtest: a self-paid STAKE of the note stops the relay of its TRANSFER, or costs it one bounded loss",
  options,
  (t) =>
    withTwoNodes(t, { noteCount: 4 }, (scenario) =>
      refusedThenLost({
        ...scenario,
        label: "TRANSFER against a STAKE",
        draftsOf: (note) => draftsOfOneNote({ ...scenario, nodes: [scenario.b], note }),
        spendThroughA: (note) =>
          scenario.stakeNote({
            seed: note,
            nodeSecretHex: "33".repeat(32),
            // Replay rejects a second STAKE that names a payout script already in use.
            nodePayoutScriptHex: `0014${String(62 + scenario.notes.indexOf(note)).repeat(20)}`,
          }),
      }),
    ),
);

test("slow regtest: a payload that spends no voucher books none of the node's credited relays as lost", options, (t) =>
  withTwoNodes(t, { noteCount: 4 }, zeroCreditScenario),
);

test(
  "slow regtest: advances whose reveals vanished stay at risk until the node has made them impossible",
  options,
  (t) => withTwoNodes(t, { noteCount: 5 }, upgradeScenario),
);

async function zeroCreditScenario({ t, a, b, notes, commitments, mine, settle, minerRpc, walletScriptHex }) {
  const [, , relayed, strangers] = notes;
  const drafts = await draftsOfOneNote({ nodes: [b], note: relayed, commitments });
  const strangerTxid = await sendSelfPaidPayload({
    minerRpc,
    changeScriptHex: walletScriptHex,
    payloadFor: async ({ amountSats, scriptHex }) => {
      const extraOutputs = [{ sats: Number(amountSats), scriptHex }];
      return (await transferProof({ node: b, note: strangers, commitments, extraOutputs, creditsSpent: 0 })).payloadHex;
    },
  });
  const submitted = await post(b, "/relay/submit", drafts.b);
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  await carryMempool(b, a);
  const pending = await a.rpc.call("getrawmempool");
  assert.ok(pending.includes(strangerTxid) && pending.includes(submitted.body.revealTxid));
  await mine();
  await settle();
  // Replay accepted the stranger's payload: its note is spent.
  const { nullifiers } = await transferProof({ node: b, note: strangers, commitments, creditsSpent: 0 });
  const again = await post(b, "/relay/quote", quoteRequest(nullifiers));
  assert.deepEqual([again.status, again.body.error?.code], [422, "NULLIFIER_ALREADY_SPENT"]);
  const { advanceLedger, advanceLosses } = await journalOf(b);
  assert.deepEqual([advanceLedger.map(({ observed }) => observed), advanceLosses], [["credited"], []]);
  assert.doesNotMatch(b.stderr, /cannot be matched|ALERT/);
  t.diagnostic(
    "one block held the node's relay and a stranger's payload without vouchers: the relay counts as credited",
  );
}

async function upgradeScenario({ t, a, b, notes, commitments, credentialsPath, mine, settle }) {
  const previousRelease = process.env.ZSAT_TEST_PREVIOUS_RELEASE_DIR;
  const relayThroughB = async (note) => {
    const { b: draft } = await draftsOfOneNote({ nodes: [b], note, commitments });
    const { status, body } = await post(b, "/relay/submit", draft);
    assert.equal(status, 200, JSON.stringify(body));
    return body;
  };
  if (previousRelease) {
    await stopChild(b.process);
    startNodeProcess(b, join(previousRelease, "e2e1"));
    await waitForStatus(b, (status) => status.digest?.state === "ready");
  }
  // The older release relays twice: one reveal confirms, of the other only the commit does.
  await relayThroughB(notes[2]);
  await carryMempool(b, a);
  await mine();
  await settle();
  const { commitTxid, revealTxid } = await relayThroughB(notes[3]);
  await a.rpc.call("sendrawtransaction", [await b.rpc.call("getrawtransaction", [commitTxid])]);
  await mine();
  await settle();
  await stopChild(b.process);
  const old = await journalOf(b);
  assert.equal(old.advanceLedger.length, 2);
  if (!previousRelease) {
    for (const row of old.advanceLedger) {
      for (const key of Object.keys(row)) {
        if (!["quoteId", "revealTxid", "advanceSats", "expectedVouchers"].includes(key)) delete row[key];
      }
    }
    delete old.advanceLosses;
    await writeFile(b.journalPath, JSON.stringify(old), { mode: 0o600 });
  }
  assert.equal(old.advanceLosses, undefined);
  assert.ok(old.advanceLedger.every((row) => row.commitTxid === undefined));

  await restartWithoutMempool(b);

  const vanished = old.advanceLedger.find((row) => row.revealTxid === revealTxid);
  const wallet = await b.walletRpc.call("gettransaction", [commitTxid], { exactNumbers: true });
  const commitFeeSats = btcToSats(wallet.fee.slice(1)).toString();
  const limits = { ZSAT_RELAY_MAX_OUTSTANDING_SATS: vanished.advanceSats };
  const journalBefore = await readFile(b.journalPath, "utf8");
  const check = await checkJournal({ ...b.env, ...limits, ZSAT_BITCOIND_CREDENTIALS: credentialsPath });
  assert.equal(await readFile(b.journalPath, "utf8"), journalBefore, "the check wrote nothing");
  assert.deepEqual(check.advances.map(({ state }) => state).sort(), ["confirmed", "missing"]);
  assert.deepEqual(check.atStart, { exposureSats: vanished.advanceSats, lossSats: "0", paused: true });
  assert.deepEqual(check.afterMissingReveals, { exposureSats: "0", lossSats: commitFeeSats, paused: false });

  Object.assign(b.env, limits);
  startNodeProcess(b);
  await waitForStatus(b, (status) => status.relay?.state === "paused");
  // The wait starts when the first settlement finds the reveal missing, shortly after the status answers.
  await settle();
  await mine(RELAY_CANCEL_REVEAL_BLOCKS - 1);
  await settle();
  assert.equal((await journalOf(b)).advanceLedger[0].cancelTxid, undefined);
  await mine();
  await settle();
  const { cancelTxid, cancelFeeSats } = (await journalOf(b)).advanceLedger[0];
  const cancel = await b.walletRpc.call("gettransaction", [cancelTxid, true, true], { exactNumbers: true });
  assert.deepEqual(
    cancel.decoded.vin.map((input) => [input.txid, Number(input.vout)]),
    [[commitTxid, 0]],
  );
  assert.equal(btcToSats(cancel.decoded.vout[0].value), 50_000n - BigInt(cancelFeeSats));
  assert.equal((await getStatus(b)).relay.state, "paused", "sent, not confirmed");
  await carryMempool(b, a);
  await mine(FINAL_CONFIRMATIONS - 1);
  await settle();
  assert.equal((await getStatus(b)).relay.state, "paused", "a reorg can still bring the reveal back");
  await mine();
  await settle();
  assert.equal((await getStatus(b)).relay.state, "ready");
  const upgraded = await journalOf(b);
  const paidSats = BigInt(commitFeeSats) + BigInt(cancelFeeSats);
  assert.deepEqual(upgraded.advanceLedger, []);
  assert.deepEqual(
    upgraded.advanceLosses.map(({ reason, lossSats }) => [reason, lossSats]),
    [["REVEAL_CONFLICTED", paidSats.toString()]],
  );
  await assertCannotConfirm(b, revealTxid);

  // A relay whose commit vanishes as well, and whose note is spent through the other node meanwhile.
  await stopChild(b.process);
  for (const name of Object.keys(limits)) delete b.env[name];
  startNodeProcess(b);
  await waitForStatus(b, (status) => status.relay?.state === "ready");
  const drafts = await draftsOfOneNote({ nodes: [a, b], note: notes[4], commitments });
  const relayed = await post(b, "/relay/submit", drafts.b);
  assert.equal(relayed.status, 200, JSON.stringify(relayed.body));
  await stopChild(b.process);
  await restartWithoutMempool(b);
  startNodeProcess(b);
  await waitForStatus(b, (status) => status.relay?.state === "ready");
  await settle();
  assert.equal((await post(a, "/relay/submit", drafts.a)).status, 200);
  await mine();
  await settle();
  await mine(RELAY_MISSING_REVEAL_BLOCKS);
  await settle();
  const second = (await journalOf(b)).advanceLedger.find((row) => row.revealTxid === relayed.body.revealTxid);
  assert.ok(second.cancelTxid, "the spent note made the node cancel at once");
  await carryMempool(b, a);
  await mine(FINAL_CONFIRMATIONS);
  await settle();
  const last = await journalOf(b);
  assert.deepEqual(last.advanceLedger, []);
  assert.equal(last.advanceLosses.at(-1).lossSats, second.cancelFeeSats, "nothing but the cancelling fee was paid");
  for (const txid of [relayed.body.commitTxid, relayed.body.revealTxid]) await assertCannotConfirm(b, txid);
  t.diagnostic(
    `upgrade from ${previousRelease ? "the previous release" : "an older journal"}: a vanished ` +
      `advance of ${vanished.advanceSats} sats stayed at risk until it was cancelled and then cost ${paidSats} sats; ` +
      `one whose commit vanished too cost ${second.cancelFeeSats} sats`,
  );
}

// The node's bitcoind loses its mempool and does not send its wallet's transactions again by itself.
async function restartWithoutMempool(node) {
  await stopChild(node.bitcoind.process);
  node.bitcoind = await startRegtestBitcoind({
    ...node.bitcoindOptions,
    extraArgs: ["-persistmempool=0", "-walletbroadcast=0", `-wallet=${node.name}`],
  });
  assert.deepEqual(await node.rpc.call("getrawmempool"), []);
}

async function assertCannotConfirm(node, txid) {
  const { hex, confirmations } = await node.walletRpc.call("gettransaction", [txid]);
  assert.ok(confirmations <= -FINAL_CONFIRMATIONS, `${txid}: ${confirmations}`);
  await assert.rejects(node.rpc.call("sendrawtransaction", [hex]), /missingorspent|already-known|conflict/i);
}

async function checkJournal(env) {
  const script = new URL("../scripts/check-relay-journal.mjs", import.meta.url).pathname;
  const { stdout } = await promisify(execFile)(process.execPath, [script, "--json"], { env });
  return JSON.parse(stdout);
}

// Two notes, each spent on a's chain while b is asked to relay another spend of it: once with the first spend in b's
// mempool (b pays nothing), once without (b pays, and books exactly what it lost).
async function refusedThenLost({ t, a, b, notes, mine, settle, label, draftsOf, spendThroughA }) {
  const seen = await draftsOf(notes[2]);
  await spendThroughA(notes[2], seen);
  const beforeRefusal = await balanceSats(b);
  await carryMempool(a, b);
  const refused = await post(b, "/relay/submit", seen.b);
  assert.deepEqual([refused.status, refused.body.error?.code], [422, "NULLIFIER_ALREADY_SPENT"], label);
  await mine();
  await settle();
  assert.equal(await balanceSats(b), beforeRefusal, "the refused node paid nothing");

  const unseen = await draftsOf(notes[3]);
  const beforeLoss = await balanceSats(b);
  await spendThroughA(notes[3], unseen);
  const paid = await post(b, "/relay/submit", unseen.b);
  assert.equal(paid.status, 200, `the residual risk, b could not know: ${JSON.stringify(paid.body)}`);
  await mine();
  await carryMempool(b, a);
  await mine();
  await settle();
  const lossSats = beforeLoss - (await balanceSats(b));
  await mine(FINAL_CONFIRMATIONS - 1);
  await settle();
  const journal = await journalOf(b);
  assert.deepEqual(journal.advanceLedger, []);
  assert.deepEqual(
    journal.advanceLosses.map(({ reason, lossSats: sats }) => [reason, sats]),
    [["REJECTED_BY_REPLAY", lossSats.toString()]],
    "the booked loss is what b's wallet lost",
  );
  // The other spend was accepted by replay: a booked no loss, so its own advances, if any, were credited.
  const spent = await journalOf(a);
  assert.deepEqual([spent.advanceLedger, spent.advanceLosses], [[], []]);
  assert.match(b.stderr, /ALERT: lost \d+ sats .*spent note nullifier/);
  t.diagnostic(`${label}: refused for 0 sats; without a view of the other mempool it cost ${lossSats} sats`);
}

async function transferScenario({ t, a, b, nodes, notes, commitments, mine, settle }) {
  // 1. The other spend has reached b's mempool before the submission.
  const first = await draftsOfOneNote({ nodes, note: notes[2], commitments });
  assert.equal((await post(a, "/relay/submit", first.a)).status, 200);
  const beforeRefusal = await balanceSats(b);
  await carryMempool(a, b);
  const refused = await post(b, "/relay/submit", first.b);
  assert.deepEqual([refused.status, refused.body.error?.code], [422, "NULLIFIER_ALREADY_SPENT"]);
  assert.deepEqual(await b.rpc.call("getrawmempool"), await a.rpc.call("getrawmempool"));
  await mine();
  await settle();
  assert.equal(await balanceSats(b), beforeRefusal, "the refused node paid nothing");
  assert.equal((await journalOf(a)).advanceLedger.length, 1);
  await mine(FINAL_CONFIRMATIONS - 1);
  await settle();
  const afterCredit = await journalOf(a);
  assert.deepEqual(afterCredit.advanceLedger, [], "the credited advance left the ledger");
  assert.deepEqual(afterCredit.advanceLosses, []);

  // 2. Neither node can see the other's reveal: both pay. One block holds both, a's first.
  const second = await draftsOfOneNote({ nodes, note: notes[3], commitments });
  const beforeLoss = await balanceSats(b);
  assert.equal((await post(a, "/relay/submit", second.a)).status, 200);
  assert.equal((await post(b, "/relay/submit", second.b)).status, 200, "the residual risk: b could not know");
  await mine();
  await carryMempool(b, a);
  await mine();
  await settle();
  const lossSats = beforeLoss - (await balanceSats(b));
  await mine(FINAL_CONFIRMATIONS - 1);
  await settle();
  const lost = await journalOf(b);
  assert.deepEqual(lost.advanceLedger, []);
  assert.deepEqual(
    lost.advanceLosses.map(({ reason, lossSats: sats }) => [reason, sats]),
    [["REJECTED_BY_REPLAY", lossSats.toString()]],
    "the booked loss is what b's wallet lost",
  );
  assert.match(b.stderr, /zerosats relay ALERT: lost \d+ sats/);
  assert.deepEqual((await journalOf(a)).advanceLosses, []);

  // 3. b's commit confirms, its reveal is never accepted by its bitcoind, and a spends the note meanwhile.
  const third = await draftsOfOneNote({ nodes, note: notes[4], commitments });
  const beforeSweep = await balanceSats(b);
  b.proxy.refuseReveals = true;
  assert.notEqual((await post(b, "/relay/submit", third.b)).status, 200);
  const commitHeight = await b.rpc.call("getblockcount");
  await carryMempool(b, a);
  assert.equal((await post(a, "/relay/submit", third.a)).status, 200);
  await mine();
  await settle();
  b.proxy.refuseReveals = false;
  // The reveal could be accepted now; the retry must still not send it, because the note is spent.
  let sweptAt = null;
  while (sweptAt === null) {
    await mine();
    await settle();
    const height = await b.rpc.call("getblockcount");
    const quotes = (await journalOf(b)).quotes.filter((row) => row.sweepTxid);
    if (quotes.length > 0) sweptAt = height;
    assert.ok(height <= commitHeight + RELAY_COMMITTED_TIMEOUT_BLOCKS + 3, "the carrier was not swept in time");
  }
  await carryMempool(b, a);
  await mine();
  await settle();
  const afterSweep = await journalOf(b);
  assert.deepEqual(afterSweep.quotes, []);
  const unrevealed = afterSweep.advanceLosses.find(({ reason }) => reason === "REVEAL_NEVER_BROADCAST");
  const sweepCost = beforeSweep - (await balanceSats(b));
  assert.ok(sweepCost > 0n && sweepCost <= BigInt(unrevealed.lossSats), `${sweepCost} of ${unrevealed.lossSats}`);

  // The losses outlive a restart, and a budget they fill pauses new quotes.
  await stopChild(b.process);
  b.env.ZSAT_RELAY_LOSS_BUDGET_SATS = lossSats.toString();
  startNodeProcess(b);
  await waitForStatus(b, (status) => status.relay?.state === "paused");
  const pausedQuote = await post(b, "/relay/quote", quoteRequest(["7", "8"]));
  assert.deepEqual([pausedQuote.status, pausedQuote.body.error?.code], [503, "INSUFFICIENT_NODE_FUNDS"]);
  assert.deepEqual((await getStatus(a)).relay, { state: "ready" });
  t.diagnostic(
    `double relay without a view of the other mempool cost the loser ${lossSats} sats; carrier swept ` +
      `${sweptAt - commitHeight} blocks after the commit, for ${sweepCost} sats in all`,
  );
}

// Two staked nodes on two unconnected bitcoinds that the test keeps at one tip; notes[2] onwards are free to spend.
async function withTwoNodes(t, { noteCount, nodeEnv = {} }, run) {
  const workspace = await mkdtemp(join(tmpdir(), "zsat-relay-loss-guard-"));
  const credentialsPath = join(workspace, "rpc.credentials");
  await writeFile(credentialsPath, `${RPC_USER}:${RPC_PASSWORD}\n`, { mode: 0o600 });
  const nodes = [];
  try {
    for (const name of ["a", "b"]) {
      nodes.push(await startChain({ name, index: nodes.length, workspace, credentialsPath }));
    }
    const [a, b] = nodes;
    await a.rpc.call("createwallet", ["miner"]);
    const minerRpc = createBitcoindRpc({ url: `${a.chainUrl}/wallet/miner`, credentialsPath });
    const miningAddress = await minerRpc.call("getnewaddress", ["", "bech32"]);
    // One block on a's chain from a's mempool, handed to b.
    const mine = async (count = 1) => {
      for (let mined = 0; mined < count; mined += 1) {
        const [hash] = await a.rpc.call("generatetoaddress", [1, miningAddress]);
        assert.equal(await b.rpc.call("submitblock", [await a.rpc.call("getblock", [hash, 0])]), null);
      }
    };
    await mine(150);

    const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
    const notes = await createSeedNotes(config, noteCount, "100");
    const commitments = notes.map((note) => note.commitment);
    const totalAtomic = notes.reduce((sum, note) => sum + BigInt(note.valueAtomic), 0n);
    for (const node of nodes) {
      await node.rpc.call("createwallet", [node.name]);
      for (let output = 0; output < 8; output += 1) {
        const address = await node.walletRpc.call("getnewaddress", ["", "bech32"]);
        await minerRpc.call("sendtoaddress", [address, 0.1]);
      }
      await prepareNode({ node, workspace, credentialsPath, commitments, totalAtomic });
      Object.assign(node.env, nodeEnv);
    }
    await mine();
    for (const node of nodes) startNodeProcess(node);
    for (const node of nodes) await waitForStatus(node, (status) => status.digest?.state === "no_stake");
    const walletScriptHex = (await minerRpc.call("getaddressinfo", [miningAddress])).scriptPubKey;
    const stakeNote = (stake) =>
      sendStake({ minerRpc, walletScriptHex, config, leafCommitments: commitments, ...stake });
    for (const node of nodes) {
      await stakeNote({
        seed: notes[node.index],
        nodeSecretHex: node.signSecretHex,
        nodePayoutScriptHex: node.payoutScriptHex,
      });
    }
    await mine();
    for (let round = 0; ; round += 1) {
      const statuses = await Promise.all(nodes.map(getStatus));
      if (statuses.every((status) => status?.digest?.state === "ready" && status.stats?.validNodeCount === 2)) break;
      if (round >= 20) throw new Error(`DIGESTs not accepted: ${JSON.stringify(statuses.map((s) => s?.digest))}`);
      await sleep(3_000);
      await carryMempool(b, a);
      await mine();
    }
    const settle = async () => {
      const height = await a.rpc.call("getblockcount");
      for (const node of nodes) await waitForStatus(node, (status) => status.height === height);
      // Two polls: the bookkeeping of the poll that applied the block has then finished.
      await sleep(2_500);
    };
    await settle();

    await run({
      t,
      workspace,
      credentialsPath,
      a,
      b,
      nodes,
      notes,
      commitments,
      mine,
      settle,
      stakeNote,
      minerRpc,
      walletScriptHex,
    });
  } catch (error) {
    for (const node of nodes) t.diagnostic(`node ${node.name} stderr: ${node.stderr?.slice(-3_000)}`);
    throw error;
  } finally {
    for (const node of nodes) {
      await stopChild(node.process);
      node.proxy.server.close();
      node.proxy.server.closeAllConnections();
      await stopChild(node.bitcoind.process);
    }
    await rm(workspace, { recursive: true, force: true });
  }
}

async function startChain({ name, index, workspace, credentialsPath }) {
  const datadir = join(workspace, `bitcoin-${name}`);
  await mkdir(datadir);
  const rpcPort = await freePort();
  const bitcoindOptions = { bitcoindPath, datadir, rpcPort, user: RPC_USER, password: RPC_PASSWORD };
  const bitcoind = await startRegtestBitcoind(bitcoindOptions);
  const chainUrl = `http://127.0.0.1:${rpcPort}`;
  return {
    name,
    index,
    bitcoind,
    bitcoindOptions,
    chainUrl,
    proxy: await startRpcProxy(rpcPort),
    rpc: createBitcoindRpc({ url: chainUrl, credentialsPath }),
    walletRpc: createBitcoindRpc({ url: `${chainUrl}/wallet/${name}`, credentialsPath }),
    signSecretHex: String(31 + index).repeat(32),
    payoutScriptHex: `0014${String(60 + index).repeat(20)}`,
  };
}

// The node talks to bitcoind through this proxy, which can refuse every transaction that carries a payload.
async function startRpcProxy(rpcPort) {
  const proxy = { refuseReveals: false };
  proxy.server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString("utf8");
    if (proxy.refuseReveals && body.includes('"sendrawtransaction"') && body.includes("ac0063")) {
      const { id } = JSON.parse(body);
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ result: null, error: { code: -26, message: "refused by the test" }, id }));
      return;
    }
    const answer = await fetch(`http://127.0.0.1:${rpcPort}${request.url}`, {
      method: "POST",
      headers: { authorization: request.headers.authorization, "content-type": "application/json" },
      body,
    }).catch(() => null);
    if (!answer) return void response.destroy();
    response.writeHead(answer.status, { "content-type": "application/json" });
    response.end(Buffer.from(await answer.arrayBuffer()));
  });
  await new Promise((resolve) => proxy.server.listen(0, "127.0.0.1", resolve));
  proxy.port = proxy.server.address().port;
  return proxy;
}

async function prepareNode({ node, workspace, credentialsPath, commitments, totalAtomic }) {
  const file = (name) => join(workspace, `${name}-${node.name}`);
  await writeFile(file("sign-key"), `${node.signSecretHex}\n`, { mode: 0o600 });
  await writeFile(file("carrier-index"), "zsat-relay-carrier-index-v1\nnext_index=0\n", { mode: 0o600 });
  node.journalPath = file("quotes");
  const apiPort = await freePort();
  node.apiUrl = `http://127.0.0.1:${apiPort}`;
  node.env = {
    ...process.env,
    ZSAT_NETWORK: "regtest",
    ZSAT_CONFIG: new URL("../config.json", import.meta.url).pathname,
    ZSAT_POLL_SECONDS: "1",
    ZSAT_API_PORT: String(apiPort),
    ZSAT_API_HOST: "127.0.0.1",
    ZSAT_BITCOIND_RPC_URL: `http://127.0.0.1:${node.proxy.port}/wallet/${node.name}`,
    ZSAT_BITCOIND_CREDENTIALS: credentialsPath,
    ZSAT_RELAY_ENABLED: "true",
    ZSAT_RELAY_NODE_PAYOUT_SCRIPT_HEX: node.payoutScriptHex,
    ZSAT_RELAY_QUOTES_FILE: node.journalPath,
    ZSAT_RELAY_CARRIER_SEED_HEX: String(42 + node.index).repeat(32),
    ZSAT_RELAY_CARRIER_INDEX_FILE: file("carrier-index"),
    ZSAT_NODE_SIGN_KEY_FILE: file("sign-key"),
    ZSAT_DIGEST_STATE_FILE: file("digest-state"),
    ZSAT_TEST_NOTE_COMMITMENTS: commitments.join(","),
    ZSAT_TEST_NOTE_VALUE_ATOMIC: totalAtomic.toString(),
    ZSAT_TEST_MINTED_SHARES: String(totalAtomic / ATOMIC_PER_SHARE),
  };
}

function startNodeProcess(node, release = releaseRoot) {
  node.stderr = "";
  node.process = spawn(
    process.execPath,
    [
      "--experimental-loader",
      new URL("./helpers/presign-forwarding-regtest-loader.mjs", import.meta.url).pathname,
      join(release, "node-api", "main.mjs"),
    ],
    { cwd: release, env: node.env, stdio: ["ignore", "ignore", "pipe"] },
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
    if (node.process.exitCode !== null) throw new Error(`node ${node.name} exited; stderr: ${node.stderr}`);
    last = await getStatus(node);
    if (last && predicate(last)) return last;
    await sleep(500);
  }
  throw new Error(`node ${node.name} status never matched: ${JSON.stringify(last)?.slice(0, 2_000)}`);
}

async function post(node, path, body) {
  const response = await fetch(`${node.apiUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

// Hands every unconfirmed transaction of one chain to the other, parents first.
async function carryMempool(from, to) {
  const entries = Object.entries(await from.rpc.call("getrawmempool", [true]));
  const known = new Set(await to.rpc.call("getrawmempool"));
  entries.sort(([, left], [, right]) => left.ancestorcount - right.ancestorcount);
  for (const [txid] of entries) {
    if (known.has(txid)) continue;
    await to.rpc.call("sendrawtransaction", [await from.rpc.call("getrawtransaction", [txid])]);
  }
}

async function balanceSats(node) {
  const { mine } = await node.walletRpc.call("getbalances", [], { exactNumbers: true });
  return btcToSats(mine.trusted) + btcToSats(mine.untrusted_pending);
}

const journalOf = async (node) => JSON.parse(await readFile(node.journalPath, "utf8"));

function quoteRequest(nullifiers) {
  return createPrivateRelayQuoteRequest({
    operation: "TRANSFER",
    outputs: [{ scriptHex: P2A_MARKER_SCRIPT_HEX, amountSats: P2A_MARKER_SATS.toString() }],
    nullifiers,
  });
}

// A TRANSFER of the note to its owner that names the node as its relay.
function transferProof({ node, note, commitments, ...extra }) {
  const build = new URL("../build/transfer2x2-referral/", import.meta.url).pathname;
  return createKnownNoteSpendProof({
    note: note.note,
    spendSecret: note.spendSecret,
    seedHex: String(52 + node.index).repeat(32),
    changeViewKeyIndex: 1,
    leafCommitments: commitments,
    configPath: new URL("../config.json", import.meta.url).pathname,
    wasmPath: join(build, "transfer2x2-referral_js", "transfer2x2-referral.wasm"),
    zkeyPath: join(build, "transfer2x2-referral-local-test.zkey"),
    relayNodePayoutScriptHex: node.payoutScriptHex,
    ...extra,
  });
}

// The same note quoted and proven for both nodes, as a wallet that tries two nodes at once would do.
async function draftsOfOneNote({ nodes, note, commitments }) {
  const proofFor = (node, extra) => transferProof({ node, note, commitments, ...extra });
  const { nullifiers } = await proofFor(nodes[0], { creditsSpent: 0 });
  const drafts = {};
  for (const node of nodes) {
    const response = await post(node, "/relay/quote", quoteRequest(nullifiers));
    assert.equal(response.status, 200, `node ${node.name}: ${JSON.stringify(response.body)}`);
    const quote = response.body;
    const proof = await proofFor(node, {
      extraOutputs: quote.reveal.outputs.slice(1).map(({ amountSats, scriptHex }) => ({
        sats: Number(BigInt(amountSats)),
        scriptHex,
      })),
      creditsSpent: Number(quote.requiredVouchers),
    });
    assert.deepEqual(proof.nullifiers, nullifiers);
    drafts[node.name] = createPrivateRelaySubmitDraft({
      quote,
      payload: decodeCanonicalBinaryPayload(Buffer.from(proof.payloadHex, "hex"), "TRANSFER"),
      payloadHex: proof.payloadHex,
      outputs: quote.reveal.outputs,
      creditsSpent: proof.creditsSpent,
      commitVsize: quote.commit.vsize,
      revealVsize: quote.reveal.vsize,
      nowMs: Date.now(),
    });
  }
  return drafts;
}

// The same LIST of one lot, quoted and proven for both nodes.
async function listDraftsOfOneNote({ nodes, note, commitments, workspace }) {
  const build = new URL("../build/transfer2x2-referral/", import.meta.url).pathname;
  const proofFiles = {
    configPath: new URL("../config.json", import.meta.url).pathname,
    chainReportPath: join(workspace, "empty-chain-report.json"),
    fixtureDir: workspace,
    sourceMintKeysPath: join(workspace, "listing-keys.json"),
    wasmPath: join(build, "transfer2x2-referral_js", "transfer2x2-referral.wasm"),
    zkeyPath: join(build, "transfer2x2-referral-local-test.zkey"),
    verificationKeyPath: join(build, "verification_key.json"),
    additionalPriorCommitments: commitments,
    priorTransferPaths: [],
  };
  await writeFile(proofFiles.chainReportPath, JSON.stringify({ cases: [] }));
  await writeFile(proofFiles.sourceMintKeysPath, JSON.stringify({ buyerSpendSecret: note.spendSecret }));
  const { market } = await (await fetch(`${nodes[0].apiUrl}/status-view`)).json();
  const anchorSigningPubKeyHex = Buffer.from(schnorr.getPublicKey(new Uint8Array(32).fill(23))).toString("hex");
  const baseOutputs = [
    { scriptHex: `5120${anchorSigningPubKeyHex}`, amountSats: ANCHOR_REFUND_SATS_PER_SHARE.toString() },
    { scriptHex: P2A_MARKER_SCRIPT_HEX, amountSats: P2A_MARKER_SATS.toString() },
  ];
  const proofFor = (node, outputs, creditsSpent) =>
    createListingSpendProof({
      ...proofFiles,
      request: {
        operation: "LIST",
        shareTableAtomic: [LOT_VALUE_ATOMIC],
        sharePricesSats: [market.currentPrice],
        currentPrice: market.currentPrice,
        refHeight: market.currentRefHeight,
        rulesVersion: 1,
        outputs: outputs.map(({ scriptHex, amountSats }) => ({ scriptHex, sats: Number(amountSats) })),
        creditsSpent,
        seedHex: String(52 + node.index).repeat(32),
        changeViewKeyIndex: 2,
        refundViewKeyIndex: 3,
        spendSecretOverride: note.spendSecret,
        spendOwnerPkOverride: note.note.ownerPk,
        spendNoteOverride: note.note,
        spendAdditionalIndex: commitments.indexOf(note.commitment),
        ...(creditsSpent > 0 ? { relayNodePayoutScriptHex: node.payoutScriptHex } : {}),
        anchorSigningPubKeyHex,
      },
    });
  const { nullifiers } = await proofFor(nodes[0], baseOutputs, 0);
  const request = createPrivateRelayQuoteRequest({ operation: "LIST", outputs: baseOutputs, lotCount: 1, nullifiers });
  const drafts = {};
  for (const node of nodes) {
    const { status, body: quote } = await post(node, "/relay/quote", request);
    assert.equal(status, 200, `node ${node.name}: ${JSON.stringify(quote)}`);
    const { payload } = await proofFor(node, quote.reveal.outputs, Number(quote.requiredVouchers));
    assert.deepEqual(payload.listingProof.nullifiers, nullifiers);
    drafts[node.name] = createPrivateRelaySubmitDraft({
      quote,
      payload: decodeMarketPayloadBrowser(Buffer.from(payload.payloadHex, "hex")),
      payloadHex: payload.payloadHex,
      outputs: quote.reveal.outputs,
      creditsSpent: payload.creditsSpent,
      commitVsize: quote.commit.vsize,
      revealVsize: quote.reveal.vsize,
      nowMs: Date.now(),
    });
  }
  return drafts;
}
