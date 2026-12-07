import { createBitcoinRpc } from "./lib/bitcoin-rpc.mjs";
import { regtestRuleState } from "./lib/regtest-rule-state.mjs";
import { readFile, writeFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { base58check } from "@scure/base";
import { sha256 } from "@noble/hashes/sha2.js";
import { Transaction } from "@scure/btc-signer";
import { pubSchnorr } from "@scure/btc-signer/utils.js";
import { buildMint, finalize, setWalletNetwork } from "../wallet-api/index.mjs";
import { MINT_STAGE_SHARES } from "../../packages/zsat-core/src/params/consensus.mjs";
import { M3_STRICT_MINI_TEST_PARAMETERS } from "./m3-strict-mini-test-parameters.mjs";
import { writeMintEvidenceReport } from "./m3-strict-mini-replay-report.mjs";
import { referralCodeFromTestSecrets } from "./lib/referrer-address.mjs";
import { deriveMintOneTimeKeyFromSeed } from "../src/market-settlement-browser.mjs";
import { createValidatedTestConfiguration } from "../../packages/zsat-core/src/testing/test-configuration.mjs";
import { replayMintChainWithTestConfiguration } from "./lib/replay-mint-chain-testing.mjs";
import { finishScript } from "./lib/script-exit.mjs";
import { btcFromSats } from "./lib/btc-amount.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fixtureDir = resolve(process.env.M3_EVIDENCE_DIR ?? resolve(root, "fixtures/m3-strict-mini-final-v11"));
const datadir = resolve(process.env.M3_DATADIR ?? "/tmp/zerosats-m3-strict-mini-final-v11-run5");
const rpcPort = M3_STRICT_MINI_TEST_PARAMETERS.rpcPort;
const walletName = "z1-mini";
const cookiePath = resolve(datadir, "regtest/.cookie");
const keyFixture = JSON.parse(await readFile(resolve(fixtureDir, "test-keys.json"), "utf8"));
const testSeed = Buffer.from(keyFixture.regtestSeedHex, "hex");
const keys = keyFixture.testOnlyPrivateKeysHex;
const derivedKey58 = createHash("sha256").update(testSeed).update("58").digest("hex");
const derivedKey59 = createHash("sha256").update(testSeed).update("59").digest("hex");
if (keys["58"] !== derivedKey58 || keys["59"] !== derivedKey59) {
  throw new Error("test-key fixture seed derivation mismatch");
}

const rpc = createBitcoinRpc({
  rpcPort: rpcPort,
  cookiePath,
  requestId: "m3-strict-mini-referral",
});
const secret = (keyId) => Uint8Array.from(Buffer.from(keys[String(keyId)], "hex"));
let nextMintKeyIndex = Number(process.env.M3_MINT_KEY_INDEX_START ?? 1_000);
const qualifiedReferrers = new Map();
const wifFor = (keyId) => base58check(sha256).encode(Uint8Array.from([0xef, ...secret(keyId), 1]));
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
  ...(coin.scriptPubKey.toLowerCase().startsWith("5120")
    ? { tapInternalKey: Buffer.from(pubSchnorr(secret(58))).toString("hex") }
    : {}),
});

async function importPayerKey(keyId, addressType) {
  const descriptorText = `${addressType}(${wifFor(keyId)})`;
  const descriptorInfo = await rpc("getdescriptorinfo", [descriptorText]);
  const descriptor = `${descriptorText}#${descriptorInfo.checksum}`;
  const imported = await rpc(
    "importdescriptors",
    [[{ desc: descriptor, timestamp: "now", active: false, label: `m3-payer-${keyId}` }]],
    walletName,
  );
  if (!imported?.[0]?.success) throw new Error(`failed importing test payer ${keyId}`);
  const [address] = await rpc("deriveaddresses", [descriptor]);
  const addressInfo = await rpc("getaddressinfo", [address], walletName);
  return { keyId, address, scriptHex: addressInfo.scriptPubKey.toLowerCase() };
}

async function confirmedCoin(scriptHex) {
  const coins = await rpc("listunspent", [1, 9999999, [], true, { minimumAmount: 0.0005 }], walletName);
  const matchingCoins = coins.filter((coin) => coin.scriptPubKey.toLowerCase() === scriptHex.toLowerCase());
  matchingCoins.sort((coinA, coinB) => {
    const amountA = satsFromBtc(coinA.amount);
    const amountB = satsFromBtc(coinB.amount);
    return amountA > amountB ? -1 : amountA < amountB ? 1 : 0;
  });
  if (matchingCoins.length === 0) throw new Error(`no confirmed payer UTXO for script type ${scriptHex.slice(0, 4)}`);
  const tipHeight = await rpc("getblockcount", [], walletName);
  const coin = matchingCoins[0];
  return { ...coin, confirmedHeight: tipHeight - coin.confirmations + 1 };
}

