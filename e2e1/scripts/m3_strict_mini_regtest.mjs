import { createBitcoinRpc } from "./lib/bitcoin-rpc.mjs";
import { regtestRuleState } from "./lib/regtest-rule-state.mjs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { base58check } from "@scure/base";
import { sha256 } from "@noble/hashes/sha2.js";
import { buildPoseidon } from "circomlibjs";
import { Transaction } from "@scure/btc-signer";
import { pubSchnorr } from "@scure/btc-signer/utils.js";
import { buildMint, finalize, setWalletNetwork } from "../wallet-api/index.mjs";
import { replayMintChain } from "../src/mint-chain-replay.mjs";
import { M3_STRICT_MINI_TEST_PARAMETERS } from "./m3-strict-mini-test-parameters.mjs";
import { writeMintCheckpoint } from "./m3-strict-mini-checkpoint.mjs";
import { assertRegtestLockHeld } from "./helpers/regtest-lock-guard.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fixtureDir = resolve(process.env.M3_EVIDENCE_DIR ?? join(root, "fixtures/m3-strict-mini-final-v11"));
// Keep each run in a new temporary output directory. Existing fixtures are
// immutable evidence and must never be deleted or overwritten by this runner.
await mkdir(fixtureDir, { recursive: true });
const testKeysPath = join(fixtureDir, "test-keys.json");
try {
  await readFile(testKeysPath);
} catch (error) {
  if (error.code !== "ENOENT") throw error;
  await copyFile(join(root, "fixtures/m3-strict-mini-final-v21/test-keys.json"), testKeysPath);
}
const testKeys = JSON.parse(await readFile(testKeysPath, "utf8")).testOnlyPrivateKeysHex;
const port = M3_STRICT_MINI_TEST_PARAMETERS.rpcPort;
const datadir = resolve(process.env.M3_DATADIR ?? "/tmp/zerosats-m3-strict-mini-final-v11-run5");
await mkdir(datadir, { recursive: true });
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
  `-port=${M3_STRICT_MINI_TEST_PARAMETERS.p2pPort}`,
];
let proc = spawn(bitcoindPath, bitcoindArgs, { stdio: "ignore" });
const vsizeMeasurements = [];
const cookiePath = join(datadir, "regtest", ".cookie");
const rpc = createBitcoinRpc({
  rpcPort: port,
  cookiePath,
  requestId: "z1-fresh-mini",
});
const secret = (keyId) => Uint8Array.from(Buffer.from(testKeys[String(keyId)], "hex"));
const wifFor = (key) => base58check(sha256).encode(Uint8Array.from([0xef, ...key, 1]));
const satsFromBtc = (amountBtc) => {
  const [wholeBtc, fractionalBtc = ""] = String(amountBtc).split(".");
  const fractionalSats = `${fractionalBtc}00000000`.slice(0, 8);
  return BigInt(wholeBtc) * 100_000_000n + BigInt(fractionalSats);
};
const asUtxo = (coin) => ({
  txid: coin.txid,
  index: coin.vout,
  scriptHex: coin.scriptPubKey,
  amountSats: String(satsFromBtc(coin.amount)),
  confirmedHeight: coin.confirmedHeight,
});
const signPair = (draft, fundingSecret, carrierSecret, commitSecret = secret(19), extraSecrets = []) => {
  const signIfPresent = (tx, key) => {
    try {
      tx.sign(key);
    } catch (error) {
      if (error.message !== "No inputs signed") throw error;
    }
  };
  const signed = draft.psbts.map((psbt, i) => {
    const tx = Transaction.fromPSBT(Uint8Array.from(Buffer.from(psbt, "base64")));
    signIfPresent(tx, i === 0 ? commitSecret : fundingSecret);
    if (i !== 0) signIfPresent(tx, carrierSecret);
    if (i !== 0) for (const extraSecret of extraSecrets) signIfPresent(tx, extraSecret);
    return Buffer.from(tx.toPSBT()).toString("base64");
  });
  return finalize(signed);
};
const broadcastPair = async (
  draft,
  fundingSecret,
  carrierSecret,
  label,
  extraSecrets = [],
  commitSecret = secret(19),
) => {
  const raws = signPair(draft, fundingSecret, carrierSecret, commitSecret, extraSecrets);
  const commitTx = Transaction.fromRaw(Buffer.from(raws[0].rawTransactionHex, "hex"));
  const revealTx = Transaction.fromRaw(Buffer.from(raws[1].rawTransactionHex, "hex"));
  const commitTxid = await rpc("sendrawtransaction", [raws[0].rawTransactionHex]);
  const commitBlockHash = (await rpc("generatetoaddress", [1, minerAddress]))[0];
  const accepted = (await rpc("testmempoolaccept", [[raws[1].rawTransactionHex]]))[0];
  if (!accepted.allowed) throw new Error(`${label} reveal rejected by Core: ${JSON.stringify(accepted)}`);
  const revealTxid = await rpc("sendrawtransaction", [raws[1].rawTransactionHex]);
  const revealBlockHash = (await rpc("generatetoaddress", [1, minerAddress]))[0];
  vsizeMeasurements.push({
    label,
    commitVsize: raws[0].vsize,
    revealVsize: raws[1].vsize,
    totalVsize: raws[0].vsize + raws[1].vsize,
    commitInputs: commitTx.inputsLength,
    commitOutputs: commitTx.outputsLength,
    revealInputs: revealTx.inputsLength,
    revealOutputs: revealTx.outputsLength,
  });
  return { raws, commitTxid, commitBlockHash, revealTxid, revealBlockHash, mempoolAccepted: accepted.allowed };
};
const snapshotBlocks = async () => {
  const count = await rpc("getblockcount"),
    blocks = [];
  await mkdir(fixtureDir, { recursive: true });
  for (let height = 0; height <= count; height++) {
    const hash = await rpc("getblockhash", [height]),
      raw = await rpc("getblock", [hash, 0]);
    const path = join(fixtureDir, `chain-${String(height).padStart(6, "0")}.bin`);
    await writeFile(path, Buffer.from(raw, "hex"));
    blocks.push({ height, path });
  }
  return blocks;
};
const poseidon = await buildPoseidon();
const P = (value) => poseidon.F.toObject(poseidon([BigInt(value)])).toString();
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
  if (!ready) throw new Error("isolated bitcoind RPC did not start");
  await rpc("createwallet", ["z1-mini"]);
  const fundingSecret = secret(19),
    carrierSecret = secret(37),
    wif = wifFor(fundingSecret);
  const descriptorInfo = await rpc("getdescriptorinfo", [`wpkh(${wif})`]);
  const descriptor = `wpkh(${wif})#${descriptorInfo.checksum}`;
  const imported = await rpc(
    "importdescriptors",
    [[{ desc: descriptor, timestamp: "now", active: false, label: "wallet-api-mini" }]],
    "z1-mini",
  );
  [minerAddress] = await rpc("deriveaddresses", [descriptor]);
  if (!imported?.[0]?.success) throw new Error(`wallet funding descriptor failed: ${JSON.stringify(imported)}`);
  await rpc("generatetoaddress", [102, minerAddress]);
  const ownerScripts = new Map([[19, (await rpc("getaddressinfo", [minerAddress], "z1-mini")).scriptPubKey]]);
  const ownerFundingSecrets = new Map([[19, fundingSecret]]);
  let nextMintKeyIndex = 0;
  for (const owner of [50, 51, 52, 53, 54, 57]) {
    const ownerWif = wifFor(secret(owner)),
      ownerInfo = await rpc("getdescriptorinfo", [`wpkh(${ownerWif})`]);
    const ownerDescriptor = `wpkh(${ownerWif})#${ownerInfo.checksum}`;
    const result = await rpc(
      "importdescriptors",
      [[{ desc: ownerDescriptor, timestamp: "now", active: false, label: `minter-${owner}` }]],
      "z1-mini",
    );
    if (!result?.[0]?.success) throw new Error(`minter ${owner} descriptor import failed: ${JSON.stringify(result)}`);
    const [address] = await rpc("deriveaddresses", [ownerDescriptor]);
    ownerScripts.set(owner, (await rpc("getaddressinfo", [address], "z1-mini")).scriptPubKey);
    ownerFundingSecrets.set(owner, secret(owner));
    await rpc("generatetoaddress", [1, address]);
  }
  await rpc("generatetoaddress", [100, minerAddress]);
  const confirmedCoin = async (key) => {
    const rows = await rpc("listunspent", [1, 9999999, [], true, { minimumAmount: 0.001 }], "z1-mini");
    const coin = rows
      .filter((row) => row.scriptPubKey.toLowerCase() === ownerScripts.get(Number(key)).toLowerCase())
      .sort((a, b) => {
        const amountA = satsFromBtc(a.amount);
        const amountB = satsFromBtc(b.amount);
        return amountA > amountB ? -1 : amountA < amountB ? 1 : 0;
      })[0];
    if (!coin) {
      const availableCoins = rows.map((row) => ({
        script: row.scriptPubKey,
        amount: row.amount,
        address: row.address,
      }));
      throw new Error(
        `no confirmed BTC UTXO for minter ${key}; ` +
          `targets=${JSON.stringify([...ownerScripts])}; ` +
          `available=${JSON.stringify(availableCoins)}`,
      );
    }
    const tipHeight = await rpc("getblockcount", [], "z1-mini");
    const confirmedHeight = tipHeight - coin.confirmations + 1;
    return { ...coin, confirmedHeight };
  };
  const sourceConfigPath = resolve(root, process.env.M3_CONFIG_PATH ?? "config.json");
  const config = JSON.parse(await readFile(sourceConfigPath, "utf8"));
  setWalletNetwork(config.protocol.network);
  // Keep a 400-share dedicated stake note for three 100-share nodes plus a
  // transfer note, and ten mint stages of shares in the 50-row buyer CLAIM used by LIST.
  // Use the production minimum lot price (100,000 sats/ZSAT). If the mini
  // issuance cannot fund a listing, switch this runner to the H2 closeout-e
  // mini config instead of lowering the economic threshold.
  config.referral.no_referrer_reward_owner_id = P(56);
  const configPath = join(fixtureDir, "config-mini.json");
  await mkdir(fixtureDir, { recursive: true });
  await writeFile(configPath, JSON.stringify(config, null, 2) + "\n");
  const mints = [];
  // Seed buyer 50 with a stake note, four independent minters (owners 51-54),
  // and qualify owner 57 before any MINT names it as a referrer.
  const seedMints = [];
  let mintedShares = 0;
  for (const owner of ["50", "51", "52", "53", "54", "57"]) {
    let sharesRemaining = owner === "50" ? 400 : 1,
      seedIndex = 0;
    while (sharesRemaining > 0) {
      const requestedShares = Math.min(20, sharesRemaining);
      const mintKeyIndex = nextMintKeyIndex++;
      const walletSeedHex = Buffer.from(secret(Number(owner))).toString("hex");
      const coins = [await confirmedCoin(19), await confirmedCoin(owner)];
      const draft = await buildMint({
        mintKeyIndex,
        requestedShares,
        fundingUtxos: [asUtxo(coins[0])],
        carrierFundingUtxo: asUtxo(coins[1]),
        carrierSigningPubKeyHex: Buffer.from(pubSchnorr(carrierSecret)).toString("hex"),
        feeRateSatVb: 1,
        statusView: { ...regtestRuleState(), config, height: await rpc("getblockcount"), mint: { mintedShares } },
        walletSeedHex,
      });
      const tx = await broadcastPair(
        draft,
        fundingSecret,
        carrierSecret,
        `minter seed ${owner}-${seedIndex++}`,
        [],
        ownerFundingSecrets.get(Number(owner)),
      );
      seedMints.push({
        ...tx,
        buyerPk: draft.decodedPayload.buyerPk,
        mintKeyIndex,
        walletSeedKeyId: Number(owner),
      });
      mintedShares += requestedShares;
      sharesRemaining -= requestedShares;
    }
  }
  for (let i = 0; i < 70; i++) {
    const actor = i % 5,
      ownerSecret = i < 50 ? "50" : String(51 + ((i - 50) % 4));
    const mintKeyIndex = nextMintKeyIndex++;
    const walletSeedHex = Buffer.from(secret(Number(ownerSecret))).toString("hex");
    const coins = [await confirmedCoin(19), await confirmedCoin(ownerSecret)];
    const requestedShares = i < 50 ? 18 : i === 69 ? 4 : 5;
    const draft = await buildMint({
      mintKeyIndex,
      requestedShares,
      fundingUtxos: [asUtxo(coins[0])],
      carrierFundingUtxo: asUtxo(coins[1]),
      carrierSigningPubKeyHex: Buffer.from(pubSchnorr(carrierSecret)).toString("hex"),
      feeRateSatVb: 1,
      statusView: { ...regtestRuleState(), config, height: await rpc("getblockcount"), mint: { mintedShares } },
      walletSeedHex,
    });
    const tx = await broadcastPair(
      draft,
      fundingSecret,
      carrierSecret,
      `MINT ${i}`,
      [],
      ownerFundingSecrets.get(Number(ownerSecret)),
    );
    mints.push({
      index: i,
      actor,
      requestedShares,
      ...tx,
      commitHeight: (await rpc("getblockheader", [tx.commitBlockHash])).height,
      revealHeight: (await rpc("getblockheader", [tx.revealBlockHash])).height,
      commitVsize: tx.raws[0].vsize,
      revealVsize: tx.raws[1].vsize,
      payloadBytes: Buffer.from(draft.payloadHex, "hex").length,
      buyerPk: draft.decodedPayload.buyerPk,
      mintKeyIndex,
      walletSeedKeyId: Number(ownerSecret),
    });
    mintedShares += requestedShares;
  }
  let blocks = await snapshotBlocks();
  let mintReplay = await replayMintChain({ blockFiles: blocks, configPath });
  const expectedMintTxids = new Set([...seedMints, ...mints].map((row) => row.revealTxid));
  const replayedMints = mintReplay.transactions.filter((row) => expectedMintTxids.has(row.txid));
  if (replayedMints.length !== expectedMintTxids.size || replayedMints.some((row) => !row.accepted)) {
    throw new Error(`mint stage replay failed: expected=${expectedMintTxids.size}, actual=${replayedMints.length}`);
  }
  const miniMintTxids = new Set(mints.map((row) => row.revealTxid));
  const buyerEntitlementIds = new Set(
    [...miniMintTxids].map((txid) => createHash("sha256").update(`${txid}:buyer`).digest("hex")),
  );
  const buyerRows = mintReplay.state.pendingEntitlements.filter(
    (row) => buyerEntitlementIds.has(row.id) && row.claimed !== true,
  );
  const expectedOwnerByEntitlementId = new Map(
    mints.map((row) => [createHash("sha256").update(`${row.revealTxid}:buyer`).digest("hex"), row.buyerPk]),
  );
  if (buyerRows.length !== 70 || buyerRows.some((row) => expectedOwnerByEntitlementId.get(row.id) !== row.ownerId)) {
    const mismatch = buyerRows.find((row) => expectedOwnerByEntitlementId.get(row.id) !== row.ownerId);
    throw new Error(
      `MINT owner recovery mapping disagrees with replay for ${buyerRows.length} entitlements: ${JSON.stringify({
        id: mismatch?.id,
        expectedOwnerId: expectedOwnerByEntitlementId.get(mismatch?.id),
        replayOwnerId: mismatch?.ownerId,
      })}`,
    );
  }

  const checkpointHeight = await rpc("getblockcount");
  const report = await writeMintCheckpoint({
    fixtureDir,
    mintReplay,
    mintRows: [...seedMints, ...mints],
    blocks,
    height: checkpointHeight,
    blockHash: await rpc("getblockhash", [checkpointHeight]),
    configPath,
    datadir,
  });
  console.log(JSON.stringify(report, null, 2));
  execFileSync(process.execPath, [resolve(root, "scripts/m3_strict_mini_referral_phase.mjs")], {
    cwd: root,
    stdio: "inherit",
  });
} finally {
  try {
    execFileSync(
      process.env.BITCOIN_CLI ?? "/opt/homebrew/bin/bitcoin-cli",
      ["-regtest", `-datadir=${datadir}`, `-rpcport=${port}`, "stop"],
      { stdio: "ignore" },
    );
  } catch (error) {
    process.stderr.write(`bitcoind stop request failed: ${String(error)}\n`);
  }
  if (proc.exitCode === null) await Promise.race([once(proc, "exit"), delay(5000)]);
}
