import { assertRegtestLockHeld } from "./helpers/regtest-lock-guard.mjs";
import { createBitcoinRpc } from "./lib/bitcoin-rpc.mjs";
import { regtestRuleState } from "./lib/regtest-rule-state.mjs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { base58check } from "@scure/base";
import { sha256 } from "@noble/hashes/sha2.js";
import config from "../config.json" with { type: "json" };
import { buildMint, finalize } from "../wallet-api/index.mjs";
import { setWalletNetwork } from "../wallet-api/wallet-network.mjs";
import { replayMintBlocks } from "../src/mint-replay.mjs";
import { pubSchnorr } from "@scure/btc-signer/utils.js";
import { referralCodeFromTestSecrets } from "./lib/referrer-address.mjs";
import { signPsbtWithKeys } from "./lib/sign-psbt.mjs";
import { writeJsonFixture } from "./lib/fixture-json.mjs";

// The referrer's keys are fixed test values; the payer only sees the resulting public address.
const referrerAddress = await referralCodeFromTestSecrets(config.protocol.network, "71", "44".repeat(32));
const root = resolve(new URL("..", import.meta.url).pathname);
const fixtureDir = resolve(root, "fixtures/fresh-chain-mini/mint-api");
const port = 27000 + Math.floor(Math.random() * 9000),
  p2p = port + 1;