async function mint({ label, buyerKey, payer, referrerKey = null, requestedShares = 1, mintedShares }) {
  const paymentCoin = await confirmedCoin(minerScriptHex);
  let carrierCoin;
  try {
    carrierCoin = await confirmedCoin(payer.scriptHex);
  } catch (error) {
    if (!String(error.message).startsWith("no confirmed payer UTXO")) throw error;
    if (!payer.address) throw error;
    const fundingTxid = await rpc("sendtoaddress", [payer.address, btcFromSats(20_000_000n)], walletName);
    const fundingTransaction = await rpc("gettransaction", [fundingTxid], walletName);
    await rpc("sendrawtransaction", [fundingTransaction.hex]);
    await rpc("generatetoaddress", [1, minerAddress]);
    carrierCoin = await confirmedCoin(payer.scriptHex);
  }
  const config = JSON.parse(await readFile(resolve(fixtureDir, "config-mini.json"), "utf8"));
  setWalletNetwork(config.protocol.network);
  const mintKeyIndex = nextMintKeyIndex++;
  const buyerSeedHex = Buffer.from(secret(Number(buyerKey))).toString("hex");
  const buyerOneTimeKey = await deriveMintOneTimeKeyFromSeed({ seedHex: buyerSeedHex, keyIndex: mintKeyIndex });
  const referrer =
    referrerKey === null ? null : referrerKey === buyerKey ? buyerOneTimeKey : qualifiedReferrers.get(referrerKey);
  if (referrerKey !== null && !referrer) throw new Error(`referrer ${referrerKey} has no current-chain qualification`);
  const draft = await buildMint({
    mintKeyIndex,
    requestedShares,
    fundingUtxos: [asUtxo(paymentCoin)],
    carrierFundingUtxo: asUtxo(carrierCoin),
    carrierSigningPubKeyHex: Buffer.from(pubSchnorr(secret(37))).toString("hex"),
    feeRateSatVb: 1,
    statusView: { ...regtestRuleState(), config, height: await rpc("getblockcount"), mint: { mintedShares } },
    walletSeedHex: buyerSeedHex,
    referrerAddress:
      referrer === null
        ? null
        : await referralCodeFromTestSecrets(
            config.protocol.network,
            referrer.buyerSpendSecret.toString(),
            referrer.buyerViewSecretKeyHex,
          ),
  });
  const signedPsbtHexes = draft.psbts.map((psbtBase64, psbtIndex) => {
    const transaction = Transaction.fromPSBT(Uint8Array.from(Buffer.from(psbtBase64, "base64")));
    const keysToTry = psbtIndex === 0 ? [secret(payer.keyId)] : [secret(19), secret(37)];
    for (const signingKey of keysToTry) {
      try {
        transaction.sign(signingKey);
      } catch (error) {
        if (error.message !== "No inputs signed") throw error;
      }
    }
    return Buffer.from(transaction.toPSBT()).toString("base64");
  });
  const rawTransactions = finalize(signedPsbtHexes);
  const commitTxid = await rpc("sendrawtransaction", [rawTransactions[0].rawTransactionHex]);
  const commitHeight = (await rpc("getblockheader", [(await rpc("generatetoaddress", [1, minerAddress]))[0]])).height;
  const mempoolCheck = (await rpc("testmempoolaccept", [[rawTransactions[1].rawTransactionHex]]))[0];
  if (!mempoolCheck.allowed) throw new Error(`${label} reveal rejected: ${JSON.stringify(mempoolCheck)}`);
  const revealTxid = await rpc("sendrawtransaction", [rawTransactions[1].rawTransactionHex]);
  const revealHeight = (await rpc("getblockheader", [(await rpc("generatetoaddress", [1, minerAddress]))[0]])).height;
  const row = {
    label,
    txid: revealTxid,
    commitTxid,
    commitHeight,
    revealHeight,
    requestedShares,
    buyerKeyId: buyerKey,
    payerKeyId: payer.keyId,
    payerScriptType: payer.scriptHex.startsWith("5120") ? "P2TR" : "P2WPKH",
    referrerKeyId: referrerKey,
    buyerOwnerPk: buyerOneTimeKey.buyerPk,
    ...(referrer ? { referrerOwnerPk: referrer.buyerPk } : {}),
    mintKeyIndex,
  };
  if (buyerKey === 58 || buyerKey === 59) qualifiedReferrers.set(buyerKey, buyerOneTimeKey);
  return row;
}

