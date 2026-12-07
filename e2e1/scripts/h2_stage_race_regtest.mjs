import { createBitcoinRpc } from "./lib/bitcoin-rpc.mjs";
import { regtestRuleState } from "./lib/regtest-rule-state.mjs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { base58check } from "@scure/base";
import { sha256 } from "@noble/hashes/sha2.js";
import { pubSchnorr } from "@scure/btc-signer/utils.js";
import { Transaction } from "@scure/btc-signer";
import { buildMint, finalize, setWalletNetwork } from "../wallet-api/index.mjs";
import { replayMintChain } from "../src/mint-chain-replay.mjs";
import { quoteMintPayment } from "../src/mint-pricing.mjs";
import {
  ATOMIC_PER_SHARE,
  MAX_MINT_SHARES_PER_TX,
  MINT_STAGE_SHARES,
  MINT_TOTAL_SHARES,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { allocateMintPayment } from "../../packages/zsat-core/src/rules/mint-pricing.mjs";
import { assertRegtestLockHeld } from "./helpers/regtest-lock-guard.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fixtureDir = resolve(root, "fixtures/h2/stage-race");
const RACE_STAGE_INDEX = 10;
const RACE_REQUESTED_SHARES = 2;
const STAGE_BOUNDARY_SHARES = MINT_STAGE_SHARES * RACE_STAGE_INDEX;
const SHARES_BEFORE_RACE = STAGE_BOUNDARY_SHARES - RACE_REQUESTED_SHARES;
const FULL_PREFILL_TRANSACTIONS = Math.floor(SHARES_BEFORE_RACE / MAX_MINT_SHARES_PER_TX);
const FINAL_PREFILL_SHARES = SHARES_BEFORE_RACE % MAX_MINT_SHARES_PER_TX;
const PREFILL_TRANSACTION_COUNT = FULL_PREFILL_TRANSACTIONS + (FINAL_PREFILL_SHARES > 0 ? 1 : 0);
const SHARES_AFTER_RACE = STAGE_BOUNDARY_SHARES + 1;
await rm(fixtureDir, { recursive: true, force: true });
await mkdir(fixtureDir, { recursive: true });
const port = 38500 + Math.floor(Math.random() * 1000),
  p2p = port + 1,
  datadir = await mkdtemp(join(tmpdir(), "z1-h2-stage-"));
const bitcoindPath = process.env.BITCOIND ?? "/opt/homebrew/bin/bitcoind";
assertRegtestLockHeld();
const bitcoindArgs = [
  "-regtest",
  `-datadir=${datadir}`,
  "-server=1",
  "-txindex=1",
  "-persistmempool=0",
  "-walletbroadcast=0",
  "-fallbackfee=0.0002",
  `-rpcport=${port}`,
  `-port=${p2p}`,
];
let proc = spawn(bitcoindPath, bitcoindArgs, { stdio: "ignore" });
const cookiePath = join(datadir, "regtest", ".cookie");
const rpc = createBitcoinRpc({
  rpcPort: port,
  cookiePath,
  requestId: "z1-h2-stage-race",
});
// Builders take destinations from the wallet's own network (W4); this chain is regtest.
setWalletNetwork("regtest");

const secret = (n) => {
  const key = new Uint8Array(32);
  key[31] = n;
  return key;
};
const wifFor = (key) => base58check(sha256).encode(Uint8Array.from([0xef, ...key, 1]));
const asUtxo = (coin) => ({
  txid: coin.txid,
  index: coin.vout,
  scriptHex: coin.scriptPubKey,
  amountSats: String(Math.round(coin.amount * 1e8)),
});
const signDraft = (draft, fundingSecret) => {
  const signIfPresent = (tx, key) => {
    try {
      tx.sign(key);
    } catch (error) {
      if (error.message !== "No inputs signed") throw error;
    }
  };
  return draft.psbts.map((psbt, i) => {
    const tx = Transaction.fromPSBT(Uint8Array.from(Buffer.from(psbt, "base64")));
    signIfPresent(tx, i === 0 ? secret(19) : fundingSecret);
    if (i !== 0) signIfPresent(tx, secret(37));
    return Buffer.from(tx.toPSBT()).toString("base64");
  });
};
const finalizeDraft = (draft, fundingSecret) => finalize(signDraft(draft, fundingSecret));
const snapshot = async () => {
  const count = await rpc("getblockcount"),
    files = [];
  for (const name of await readdir(fixtureDir))
    if (/^chain-\d{6}\.bin$/.test(name)) await rm(join(fixtureDir, name), { force: true });
  for (let height = 0; height <= count; height++) {
    const hash = await rpc("getblockhash", [height]),
      raw = await rpc("getblock", [hash, 0]),
      path = join(fixtureDir, `chain-${String(height).padStart(6, "0")}.bin`);
    await writeFile(path, Buffer.from(raw, "hex"));
    files.push({ height, path });
  }
  return files;
};
const signBroadcastMined = async (draft, label, commitOnly = false) => {
  const raws = finalizeDraft(draft, secret(19));
  const commitRaw = raws[0].rawTransactionHex,
    revealRaw = raws[1].rawTransactionHex;
  const commitTxid = await rpc("sendrawtransaction", [commitRaw]);
  const commitBlock = (await rpc("generatetoaddress", [1, minerAddress]))[0];
  if (commitOnly)
    return {
      commitTxid,
      commitBlock,
      revealRaw,
      revealTxid: raws[1].txid,
      commitInputs: Transaction.fromRaw(Uint8Array.from(Buffer.from(commitRaw, "hex"))).inputs,
    };
  const accepted = (await rpc("testmempoolaccept", [[revealRaw]]))[0];
  if (!accepted.allowed) {
    const reveal = Transaction.fromRaw(Uint8Array.from(Buffer.from(revealRaw, "hex")));
    const parent = await rpc("getrawtransaction", [commitTxid, true]);
    const commitVouts = parent.vout.map((output) => ({
      n: output.n,
      value: output.value,
      script: output.scriptPubKey.hex,
    }));
    const revealInputs = reveal.inputs.map((input) => ({ txid: input.txid, index: input.index }));
    throw new Error(
      `${label} rejected by mempool: ${JSON.stringify({
        accepted,
        commitTxid,
        commitBlock,
        commitVouts,
        revealInputs,
      })}`,
    );
  }
  const revealTxid = await rpc("sendrawtransaction", [revealRaw]);
  const revealBlock = (await rpc("generatetoaddress", [1, minerAddress]))[0];
  return { commitTxid, commitBlock, revealTxid, revealBlock, accepted: true, raws };
};
const restartCore = async () => {
  try {
    await rpc("stop");
  } catch {}
  if (proc.exitCode === null)
    await new Promise((done) => {
      const timer = setTimeout(done, 10000);
      proc.once("exit", () => {
        clearTimeout(timer);
        done();
      });
    });
  proc = spawn(bitcoindPath, bitcoindArgs, { stdio: "ignore" });
  let ready = false;
  for (let i = 0; i < 240; i++) {
    try {
      await rpc("getblockcount");
      ready = true;
      break;
    } catch {
      await delay(250);
    }
  }
  if (!ready) throw new Error("H2 stage reorg Core restart timed out");
  try {
    await rpc("loadwallet", ["z1-h2-stage"]);
  } catch (error) {
    if (!String(error.message).includes("already loaded")) throw error;
  }
};
const poseidon = await (await import("circomlibjs")).buildPoseidon();
const ownerId = (n) => poseidon.F.toObject(poseidon([BigInt(n)])).toString();
let minerAddress;
try {
  let ready = false;
  for (let i = 0; i < 240; i++) {
    try {
      await rpc("getblockcount");
      ready = true;
      break;
    } catch {
      await delay(250);
    }
  }
  if (!ready) throw new Error("isolated Core regtest did not start");
  await rpc("createwallet", ["z1-h2-stage"]);
  const fundingSecret = secret(19),
    wif = wifFor(fundingSecret),
    descInfo = await rpc("getdescriptorinfo", [`wpkh(${wif})`]),
    descriptor = `wpkh(${wif})#${descInfo.checksum}`;
  const imported = await rpc(
    "importdescriptors",
    [[{ desc: descriptor, timestamp: "now", active: false, label: "h2-stage-funding" }]],
    "z1-h2-stage",
  );
  if (!imported?.[0]?.success) throw new Error(`funding descriptor import failed: ${JSON.stringify(imported)}`);
  [minerAddress] = await rpc("deriveaddresses", [descriptor]);
  await rpc("generatetoaddress", [120, minerAddress]);
  const fundingScript = (await rpc("getaddressinfo", [minerAddress], "z1-h2-stage")).scriptPubKey;
  const reservedOutpoints = new Set();
  const confirmedCoins = async (count) => {
    const rows = await rpc("listunspent", [1, 9999999, [], true, { minimumAmount: 0.001 }], "z1-h2-stage");
    const found = rows
      .filter(
        (row) =>
          row.scriptPubKey.toLowerCase() === fundingScript.toLowerCase() &&
          !reservedOutpoints.has(`${row.txid}:${row.vout}`),
      )
      .sort((a, b) => b.amount - a.amount);
    if (found.length < count)
      throw new Error(`need ${count} confirmed, unreserved funding UTXOs; found ${found.length}`);
    return found.slice(0, count);
  };
  const config = JSON.parse(await readFile(resolve(root, "config.json"), "utf8"));
  config.mint.max_shares = MINT_TOTAL_SHARES;
  config.mint.max_transaction_shares = MAX_MINT_SHARES_PER_TX;
  config.referral.no_referrer_reward_owner_id = ownerId(56);
  const firstRacePaymentSats = quoteMintPayment(RACE_REQUESTED_SHARES, SHARES_BEFORE_RACE, config.mint);
  // Fractional allocation (ENCODING.md 08a3-A6): the second reveal spends its whole payment on atomic units past the
  // boundary at the next stage price; only the sats left after the ceiling charge are overpayment.
  const expectedRaceOverpaymentSats = allocateMintPayment(
    firstRacePaymentSats,
    BigInt(RACE_REQUESTED_SHARES) * ATOMIC_PER_SHARE,
    BigInt(STAGE_BOUNDARY_SHARES) * ATOMIC_PER_SHARE,
    config.mint,
  ).overpaymentSats;
  const configPath = join(fixtureDir, "config-h2-stage.json");
  await writeFile(configPath, JSON.stringify(config, null, 2) + "\n");
  let mintedShares = 0;
  const prior = [];
  for (let i = 0; i < PREFILL_TRANSACTION_COUNT; i++) {
    const requestedShares = i < FULL_PREFILL_TRANSACTIONS ? MAX_MINT_SHARES_PER_TX : FINAL_PREFILL_SHARES;
    const coins = await confirmedCoins(2),
      draft = await buildMint({
        // Seed-derived MINT keys (W3): one wallet seed per minter and a fresh key index per MINT.
        mintKeyIndex: i,
        requestedShares,
        fundingUtxos: [asUtxo(coins[0])],
        carrierFundingUtxo: asUtxo(coins[1]),
        carrierSigningPubKeyHex: Buffer.from(pubSchnorr(secret(37))).toString("hex"),
        feeRateSatVb: 1,
        statusView: { ...regtestRuleState(), config, height: await rpc("getblockcount"), mint: { mintedShares } },
        walletSeedHex: Buffer.from(secret(50)).toString("hex"),
      });
    const mined = await signBroadcastMined(draft, `prefill ${i}`);
    prior.push(mined);
    mintedShares += requestedShares;
  }
  if (mintedShares !== SHARES_BEFORE_RACE) {
    throw new Error(`stage-race prefill ended at ${mintedShares}, expected ${SHARES_BEFORE_RACE} shares`);
  }
  const raceDrafts = [],
    race = [];
  for (const buyer of ["51", "52"]) {
    const coins = await confirmedCoins(2);
    for (const coin of coins) reservedOutpoints.add(`${coin.txid}:${coin.vout}`);
    const draft = await buildMint({
      // The wallet tracks used MINT key indexes per process, so each race buyer takes its own.
      mintKeyIndex: 1000 + Number(buyer),
      requestedShares: RACE_REQUESTED_SHARES,
      fundingUtxos: [asUtxo(coins[0])],
      carrierFundingUtxo: asUtxo(coins[1]),
      carrierSigningPubKeyHex: Buffer.from(pubSchnorr(secret(37))).toString("hex"),
      feeRateSatVb: 1,
      statusView: {
        ...regtestRuleState(),
        config,
        height: await rpc("getblockcount"),
        mint: { mintedShares: SHARES_BEFORE_RACE },
      },
      walletSeedHex: Buffer.from(secret(Number(buyer))).toString("hex"),
    });
    raceDrafts.push(draft);
    race.push(await signBroadcastMined(draft, `stage-race ${race.length}`, true));
  }
  const results = [];
  for (let i = 0; i < race.length; i++) {
    const accept = (await rpc("testmempoolaccept", [[race[i].revealRaw]]))[0];
    if (!accept.allowed) throw new Error(`stage-race reveal ${i} rejected: ${JSON.stringify(accept)}`);
    await rpc("sendrawtransaction", [race[i].revealRaw]);
  }
  const raceBlockHash = (await rpc("generatetoaddress", [1, minerAddress]))[0],
    raceBlock = await rpc("getblock", [raceBlockHash, 2]);
  const raceTxids = race.map((row) => row.revealTxid);
  const indexes = raceTxids.map((txid) => raceBlock.tx.findIndex((tx) => tx.txid === txid));
  if (indexes.some((index) => index < 0) || indexes[0] === indexes[1])
    throw new Error(`race reveals were not mined in the same block: ${JSON.stringify(indexes)}`);
  let files = await snapshot(),
    replay = await replayMintChain({ blockFiles: files, configPath });
  for (let i = 0; i < race.length; i++) {
    const row = replay.transactions.find((tx) => tx.txid === race[i].revealTxid);
    if (!row?.accepted) throw new Error(`stage-race MINT ${i} failed replay: ${JSON.stringify(row)}`);
    results.push({
      txid: row.txid,
      txIndex: indexes[i],
      requestedShares: 2,
      allocatedShares: row.shares,
      overpaymentSats: row.overpayment_sats,
      paymentSats: raceDrafts[i].decodedPayload.paymentSats,
    });
  }
  const orderedResults = [...results].sort((a, b) => a.txIndex - b.txIndex);
  if (
    replay.state.mintedShares !== SHARES_AFTER_RACE ||
    orderedResults[0].allocatedShares !== RACE_REQUESTED_SHARES ||
    orderedResults[1].allocatedShares !== 1 ||
    String(orderedResults[1].overpaymentSats) !== String(expectedRaceOverpaymentSats)
  )
    throw new Error(
      `unexpected boundary allocation: ${JSON.stringify({ mintedShares: replay.state.mintedShares, results })}`,
    );
  const oldRoot = replay.stateRoot,
    oldRaceTip = await rpc("getblockcount"),
    commonAncestorHeight = oldRaceTip - 1;
  await rpc("invalidateblock", [raceBlockHash]);
  if ((await rpc("getblockcount")) !== commonAncestorHeight)
    throw new Error(
      `invalidating the old ${STAGE_BOUNDARY_SHARES}-share boundary block did not return to its common ancestor`,
    );
  await restartCore();
  files = await snapshot();
  const rollback = await replayMintChain({ blockFiles: files, configPath });
  if (rollback.state.mintedShares !== SHARES_BEFORE_RACE || rollback.stateRoot === oldRoot) {
    throw new Error(
      `${STAGE_BOUNDARY_SHARES}-share boundary rollback did not restore ${SHARES_BEFORE_RACE} pre-race shares`,
    );
  }
  // Mine the reveals in the reverse of their order in the invalidated block, so the other reveal wins the boundary.
  // A fixed order made the replacement identical to the old branch (same state root) whenever Core had mined race[0]
  // first.
  const originalFirst = indexes[0] < indexes[1] ? 0 : 1;
  const replacementOrder = [1 - originalFirst, originalFirst];
  const replacementResults = [];
  for (const i of replacementOrder) {
    const accept = (await rpc("testmempoolaccept", [[race[i].revealRaw]]))[0];
    if (!accept.allowed) throw new Error(`replacement boundary reveal ${i} rejected: ${JSON.stringify(accept)}`);
    await rpc("sendrawtransaction", [race[i].revealRaw]);
    const hash = (await rpc("generatetoaddress", [1, minerAddress]))[0];
    replacementResults.push({ txid: race[i].revealTxid, height: (await rpc("getblockheader", [hash])).height });
  }
  files = await snapshot();
  replay = await replayMintChain({ blockFiles: files, configPath });
  const reorgAllocations = replacementOrder.map((i) =>
    replay.transactions.find((tx) => tx.txid === race[i].revealTxid),
  );
  if (
    replay.state.mintedShares !== SHARES_AFTER_RACE ||
    reorgAllocations[0]?.shares !== RACE_REQUESTED_SHARES ||
    reorgAllocations[1]?.shares !== 1 ||
    replay.stateRoot === oldRoot
  )
    throw new Error(
      `replacement branch failed to replay across share ${STAGE_BOUNDARY_SHARES}: ${JSON.stringify(reorgAllocations)}`,
    );
  const replayArgs = [
    "src/mint-chain-replay.mjs",
    "--config",
    configPath,
    ...files.flatMap((file) => ["--block", String(file.height), file.path]),
  ];
  const independentRoots = [];
  for (let i = 0; i < 3; i++) {
    const stdout = execFileSync(process.execPath, replayArgs, {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    });
    independentRoots.push(JSON.parse(stdout).stateRoot);
  }
  if (independentRoots.some((rootHash) => rootHash !== replay.stateRoot))
    throw new Error(`independent raw-block replay roots mismatch: ${JSON.stringify(independentRoots)}`);
  const report = {
    status: "PASS",
    network: "isolated Bitcoin Core regtest only",
    core: (await rpc("getnetworkinfo")).subversion,
    scenario: [
      `same-block MINT race over shares ${STAGE_BOUNDARY_SHARES}/${SHARES_AFTER_RACE} followed by a raw Core reorg; `,
      `replacement branch replays the ${STAGE_BOUNDARY_SHARES}-share stage boundary in opposite transaction order`,
    ].join(""),
    prefill: { transactions: prior.length, shares: mintedShares },
    raceBlock: { height: oldRaceTip, txids: raceTxids, txIndexes: indexes, results },
    stageBoundaryReorg: {
      commonAncestorHeight,
      orphanedBlockHash: raceBlockHash,
      orphanedBranchStateRoot: oldRoot,
      rollbackStateRoot: rollback.stateRoot,
      rollbackMintedShares: rollback.state.mintedShares,
      replacementTransactions: replacementResults,
      replacementAllocations: reorgAllocations.map((row) => ({
        txid: row.txid,
        shares: row.shares,
        overpaymentSats: row.overpayment_sats,
      })),
      replacementStateRoot: replay.stateRoot,
      replacementMintedShares: replay.state.mintedShares,
    },
    replay: {
      mintedShares: replay.state.mintedShares,
      stateRoot: replay.stateRoot,
      rawBlockCount: files.length,
      independentProcesses: 3,
      independentRoots,
    },
    expected: [
      `the reorg restores ${SHARES_BEFORE_RACE} shares, then replacement order assigns `,
      `${RACE_REQUESTED_SHARES} shares at the boundary price to the first reveal and the rest of the payment at the `,
      `next stage price to the second (1 whole share), with ${expectedRaceOverpaymentSats} sats overpayment`,
    ].join(""),
  };
  await writeFile(join(fixtureDir, "stage-race-report.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report));
} finally {
  try {
    await rpc("stop");
  } catch {}
  if (proc.exitCode === null)
    await new Promise((resolveExit) => {
      const timer = setTimeout(resolveExit, 5000);
      proc.once("exit", () => {
        clearTimeout(timer);
        resolveExit();
      });
    });
  await rm(datadir, { recursive: true, force: true });
}