const datadir = await mkdtemp(join(tmpdir(), "z1-wallet-mint-"));
assertRegtestLockHeld();
const proc = spawn(
  process.env.BITCOIND ?? "/opt/homebrew/bin/bitcoind",
  [
    "-regtest",
    `-datadir=${datadir}`,
    "-server=1",
    "-txindex=1",
    "-persistmempool=0",
    "-fallbackfee=0.0002",
    `-rpcport=${port}`,
    `-port=${p2p}`,
  ],
  { stdio: "ignore" },
);
const cookiePath = join(datadir, "regtest", ".cookie");
const rpc = createBitcoinRpc({
  rpcPort: port,
  cookiePath,
  requestId: "z1-wallet-mint",
});
const secret = (n) => {
  const key = new Uint8Array(32);
  key[31] = n;
  return key;
};
const wifFor = (key) => base58check(sha256).encode(Uint8Array.from([0xef, ...key, 1]));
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
  if (!ready) throw new Error("isolated bitcoind RPC did not start");
  await rpc("createwallet", ["z1-api"]);
  const fundingSecret = secret(19),
    carrierSecret = secret(37),
    wif = wifFor(fundingSecret);
  const info = await rpc("getdescriptorinfo", [`wpkh(${wif})`]);
  const descriptor = `wpkh(${wif})#${info.checksum}`;
  const imported = await rpc(
    "importdescriptors",
    [[{ desc: descriptor, timestamp: "now", active: false, label: "wallet-api-mint" }]],
    "z1-api",
  );
  const [address] = await rpc("deriveaddresses", [descriptor]);
  if (!imported?.[0]?.success) throw new Error(`descriptor import failed: ${JSON.stringify(imported)}`);
  await rpc("generatetoaddress", [102, address]);
  const asUtxo = (coin) => ({
    txid: coin.txid,
    index: coin.vout,
    scriptHex: coin.scriptPubKey,
    amountSats: String(Math.round(coin.amount * 1e8)),
  });
  setWalletNetwork("regtest");
  const mintCases = [];
  let mintedShares = 0;
  for (let minter = 0; minter < Number(process.env.MINTERS ?? 5); minter++) {
    const coins = (await rpc("listunspent", [1, 9999999, [], true, { minimumAmount: 0.001 }], "z1-api")).sort(
      (a, b) => b.amount - a.amount,
    );
    const requiredCoinCount = minter === 0 ? 1 : 2;
    if (coins.length < requiredCoinCount) {
      throw new Error(`minter ${minter}: expected ${requiredCoinCount} confirmed funding UTXOs; found ${coins.length}`);
    }
    const draft = await buildMint({
      mintKeyIndex: minter,
      walletSeedHex: "42".repeat(32),
      requestedShares: 1,
      fundingUtxos: minter === 0 ? [] : [asUtxo(coins[0])],
      carrierFundingUtxo: asUtxo(coins[minter === 0 ? 0 : 1]),
      carrierSigningPubKeyHex: Buffer.from(pubSchnorr(carrierSecret)).toString("hex"),
      feeRateSatVb: 1,
      statusView: { ...regtestRuleState(), config, height: await rpc("getblockcount"), mint: { mintedShares } },
      ...(minter > 0 ? { referrerAddress } : {}),
    });
    const signed = draft.psbts.map((psbt, index) =>
      signPsbtWithKeys(psbt, index === 0 ? [fundingSecret] : [fundingSecret, carrierSecret]),
    );
    const raws = finalize(signed);
    const commitTxid = await rpc("sendrawtransaction", [raws[0].rawTransactionHex]);
    const commitBlock = (await rpc("generatetoaddress", [1, address]))[0];
    const accept = (await rpc("testmempoolaccept", [[raws[1].rawTransactionHex]]))[0];
    if (!accept.allowed) throw new Error(`minter ${minter} MINT reveal rejected: ${JSON.stringify(accept)}`);
    const revealTxid = await rpc("sendrawtransaction", [raws[1].rawTransactionHex]);
    const revealBlock = (await rpc("generatetoaddress", [1, address]))[0];
    mintCases.push({
      minter,
      draft,
      raws,
      commitTxid,
      commitBlock,
      revealTxid,
      revealBlock,
      mempoolAccepted: accept.allowed,
    });
    mintedShares += draft.payload.requestedShares;
  }
  await mkdir(fixtureDir, { recursive: true });
  const count = await rpc("getblockcount");
  const blocks = [];
  for (let height = 0; height <= count; height++) {
    const hash = await rpc("getblockhash", [height]);
    const rawHex = await rpc("getblock", [hash, 0]);
    const path = join(fixtureDir, `chain-${String(height).padStart(6, "0")}.bin`);
    await writeFile(path, Buffer.from(rawHex, "hex"));
    blocks.push({ height, path });
  }
  const replay = await replayMintBlocks({ blockFiles: blocks, configPath: resolve(root, "config.json") });
  const checkpoints = [];
  for (const item of mintCases) {
    const revealHeight = (await rpc("getblockheader", [item.revealBlock])).height;
    const prefixReplay = await replayMintBlocks({
      blockFiles: blocks.filter((block) => block.height <= revealHeight),
      configPath: resolve(root, "config.json"),
    });
    const mintReplay = prefixReplay.transactions.find((row) => row.txid === item.revealTxid);
    if (!mintReplay?.accepted)
      throw new Error(`minter ${item.minter} raw-block replay rejected wallet-api MINT: ${JSON.stringify(mintReplay)}`);
    if (item.commitTxid === item.revealTxid || !item.commitBlock || !item.revealBlock)
      throw new Error(`minter ${item.minter} commit/reveal confirmation linkage failed`);
    checkpoints.push({
      minter: item.minter,
      commitTxid: item.commitTxid,
      revealTxid: item.revealTxid,
      revealHeight,
      validatorReplayAccepted: mintReplay.accepted,
      stateRoot: prefixReplay.state_root,
      payloadBytes: Buffer.from(item.draft.payloadHex, "hex").length,
      commitVsize: item.raws[0].vsize,
      revealVsize: item.raws[1].vsize,
      coreMempoolAcceptance: item.mempoolAccepted,
    });
  }
  const report = {
    status: "passed",
    network: "isolated Bitcoin Core regtest only",
    core: (await rpc("getnetworkinfo")).subversion,
    minterCount: mintCases.length,
    checkpoints,
    validatorReplayAccepted: checkpoints.every((item) => item.validatorReplayAccepted),
    replayStateRoot: replay.state_root,
    rawBlockCount: blocks.length,
    rawBlockDir: fixtureDir,
  };
  await writeJsonFixture(join(fixtureDir, "mint-api-report.json"), report);
  console.log(JSON.stringify(report, null, 2));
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