const walletInfo = await rpc("getwalletinfo", [], walletName);
if (walletInfo.scanning) throw new Error("wallet scan is not complete");
const minerDescriptorInfo = await rpc("getdescriptorinfo", [`wpkh(${wifFor(19)})`]);
const minerDescriptor = `wpkh(${wifFor(19)})#${minerDescriptorInfo.checksum}`;
const [minerAddress] = await rpc("deriveaddresses", [minerDescriptor]);
const minerScriptHex = (await rpc("getaddressinfo", [minerAddress], walletName)).scriptPubKey.toLowerCase();
const p2wpkh59 = await importPayerKey(59, "wpkh");
const p2wpkh51 = await importPayerKey(51, "wpkh");
const p2wpkh60 = await importPayerKey(60, "wpkh");
const p2tr58 = await importPayerKey(58, "tr");
const p2wpkh50Info = await rpc("getdescriptorinfo", [`wpkh(${wifFor(50)})`]);
const p2wpkh50Descriptor = `wpkh(${wifFor(50)})#${p2wpkh50Info.checksum}`;
const [p2wpkh50Address] = await rpc("deriveaddresses", [p2wpkh50Descriptor]);
const p2wpkh50 = {
  keyId: 50,
  address: p2wpkh50Address,
  scriptHex: (await rpc("getaddressinfo", [p2wpkh50Address], walletName)).scriptPubKey.toLowerCase(),
};
const baseCheckpoint = JSON.parse(await readFile(resolve(fixtureDir, "mint-checkpoint.json"), "utf8"));
const checkpointHash = await rpc("getblockhash", [baseCheckpoint.height]);
if (checkpointHash !== baseCheckpoint.blockHash) {
  throw new Error("the existing MINT checkpoint is no longer on the active regtest chain");
}
const configPath = resolve(fixtureDir, "config-mini.json");
const config = JSON.parse(await readFile(configPath, "utf8"));
const testConfiguration = createValidatedTestConfiguration(config);
const payerKeyHash = (scriptHex) => createHash("sha256").update(scriptHex.toLowerCase(), "hex").digest("hex");
const phaseRowsPath = resolve(fixtureDir, "referral-phase-transactions.json");
let phaseRows = [];
try {
  phaseRows = JSON.parse(await readFile(phaseRowsPath, "utf8"));
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}

async function replayActiveChain() {
  const height = await rpc("getblockcount");
  const blocks = [];
  for (let blockHeight = 0; blockHeight <= height; blockHeight++) {
    const blockHash = await rpc("getblockhash", [blockHeight]);
    const rawBlock = await rpc("getblock", [blockHash, 0]);
    const path = resolve(fixtureDir, `chain-${String(blockHeight).padStart(6, "0")}.bin`);
    await writeFile(path, Buffer.from(rawBlock, "hex"));
    blocks.push({ height: blockHeight, path });
  }
  const replay = await replayMintChainWithTestConfiguration({
    blockFiles: blocks,
    config,
    testConfiguration,
  });
  return { height, blockHash: await rpc("getblockhash", [height]), blocks, replay };
}

let current = await replayActiveChain();
const currentMintTxids = new Set(current.replay.transactions.map((transaction) => transaction.txid));
phaseRows = phaseRows.filter((row) => currentMintTxids.has(row.txid) && !row.label.includes("payer-51"));
for (const [keyId, label] of [
  [58, "qualify-p2tr-referrer-58"],
  [59, "qualify-wpkh-referrer-59"],
]) {
  const qualification = phaseRows.find((row) => row.label === label);
  if (!qualification) continue;
  const oneTimeKey = await deriveMintOneTimeKeyFromSeed({
    seedHex: Buffer.from(secret(keyId)).toString("hex"),
    keyIndex: qualification.mintKeyIndex,
  });
  qualifiedReferrers.set(keyId, oneTimeKey);
}
const initialMintCount = current.replay.transactions.length;
const initialMintTxids = new Set(current.replay.transactions.map((transaction) => transaction.txid));
let mintedShares = current.replay.state.mintedShares;
if (!qualifiedReferrers.has(58)) {
  const row = await mint({
    label: "qualify-p2tr-referrer-58",
    buyerKey: 58,
    payer: { ...p2tr58, keyId: 58 },
    mintedShares,
  });
  phaseRows.push(row);
  await writeFile(phaseRowsPath, JSON.stringify(phaseRows, null, 2) + "\n");
  mintedShares += row.requestedShares;
}
if (!qualifiedReferrers.has(59)) {
  const row = await mint({
    label: "qualify-wpkh-referrer-59",
    buyerKey: 59,
    payer: { ...p2wpkh59, keyId: 59 },
    mintedShares,
  });
  phaseRows.push(row);
  await writeFile(phaseRowsPath, JSON.stringify(phaseRows, null, 2) + "\n");
  mintedShares += row.requestedShares;
}
current = await replayActiveChain();
mintedShares = current.replay.state.mintedShares;
const payer50BindingKey = payerKeyHash(p2wpkh60.scriptHex);
const existingBindings = new Map(current.replay.state.referralBindings);
if (!existingBindings.has(payer50BindingKey)) {
  const row = await mint({
    label: "third-party-bind-payer-60-to-58",
    buyerKey: 60,
    payer: p2wpkh60,
    referrerKey: 58,
    mintedShares,
  });
  phaseRows.push(row);
  await writeFile(phaseRowsPath, JSON.stringify(phaseRows, null, 2) + "\n");
  mintedShares += row.requestedShares;
}
const completedLabels = new Set(phaseRows.map((row) => row.label));
for (const item of [
  { label: "E5-omit-referrer-payer-60", referrerKey: null, payer: p2wpkh60 },
  { label: "E5-different-referrer-payer-60", referrerKey: 59, payer: p2wpkh60 },
  { label: "SELF-recommend-payer-59", referrerKey: 59, buyerKey: 59, payer: { ...p2wpkh59, keyId: 59 } },
]) {
  if (completedLabels.has(item.label)) continue;
  const isSelf = item.label === "SELF-recommend-payer-59";
  const row = await mint({
    label: item.label,
    buyerKey: item.buyerKey ?? 50,
    payer: item.payer ?? p2wpkh60,
    referrerKey: item.referrerKey,
    mintedShares,
  });
  phaseRows.push(row);
  await writeFile(phaseRowsPath, JSON.stringify(phaseRows, null, 2) + "\n");
  mintedShares += row.requestedShares;
  current = await replayActiveChain();
  const replayed = current.replay.transactions.find((transaction) => transaction.txid === row.txid);
  if (!replayed?.accepted) throw new Error(`${item.label} was not accepted by MINT replay`);
  if (isSelf) {
    const referralId = createHash("sha256").update(`${row.txid}:referral`).digest("hex");
    const referralEntitlement = current.replay.state.pendingEntitlements.find(
      (entitlement) => entitlement.id === referralId,
    );
    if (
      replayed.has_referrer !== false ||
      referralEntitlement?.ownerId !== config.referral.no_referrer_reward_owner_id
    ) {
      throw new Error("self-referral MINT did not route reward to the configured no-referrer owner");
    }
  }
}
const stageShares = Number(MINT_STAGE_SHARES);
const twoStageShareTarget = stageShares * 2 + M3_STRICT_MINI_TEST_PARAMETERS.marketStakeReserveShares;
current = await replayActiveChain();
mintedShares = current.replay.state.mintedShares;
let stageFillIndex = phaseRows.filter((row) => row.label.startsWith("stage-expansion-")).length;
while (mintedShares < twoStageShareTarget) {
  const requestedShares = Math.min(20, twoStageShareTarget - mintedShares);
  const row = await mint({
    label: `stage-expansion-${stageFillIndex}`,
    buyerKey: 50,
    payer: p2wpkh50,
    requestedShares,
    mintedShares,
  });
  phaseRows.push(row);
  await writeFile(phaseRowsPath, JSON.stringify(phaseRows, null, 2) + "\n");
  mintedShares += row.requestedShares;
  stageFillIndex += 1;
}
current = await replayActiveChain();
const report = await writeMintEvidenceReport({
  fixtureDir,
  datadir,
  current,
  phaseRows,
  initialMintCount,
  initialMintTxids,
  payer50BindingKey,
  config,
  p2tr58,
  p2wpkh59,
  p2wpkh50,
  p2wpkh60,
  stageShares,
});
console.log(
  JSON.stringify(
    {
      height: report.checkpointHeight,
      accepted: report.acceptedMintCount,
      rejected: report.rejectedMintCount,
      stateRoot: report.stateRoot,
      coverage: report.coverage,
    },
    null,
    2,
  ),
);
// A fatal error exits by itself; the success path must stop the proof workers (lib/script-exit.mjs).
await finishScript(0);
