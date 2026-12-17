import { carrierWitnessBytes as estimateCarrierWitnessBytes } from "../wallet-api/proof-carrier.mjs";
import { regtestRuleState } from "./lib/regtest-rule-state.mjs";
import { createBitcoinRpc } from "./lib/bitcoin-rpc.mjs";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { base58check } from "@scure/base";
import { sha256 } from "@noble/hashes/sha2.js";
import { buildPoseidon } from "circomlibjs";
import { nextTick, prevTick } from "../src/price-ticks.mjs";
import { lotAmountSats } from "../../packages/zsat-core/src/rules/price-ticks.mjs";
import {
  MAX_MINT_SHARES_PER_TX,
  MIN_MINT_SHARES_PER_TX,
  MIN_BUY_TOTAL_SATS,
  MIN_LOT_PRICE_SATS,
  MIN_STAKE_ATOMIC,
  NETWORK_MINT_PARAMETERS,
  ZSAT_PER_SHARE,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { SigHash, Transaction } from "@scure/btc-signer";
import { pubSchnorr } from "@scure/btc-signer/utils.js";
import {
  buildBuy,
  buildCancel,
  buildClaim,
  buildDigest,
  buildList,
  buildMint,
  buildReferrerRegistration,
  buildTransfer,
  buildVoucherBuy,
  buildUnstake,
  finalize,
  planFunding,
  prepareClaim,
  prepareList,
  setWalletNetwork,
} from "../wallet-api/index.mjs";
import { payloadCarrier } from "../wallet-api/shared.mjs";
import { allocateViewKeyIndexes } from "../wallet-api/view-key-index.mjs";
import { confirmedHeightFromTip } from "./lib/utxo-confirmation-height.mjs";
import { deriveM4MintPlan } from "./m4-mint-plan.mjs";
import { createNodeApiServer } from "../node-api/server.mjs";
import { buildCommitmentSources } from "../node-api/chain-follower.mjs";
import { proveWithPlannedChange } from "./helpers/proof-carrier-change.mjs";
import { h2TestSecret } from "./helpers/h2-test-secrets.mjs";
import { finishScript, reportScriptError } from "./lib/script-exit.mjs";
import { createClaimOwnerProof, claimOwnerProofVerifierFor } from "../src/claim-owner-proof.mjs";
import { replayMintChainWithTestConfiguration } from "./lib/replay-mint-chain-testing.mjs";
import { extractMarketBlocks } from "../src/market-chain-replay.mjs";
import { replayMarketBlocksWithTestConfiguration } from "../../packages/zsat-core/src/testing/market-replay.mjs";
import { verifyMintTransactionForTesting } from "../../packages/zsat-core/src/testing/mint-verifier.mjs";
import {
  validateListingTerms,
  validateMultiListingBuyPayment,
  verifyListingProof,
  verifyStakeProof,
  verifyTransferProof,
} from "../src/market-listing-verifier.mjs";
import { deriveMarketNote } from "../src/market-settlement.mjs";
import { deriveClaimNote } from "../src/claim-verifier.mjs";
import {
  buildStake as buildStakeInBrowser,
  createListingChangeInBrowser,
  createListingProofInBrowser,
  createStakeProofInBrowser,
} from "../src/wallet-browser.mjs";
import {
  bytesHex,
  createDigestPayloadBrowser,
  createStakePayloadBrowser,
  decodeZsatPayloadBrowser,
} from "../src/market-payload-browser.mjs";
import { createKnownNoteSpendProof } from "../src/transfer-proof.mjs";
import { createListingSpendProof } from "../src/listing-proof.mjs";
import { nodeSignPublicKey, signNodeDigest } from "../src/node-signatures.mjs";
import { assertRegtestLockHeld } from "./helpers/regtest-lock-guard.mjs";
import { signNodeUnstake } from "../src/node-signatures.mjs";
import { referralCodeFromTestSecrets } from "./lib/referrer-address.mjs";
import { deriveMintOneTimeKeyFromSeed } from "../src/market-settlement-browser.mjs";
import { deriveBuyerOneTimeKey } from "../src/market-settlement.mjs";
import { scanNotesForViewKeys } from "../src/market-settlement-browser.mjs";
import {
  deriveOperationalViewSecretFromSeed,
  deriveRefundSpendSecretFromSeed,
} from "../src/market-key-derivation-primitives-browser.mjs";
import { protocolDestinations } from "../../packages/zsat-core/src/rules/protocol-destinations.mjs";
import { chooseUnusedBuyerKeyIndex } from "../src/buyer-index-wallet.mjs";
import { allocateMarketBuyPayouts, splitLotGross } from "../../packages/zsat-core/src/rules/market-policy.mjs";
import {
  acceptedReferrerPayoutScripts,
  referrerPayoutChangeRejection,
} from "../../packages/zsat-core/src/rules/referral-grace.mjs";
import { priceTestClaimAtomic } from "./helpers/m3-price-test-reserve.mjs";
import {
  ATOMIC_PER_SHARE,
  ATOMIC_PER_ZSAT,
  MAX_CLAIM_OWNERS,
  MAX_CLAIM_RECORDS,
  MARKET_DUST_THRESHOLD_SATS,
  NODE_FEE_BPS,
  PRICE_EVAL_INTERVAL_BLOCKS,
  PRICE_DOWN_WINDOW_BLOCKS,
  MAX_PRICE_DOWN_TICKS_PER_WINDOW,
  STATUS_DIGEST_INTERVAL_BLOCKS,
  PRICE_MIN_SALES_FOR_ADJUSTMENT,
  REFERRER_REGISTRATION_GRACE_BLOCKS,
  REFERRER_FEE_BPS,
  UNSTAKE_DELAY_BLOCKS,
  VOUCHER_PRICE_SATS,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { createValidatedTestConfiguration } from "../../packages/zsat-core/src/testing/test-configuration.mjs";
import { M4_ONE_FIFTH_TEST_PARAMETERS } from "./m4-one-fifth-test-parameters.mjs";
import { M4_COVERAGE_SMOKE_PARAMETERS } from "./m4-coverage-test-parameters.mjs";
import { statusViewReferrer } from "../src/wallet-preview-browser.mjs";
import { ruleVersionsFor } from "../../packages/zsat-core/src/params/rule-versions.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TEST_VIEW_SEED_HEX = "08e2c3".padEnd(64, "0");
const M4_VOUCHER_WALLET_SEED_HEX = createHash("sha256")
  .update("ZSAT-M4-VOUCHER-WALLET-SEED-v1\0")
  .update(TEST_VIEW_SEED_HEX, "hex")
  .digest("hex");
const LEGACY_TRANSFER_COUNT = M4_ONE_FIFTH_TEST_PARAMETERS.legacyTransferCount;
let nextMintKeyIndex = 0;
let nextBuyerKeyIndex = 10_000;
// Every transaction's change and refund notes get their own viewing-key indexes from the wallet's allocator; reusing
// one index would link those transactions.
const usedViewKeyIndexes = [];
const usedVoucherKeyIndexes = [];
const takeViewKeyIndexes = (...purposes) => {
  const allocated = allocateViewKeyIndexes(purposes, { usedViewKeyIndexes });
  usedViewKeyIndexes.push(...purposes.map((purpose) => allocated[purpose]));
  return allocated;
};
// Every listing gets its own seller anchor key, which is also the address the BUY pays the seller. secret(n) holds n
// in one byte, and ids below 100 are the script's fixed wallet, carrier and node keys.
let nextAnchorSecretId = 100;
const takeAnchorSecret = () => {
  if (nextAnchorSecretId > 255) throw new Error("the script has run out of distinct seller anchor keys");
  const anchorSecret = secret(nextAnchorSecretId);
  nextAnchorSecretId += 1;
  return anchorSecret;
};
const coverageSmokeMode = process.env.Z1_H2_COVERAGE_SMOKE === "1";
const browserStakeChangeListMode = process.env.Z1_H2_BROWSER_STAKE_CHANGE_LIST === "1";
const fixtureDir = resolve(
  root,
  process.env.Z1_H2_FIXTURE_DIR ??
    (coverageSmokeMode ? M4_COVERAGE_SMOKE_PARAMETERS.fixtureDir : "fixtures/m4-one-fifth-v2"),
);
const schedule = JSON.parse(
  await readFile(resolve(root, process.env.Z1_H2_SCHEDULE ?? "fixtures/h2/schedule-20-4-100.json"), "utf8"),
);
await mkdir(fixtureDir, { recursive: true });
const port = Number(process.env.Z1_H2_RPCPORT ?? (coverageSmokeMode ? M4_COVERAGE_SMOKE_PARAMETERS.rpcPort : 38540)),
  p2p = Number(process.env.Z1_H2_P2PPORT ?? (coverageSmokeMode ? M4_COVERAGE_SMOKE_PARAMETERS.p2pPort : 38541));
const datadir =
  process.env.Z1_H2_DATADIR ??
  (coverageSmokeMode ? M4_COVERAGE_SMOKE_PARAMETERS.datadir : "/tmp/zerosats-m4-one-fifth-v2");
const bitcoindPath = process.env.BITCOIND ?? "/opt/homebrew/bin/bitcoind";
assertRegtestLockHeld();
await mkdir(datadir, { recursive: true });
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
  requestId: "z1-h2-main",
});
const secret = h2TestSecret;
// A fresh one-time buyer key from a wallet seed, as a real wallet issues one for every CLAIM or BUY.
const nextBuyerKey = async (seedOwner) => {
  const buyerKeyIndex = chooseUnusedBuyerKeyIndex(() => BigInt(nextBuyerKeyIndex++));
  const seedHex = Buffer.from(h2TestSecret(seedOwner)).toString("hex");
  const key = await deriveBuyerOneTimeKey({
    seedHex,
    keyIndex: buyerKeyIndex,
  });
  return {
    ownerPk: key.buyerPk,
    buyerKeyIndex,
    seedHex,
    spendSecret: key.buyerSpendSecret.toString(),
  };
};
const nextClaimRecipient = () => nextBuyerKey(50);
const entitlementIdsFor = (txids, role) =>
  new Set([...txids].map((txid) => createHash("sha256").update(`${txid}:${role}`).digest("hex")));
const partitionClaimRows = (rows) => {
  const groups = [];
  let group = [];
  let ownerIds = new Set();
  for (const row of rows) {
    const nextOwnerIds = new Set(ownerIds).add(row.ownerId);
    if (group.length === MAX_CLAIM_RECORDS || nextOwnerIds.size > MAX_CLAIM_OWNERS) {
      groups.push(group);
      group = [];
      ownerIds = new Set();
    }
    group.push(row);
    ownerIds.add(row.ownerId);
  }
  if (group.length > 0) groups.push(group);
  return groups;
};
const wifFor = (key) => base58check(sha256).encode(Uint8Array.from([0xef, ...key, 1]));
const satsFromBtc = (btcAmount) => {
  const [wholeBtc, fractionalBtc = ""] = String(btcAmount).split(".");
  return BigInt(wholeBtc) * 100_000_000n + BigInt(`${fractionalBtc}00000000`.slice(0, 8));
};
const asUtxo = (coin) => ({
  txid: coin.txid,
  index: coin.vout,
  scriptHex: coin.scriptPubKey,
  amountSats: satsFromBtc(coin.amount).toString(),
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
  const commitTxid = await rpc("sendrawtransaction", [raws[0].rawTransactionHex]);
  const commitBlockHash = (await rpc("generatetoaddress", [1, minerAddress]))[0];
  const accepted = (await rpc("testmempoolaccept", [[raws[1].rawTransactionHex]]))[0];
  if (!accepted.allowed) throw new Error(`${label} reveal rejected by Core: ${JSON.stringify(accepted)}`);
  const revealTxid = await rpc("sendrawtransaction", [raws[1].rawTransactionHex]);
  const revealBlockHash = (await rpc("generatetoaddress", [1, minerAddress]))[0];
  return {
    raws,
    commitTxid,
    commitBlockHash,
    revealTxid,
    revealBlockHash,
    mempoolAccepted: accepted.allowed,
  };
};
let snapshotHeight = -1;
const snapshotBlocks = async (reset = false) => {
  const count = await rpc("getblockcount"),
    blocks = [];
  await mkdir(fixtureDir, { recursive: true });
  if (reset || count < snapshotHeight) snapshotHeight = -1;
  for (let height = snapshotHeight + 1; height <= count; height++) {
    const hash = await rpc("getblockhash", [height]),
      raw = await rpc("getblock", [hash, 0]);
    const path = join(fixtureDir, `chain-${String(height).padStart(6, "0")}.bin`);
    await writeFile(path, Buffer.from(raw, "hex"));
  }
  snapshotHeight = count;
  for (let height = 0; height <= count; height++)
    blocks.push({
      height,
      path: join(fixtureDir, `chain-${String(height).padStart(6, "0")}.bin`),
    });
  return blocks;
};
const restartCoreWithoutMempool = async () => {
  try {
    await rpc("stop");
  } catch {}
  if (proc.exitCode === null)
    await new Promise((resolveExit) => {
      const timer = setTimeout(resolveExit, 10_000);
      proc.once("exit", () => {
        clearTimeout(timer);
        resolveExit();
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
  if (!ready) throw new Error("regtest Core failed to restart after branch invalidation");
  try {
    await rpc("loadwallet", ["z1-h2"]);
  } catch (error) {
    if (!String(error.message).includes("already loaded")) throw error;
  }
};
const poseidon = await buildPoseidon();
const P = (value) => poseidon.F.toObject(poseidon([BigInt(value)])).toString();
let minerAddress;

let exitCode = 0;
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
  await rpc("createwallet", ["z1-h2"]);
  const fundingSecret = secret(19),
    carrierSecret = secret(37),
    wif = wifFor(fundingSecret);
  const descriptorInfo = await rpc("getdescriptorinfo", [`wpkh(${wif})`]);
  const descriptor = `wpkh(${wif})#${descriptorInfo.checksum}`;
  const imported = await rpc(
    "importdescriptors",
    [
      [
        {
          desc: descriptor,
          timestamp: "now",
          active: false,
          label: "wallet-api-h2",
        },
      ],
    ],
    "z1-h2",
  );
  [minerAddress] = await rpc("deriveaddresses", [descriptor]);
  if (!imported?.[0]?.success) throw new Error(`wallet funding descriptor failed: ${JSON.stringify(imported)}`);
  await rpc("generatetoaddress", [102, minerAddress]);
  const ownerScripts = new Map([[19, (await rpc("getaddressinfo", [minerAddress], "z1-h2")).scriptPubKey]]);
  const ownerAddresses = new Map();
  const ownerFundingSecrets = new Map([[19, fundingSecret]]);
  for (const owner of [50, ...Array.from({ length: schedule.scale.minters }, (_, i) => 51 + i)]) {
    const ownerWif = wifFor(secret(owner)),
      ownerInfo = await rpc("getdescriptorinfo", [`wpkh(${ownerWif})`]);
    const ownerDescriptor = `wpkh(${ownerWif})#${ownerInfo.checksum}`;
    const result = await rpc(
      "importdescriptors",
      [
        [
          {
            desc: ownerDescriptor,
            timestamp: "now",
            active: false,
            label: `minter-${owner}`,
          },
        ],
      ],
      "z1-h2",
    );
    if (!result?.[0]?.success) throw new Error(`minter ${owner} descriptor import failed: ${JSON.stringify(result)}`);
    const [address] = await rpc("deriveaddresses", [ownerDescriptor]);
    ownerAddresses.set(owner, address);
    ownerScripts.set(owner, (await rpc("getaddressinfo", [address], "z1-h2")).scriptPubKey);
    ownerFundingSecrets.set(owner, secret(owner));
    await rpc("generatetoaddress", [1, address]);
  }
  await rpc("generatetoaddress", [100, minerAddress]);
  const confirmedCoin = async (key) => {
    const rows = await rpc("listunspent", [1, 9999999, [], true, { minimumAmount: 0.001 }], "z1-h2");
    const tipHeight = await rpc("getblockcount");
    const coin = rows
      .filter((row) => row.scriptPubKey.toLowerCase() === ownerScripts.get(Number(key)).toLowerCase())
      .sort((left, right) => {
        const leftSats = satsFromBtc(left.amount);
        const rightSats = satsFromBtc(right.amount);
        return leftSats > rightSats ? -1 : leftSats < rightSats ? 1 : 0;
      })[0];
    if (!coin) {
      const available = rows.map((row) => ({
        script: row.scriptPubKey,
        amount: row.amount,
        address: row.address,
      }));
      throw new Error(
        `no confirmed BTC UTXO for minter ${key}; ` +
          `targets=${JSON.stringify([...ownerScripts])}; ` +
          `available=${JSON.stringify(available)}`,
      );
    }
    return {
      ...coin,
      confirmedHeight: confirmedHeightFromTip(tipHeight, coin.confirmations),
    };
  };
  const confirmedCoins = async (key, count) => {
    const rows = await rpc("listunspent", [1, 9999999, [], true, { minimumAmount: 0.001 }], "z1-h2");
    const tipHeight = await rpc("getblockcount");
    const coins = rows
      .filter((row) => row.scriptPubKey.toLowerCase() === ownerScripts.get(Number(key)).toLowerCase())
      .sort((left, right) => {
        const leftSats = satsFromBtc(left.amount);
        const rightSats = satsFromBtc(right.amount);
        return leftSats > rightSats ? -1 : leftSats < rightSats ? 1 : 0;
      });
    if (coins.length < count)
      throw new Error(`need ${count} distinct confirmed UTXOs for minter ${key}, found ${coins.length}`);
    return coins.slice(0, count).map((coin) => ({
      ...coin,
      confirmedHeight: confirmedHeightFromTip(tipHeight, coin.confirmations),
    }));
  };

  const config = JSON.parse(await readFile(resolve(root, "config.json"), "utf8"));
  setWalletNetwork(config.protocol.network);
  const regtestMintParameters = NETWORK_MINT_PARAMETERS.regtest;
  if (
    schedule.regtestParameters.mintTotalShares !== regtestMintParameters.totalShares ||
    schedule.regtestParameters.mintDurationBlocks !== regtestMintParameters.durationBlocks ||
    schedule.regtestParameters.mintStageShares !== regtestMintParameters.stageShares ||
    JSON.stringify(schedule.regtestParameters.mintStageUnitPricesSatsPerZsat) !==
      JSON.stringify(regtestMintParameters.stageUnitPricesSatsPerZsat) ||
    schedule.regtestParameters.maxMintSharesPerTransaction !== MAX_MINT_SHARES_PER_TX
  ) {
    throw new Error("M4 schedule MINT parameters do not match regtest consensus parameters");
  }
  config.mint.max_shares = coverageSmokeMode
    ? M4_COVERAGE_SMOKE_PARAMETERS.totalSharesCap
    : schedule.regtestParameters.totalSharesCap;
  config.mint.stage_shares = schedule.regtestParameters.mintStageShares;
  config.mint.stage_unit_prices = schedule.regtestParameters.mintStageUnitPricesSatsPerZsat;
  config.mint.max_transaction_shares = schedule.regtestParameters.maxMintSharesPerTransaction;
  config.mint.lock_duration_blocks = schedule.regtestParameters.endBlocks;
  config.market.min_valid_nodes_to_open = schedule.regtestParameters.marketOpenNodeGate;
  config.market.open_warmup_blocks = M4_ONE_FIFTH_TEST_PARAMETERS.marketOpenWarmupBlocks;
  config.market.min_lot_price_sats = MIN_LOT_PRICE_SATS.toString();
  config.market.min_buy_total_sats = MIN_BUY_TOTAL_SATS.toString();
  config.referral.no_referrer_reward_owner_id = P(56);
  const mintPlan = coverageSmokeMode
    ? deriveM4MintPlan({
        totalSharesCap: config.mint.max_shares,
        nodes: schedule.scale.nodes,
        minters: schedule.scale.minters,
        stageShares: schedule.regtestParameters.mintStageShares,
        maxSharesPerTransaction: MAX_MINT_SHARES_PER_TX,
        mainMintTransactionCount: M4_COVERAGE_SMOKE_PARAMETERS.mainMintTransactionCount,
      })
    : schedule.mintPlan;
  if (!mintPlan || mintPlan.totalSharesCap !== config.mint.max_shares) {
    throw new Error("M4 schedule does not contain a MINT plan for its configured share cap");
  }
  const testConfiguration = createValidatedTestConfiguration(config);
  const configPath = join(fixtureDir, "config-mini.json");
  await mkdir(fixtureDir, { recursive: true });
  await writeFile(configPath, JSON.stringify(config, null, 2) + "\n");
  const mints = [];
  // Seed the per-node stake notes and independent minters before the referred MINT batch.
  const seedMints = [];
  let mintedShares = 0;
  const seedMintRequests = [
    ...Array.from({ length: mintPlan.nodes }, () => mintPlan.stakeSeedMintsPerNode)
      .flat()
      .map((requestedShares) => ({ owner: "50", requestedShares })),
    ...mintPlan.minterSeedShares.map((requestedShares, index) => ({
      owner: String(51 + index),
      requestedShares,
    })),
  ];
  const seedIndexByOwner = new Map();
  for (const { owner, requestedShares } of seedMintRequests) {
    const seedIndex = seedIndexByOwner.get(owner) ?? 0;
    seedIndexByOwner.set(owner, seedIndex + 1);
    const mintKeyIndex = nextMintKeyIndex++;
    const walletSeedHex = Buffer.from(secret(Number(owner))).toString("hex");
    const coins = [await confirmedCoin(owner), await confirmedCoin(19)];
    const draft = await buildMint({
      mintKeyIndex,
      requestedShares,
      fundingUtxos: [asUtxo(coins[0])],
      carrierFundingUtxo: asUtxo(coins[1]),
      carrierSigningPubKeyHex: Buffer.from(pubSchnorr(carrierSecret)).toString("hex"),
      feeRateSatVb: 1,
      statusView: {
        ...regtestRuleState(),
        config,
        height: await rpc("getblockcount"),
        mint: { mintedShares },
      },
      walletSeedHex,
    });
    const tx = await broadcastPair(
      draft,
      ownerFundingSecrets.get(Number(owner)),
      carrierSecret,
      `minter seed ${owner}-${seedIndex}`,
      [],
    );
    seedMints.push({
      ...tx,
      owner,
      requestedShares,
      buyerPk: draft.decodedPayload.buyerPk,
      mintKeyIndex,
      walletSeedKeyId: Number(owner),
    });
    mintedShares += requestedShares;
  }
  const referralMinterOwnerId = 51 + Math.floor(schedule.scale.minters / 3);
  const referralMinterOwner = String(referralMinterOwnerId);
  const referralQualificationMint = seedMints.find((row) => row.owner === referralMinterOwner);
  if (!referralQualificationMint) throw new Error(`test referrer ${referralMinterOwner} has no qualifying MINT`);
  const referralKey = await deriveMintOneTimeKeyFromSeed({
    seedHex: Buffer.from(secret(referralMinterOwnerId)).toString("hex"),
    keyIndex: referralQualificationMint.mintKeyIndex,
  });
  const referralOwnerPk = referralKey.buyerPk;
  const referralCode = await referralCodeFromTestSecrets(
    config.protocol.network,
    referralKey.buyerSpendSecret.toString(),
    referralKey.buyerViewSecretKeyHex,
  );
  const mainMintTransactionCount = mintPlan.mainMintShares.length;
  for (let i = 0; i < mainMintTransactionCount; i++) {
    const actor = i % Math.min(5, schedule.scale.minters),
      ownerSecret = "50";
    const fundingCoin = await confirmedCoin(19);
    const carrierCoin = await confirmedCoin(50);
    const requestedShares = mintPlan.mainMintShares[i];
    const mintKeyIndex = nextMintKeyIndex++;
    const walletSeedHex = Buffer.from(secret(Number(ownerSecret))).toString("hex");
    const draft = await buildMint({
      mintKeyIndex,
      requestedShares,
      fundingUtxos: [asUtxo(fundingCoin)],
      carrierFundingUtxo: asUtxo(carrierCoin),
      carrierSigningPubKeyHex: Buffer.from(pubSchnorr(carrierSecret)).toString("hex"),
      feeRateSatVb: 1,
      statusView: {
        ...regtestRuleState(),
        config,
        height: await rpc("getblockcount"),
        mint: { mintedShares },
      },
      walletSeedHex,
      referrerAddress: referralCode,
    });
    const tx = await broadcastPair(draft, fundingSecret, carrierSecret, `MINT ${i}`, [], secret(50));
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
  // Spend the scheduled sellout reserve with distinct wallet-api MINT transactions.
  let capMintIndex = 0;
  for (const requestedShares of mintPlan.capFillShares) {
    const currentCapMintIndex = capMintIndex++;
    const buyerOwnerId = 51 + (currentCapMintIndex % schedule.scale.minters);
    const buyer = String(buyerOwnerId);
    const mintKeyIndex = nextMintKeyIndex++;
    const walletSeedHex = Buffer.from(secret(Number(buyer))).toString("hex");
    const coins = await confirmedCoins(19, 2);
    const carrierCoin = await confirmedCoin(50);
    const draft = await buildMint({
      mintKeyIndex,
      requestedShares,
      fundingUtxos: [asUtxo(coins[0]), asUtxo(coins[1])],
      carrierFundingUtxo: asUtxo(carrierCoin),
      carrierSigningPubKeyHex: Buffer.from(pubSchnorr(carrierSecret)).toString("hex"),
      feeRateSatVb: 1,
      statusView: {
        ...regtestRuleState(),
        config,
        height: await rpc("getblockcount"),
        mint: { mintedShares },
      },
      walletSeedHex,
      referrerAddress: referralCode,
    });
    const tx = await broadcastPair(
      draft,
      fundingSecret,
      carrierSecret,
      `cap-fill MINT ${currentCapMintIndex}`,
      [],
      secret(50),
    );
    mints.push({
      index: mainMintTransactionCount + currentCapMintIndex,
      actor: Number(buyer) - 51,
      requestedShares,
      ...tx,
      commitHeight: (await rpc("getblockheader", [tx.commitBlockHash])).height,
      revealHeight: (await rpc("getblockheader", [tx.revealBlockHash])).height,
      commitVsize: tx.raws[0].vsize,
      revealVsize: tx.raws[1].vsize,
      payloadBytes: Buffer.from(draft.payloadHex, "hex").length,
      buyerPk: draft.decodedPayload.buyerPk,
      mintKeyIndex,
      walletSeedKeyId: Number(buyer),
    });
    mintedShares += requestedShares;
  }
  if (mintedShares !== config.mint.max_shares) {
    throw new Error(`M4 MINT plan ended at ${mintedShares} shares instead of ${config.mint.max_shares}`);
  }
  // Core accepts this spend, but the protocol replay must reject it as sold out.
  const overpayCoins = await confirmedCoins(19, 3);
  const overpayCarrier = await confirmedCoin(50);
  const overpayMintKeyIndex = nextMintKeyIndex++;
  const overpayDraft = await buildMint({
    mintKeyIndex: overpayMintKeyIndex,
    requestedShares: mintPlan.minSharesPerTransaction ?? MIN_MINT_SHARES_PER_TX,
    fundingUtxos: [asUtxo(overpayCoins[0]), asUtxo(overpayCoins[1]), asUtxo(overpayCoins[2])],
    carrierFundingUtxo: asUtxo(overpayCarrier),
    carrierSigningPubKeyHex: Buffer.from(pubSchnorr(carrierSecret)).toString("hex"),
    feeRateSatVb: 1,
    // Use the last available-share quote; replay must reject this stale oversell after the cap is filled.
    statusView: {
      ...regtestRuleState(),
      config,
      height: await rpc("getblockcount"),
      mint: { mintedShares: mintedShares - 1 },
    },
    walletSeedHex: Buffer.from(secret(54)).toString("hex"),
    referrerAddress: referralCode,
  });
  const overpay = await broadcastPair(overpayDraft, fundingSecret, carrierSecret, "post-sellout MINT", [], secret(50));
  const overpayMintKey = {
    txid: overpay.revealTxid,
    buyerPk: overpayDraft.decodedPayload.buyerPk,
    mintKeyIndex: overpayMintKeyIndex,
    walletSeedKeyId: 54,
  };

  let blocks = await snapshotBlocks();
  // This evidence run starts from the historical closeout-e chain.
  let mintReplay = await replayMintChainWithTestConfiguration({
    blockFiles: blocks,
    config,
    testConfiguration,
  });
  const rejectedOverpay = mintReplay.transactions.find((row) => row.txid === overpay.revealTxid);
  if (mintReplay.state.mintedShares !== config.mint.max_shares || rejectedOverpay?.accepted !== false) {
    throw new Error(
      `mini MINT setup did not sell out and reject overpay: ` +
        `minted=${mintReplay.state.mintedShares}, result=${JSON.stringify(rejectedOverpay)}`,
    );
  }
  const miniMintTxids = new Set(
    mints.filter((row) => row.index < mainMintTransactionCount).map((row) => row.revealTxid),
  );
  const miniBuyerEntitlementIds = entitlementIdsFor(miniMintTxids, "buyer");
  const keyByOwner = new Map(
    ["50", ...Array.from({ length: schedule.scale.minters }, (_, i) => String(51 + i)), "56"].map((owner) => [
      P(owner),
      owner,
    ]),
  );
  keyByOwner.set(referralOwnerPk, referralKey.buyerSpendSecret);
  for (const row of [...seedMints, ...mints]) {
    const seedHex = Buffer.from(secret(row.walletSeedKeyId)).toString("hex");
    const key = await deriveMintOneTimeKeyFromSeed({
      seedHex,
      keyIndex: row.mintKeyIndex,
    });
    if (key.buyerPk !== row.buyerPk) throw new Error(`MINT recovery key mismatch for index ${row.mintKeyIndex}`);
    keyByOwner.set(row.buyerPk, key.buyerSpendSecret);
  }
  const buyerRows = mintReplay.state.pendingEntitlements.filter(
    (row) => row.claimed !== true && miniBuyerEntitlementIds.has(row.id),
  );
  if (buyerRows.length !== mainMintTransactionCount)
    throw new Error(`expected ${mainMintTransactionCount} buyer entitlements; got ${buyerRows.length} rows`);
  const claimViews = [];
  const claimParts = partitionClaimRows(buyerRows);
  for (let batch = 0; batch < claimParts.length; batch++) {
    const rows = claimParts[batch],
      [funding] = await confirmedCoins(19, 1),
      recipient = await nextClaimRecipient();
    const statusView = {
      ...regtestRuleState(),
      config,
      height: await rpc("getblockcount"),
      mint: {
        closeHeight: mintReplay.state.closeHeight,
        entitlements: mintReplay.state.pendingEntitlements,
      },
      proofKeys: {
        claimOwner: JSON.parse(await readFile(resolve(root, "build/claim-owner/verification_key.json"), "utf8")),
      },
    };
    const args = {
      recordIds: rows.map((row) => row.id),
      recipient,
      carrierFundingUtxo: asUtxo(funding),
      carrierSigningPubKeyHex: Buffer.from(pubSchnorr(carrierSecret)).toString("hex"),
      feeRateSatVb: 1,
      statusView,
    };
    const prepared = await (await import("../wallet-api/index.mjs")).prepareClaim(args);
    const proofResults = await Promise.all(
      prepared.owners.map(async (ownerId) => ({
        ownerId,
        proof: await createClaimOwnerProof({
          network: "regtest",
          ownerId,
          claimPayloadHash: prepared.claimPayloadHash,
          spendSecret: keyByOwner.get(ownerId),
        }),
      })),
    );
    const draft = await buildClaim({ ...args, proofResults });
    const tx = await broadcastPair(draft, fundingSecret, carrierSecret, `CLAIM batch ${batch}`);
    const claimNote = await deriveClaimNote({
      txid: tx.revealTxid,
      sequence: 0,
      row: {
        oneTimeOwnerPk: recipient.ownerPk,
        valueAtomic: prepared.valueAtomic,
        credits: prepared.credits,
      },
      config,
    });
    claimViews.push({
      recordCount: rows.length,
      owners: prepared.owners,
      valueAtomic: prepared.valueAtomic,
      credits: prepared.credits,
      rho: claimNote.rho,
      ownerPk: recipient.ownerPk,
      spendSecret: recipient.spendSecret,
      commitment: draft.commitment,
      commitTxid: tx.commitTxid,
      revealTxid: tx.revealTxid,
      commitHeight: (await rpc("getblockheader", [tx.commitBlockHash])).height,
      revealHeight: (await rpc("getblockheader", [tx.revealBlockHash])).height,
      commitVsize: tx.raws[0].vsize,
      revealVsize: tx.raws[1].vsize,
      commitFeeSats: draft.commitFeeSats,
      revealFeeSats: draft.feeSats,
    });
    blocks = await snapshotBlocks();
    mintReplay = await replayMintChainWithTestConfiguration({
      blockFiles: blocks,
      config,
      testConfiguration,
    });
    const accepted = mintReplay.events.find((row) => row.txid === tx.revealTxid);
    if (!accepted?.accepted)
      throw new Error(`CLAIM batch ${batch} raw-block replay failed: ${JSON.stringify(accepted)}`);
  }
  const stakeSeedEntitlementIds = entitlementIdsFor(
    new Set(seedMints.filter((row) => row.owner === "50").map((row) => row.revealTxid)),
    "buyer",
  );
  const stakeSeedRows = mintReplay.state.pendingEntitlements
    .filter((row) => row.claimed !== true && stakeSeedEntitlementIds.has(row.id))
    .sort((left, right) => left.id.localeCompare(right.id));
  const requiredStakeSeedRows = mintPlan.nodes * mintPlan.stakeSeedMintsPerNode.length;
  if (stakeSeedRows.length < requiredStakeSeedRows)
    throw new Error(
      `expected at least ${requiredStakeSeedRows} dedicated stake entitlements; got ${stakeSeedRows.length}`,
    );
  const stakeSeedClaimGroups = [];
  for (let stakeIndex = 0; stakeIndex < mintPlan.nodes; stakeIndex++) {
    const mintsPerNode = mintPlan.stakeSeedMintsPerNode.length;
    if (mintsPerNode !== M4_ONE_FIFTH_TEST_PARAMETERS.stakeInputNoteCount) {
      throw new Error("stake seed MINTs must map one-to-one to the planned STAKE input CLAIM notes");
    }
    const firstRow = stakeIndex * mintsPerNode;
    for (let noteIndex = 0; noteIndex < M4_ONE_FIFTH_TEST_PARAMETERS.stakeInputNoteCount; noteIndex++) {
      stakeSeedClaimGroups.push({
        stakeIndex,
        rows: stakeSeedRows.slice(firstRow + noteIndex, firstRow + noteIndex + 1),
      });
    }
  }
  for (const { stakeIndex, rows } of stakeSeedClaimGroups) {
    const stakeSeedArgs = {
      recordIds: rows.map((row) => row.id),
      recipient: await nextClaimRecipient(),
      carrierFundingUtxo: asUtxo((await confirmedCoins(19, 1))[0]),
      carrierSigningPubKeyHex: Buffer.from(pubSchnorr(carrierSecret)).toString("hex"),
      feeRateSatVb: 1,
      statusView: {
        ...regtestRuleState(),
        config,
        height: await rpc("getblockcount"),
        mint: {
          closeHeight: mintReplay.state.closeHeight,
          entitlements: mintReplay.state.pendingEntitlements,
        },
        proofKeys: {
          claimOwner: JSON.parse(await readFile(resolve(root, "build/claim-owner/verification_key.json"), "utf8")),
        },
      },
    };
    const stakeSeedPrepared = await prepareClaim(stakeSeedArgs);
    const stakeSeedProofs = await Promise.all(
      stakeSeedPrepared.owners.map(async (ownerId) => ({
        ownerId,
        proof: await createClaimOwnerProof({
          network: "regtest",
          ownerId,
          claimPayloadHash: stakeSeedPrepared.claimPayloadHash,
          spendSecret: keyByOwner.get(ownerId),
        }),
      })),
    );
    const stakeSeedDraft = await buildClaim({
      ...stakeSeedArgs,
      proofResults: stakeSeedProofs,
    });
    const stakeSeedMined = await broadcastPair(
      stakeSeedDraft,
      fundingSecret,
      carrierSecret,
      `CLAIM stake seed ${stakeIndex}:${rows.length}`,
    );
    blocks = await snapshotBlocks();
    mintReplay = await replayMintChainWithTestConfiguration({
      blockFiles: blocks,
      config,
      testConfiguration,
    });
    if (!mintReplay.events.find((row) => row.txid === stakeSeedMined.revealTxid)?.accepted)
      throw new Error(`dedicated stake CLAIM ${stakeIndex} failed raw replay`);
    const stakeSeedNote = await deriveClaimNote({
      txid: stakeSeedMined.revealTxid,
      sequence: 0,
      row: {
        oneTimeOwnerPk: stakeSeedArgs.recipient.ownerPk,
        valueAtomic: stakeSeedPrepared.valueAtomic,
        credits: stakeSeedPrepared.credits,
      },
      config,
    });
    claimViews.push({
      role: "stake_seed_owner",
      stakeIndex,
      recordCount: rows.length,
      valueAtomic: stakeSeedPrepared.valueAtomic,
      credits: stakeSeedPrepared.credits,
      rho: stakeSeedNote.rho,
      ownerPk: stakeSeedArgs.recipient.ownerPk,
      spendSecret: stakeSeedArgs.recipient.spendSecret,
      commitment: stakeSeedDraft.commitment,
      txid: stakeSeedMined.revealTxid,
    });
  }
  const noReferrerRows = mintReplay.state.pendingEntitlements.filter(
    (row) => row.role === "no_referrer" && row.claimed !== true,
  );
  if (noReferrerRows.length < 1 || noReferrerRows.some((row) => row.ownerId !== P(56)))
    throw new Error("no-referrer MINT reward did not accrue to the configured private owner");
  const noRefClaimParts = partitionClaimRows(noReferrerRows);
  for (const [noRefBatch, noRefRows] of noRefClaimParts.entries()) {
    const noRefClaim = {
      recordIds: noRefRows.map((row) => row.id),
      recipient: await nextClaimRecipient(),
      carrierFundingUtxo: asUtxo((await confirmedCoins(19, 1))[0]),
      carrierSigningPubKeyHex: Buffer.from(pubSchnorr(carrierSecret)).toString("hex"),
      feeRateSatVb: 1,
      statusView: {
        ...regtestRuleState(),
        config,
        height: await rpc("getblockcount"),
        mint: {
          closeHeight: mintReplay.state.closeHeight,
          entitlements: mintReplay.state.pendingEntitlements,
        },
        proofKeys: {
          claimOwner: JSON.parse(await readFile(resolve(root, "build/claim-owner/verification_key.json"), "utf8")),
        },
      },
    };
    const noRefPrepared = await prepareClaim(noRefClaim),
      noRefProofs = await Promise.all(
        noRefPrepared.owners.map(async (ownerId) => ({
          ownerId,
          proof: await createClaimOwnerProof({
            network: "regtest",
            ownerId,
            claimPayloadHash: noRefPrepared.claimPayloadHash,
            spendSecret: "56",
          }),
        })),
      );
    const noRefDraft = await buildClaim({
      ...noRefClaim,
      proofResults: noRefProofs,
    });
    const noRefMined = await broadcastPair(
      noRefDraft,
      fundingSecret,
      carrierSecret,
      `CLAIM no-referrer rewards ${noRefBatch}`,
    );
    blocks = await snapshotBlocks();
    mintReplay = await replayMintChainWithTestConfiguration({
      blockFiles: blocks,
      config,
      testConfiguration,
    });
    if (!mintReplay.events.find((row) => row.txid === noRefMined.revealTxid)?.accepted)
      throw new Error("no-referrer reward CLAIM failed raw replay");
    claimViews.push({
      role: "no_referrer_reward",
      recordCount: noRefRows.length,
      txid: noRefMined.revealTxid,
      stateRoot: mintReplay.stateRoot,
    });
  }
  const referralEntitlementIds = entitlementIdsFor(miniMintTxids, "referral");
  const referralRows = mintReplay.state.pendingEntitlements.filter(
    (row) => row.claimed !== true && referralEntitlementIds.has(row.id),
  );
  if (referralRows.length !== mainMintTransactionCount || referralRows.some((row) => row.ownerId !== referralOwnerPk))
    throw new Error("referral MINT rewards did not accrue to the configured referrer");
  for (const [referralBatch, rows] of partitionClaimRows(referralRows).entries()) {
    const [funding] = await confirmedCoins(19, 1),
      recipient = await nextClaimRecipient();
    const args = {
      recordIds: rows.map((row) => row.id),
      recipient,
      carrierFundingUtxo: asUtxo(funding),
      carrierSigningPubKeyHex: Buffer.from(pubSchnorr(carrierSecret)).toString("hex"),
      feeRateSatVb: 1,
      statusView: {
        ...regtestRuleState(),
        config,
        height: await rpc("getblockcount"),
        mint: {
          closeHeight: mintReplay.state.closeHeight,
          entitlements: mintReplay.state.pendingEntitlements,
        },
        proofKeys: {
          claimOwner: JSON.parse(await readFile(resolve(root, "build/claim-owner/verification_key.json"), "utf8")),
        },
      },
    };
    const prepared = await prepareClaim(args),
      proofResults = await Promise.all(
        prepared.owners.map(async (ownerId) => ({
          ownerId,
          proof: await createClaimOwnerProof({
            network: "regtest",
            ownerId,
            claimPayloadHash: prepared.claimPayloadHash,
            spendSecret: keyByOwner.get(ownerId),
          }),
        })),
      );
    const draft = await buildClaim({ ...args, proofResults }),
      mined = await broadcastPair(draft, fundingSecret, carrierSecret, `CLAIM referral rewards ${referralBatch}`);
    blocks = await snapshotBlocks();
    mintReplay = await replayMintChainWithTestConfiguration({
      blockFiles: blocks,
      config,
      testConfiguration,
    });
    if (!mintReplay.events.find((row) => row.txid === mined.revealTxid)?.accepted)
      throw new Error("referral reward CLAIM failed raw replay");
    claimViews.push({
      role: "referral_reward",
      recordCount: rows.length,
      txid: mined.revealTxid,
      stateRoot: mintReplay.stateRoot,
    });
  }

  const capMintTxids = new Set(
    mints.filter((row) => row.index >= mainMintTransactionCount).map((row) => row.revealTxid),
  );
  const capBuyerEntitlementIds = entitlementIdsFor(capMintTxids, "buyer");
  const tradeRows = mintReplay.state.pendingEntitlements
    .filter((row) => row.claimed !== true && capBuyerEntitlementIds.has(row.id))
    .slice(0, M4_ONE_FIFTH_TEST_PARAMETERS.tradeReserveMintCount);
  if (tradeRows.length !== M4_ONE_FIFTH_TEST_PARAMETERS.tradeReserveMintCount) {
    throw new Error("trade reserve lacks individually recovered MINT records");
  }
  const tradeClaimArgs = {
    recordIds: tradeRows.map((row) => row.id),
    recipient: await nextClaimRecipient(),
    carrierFundingUtxo: asUtxo((await confirmedCoins(19, 1))[0]),
    carrierSigningPubKeyHex: Buffer.from(pubSchnorr(carrierSecret)).toString("hex"),
    feeRateSatVb: 1,
    statusView: {
      ...regtestRuleState(),
      config,
      height: await rpc("getblockcount"),
      mint: {
        closeHeight: mintReplay.state.closeHeight,
        entitlements: mintReplay.state.pendingEntitlements,
      },
      proofKeys: {
        claimOwner: JSON.parse(await readFile(resolve(root, "build/claim-owner/verification_key.json"), "utf8")),
      },
    },
  };
  const tradePrepared = await prepareClaim(tradeClaimArgs),
    tradeProofs = await Promise.all(
      tradePrepared.owners.map(async (ownerId) => ({
        ownerId,
        proof: await createClaimOwnerProof({
          network: "regtest",
          ownerId,
          claimPayloadHash: tradePrepared.claimPayloadHash,
          spendSecret: keyByOwner.get(ownerId),
        }),
      })),
    );
  const tradeDraft = await buildClaim({
    ...tradeClaimArgs,
    proofResults: tradeProofs,
  });
  const tradeClaimMined = await broadcastPair(tradeDraft, fundingSecret, carrierSecret, "CLAIM cap-fill trade reserve");
  blocks = await snapshotBlocks();
  mintReplay = await replayMintChainWithTestConfiguration({
    blockFiles: blocks,
    config,
    testConfiguration,
  });
  if (!mintReplay.events.find((row) => row.txid === tradeClaimMined.revealTxid)?.accepted)
    throw new Error("trade reserve CLAIM failed raw-block replay");
  const tradeClaimNote = await deriveClaimNote({
    txid: tradeClaimMined.revealTxid,
    sequence: 0,
    row: {
      oneTimeOwnerPk: tradeClaimArgs.recipient.ownerPk,
      valueAtomic: tradePrepared.valueAtomic,
      credits: tradePrepared.credits,
    },
    config,
  });
  const tradeClaim = {
    role: "trade_reserve",
    recordCount: tradeRows.length,
    owners: tradePrepared.owners,
    valueAtomic: tradePrepared.valueAtomic,
    credits: tradePrepared.credits,
    rho: tradeClaimNote.rho,
    ownerPk: tradeClaimArgs.recipient.ownerPk,
    spendSecret: tradeClaimArgs.recipient.spendSecret,
    commitment: tradeDraft.commitment,
    txid: tradeClaimMined.revealTxid,
    revealVsize: tradeClaimMined.raws[1].vsize,
  };
  claimViews.push(tradeClaim);

  const stakes = [];
  const stakeChangeSpendSecrets = [];
  const stakeSigningSecrets = [];
  const stakeRefundSpendSecrets = [];
  const stakeVk = JSON.parse(await readFile(resolve(root, "build/transfer2x2-referral/verification_key.json"), "utf8"));
  const stakeVkPath = resolve(root, "build/transfer2x2-referral/verification_key.json");
  const listingVkPath = resolve(root, "build/transfer2x2-referral/verification_key.json");
  const emptyChainReportPath = join(fixtureDir, "empty-listing-source-report.json");
  const emptySourceKeysPath = join(fixtureDir, "empty-listing-source-keys.json");
  await writeFile(emptyChainReportPath, JSON.stringify({ cases: [], oversell_replays: {} }));
  await writeFile(emptySourceKeysPath, JSON.stringify({ buyerSpendSecret: "50" }));
  let marketReplay;
  let replayCursorHeight = -1;
  // The validator's split of a BUY across sellers and node groups (allocateMarketBuyPayouts). The replay accepting a
  // BUY is the authoritative check; these amounts make the coverage report's evidence concrete.
  const expectedBuyPayout = ({ lotGrossSats, nodeGroupIndexByLot, hasReferrer }) =>
    allocateMarketBuyPayouts({
      grossSats: lotGrossSats.reduce((sum, amount) => sum + amount, 0n),
      sellerGrossSats: lotGrossSats,
      nodeGroupIndexByLot,
      hasReferrer,
      rules: {
        referrerFeeBps: config.market.referrer_fee_bps,
        nodeFeeBps: config.market.node_fee_bps,
        fixedNodeFeeSats: config.market.buyer_fixed_fee_sats,
        anchorRefundSats: config.market.anchor_refund_sats_per_share,
        dustThresholdSats: MARKET_DUST_THRESHOLD_SATS,
        version: Number(config.market.rules_version ?? 1),
      },
    });
  // Each node fee output's expected amount, read from the BUY payload's own indexes: the fixed node fee is merged into
  // the output at fixedNodeFeeOutputIndex.
  const expectedNodeFeeOutputs = (payload, payout) =>
    payload.nodeFeeOutputIndexes.map((outputIndex, groupIndex) => ({
      outputIndex,
      amountSats: (
        payout.nodeSatsByGroup[groupIndex] +
        (outputIndex === payload.fixedNodeFeeOutputIndex ? BigInt(payout.quote.fixedNodeFeeSats) : 0n)
      ).toString(),
    }));
  const replayMarket = async ({ full = false } = {}) => {
    if (full) replayCursorHeight = -1;
    const selectedFiles = replayCursorHeight < 0 ? blocks : blocks.filter((row) => row.height > replayCursorHeight);
    if (!selectedFiles.length && marketReplay) return marketReplay;
    // The raw extractor verifies linkage from genesis, so parse the verified
    // fixture and then feed only the unprocessed suffix into the state replay.
    const allRawBlocks = extractMarketBlocks(blocks, config.protocol.bitcoin_regtest_genesis_hash);
    const rawBlocks =
      replayCursorHeight < 0 ? allRawBlocks : allRawBlocks.filter((row) => row.height > replayCursorHeight);
    marketReplay = await replayMarketBlocksWithTestConfiguration(
      {
        blocks: rawBlocks,
        config,
        claimAware: true,
        verifyClaimOwnerProof: claimOwnerProofVerifierFor("regtest"),
        ...(replayCursorHeight >= 0 && marketReplay
          ? {
              initialLedger: marketReplay.ledger,
              initialNodeLedger: marketReplay.nodeLedger,
            }
          : {}),
        verifyMint: async (context) =>
          verifyMintTransactionForTesting(
            {
              payload: Buffer.from(context.tx.zsat_payload_hex ?? context.tx.marketPayloadHex, "hex"),
              outputs: context.tx.outputs,
              config,
              mintedShares: context.mintedShares,
              mintSoldAtomic: context.mintSoldAtomic,
              txid: context.tx.txid,
              decodedPayload: context.payload,
              referralRewardOwnerPk: context.referralRewardOwnerPk,
            },
            testConfiguration,
          ),
        verifyStake: async (context) => {
          return verifyStakeProof({ network: "regtest", payload: context.payload, verificationKeyPath: stakeVkPath });
        },
        verifyTransfer: async (context) => {
          return verifyTransferProof({
            network: "regtest",
            payload: context.payload,
            verificationKeyPath: stakeVkPath,
          });
        },
        verifyListing: async (context) => {
          const terms = validateListingTerms({
            payload: context.payload,
            outputs: context.tx.outputs,
            config,
            listingHeight: context.block.height,
            allowedRefHeights: context.allowedRefHeights,
            priceAtRefHeight: context.priceAtRefHeight,
            ruleVersion: context.ruleVersion,
          });
          return terms.valid
            ? verifyListingProof({
                payload: context.payload,
                config,
                verificationKeyPath: listingVkPath,
              })
            : terms;
        },
        verifyMultiBuy: async (context) =>
          validateMultiListingBuyPayment({
            payload: context.payload,
            tx: context.tx,
            listings: context.listings,
            config,
            referralContext: context.referralContext,
            grossSats: context.grossSats,
          }),
      },
      testConfiguration,
    );
    replayCursorHeight = blocks.at(-1)?.height ?? replayCursorHeight;
    return marketReplay;
  };
  await replayMarket();
  const stakeSeedClaims = claimViews.filter((row) => row.role === "stake_seed_owner");
  const requiredStakeClaimCount = mintPlan.nodes * M4_ONE_FIFTH_TEST_PARAMETERS.stakeInputNoteCount;
  if (stakeSeedClaims.length !== requiredStakeClaimCount) {
    throw new Error(`STAKE fixture requires ${requiredStakeClaimCount} CLAIM notes`);
  }
  const stakeAtomic = BigInt(config.nodes.stake_atomic_zsat);
  if (stakeAtomic !== MIN_STAKE_ATOMIC || stakeAtomic !== BigInt(mintPlan.minimumStakeAtomic)) {
    throw new Error("M4 stake amount does not match the regtest consensus minimum");
  }
  for (let i = 0; i < mintPlan.nodes; i++) {
    const claimStart = i * M4_ONE_FIFTH_TEST_PARAMETERS.stakeInputNoteCount;
    const claimInputs = stakeSeedClaims
      .slice(claimStart, claimStart + M4_ONE_FIFTH_TEST_PARAMETERS.stakeInputNoteCount)
      .map((claim) => ({
        note: {
          assetId: "0",
          valueAtomic: String(claim.valueAtomic),
          value: String(claim.valueAtomic),
          credits: String(claim.credits),
          ownerPk: String(claim.ownerPk),
          rho: String(claim.rho),
          s: "0",
          commitment: String(claim.commitment),
        },
        spendSecret: claim.spendSecret,
      }));
    const inputNoteAtomic = claimInputs.reduce((sum, input) => sum + BigInt(input.note.valueAtomic), 0n);
    const minimumChangeAtomic = BigInt(mintPlan.stakeChangeReserveShares) * ATOMIC_PER_SHARE;
    if (inputNoteAtomic < stakeAtomic || inputNoteAtomic - stakeAtomic < minimumChangeAtomic) {
      throw new Error(`STAKE ${i} seed notes do not cover minimum stake and planned unstake change`);
    }
    const note = claimInputs[0].note;
    const nodeSecret = secret(70 + i),
      nodeSignSecret = secret(80 + i);
    stakeSigningSecrets.push(Buffer.from(nodeSignSecret).toString("hex"));
    const nodePayoutScriptHex = `5120${Buffer.from(pubSchnorr(nodeSecret)).toString("hex")}`;
    const nodeSignPk = nodeSignPublicKey(Buffer.from(nodeSignSecret).toString("hex"));
    const marker = {
      sats: Number(config.market.p2a_marker_sats ?? config.mint.p2a_marker_sats),
      scriptHex: config.market.p2a_marker_script ?? config.mint.p2a_marker_script,
    };
    const coins = await confirmedCoins(19, 2);
    const fundingUtxo = asUtxo(coins[0]),
      carrierFundingUtxo = asUtxo(coins[1]);
    const fundingScriptHex = fundingUtxo.scriptHex;
    const priorUsedViewKeyIndexes = [...usedViewKeyIndexes];
    const stakeViewKeyIndexes = takeViewKeyIndexes("change", "refund");
    const buildProof = async (outputs) =>
      createStakeProofInBrowser({
        inputs: claimInputs,
        leafCommitments: marketReplay.ledger.noteCommitments,
        seedHex: TEST_VIEW_SEED_HEX,
        changeViewKeyIndex: stakeViewKeyIndexes.change,
        refundViewKeyIndex: stakeViewKeyIndexes.refund,
        usedViewKeyIndexes: priorUsedViewKeyIndexes,
        stakeAtomic: stakeAtomic.toString(),
        nodePayoutScriptHex,
        nodeSignPk,
        outputs,
        wasm: new Uint8Array(
          await readFile(resolve(root, "build/transfer2x2-referral/transfer2x2-referral_js/transfer2x2-referral.wasm")),
        ),
        zkey: new Uint8Array(
          await readFile(resolve(root, "build/transfer2x2-referral/transfer2x2-referral-local-test.zkey")),
        ),
        verificationKey: JSON.parse(await readFile(stakeVkPath, "utf8")),
      });
    const statusView = { ...regtestRuleState(), config, proofKeys: { stake: stakeVk } },
      carrierSigningPubKeyHex = Buffer.from(pubSchnorr(carrierSecret)).toString("hex");
    const carrierValue = BigInt(config.market.carrier_commit_sats ?? 50_000);
    const makePlan = (carrierScriptHex, carrierWitnessBytes) =>
      planFunding({
        fundingUtxos: [],
        requiredInputs: [
          {
            txid: fundingUtxo.txid,
            index: fundingUtxo.index,
            witnessUtxo: {
              scriptHex: fundingUtxo.scriptHex,
              amountSats: fundingUtxo.amountSats,
            },
            estimatedWitnessBytes: 109,
          },
          {
            txid: "00".repeat(32),
            index: 0,
            witnessUtxo: {
              scriptHex: carrierScriptHex,
              amountSats: carrierValue.toString(),
            },
            estimatedWitnessBytes: carrierWitnessBytes,
          },
        ],
        outputs: [{ amountSats: String(marker.sats), scriptHex: marker.scriptHex }],
        changeScriptHex: fundingScriptHex,
        feeRateSatVb: 1,
        network: config.protocol.network,
      });
    const outputsFromPlan = (plan) =>
      plan.outputs.map((output) => ({
        sats: output.amountSats,
        scriptHex: output.scriptHex,
      }));
    const initialOutputs = outputsFromPlan(makePlan(`5120${carrierSigningPubKeyHex}`, 67));
    const initialProof = await buildProof(initialOutputs);
    const initialPayload = createStakePayloadBrowser({
      ...initialProof.stake,
      stakeProof: initialProof.stakeProof,
      outputs: initialOutputs,
    });
    const carrier = payloadCarrier(initialPayload.payloadHex, carrierSigningPubKeyHex);
    const carrierWitnessBytes = estimateCarrierWitnessBytes(carrier, initialPayload.payloadHex);
    const outputs = outputsFromPlan(makePlan(bytesHex(carrier.script), carrierWitnessBytes));
    const proof = await buildProof(outputs);
    // The stake proof always derives the UNSTAKE refund key from the view seed at its refund key index.
    const { refundSpendSecret } = await deriveRefundSpendSecretFromSeed({
      seedHex: TEST_VIEW_SEED_HEX,
      keyIndex: proof.refundViewKeyIndex,
    });
    stakeRefundSpendSecrets.push(refundSpendSecret);
    const draft = await buildStakeInBrowser({
      stake: proof.stake,
      stakeProof: proof.stakeProof,
      outputs,
      fundingUtxos: [fundingUtxo],
      carrierFundingUtxo,
      carrierSigningPubKeyHex,
      feeRateSatVb: 1,
      statusView,
    });
    const mined = await broadcastPair(draft, fundingSecret, carrierSecret, `STAKE ${i}`);
    const row = {
      index: i,
      txid: mined.revealTxid,
      stakeTxid: mined.revealTxid,
      height: (await rpc("getblockheader", [mined.revealBlockHash])).height,
      nodePayoutScriptHex,
      unstakeRefundPk: proof.stake.unstakeRefundPk,
      ...(browserStakeChangeListMode
        ? {
            changeOwnerPk: note.ownerPk,
            changeViewKeyIndex: proof.changeViewKeyIndex,
          }
        : {}),
      stakeAtomic: stakeAtomic.toString(),
      vsize: mined.raws[1].vsize,
      feeSats: draft.networkFeeSats,
      nullifiers: proof.nullifiers,
      changeCommitment: proof.outputCommitments[0],
      changeNote: proof.changeNote,
    };
    stakes.push(row);
    if (browserStakeChangeListMode) stakeChangeSpendSecrets.push(claimInputs[0].spendSecret);
    blocks = await snapshotBlocks();
    const replay = await replayMarket();
    const accepted = replay.events.find((event) => event.txid === row.txid);
    if (!accepted?.accepted) throw new Error(`STAKE ${i} replay rejected: ${JSON.stringify(accepted)}`);
    row.stateRoot = replay.stateRoot;
  }

  const digests = [];
  const digestMarker = {
    sats: Number(config.market.p2a_marker_sats ?? config.mint.p2a_marker_sats),
    scriptHex: config.market.p2a_marker_script ?? config.mint.p2a_marker_script,
  };
  const submitDigest = async (i) => {
    const stake = stakes[i],
      checkpoint = marketReplay.stateRoots.at(-1),
      height = checkpoint.height,
      stateRoot = checkpoint.stateRoot;
    const fields = {
      stakeTxid: stake.txid,
      height,
      blockHash: await rpc("getblockhash", [height]),
      stateRoot,
      running_version: 1,
      signal: { V: 0, H: 0, rule_hash: "00".repeat(32) },
    };
    fields.sig = signNodeDigest(fields, stakeSigningSecrets[i]);
    const [fundingCoin, carrierCoin] = await confirmedCoins(19, 2),
      fundingUtxo = asUtxo(fundingCoin),
      carrierFundingUtxo = asUtxo(carrierCoin);
    const extraScriptHex = fundingUtxo.scriptHex,
      carrierSigningPubKeyHex = Buffer.from(pubSchnorr(carrierSecret)).toString("hex");
    const statusView = { config };
    const payload = createDigestPayloadBrowser({
      ...fields,
      digestVersion: 4,
      apiUrl: "",
      outputs: [digestMarker],
    });
    const carrier = payloadCarrier(payload.payloadHex, carrierSigningPubKeyHex);
    const carrierWitnessBytes = estimateCarrierWitnessBytes(carrier, payload.payloadHex);
    const fundingPlan = planFunding({
      fundingUtxos: [],
      requiredInputs: [
        {
          txid: fundingUtxo.txid,
          index: fundingUtxo.index,
          witnessUtxo: {
            scriptHex: fundingUtxo.scriptHex,
            amountSats: fundingUtxo.amountSats,
          },
          estimatedWitnessBytes: 109,
        },
        {
          txid: "00".repeat(32),
          index: 0,
          witnessUtxo: {
            scriptHex: bytesHex(carrier.script),
            amountSats: String(config.market.carrier_commit_sats ?? 50_000),
          },
          estimatedWitnessBytes: carrierWitnessBytes,
        },
      ],
      outputs: [
        {
          amountSats: String(digestMarker.sats),
          scriptHex: digestMarker.scriptHex,
        },
      ],
      changeScriptHex: extraScriptHex,
      feeRateSatVb: 1,
      network: config.protocol.network,
    });
    const outputs = fundingPlan.outputs.map((output) => ({
      sats: output.amountSats,
      scriptHex: output.scriptHex,
    }));
    const draft = buildDigest({
      ...fields,
      outputs,
      fundingUtxos: [fundingUtxo],
      carrierFundingUtxo,
      carrierSigningPubKeyHex,
      feeRateSatVb: 1,
      statusView,
    });
    const mined = await broadcastPair(draft, fundingSecret, carrierSecret, `DIGEST ${i}`);
    blocks = await snapshotBlocks();
    const replay = await replayMarket();
    const accepted = replay.events.find((event) => event.txid === mined.revealTxid);
    if (!accepted?.accepted) throw new Error(`DIGEST ${i} raw-block replay rejected: ${JSON.stringify(accepted)}`);
    digests.push({
      index: i,
      txid: mined.revealTxid,
      stakeTxid: stake.txid,
      height,
      reportedStateRoot: stateRoot,
      vsize: mined.raws[1].vsize,
      feeSats: draft.feeSats,
      stateRootAfter: replay.stateRoot,
    });
  };
  for (let i = 0; i < stakes.length; i++) await submitDigest(i);

  await rpc("generatetoaddress", [config.market.open_warmup_blocks - 16, minerAddress]);
  blocks = await snapshotBlocks();
  await replayMarket();
  if (!marketReplay.state.nodes.marketCandidateSinceHeight)
    throw new Error("market gate did not enter warmup after three fresh node DIGESTs");
  for (let i = 0; i < stakes.length; i++) await submitDigest(i);
  await rpc("generatetoaddress", [16, minerAddress]);
  blocks = await snapshotBlocks();
  await replayMarket();
  if (!marketReplay.state.nodes.marketOpenedAtHeight)
    throw new Error(`market gate did not open after ${config.market.open_warmup_blocks} warmup blocks`);

  const transfers = [];
  // Keep the scheduled stake notes dedicated to the nodes and the separate
  // CLAIM note as the spendable transfer-chain fixture.
  let transferNote = {
    assetId: "0",
    valueAtomic: String(claimViews[1].valueAtomic),
    value: String(claimViews[1].valueAtomic),
    credits: String(claimViews[1].credits),
    ownerPk: String(claimViews[1].ownerPk),
    rho: String(claimViews[1].rho),
    s: "0",
    commitment: String(claimViews[1].commitment),
  };
  let transferSpendSecret = String(claimViews[1].spendSecret);
  const transferCount = coverageSmokeMode ? 0 : LEGACY_TRANSFER_COUNT;
  for (let i = 0; i < transferCount; i++) {
    const recipientSecret = i % 2 === 0 ? "51" : "50";
    const recipientViewSecretHex = Buffer.alloc(32, (i + 1) & 0xff).toString("hex");
    const [fundingCoin, carrierCoin] = await confirmedCoins(19, 2);
    const fundingUtxo = asUtxo(fundingCoin),
      carrierFundingUtxo = asUtxo(carrierCoin),
      fundingScriptHex = fundingUtxo.scriptHex;
    const marker = {
      sats: config.transfer.anchor_sats,
      scriptHex: config.mint.p2a_marker_script,
    };
    const changeViewKeyIndex = takeViewKeyIndexes("change").change;
    const createProof = (extraOutputs) =>
      createKnownNoteSpendProof({
        note: transferNote,
        spendSecret: transferSpendSecret,
        leafCommitments: marketReplay.ledger.noteCommitments,
        seedHex: TEST_VIEW_SEED_HEX,
        changeViewKeyIndex,
        configPath,
        wasmPath: resolve(root, "build/transfer2x2-referral/transfer2x2-referral_js/transfer2x2-referral.wasm"),
        zkeyPath: resolve(root, "build/transfer2x2-referral/transfer2x2-referral-local-test.zkey"),
        recipient: {
          spendSecret: recipientSecret,
          viewSecretHex: recipientViewSecretHex,
        },
        transferValueAtomic: transferNote.valueAtomic,
        extraOutputs,
      });
    const statusView = { ...regtestRuleState(), config, proofKeys: { transfer: stakeVk } };
    const carrierSigningPubKeyHex = Buffer.from(pubSchnorr(carrierSecret)).toString("hex");
    const proof = await proveWithPlannedChange({
      prove: createProof,
      fundingUtxo,
      marker,
      carrierSigningPubKeyHex,
      feeRateSatVb: 1,
      changeScriptHex: fundingScriptHex,
      network: config.protocol.network,
    });
    const draft = await buildTransfer({
      proofResult: proof,
      outputs: proof.outputs,
      fundingUtxos: [fundingUtxo],
      carrierFundingUtxo,
      carrierSigningPubKeyHex,
      feeRateSatVb: 1,
      feeMode: "self",
      statusView,
    });
    const mined = await broadcastPair(draft, fundingSecret, carrierSecret, `TRANSFER ${i}`);
    blocks = await snapshotBlocks();
    const replay = await replayMarket();
    const accepted = replay.events.find((event) => event.txid === mined.revealTxid);
    if (!accepted?.accepted) throw new Error(`TRANSFER ${i} raw-block replay rejected: ${JSON.stringify(accepted)}`);
    transfers.push({
      index: i,
      txid: mined.revealTxid,
      height: (await rpc("getblockheader", [mined.revealBlockHash])).height,
      vsize: mined.raws[1].vsize,
      feeSats: draft.feeSats,
      stateRoot: replay.stateRoot,
    });
    transferNote = proof.outputNotes[0];
    transferSpendSecret = recipientSecret;
  }

  // The market requires a recent digest from an active node when each LIST is
  // built. These mined transfers span more than STATUS_DIGEST_INTERVAL_BLOCKS, so
  // refresh all four nodes on the current replay root before trading.
  for (let i = 0; i < stakes.length; i++) await submitDigest(i);

  const marketOperations = {
    listings: [],
    cancels: [],
    buys: [],
    setupTransfers: [],
  };
  const marketStatusView = () => {
    const history = marketReplay.ledger.priceHistory;
    const current = history.at(-1);
    const previous = history.at(-2);
    const listings = [...marketReplay.ledger.listings.values()].map((listing) => ({
      ...listing,
      lots: listing.lots.map((lot) => ({
        ...lot,
        anchorInput: anchorInputs.get(`${listing.id}:${lot.lotIndex}`) ?? null,
      })),
    }));
    return {
      ...regtestRuleState(marketReplay.nodeLedger, awaitableHeight),
      height: awaitableHeight,
      config,
      proofKeys: { listing: stakeVk },
      referralBindings: marketReplay.ledger.referralBindings,
      referrers: marketReplay.ledger.referrers,
      nodes: {
        stakes: [...marketReplay.nodeLedger.stakes.values()],
        digests: marketReplay.nodeLedger.digests,
        marketOpenedAtHeight: marketReplay.nodeLedger.marketOpenedAtHeight,
      },
      market: {
        open: true,
        currentPrice: marketReplay.ledger.currentPrice,
        priceHistory: history,
        currentRefHeight: current?.height ?? marketReplay.nodeLedger.marketOpenedAtHeight,
        previousRefHeight: previous?.height,
        allowedRefHeights: [current?.height, previous?.height].filter(Number.isSafeInteger),
        priceByRefHeight: Object.fromEntries(history.map((row) => [row.height, row.price])),
        predictedListingHeight: awaitableHeight + 2,
        listings,
      },
    };
  };
  let awaitableHeight = await rpc("getblockcount");
  const anchorInputs = new Map();
  const listingAnchorSecrets = new Map();
  const freshFundingPair = async () => {
    const coins = await confirmedCoins(19, 2);
    return {
      fundingUtxo: asUtxo(coins[0]),
      carrierFundingUtxo: asUtxo(coins[1]),
    };
  };
  const listOne = async ({
    note,
    spendSecret,
    valueAtomic,
    lotValues = null,
    unitPriceSats,
    label,
    browserProof = false,
    sellerAnchorSecret = takeAnchorSecret(),
  }) => {
    awaitableHeight = await rpc("getblockcount");
    const view = marketStatusView(),
      refHeight = view.market.currentRefHeight;
    const { fundingUtxo, carrierFundingUtxo } = await freshFundingPair();
    const carrierSigningPubKeyHex = Buffer.from(pubSchnorr(carrierSecret)).toString("hex");
    const sellerAnchorSigningPubKeyHex = Buffer.from(pubSchnorr(sellerAnchorSecret)).toString("hex");
    const requestedLotValues = lotValues?.map(String) ?? [String(valueAtomic)];
    const lots = requestedLotValues.map((value) => ({
      valueAtomic: value,
      unitPriceSats,
    }));
    const placeholder = {
      lots,
      noteRoot: "1",
      changeCiphertextHex: "11".repeat(176),
      sellerRefundPk: claimViews[0].ownerPk,
      sellerRefundViewPkHex: "22".repeat(32),
      sellerRecognitionCiphertextHex: "33".repeat(176),
      fundingUtxos: [fundingUtxo],
      carrierFundingUtxo,
      carrierSigningPubKeyHex,
      anchorSigningPubKeyHex: sellerAnchorSigningPubKeyHex,
      feeRateSatVb: 1,
      feeMode: "self",
      statusView: view,
      refHeight,
    };
    const prepared = await prepareList(placeholder);
    let outputs = prepared.outputs.map((row) => ({
      sats: Number(row.amountSats),
      scriptHex: row.scriptHex,
    }));
    const inputNote = {
      ...note,
      assetId: "0",
      value: String(note.value ?? note.valueAtomic),
      credits: String(note.credits ?? "0"),
      ownerPk: String(note.ownerPk),
      rho: String(note.rho),
      s: String(note.s ?? "0"),
      commitment: String(note.commitment),
      ...(typeof note.memoHash === "string" ? { memoHash: Buffer.from(note.memoHash, "hex") } : {}),
    };
    const leafIndex = marketReplay.ledger.noteCommitments.indexOf(inputNote.commitment);
    if (leafIndex < 0) throw new Error(`${label}: LIST note commitment is absent from replay tree`);
    const request = {
      operation: "LIST",
      shareTableAtomic: requestedLotValues,
      sharePricesSats: requestedLotValues.map(() => unitPriceSats),
      currentPrice: view.market.currentPrice,
      refHeight,
    };
    let proof, draft;
    const priorUsedViewKeyIndexes = [...usedViewKeyIndexes];
    const listViewKeyIndexes = takeViewKeyIndexes("change", "refund");
    let browserListingChange;
    if (browserProof) {
      browserListingChange = await createListingChangeInBrowser({
        inputs: [{ note: inputNote, spendSecret }],
        leafCommitments: marketReplay.ledger.noteCommitments,
        seedHex: TEST_VIEW_SEED_HEX,
        vPubOutAtomic: prepared.vPubOutAtomic,
        creditsSpent: prepared.creditsSpent,
        changeViewKeyIndex: listViewKeyIndexes.change,
        refundViewKeyIndex: listViewKeyIndexes.refund,
        usedViewKeyIndexes: priorUsedViewKeyIndexes,
      });
      const browserPrepared = await prepareList({
        ...placeholder,
        noteRoot: browserListingChange.noteRoot,
        changeCiphertextHex: browserListingChange.changeCiphertextHex,
        sellerRefundPk: browserListingChange.sellerRefundPk,
        sellerRefundViewPkHex: browserListingChange.sellerRefundViewPkHex,
        sellerRecognitionCiphertextHex: browserListingChange.sellerRecognitionCiphertextHex,
      });
      outputs = browserPrepared.outputs.map((row) => ({
        sats: Number(row.amountSats),
        scriptHex: row.scriptHex,
      }));
    }
    // prepareList uses a fixed-shape proof placeholder. The carrier witness
    // estimate can differ by a few vbytes from a compressed real proof; feed
    // the exact final change back into the local statement until hbody seals it.
    for (let attempt = 0; attempt < 8; attempt++) {
      if (browserProof) {
        const browserPrepared = await prepareList({
          ...placeholder,
          noteRoot: browserListingChange.noteRoot,
          changeCiphertextHex: browserListingChange.changeCiphertextHex,
          sellerRefundPk: browserListingChange.sellerRefundPk,
          sellerRefundViewPkHex: browserListingChange.sellerRefundViewPkHex,
          sellerRecognitionCiphertextHex: browserListingChange.sellerRecognitionCiphertextHex,
        });
        const listingProof = await createListingProofInBrowser({
          listingChange: browserListingChange,
          hbody: browserPrepared.hbody,
          wasm: new Uint8Array(
            await readFile(
              resolve(root, "build/transfer2x2-referral/transfer2x2-referral_js/transfer2x2-referral.wasm"),
            ),
          ),
          zkey: new Uint8Array(
            await readFile(resolve(root, "build/transfer2x2-referral/transfer2x2-referral-local-test.zkey")),
          ),
          verificationKey: stakeVk,
        });
        proof = {
          root: browserListingChange.noteRoot,
          payload: { ...browserListingChange, listingProof },
          changeNote: browserListingChange.changeNote,
          outputCommitments: listingProof.outputCommitments,
          sellerRefundTerms: {
            sellerRefundPk: browserListingChange.sellerRefundPk,
            spendSecret: String(
              (
                await deriveRefundSpendSecretFromSeed({
                  seedHex: TEST_VIEW_SEED_HEX,
                  keyIndex: browserListingChange.refundViewKeyIndex,
                })
              ).refundSpendSecret,
            ),
          },
        };
      } else {
        proof = await createListingSpendProof({
          request: {
            ...request,
            seedHex: TEST_VIEW_SEED_HEX,
            changeViewKeyIndex: listViewKeyIndexes.change,
            refundViewKeyIndex: listViewKeyIndexes.refund,
            outputs: outputs.map((row) => ({ ...row })),
            spendNoteOverride: inputNote,
            spendOwnerPkOverride: inputNote.ownerPk,
            spendSecretOverride: spendSecret,
            spendAdditionalIndex: leafIndex,
          },
          configPath,
          chainReportPath: emptyChainReportPath,
          fixtureDir,
          sourceMintKeysPath: emptySourceKeysPath,
          priorTransferPaths: [],
          spendTransferPath: "",
          additionalPriorCommitments: marketReplay.ledger.noteCommitments,
          wasmPath: resolve(root, "build/transfer2x2-referral/transfer2x2-referral_js/transfer2x2-referral.wasm"),
          zkeyPath: resolve(root, "build/transfer2x2-referral/transfer2x2-referral-local-test.zkey"),
          verificationKeyPath: listingVkPath,
        });
      }
      try {
        draft = await buildList({
          lots,
          noteRoot: proof.root,
          changeCiphertextHex: proof.payload.changeCiphertextHex,
          sellerRefundPk: proof.payload.sellerRefundPk,
          sellerRefundViewPkHex: proof.payload.sellerRefundViewPkHex,
          sellerRecognitionCiphertextHex: proof.payload.sellerRecognitionCiphertextHex,
          listingProof: proof.payload.listingProof,
          fundingUtxos: [fundingUtxo],
          carrierFundingUtxo,
          carrierSigningPubKeyHex,
          anchorSigningPubKeyHex: sellerAnchorSigningPubKeyHex,
          feeRateSatVb: 1,
          feeMode: "self",
          statusView: view,
          refHeight,
        });
        // Plan B: the seller names no node; the node is assigned when the LIST confirms.
        if (Object.hasOwn(draft.payload, "nodePayoutScriptHex")) {
          throw new Error(`${label}: wallet builder put a node payout script in the LIST payload`);
        }
        break;
      } catch (error) {
        const match = error.message.match(/do not bind assembled payload: (\{.*\})$/);
        if (!match || attempt === 7) throw error;
        const details = JSON.parse(match[1]);
        const correctedChange = BigInt(details.changeSats);
        if (correctedChange === BigInt(outputs.at(-1).sats)) throw error;
        outputs.at(-1).sats = Number(correctedChange);
      }
    }
    const mined = await broadcastPair(draft, fundingSecret, carrierSecret, label);
    const signedAnchors = draft.anchorPresignPsbts.map((encoded) => {
      const presign = Transaction.fromPSBT(Uint8Array.from(Buffer.from(encoded, "base64")));
      presign.sign(sellerAnchorSecret, [SigHash.SINGLE_ANYONECANPAY]);
      return presign.getInput(0);
    });
    blocks = await snapshotBlocks();
    const replay = await replayMarket();
    const accepted = replay.events.find((event) => event.txid === mined.revealTxid && event.type === "LIST");
    if (!accepted?.accepted) throw new Error(`${label} replay failed: ${JSON.stringify(accepted)}`);
    const listing = replay.ledger.listings.get(mined.revealTxid);
    for (const [i, presignedInput] of signedAnchors.entries())
      anchorInputs.set(`${mined.revealTxid}:${i}`, {
        tapKeySig: Buffer.from(presignedInput.tapKeySig).toString("hex"),
        tapInternalKey: Buffer.from(presignedInput.tapInternalKey).toString("hex"),
        sighashType: SigHash.SINGLE_ANYONECANPAY,
        witnessUtxo: {
          scriptHex: listing.lots[i].anchorScriptHex,
          amountSats: String(config.market.anchor_refund_sats_per_share),
        },
        estimatedWitnessBytes: 67,
      });
    const result = {
      label,
      txid: mined.revealTxid,
      height: (await rpc("getblockheader", [mined.revealBlockHash])).height,
      valueAtomic: String(valueAtomic),
      lotValues: requestedLotValues,
      unitPriceSats,
      assignedStakeTxid: listing.assignedStakeTxid,
      nodePayoutScriptHex: listing.nodePayoutScriptHex,
      grossSats: String(draft.payload.lotGrossPricesSats[0]),
      sellerBurnAtomic: String(draft.payload.sellerBurnAtomic),
      vsize: mined.raws[1].vsize,
      feeSats: draft.feeSats,
      stateRoot: replay.stateRoot,
      nullifiers: [...(proof.payload.listingProof.nullifiers ?? [])],
      changeNote: proof.changeNote,
      changeCommitment: proof.outputCommitments[0],
      ...(browserProof ? {} : { sellerRefundSpendSecret: proof.sellerRefundTerms.spendSecret }),
      sellerRefundPk: proof.sellerRefundTerms.sellerRefundPk,
    };
    listingAnchorSecrets.set(mined.revealTxid, sellerAnchorSecret);
    marketOperations.listings.push(result);
    return result;
  };
  const cancelOne = async (listing) => {
    awaitableHeight = await rpc("getblockcount");
    const view = marketStatusView(),
      [funding] = await confirmedCoins(19, 2);
    const draft = buildCancel({
      selectedLots: [{ listingTxid: listing.txid, lotIndex: 0 }],
      fundingUtxo: asUtxo(funding),
      carrierSigningPubKeyHex: Buffer.from(pubSchnorr(carrierSecret)).toString("hex"),
      feeRateSatVb: 1,
      statusView: view,
    });
    const listingAnchorSecret = listingAnchorSecrets.get(listing.txid);
    if (!listingAnchorSecret) throw new Error(`CANCEL ${listing.label}: no anchor key recorded for ${listing.txid}`);
    const mined = await broadcastPair(draft, fundingSecret, carrierSecret, `CANCEL ${listing.label}`, [
      listingAnchorSecret,
    ]);
    blocks = await snapshotBlocks();
    const replay = await replayMarket();
    const accepted = replay.events.find((event) => event.txid === mined.revealTxid && event.type === "CANCEL");
    if (!accepted?.accepted) throw new Error(`CANCEL ${listing.label} replay failed: ${JSON.stringify(accepted)}`);
    const refunded = await deriveMarketNote({
      txid: mined.revealTxid,
      lotIndex: 0,
      valueAtomic: listing.valueAtomic,
      ownerPk: listing.sellerRefundPk,
      domain: config.market.refund_rho_domain,
      listingTxid: listing.txid,
    });
    if (!replay.state.noteCommitments.includes(refunded.commitment))
      throw new Error(`CANCEL ${listing.label} refund note is missing from replay tree`);
    const result = {
      label: listing.label,
      txid: mined.revealTxid,
      height: (await rpc("getblockheader", [mined.revealBlockHash])).height,
      refundedNote: { ...refunded, s: "0", credits: "0" },
      vsize: mined.raws[1].vsize,
      feeSats: draft.feeSats,
      stateRoot: replay.stateRoot,
    };
    marketOperations.cancels.push(result);
    return result;
  };
  const transferRefundNote = async (
    refundNote,
    spendSecret,
    refundRecipient = { spendSecret: "51", viewSecretHex: "ab".repeat(32) },
  ) => {
    awaitableHeight = await rpc("getblockcount");
    const { fundingUtxo, carrierFundingUtxo } = await freshFundingPair(),
      fundingScriptHex = fundingUtxo.scriptHex;
    const marker = {
      sats: config.transfer.anchor_sats,
      scriptHex: config.mint.p2a_marker_script,
    };
    const changeViewKeyIndex = takeViewKeyIndexes("change").change;
    const createProof = (extraOutputs) =>
      createKnownNoteSpendProof({
        note: refundNote,
        spendSecret,
        leafCommitments: marketReplay.ledger.noteCommitments,
        seedHex: TEST_VIEW_SEED_HEX,
        changeViewKeyIndex,
        configPath,
        wasmPath: resolve(root, "build/transfer2x2-referral/transfer2x2-referral_js/transfer2x2-referral.wasm"),
        zkeyPath: resolve(root, "build/transfer2x2-referral/transfer2x2-referral-local-test.zkey"),
        verificationKeyPath: stakeVkPath,
        recipient: {
          spendSecret: refundRecipient.spendSecret,
          viewSecretHex: refundRecipient.viewSecretHex,
        },
        transferValueAtomic: String(refundNote.valueAtomic),
        extraOutputs,
      });
    const proof = await proveWithPlannedChange({
      prove: createProof,
      fundingUtxo,
      marker,
      carrierSigningPubKeyHex: Buffer.from(pubSchnorr(carrierSecret)).toString("hex"),
      feeRateSatVb: 1,
      changeScriptHex: fundingScriptHex,
      network: config.protocol.network,
    });
    const statusView = { ...regtestRuleState(), config, proofKeys: { transfer: stakeVk } };
    const draft = await buildTransfer({
      proofResult: proof,
      outputs: proof.outputs,
      fundingUtxos: [fundingUtxo],
      carrierFundingUtxo,
      carrierSigningPubKeyHex: Buffer.from(pubSchnorr(carrierSecret)).toString("hex"),
      feeRateSatVb: 1,
      feeMode: "self",
      statusView,
    });
    const mined = await broadcastPair(draft, fundingSecret, carrierSecret, "TRANSFER cancelled lot to second seller");
    blocks = await snapshotBlocks();
    const replay = await replayMarket();
    const accepted = replay.events.find((event) => event.txid === mined.revealTxid && event.type === "TRANSFER");
    if (!accepted?.accepted) throw new Error(`refund-note TRANSFER replay failed: ${JSON.stringify(accepted)}`);
    const result = {
      txid: mined.revealTxid,
      height: (await rpc("getblockheader", [mined.revealBlockHash])).height,
      valueAtomic: refundNote.valueAtomic,
      vsize: mined.raws[1].vsize,
      feeSats: draft.feeSats,
      stateRoot: replay.stateRoot,
      outputNote: proof.outputNotes[0],
      recipientSpendSecret: refundRecipient.spendSecret,
    };
    marketOperations.setupTransfers.push(result);
    return result;
  };

  // Raise the market price with a legal higher-price sale first.
  const mainClaim = claimViews[0];
  const tradeReserveNote = {
    assetId: "0",
    valueAtomic: String(tradeClaim.valueAtomic),
    value: String(tradeClaim.valueAtomic),
    credits: String(tradeClaim.credits),
    ownerPk: String(tradeClaim.ownerPk),
    rho: String(tradeClaim.rho),
    s: "0",
    commitment: String(tradeClaim.commitment),
  };
  const beforeUpshift = marketReplay.ledger.currentPrice;
  const bootstrapPrice = nextTick(beforeUpshift);
  // The price moves up only when at least PRICE_MIN_SALES_FOR_ADJUSTMENT separate BUY transactions trade above it in
  // one evaluation round. The bootstrap LIST therefore has one large lot (the note later trades on) and small lots
  // that each just reach the minimum lot price, and each lot is bought in its own BUY within one round.
  const smallLotAtomic =
    (BigInt(config.market.min_lot_price_sats) * ATOMIC_PER_ZSAT + BigInt(bootstrapPrice) - 1n) / BigInt(bootstrapPrice);
  const smallLotCount = PRICE_MIN_SALES_FOR_ADJUSTMENT - 1;
  const mainLotAtomic = BigInt(tradeReserveNote.valueAtomic) - smallLotAtomic * BigInt(smallLotCount);
  if (mainLotAtomic < smallLotAtomic)
    throw new Error(`higher-price bootstrap note ${tradeReserveNote.valueAtomic} is too small for three lots`);
  const bootstrapLotValues = [mainLotAtomic, ...Array.from({ length: smallLotCount }, () => smallLotAtomic)].map(
    String,
  );
  let stakeChangeNote;
  let stakeChangeListing;
  const bootstrapListing = await listOne({
    note: tradeReserveNote,
    spendSecret: tradeClaim.spendSecret,
    valueAtomic: tradeReserveNote.valueAtomic,
    lotValues: bootstrapLotValues,
    unitPriceSats: bootstrapPrice,
    label: "higher-price-bootstrap",
  });
  // Each BUY mines a commit block and a reveal block. Start so that the reveals fall on heights 1, 3 and 5 of one
  // round, before the evaluation height that closes it.
  while (((await rpc("getblockcount")) + 2) % PRICE_EVAL_INTERVAL_BLOCKS !== 1)
    await rpc("generatetoaddress", [1, minerAddress]);
  const bootstrapBuys = [];
  for (const [lotIndex] of bootstrapLotValues.entries()) {
    const view = marketStatusView(),
      coins = await confirmedCoins(19, 2);
    const carrierScriptHex = asUtxo(coins[1]).scriptHex;
    const bindingKey = Buffer.from(sha256(Buffer.from(carrierScriptHex, "hex"))).toString("hex");
    const referralCode = view.referralBindings.get(bindingKey);
    const buyer = await nextBuyerKey(19);
    const draft = await buildBuy({
      selectedLots: [{ listingTxid: bootstrapListing.txid, lotIndex }],
      buyerUtxos: [asUtxo(coins[0])],
      carrierFundingUtxo: asUtxo(coins[1]),
      carrierSigningPubKeyHex: Buffer.from(pubSchnorr(carrierSecret)).toString("hex"),
      buyerPk: buyer.ownerPk,
      walletSeedHex: buyer.seedHex,
      buyerKeyIndex: buyer.buyerKeyIndex,
      ...(referralCode ? { referralCode } : {}),
      feeRateSatVb: 1,
      statusView: view,
    });
    const mined = await broadcastPair(
      draft,
      fundingSecret,
      carrierSecret,
      `higher-price bootstrap BUY lot ${lotIndex}`,
    );
    blocks = await snapshotBlocks();
    await replayMarket();
    const accepted = marketReplay.events.find((event) => event.txid === mined.revealTxid && event.type === "BUY");
    if (!accepted?.accepted)
      throw new Error(`higher-price bootstrap BUY lot ${lotIndex} failed: ${JSON.stringify(accepted)}`);
    const height = (await rpc("getblockheader", [mined.revealBlockHash])).height;
    bootstrapBuys.push({ lotIndex, buyer, draft, mined, height });
  }
  const [{ buyer: bootstrapBuyer, mined: bootstrapBuy }] = bootstrapBuys;
  const bootstrapHeight = bootstrapBuys[0].height;
  const lastBootstrapHeight = bootstrapBuys.at(-1).height;
  const roundOf = (height) => Math.ceil(height / PRICE_EVAL_INTERVAL_BLOCKS);
  if (bootstrapBuys.some((row) => roundOf(row.height) !== roundOf(bootstrapHeight)))
    throw new Error(`higher-price bootstrap BUYs span price rounds: ${bootstrapBuys.map((row) => row.height)}`);
  const priceEvalHeight = Math.ceil(lastBootstrapHeight / PRICE_EVAL_INTERVAL_BLOCKS) * PRICE_EVAL_INTERVAL_BLOCKS;
  if (priceEvalHeight > (await rpc("getblockcount")))
    await rpc("generatetoaddress", [priceEvalHeight - (await rpc("getblockcount")), minerAddress]);
  blocks = await snapshotBlocks();
  await replayMarket();
  const upEvent = marketReplay.ledger.priceEvents.find(
    (event) => event.trigger === "current_price_lots_bought_out_with_higher_sale" && event.height >= bootstrapHeight,
  );
  if (!upEvent || upEvent.from !== beforeUpshift || upEvent.to !== nextTick(beforeUpshift)) {
    const upshiftEvidence = {
      beforeUpshift,
      expectedTo: nextTick(beforeUpshift),
      bootstrapPrice,
      upEvent,
      events: marketReplay.ledger.priceEvents.slice(-5),
    };
    throw new Error(`higher-price bootstrap was not exactly one tick: ` + `${JSON.stringify(upshiftEvidence)}`);
  }
  for (const row of bootstrapBuys) {
    marketOperations.buys.push({
      txid: row.mined.revealTxid,
      height: row.height,
      listingTxid: bootstrapListing.txid,
      lotIndex: row.lotIndex,
      grossSats: row.draft.grossSats,
      vsize: row.mined.raws[1].vsize,
      feeSats: row.draft.networkFeeSats,
      priceBefore: beforeUpshift,
      priceAfter: upEvent.to,
      priceEvent: upEvent,
      stateRoot: marketReplay.stateRoot,
    });
  }
  if (browserStakeChangeListMode) {
    stakeChangeNote = await scanStakeChangeFromNodeApi({
      stake: stakes[0],
      blocks,
      marketReplay,
      config,
      seedHex: TEST_VIEW_SEED_HEX,
    });
    stakeChangeListing = await listOne({
      note: stakeChangeNote,
      spendSecret: stakeChangeSpendSecrets[0],
      valueAtomic: stakeChangeNote.valueAtomic,
      unitPriceSats: marketReplay.ledger.currentPrice,
      label: "stake-change-browser-list",
      browserProof: true,
    });
  }
  const bootstrapBuyerNote = await deriveMarketNote({
    txid: bootstrapBuy.revealTxid,
    listingTxid: bootstrapListing.txid,
    lotIndex: 0,
    valueAtomic: bootstrapLotValues[0],
    ownerPk: bootstrapBuyer.ownerPk,
    domain: config.market.buy_rho_domain,
  });
  const firstListingNote = {
    ...bootstrapBuyerNote,
    assetId: "0",
    value: String(bootstrapBuyerNote.valueAtomic),
    credits: "0",
    s: "0",
  };
  // Floor the 90% test listing share so the remainder stays with the seller's note.
  const lowPriceValue = ((BigInt(firstListingNote.valueAtomic) * 9n) / 10n).toString();
  const lowerTick = prevTick(marketReplay.ledger.currentPrice);
  if (
    lowerTick === null ||
    (BigInt(lowPriceValue) * BigInt(lowerTick)) / ATOMIC_PER_ZSAT < BigInt(config.market.min_lot_price_sats)
  ) {
    throw new Error(
      `one-fifth lower-price lot cannot meet ${config.market.min_lot_price_sats} sats after burn: ` +
        `value=${lowPriceValue}, price=${lowerTick}`,
    );
  }
  const lowPriceListing = await listOne({
    note: firstListingNote,
    spendSecret: bootstrapBuyer.spendSecret,
    valueAtomic: lowPriceValue,
    unitPriceSats: lowerTick,
    label: "low-price-burn",
  });
  const returned = await cancelOne(lowPriceListing);
  const secondSellerTransfer = await transferRefundNote(returned.refundedNote, lowPriceListing.sellerRefundSpendSecret);
  const secondSellerNote = {
    ...secondSellerTransfer.outputNote,
    assetId: "0",
    valueAtomic: String(secondSellerTransfer.outputNote.valueAtomic ?? secondSellerTransfer.outputNote.value),
    ownerPk: String(secondSellerTransfer.outputNote.ownerPk),
    commitment: String(secondSellerTransfer.outputNote.commitment),
  };
  const firstSellerNote = {
    assetId: "0",
    valueAtomic: String(mainClaim.valueAtomic),
    value: String(mainClaim.valueAtomic),
    credits: String(mainClaim.credits),
    ownerPk: String(mainClaim.ownerPk),
    rho: String(mainClaim.rho),
    s: "0",
    commitment: String(mainClaim.commitment),
  };
  const listingForSeller51 = await listOne({
    note: secondSellerNote,
    spendSecret: secondSellerTransfer.recipientSpendSecret,
    valueAtomic: secondSellerNote.valueAtomic,
    unitPriceSats: marketReplay.ledger.currentPrice,
    label: "seller-51",
  });
  // Floor the first half; the second lot receives any odd atomic remainder.
  const seller50LotA = (BigInt(firstSellerNote.valueAtomic) / 2n).toString();
  const seller50LotB = (BigInt(firstSellerNote.valueAtomic) - BigInt(seller50LotA)).toString();
  const listingForSeller50 = await listOne({
    note: firstSellerNote,
    spendSecret: String(mainClaim.spendSecret),
    valueAtomic: firstSellerNote.valueAtomic,
    lotValues: [seller50LotA, seller50LotB],
    unitPriceSats: marketReplay.ledger.currentPrice,
    label: "seller-50-two-lot",
  });

  const bulkView = marketStatusView(),
    [bulkFunding] = await confirmedCoins(19, 1);
  const bulkDraft = buildCancel({
    selectedLots: [
      { listingTxid: listingForSeller50.txid, lotIndex: 0 },
      { listingTxid: listingForSeller50.txid, lotIndex: 1 },
    ],
    fundingUtxo: asUtxo(bulkFunding),
    carrierSigningPubKeyHex: Buffer.from(pubSchnorr(carrierSecret)).toString("hex"),
    feeRateSatVb: 1,
    statusView: bulkView,
  });
  const seller50AnchorSecret = listingAnchorSecrets.get(listingForSeller50.txid);
  if (!seller50AnchorSecret) throw new Error(`bulk CANCEL: no anchor key recorded for ${listingForSeller50.txid}`);
  const bulkMined = await broadcastPair(bulkDraft, fundingSecret, carrierSecret, "bulk CANCEL two lots", [
    seller50AnchorSecret,
  ]);
  blocks = await snapshotBlocks();
  const bulkReplay = await replayMarket();
  const bulkEvents = bulkReplay.events.filter(
    (event) => event.txid === bulkMined.revealTxid && event.type === "CANCEL",
  );
  if (bulkEvents.length !== 2 || bulkEvents.some((event) => !event.accepted))
    throw new Error(`bulk CANCEL failed: ${JSON.stringify(bulkEvents)}`);
  marketOperations.cancels.push({
    label: "bulk-two-lot-CANCEL",
    txid: bulkMined.revealTxid,
    height: (await rpc("getblockheader", [bulkMined.revealBlockHash])).height,
    vsize: bulkMined.raws[1].vsize,
    listings: [listingForSeller50.txid],
    lotCount: bulkEvents.length,
    stateRoot: bulkReplay.stateRoot,
  });
  const seller50Refund = {
    ...(await deriveMarketNote({
      txid: bulkMined.revealTxid,
      lotIndex: 0,
      valueAtomic: seller50LotA,
      ownerPk: listingForSeller50.sellerRefundPk,
      domain: config.market.refund_rho_domain,
      listingTxid: listingForSeller50.txid,
    })),
    assetId: "0",
    value: seller50LotA,
    credits: "0",
    s: "0",
  };
  const relisted50 = await listOne({
    note: seller50Refund,
    spendSecret: listingForSeller50.sellerRefundSpendSecret,
    valueAtomic: seller50Refund.valueAtomic,
    unitPriceSats: marketReplay.ledger.currentPrice,
    label: "seller-50-relisted",
  });
  awaitableHeight = await rpc("getblockcount");
  const buyView = marketStatusView(),
    buyerCoins = await confirmedCoins(19, 3);
  const carrierScriptHex = asUtxo(buyerCoins[1]).scriptHex;
  const carrierBindingKey = Buffer.from(sha256(Buffer.from(carrierScriptHex, "hex"))).toString("hex");
  const carrierReferralCode = buyView.referralBindings.get(carrierBindingKey);
  const multiBuyer = await nextBuyerKey(19);
  const buyDraft = await buildBuy({
    selectedLots: [
      { listingTxid: listingForSeller51.txid, lotIndex: 0 },
      { listingTxid: relisted50.txid, lotIndex: 0 },
    ],
    buyerUtxos: [asUtxo(buyerCoins[0])],
    carrierFundingUtxo: asUtxo(buyerCoins[1]),
    carrierSigningPubKeyHex: Buffer.from(pubSchnorr(carrierSecret)).toString("hex"),
    buyerPk: multiBuyer.ownerPk,
    walletSeedHex: multiBuyer.seedHex,
    buyerKeyIndex: multiBuyer.buyerKeyIndex,
    ...(carrierReferralCode ? { referralCode: carrierReferralCode } : {}),
    feeRateSatVb: 1,
    statusView: buyView,
  });
  const buyMined = await broadcastPair(buyDraft, fundingSecret, carrierSecret, "multi-seller BUY");
  blocks = await snapshotBlocks();
  const buyReplay = await replayMarket();
  const buyAccepted = buyReplay.events.find((event) => event.txid === buyMined.revealTxid && event.type === "BUY");
  if (!buyAccepted?.accepted) throw new Error(`multi-seller BUY replay failed: ${JSON.stringify(buyAccepted)}`);
  const sellerOutputs = buyDraft.outputs.filter((output) => output.role === "seller");
  const expectedSellerAmounts = [listingForSeller51, relisted50].map((listing) =>
    splitLotGross(listing.grossSats, {
      referrerFeeBps: REFERRER_FEE_BPS,
      nodeFeeBps: NODE_FEE_BPS,
    }).sellerSats.toString(),
  );
  if (
    sellerOutputs.length !== 2 ||
    sellerOutputs[0].scriptHex === sellerOutputs[1].scriptHex ||
    sellerOutputs.some((output, i) => output.amountSats !== expectedSellerAmounts[i])
  ) {
    throw new Error(
      `multi-seller BUY must pay distinct seller scripts exactly 92% each: ` +
        `${JSON.stringify({ sellerOutputs, expectedSellerAmounts })}`,
    );
  }
  const multiBuyerNotes = await Promise.all(
    [listingForSeller51, relisted50].map((listing) =>
      deriveMarketNote({
        txid: buyMined.revealTxid,
        listingTxid: listing.txid,
        lotIndex: 0,
        valueAtomic: listing.valueAtomic,
        ownerPk: multiBuyer.ownerPk,
        domain: config.market.buy_rho_domain,
      }),
    ),
  );
  marketOperations.buys.push({
    txid: buyMined.revealTxid,
    height: (await rpc("getblockheader", [buyMined.revealBlockHash])).height,
    listings: [listingForSeller51.txid, relisted50.txid],
    grossSats: buyDraft.grossSats,
    vsize: buyMined.raws[1].vsize,
    feeSats: buyDraft.networkFeeSats,
    verifiedPayment: buyDraft.verifiedPayment,
    sellerPayments: sellerOutputs.map((output, i) => ({
      listingTxid: [listingForSeller51.txid, relisted50.txid][i],
      scriptHex: output.scriptHex,
      amountSats: output.amountSats,
      expected92PercentSats: expectedSellerAmounts[i],
    })),
    outputNotes: multiBuyerNotes,
    stateRoot: buyReplay.stateRoot,
  });

  const noRefSourceNote = await deriveMarketNote({
    txid: buyMined.revealTxid,
    listingTxid: listingForSeller51.txid,
    lotIndex: 0,
    valueAtomic: listingForSeller51.valueAtomic,
    ownerPk: multiBuyer.ownerPk,
    domain: config.market.buy_rho_domain,
  });
  const noRefListing = await listOne({
    note: {
      ...noRefSourceNote,
      assetId: "0",
      value: String(noRefSourceNote.valueAtomic),
      credits: "0",
      s: "0",
    },
    spendSecret: multiBuyer.spendSecret,
    valueAtomic: String(noRefSourceNote.valueAtomic),
    unitPriceSats: marketReplay.ledger.currentPrice,
    label: "no-referrer-buyer-listing",
  });
  awaitableHeight = await rpc("getblockcount");
  const noRefBuyer = await nextBuyerKey(51);
  const noRefView = marketStatusView(),
    [noRefBuyerCoin] = await confirmedCoins(51, 1),
    [noRefCarrierCoin] = await confirmedCoins(19, 1),
    noRefBuyDraft = await buildBuy({
      selectedLots: [{ listingTxid: noRefListing.txid, lotIndex: 0 }],
      buyerUtxos: [asUtxo(noRefBuyerCoin)],
      carrierFundingUtxo: asUtxo(noRefCarrierCoin),
      carrierSigningPubKeyHex: Buffer.from(pubSchnorr(carrierSecret)).toString("hex"),
      buyerPk: noRefBuyer.ownerPk,
      walletSeedHex: noRefBuyer.seedHex,
      buyerKeyIndex: noRefBuyer.buyerKeyIndex,
      feeRateSatVb: 1,
      statusView: noRefView,
    });
  const noRefBuy = await broadcastPair(noRefBuyDraft, fundingSecret, carrierSecret, "no-referrer BUY", [secret(51)]);
  blocks = await snapshotBlocks();
  const noRefReplay = await replayMarket();
  const noRefAccepted = noRefReplay.events.find((event) => event.txid === noRefBuy.revealTxid && event.type === "BUY");
  if (!noRefAccepted?.accepted) throw new Error(`no-referrer BUY replay failed: ${JSON.stringify(noRefAccepted)}`);
  const noRefPaymentOutput = noRefBuyDraft.outputs.find((output) => output.role === "no-referrer");
  const noRefExpectedPaymentSats = splitLotGross(noRefBuyDraft.grossSats, {
    referrerFeeBps: config.market.referrer_fee_bps,
    nodeFeeBps: config.market.node_fee_bps,
  }).referralShareSats;
  if (
    !noRefPaymentOutput ||
    noRefPaymentOutput.scriptHex !== config.market.no_referrer_payout_script ||
    BigInt(noRefPaymentOutput.amountSats) !== noRefExpectedPaymentSats
  )
    throw new Error("no-referrer BUY did not route five percent to the configured payout script");
  marketOperations.buys.push({
    txid: noRefBuy.revealTxid,
    height: (await rpc("getblockheader", [noRefBuy.revealBlockHash])).height,
    grossSats: noRefBuyDraft.grossSats,
    noReferrerSats: noRefPaymentOutput.amountSats,
    nodeFeeSats: noRefBuyDraft.nodeFeeSats,
    vsize: noRefBuy.raws[1].vsize,
    stateRoot: noRefReplay.stateRoot,
    verifiedPayment: noRefBuyDraft.verifiedPayment,
  });

  // Both branches of one reorg spend the same note from the same wallet change slot; branch A no longer exists once
  // branch B replaces it, so the slot is not reused on the canonical chain.
  const reorgTransfer = async (note, spendSecret, recipientSpendSecret, viewSecretHex, label, changeViewKeyIndex) => {
    const { fundingUtxo, carrierFundingUtxo } = await freshFundingPair(),
      fundingScriptHex = fundingUtxo.scriptHex;
    const marker = {
      sats: config.transfer.anchor_sats,
      scriptHex: config.mint.p2a_marker_script,
    };
    const createProof = (extraOutputs) =>
      createKnownNoteSpendProof({
        note,
        spendSecret,
        leafCommitments: marketReplay.ledger.noteCommitments,
        seedHex: TEST_VIEW_SEED_HEX,
        changeViewKeyIndex,
        configPath,
        wasmPath: resolve(root, "build/transfer2x2-referral/transfer2x2-referral_js/transfer2x2-referral.wasm"),
        zkeyPath: resolve(root, "build/transfer2x2-referral/transfer2x2-referral-local-test.zkey"),
        verificationKeyPath: stakeVkPath,
        recipient: { spendSecret: recipientSpendSecret, viewSecretHex },
        transferValueAtomic: String(note.valueAtomic),
        extraOutputs,
      });
    const proof = await proveWithPlannedChange({
      prove: createProof,
      fundingUtxo,
      marker,
      carrierSigningPubKeyHex: Buffer.from(pubSchnorr(carrierSecret)).toString("hex"),
      feeRateSatVb: 1,
      changeScriptHex: fundingScriptHex,
      network: config.protocol.network,
    });
    const statusView = { ...regtestRuleState(), config, proofKeys: { transfer: stakeVk } };
    const draft = await buildTransfer({
      proofResult: proof,
      outputs: proof.outputs,
      fundingUtxos: [fundingUtxo],
      carrierFundingUtxo,
      carrierSigningPubKeyHex: Buffer.from(pubSchnorr(carrierSecret)).toString("hex"),
      feeRateSatVb: 1,
      feeMode: "self",
      statusView,
    });
    const mined = await broadcastPair(draft, fundingSecret, carrierSecret, label);
    return {
      mined,
      proof,
      draft,
      height: (await rpc("getblockheader", [mined.revealBlockHash])).height,
    };
  };
  const runReorg = async (depth, note, spendSecret, branchASpend, branchBSpend, tag) => {
    const baseHeight = await rpc("getblockcount"),
      baseRoot = marketReplay.stateRoot;
    if (!marketReplay.ledger.noteCommitments.includes(String(note.commitment)))
      throw new Error(`${tag}: reorg input note is absent from canonical state`);
    const changeViewKeyIndex = takeViewKeyIndexes("change").change;
    const branchA = await reorgTransfer(
      note,
      spendSecret,
      branchASpend,
      "cd".repeat(32),
      `${tag} branch A`,
      changeViewKeyIndex,
    );
    await rpc("generatetoaddress", [depth - 2, minerAddress]);
    const branchATipHeight = await rpc("getblockcount"),
      branchATipHash = await rpc("getbestblockhash");
    if (branchATipHeight - baseHeight !== depth)
      throw new Error(`${tag}: branch A depth mismatch ${branchATipHeight - baseHeight} != ${depth}`);
    const invalidatedCommitHash = branchA.mined.commitBlockHash;
    await rpc("invalidateblock", [invalidatedCommitHash]);
    if ((await rpc("getblockcount")) !== baseHeight)
      throw new Error(`${tag}: invalidating branch A did not return to common ancestor`);
    await restartCoreWithoutMempool();
    const mempool = await rpc("getrawmempool");
    if (mempool.length)
      throw new Error(
        `${tag}: disconnected branch-A transactions survived restart in mempool: ${JSON.stringify(mempool)}`,
      );
    blocks = await snapshotBlocks(true);
    const rollbackReplay = await replayMarket({ full: true });
    if (rollbackReplay.stateRoot !== baseRoot)
      throw new Error(`${tag}: rollback root differs from pre-branch root ${rollbackReplay.stateRoot} != ${baseRoot}`);
    if (!rollbackReplay.state.noteCommitments.includes(String(note.commitment)))
      throw new Error(`${tag}: rollback did not restore the spendable input note`);
    const branchB = await reorgTransfer(
      note,
      spendSecret,
      branchBSpend,
      "ef".repeat(32),
      `${tag} branch B`,
      changeViewKeyIndex,
    );
    await rpc("generatetoaddress", [depth - 1, minerAddress]);
    const branchBTipHeight = await rpc("getblockcount");
    if (branchBTipHeight !== branchATipHeight + 1)
      throw new Error(`${tag}: replacement branch is not longer than branch A`);
    blocks = await snapshotBlocks();
    const replayB = await replayMarket();
    const eventB = replayB.events.find((event) => event.txid === branchB.mined.revealTxid && event.type === "TRANSFER");
    const eventA = replayB.events.find((event) => event.txid === branchA.mined.revealTxid && event.type === "TRANSFER");
    if (!eventB?.accepted || eventA)
      throw new Error(
        `${tag}: replacement replay did not accept B and remove A: ${JSON.stringify({ eventA, eventB })}`,
      );
    const independent = await replayMarket({ full: true });
    if (independent.stateRoot !== replayB.stateRoot)
      throw new Error(`${tag}: independent raw-block replay root differs`);
    const result = {
      depth,
      commonAncestorHeight: baseHeight,
      invalidatedCommitHash,
      branchATxid: branchA.mined.revealTxid,
      branchAHeight: branchA.height,
      branchATipHash,
      branchATipHeight,
      branchBTxid: branchB.mined.revealTxid,
      branchBHeight: branchB.height,
      branchBTipHeight,
      branchAReplayed: false,
      branchBAccepted: true,
      rollbackRoot: rollbackReplay.stateRoot,
      stateRoot: replayB.stateRoot,
      independentReplayRoot: independent.stateRoot,
      rollbackLossAtomic: "0",
      vsizeA: branchA.mined.raws[1].vsize,
      feeSatsA: branchA.draft.feeSats,
      vsizeB: branchB.mined.raws[1].vsize,
      feeSatsB: branchB.draft.feeSats,
      outputNote: branchB.proof.outputNotes[0],
    };
    return result;
  };
  const reorgs = [];
  let reorgSpendSecret = transferSpendSecret;
  let reorgNote = {
    ...transferNote,
    assetId: "0",
    valueAtomic: String(transferNote.valueAtomic ?? transferNote.value),
    value: String(transferNote.value ?? transferNote.valueAtomic),
    credits: String(transferNote.credits ?? "0"),
    s: String(transferNote.s ?? "0"),
    ownerPk: P(reorgSpendSecret),
    commitment: String(transferNote.commitment),
  };
  if (!coverageSmokeMode || !M4_COVERAGE_SMOKE_PARAMETERS.skipReorgs) {
    reorgs.push(await runReorg(9, reorgNote, reorgSpendSecret, "51", "50", "depth-9"));
    reorgNote = {
      ...reorgs.at(-1).outputNote,
      assetId: "0",
      valueAtomic: String(reorgs.at(-1).outputNote.valueAtomic ?? reorgs.at(-1).outputNote.value),
      credits: String(reorgs.at(-1).outputNote.credits ?? "0"),
      s: String(reorgs.at(-1).outputNote.s ?? "0"),
      ownerPk: String(reorgs.at(-1).outputNote.ownerPk),
      commitment: String(reorgs.at(-1).outputNote.commitment),
    };
    reorgSpendSecret = "50";
    reorgs.push(await runReorg(10, reorgNote, reorgSpendSecret, "51", "50", "depth-10"));
  }

  // Coverage phases start after the generated MINT, CLAIM/STAKE, market setup and reorg phases.
  const coverageStartReplay = await replayMarket({ full: true });
  const coverageStartStateRoot = coverageStartReplay.stateRoot;
  const coverageStartHeight = await rpc("getblockcount");

  const claimOwnerVk = JSON.parse(await readFile(resolve(root, "build/claim-owner/verification_key.json"), "utf8"));
  const e1StartingPrice = marketReplay.ledger.currentPrice;
  let e1FloorTarget = e1StartingPrice;
  for (let tickIndex = 0; tickIndex < MAX_PRICE_DOWN_TICKS_PER_WINDOW + 1; tickIndex++) {
    e1FloorTarget = prevTick(e1FloorTarget);
    if (e1FloorTarget === null) throw new Error("E1 price test ran out of lower price ticks");
  }
  const e1LotValueAtomic = priceTestClaimAtomic({
    unitPriceSats: e1FloorTarget,
    minLotPriceSats: config.market.min_lot_price_sats,
    lotShareBps: M4_ONE_FIFTH_TEST_PARAMETERS.e1LotShareBps,
    lotCount: 1,
  });
  const e1ReserveAtomic = priceTestClaimAtomic({
    unitPriceSats: e1FloorTarget,
    minLotPriceSats: config.market.min_lot_price_sats,
    lotShareBps: M4_ONE_FIFTH_TEST_PARAMETERS.e1LotShareBps,
    lotCount: M4_ONE_FIFTH_TEST_PARAMETERS.e1IndependentLotCount,
  });
  blocks = await snapshotBlocks();
  mintReplay = await replayMintChainWithTestConfiguration({
    blockFiles: blocks,
    config,
    testConfiguration,
  });
  const selectedE1Rows = mintReplay.state.pendingEntitlements
    .filter((row) => row.claimed !== true && capBuyerEntitlementIds.has(row.id))
    .slice(
      0,
      M4_ONE_FIFTH_TEST_PARAMETERS.e1IndependentLotCount * M4_ONE_FIFTH_TEST_PARAMETERS.e1EntitlementRecordsPerLot,
    );
  let selectedE1ValueAtomic = 0n;
  for (const row of selectedE1Rows) selectedE1ValueAtomic += BigInt(row.valueAtomic);
  const requiredE1RecordCount =
    M4_ONE_FIFTH_TEST_PARAMETERS.e1IndependentLotCount * M4_ONE_FIFTH_TEST_PARAMETERS.e1EntitlementRecordsPerLot;
  if (selectedE1Rows.length !== requiredE1RecordCount || selectedE1ValueAtomic < e1ReserveAtomic) {
    throw new Error(
      `unclaimed MINT records cannot fund ${M4_ONE_FIFTH_TEST_PARAMETERS.e1IndependentLotCount} ` +
        `independent E1 lots: ${selectedE1Rows.length}/${requiredE1RecordCount} records, ` +
        `${selectedE1ValueAtomic}/${e1ReserveAtomic} atomic`,
    );
  }
  const e1ClaimViews = [];
  const e1ReserveNotes = [];
  for (let claimIndex = 0; claimIndex < M4_ONE_FIFTH_TEST_PARAMETERS.e1IndependentLotCount; claimIndex++) {
    const recordStart = claimIndex * M4_ONE_FIFTH_TEST_PARAMETERS.e1EntitlementRecordsPerLot;
    const claimRows = selectedE1Rows.slice(
      recordStart,
      recordStart + M4_ONE_FIFTH_TEST_PARAMETERS.e1EntitlementRecordsPerLot,
    );
    const claimPairValueAtomic = claimRows.reduce((sum, row) => sum + BigInt(row.valueAtomic), 0n);
    if (claimPairValueAtomic < e1LotValueAtomic) {
      throw new Error(
        `E1 reserve CLAIM ${claimIndex + 1} is below one lot: ${claimPairValueAtomic}/${e1LotValueAtomic} atomic`,
      );
    }
    const e1Recipient = await nextClaimRecipient();
    const [e1ClaimCarrier] = await confirmedCoins(19, 1);
    const e1ClaimArgs = {
      recordIds: claimRows.map((row) => row.id),
      recipient: e1Recipient,
      carrierFundingUtxo: asUtxo(e1ClaimCarrier),
      carrierSigningPubKeyHex: Buffer.from(pubSchnorr(carrierSecret)).toString("hex"),
      feeRateSatVb: 1,
      statusView: {
        ...regtestRuleState(),
        config,
        height: await rpc("getblockcount"),
        mint: {
          closeHeight: mintReplay.state.closeHeight,
          entitlements: mintReplay.state.pendingEntitlements,
        },
        proofKeys: { claimOwner: claimOwnerVk },
      },
    };
    const e1ClaimPrepared = await prepareClaim(e1ClaimArgs);
    const e1ClaimProofs = await Promise.all(
      e1ClaimPrepared.owners.map(async (ownerId) => ({
        ownerId,
        proof: await createClaimOwnerProof({
          network: "regtest",
          ownerId,
          claimPayloadHash: e1ClaimPrepared.claimPayloadHash,
          spendSecret: keyByOwner.get(ownerId),
        }),
      })),
    );
    const e1ClaimDraft = await buildClaim({
      ...e1ClaimArgs,
      proofResults: e1ClaimProofs,
    });
    const e1ClaimMined = await broadcastPair(
      e1ClaimDraft,
      fundingSecret,
      carrierSecret,
      `CLAIM E1 independent lot reserve ${claimIndex + 1}`,
    );
    blocks = await snapshotBlocks();
    mintReplay = await replayMintChainWithTestConfiguration({
      blockFiles: blocks,
      config,
      testConfiguration,
    });
    const e1ClaimEvent = mintReplay.events.find((row) => row.txid === e1ClaimMined.revealTxid && row.type === "CLAIM");
    if (e1ClaimEvent?.accepted !== true) {
      throw new Error(`E1 lot reserve CLAIM ${claimIndex + 1} failed: ${JSON.stringify(e1ClaimEvent)}`);
    }
    const e1SourceClaim = await deriveClaimNote({
      txid: e1ClaimMined.revealTxid,
      sequence: 0,
      row: {
        oneTimeOwnerPk: e1Recipient.ownerPk,
        valueAtomic: e1ClaimPrepared.valueAtomic,
        credits: e1ClaimPrepared.credits,
      },
      config,
    });
    e1ReserveNotes.push({
      ...e1SourceClaim,
      assetId: "0",
      ownerPk: e1Recipient.ownerPk,
      valueAtomic: String(e1ClaimPrepared.valueAtomic),
      value: String(e1ClaimPrepared.valueAtomic),
      credits: String(e1ClaimPrepared.credits),
      s: "0",
      spendSecret: e1Recipient.spendSecret,
    });
    e1ClaimViews.push({
      txid: e1ClaimMined.revealTxid,
      acceptedByCore: e1ClaimMined.mempoolAccepted,
      replayAccepted: e1ClaimEvent.accepted,
      records: claimRows.length,
      valueAtomic: e1ClaimPrepared.valueAtomic,
      stateRoot: mintReplay.stateRoot,
    });
  }
  const E1_LOTS_PER_ROUND = M4_ONE_FIFTH_TEST_PARAMETERS.e1LotsPerRound;
  const e1GraceReserveStartIndex = (MAX_PRICE_DOWN_TICKS_PER_WINDOW + 2) * E1_LOTS_PER_ROUND;
  if (
    e1ReserveNotes.length !== M4_ONE_FIFTH_TEST_PARAMETERS.e1IndependentLotCount ||
    e1GraceReserveStartIndex + M4_ONE_FIFTH_TEST_PARAMETERS.e1ReferralGraceBuyCount > e1ReserveNotes.length
  ) {
    throw new Error("E1 reserve notes do not cover all price rounds and both referral-grace BUYs");
  }
  blocks = await snapshotBlocks();
  await replayMarket({ full: true });
  for (let stakeIndex = 0; stakeIndex < stakes.length; stakeIndex++) await submitDigest(stakeIndex);
  const e1Rounds = [];
  let firstE1DownshiftHeight = null;
  // Each E1 round lists its configured lots, then buys them before price evaluation.
  // A proof-carrying transaction uses two blocks; reserve one boundary block after the BUYs.
  const BLOCKS_PER_CARRIER_TRANSACTION = 2;
  // Reserve one boundary block after each two-block BUY so all E1 purchases precede price evaluation.
  const E1_BUY_LEAD_BLOCKS = E1_LOTS_PER_ROUND * BLOCKS_PER_CARRIER_TRANSACTION + 1;
  const runE1Round = async ({ roundIndex, expectedEvaluationHeight = null }) => {
    const priceBefore = marketReplay.ledger.currentPrice;
    const salePrice = prevTick(priceBefore);
    if (salePrice === null) throw new Error(`E1 round ${roundIndex}: no lower price tick exists`);
    const listings = [];
    const roundNotes = e1ReserveNotes.slice((roundIndex - 1) * E1_LOTS_PER_ROUND, roundIndex * E1_LOTS_PER_ROUND);
    if (roundNotes.length !== E1_LOTS_PER_ROUND) {
      throw new Error(`E1 round ${roundIndex} requires ${E1_LOTS_PER_ROUND} independent reserve notes`);
    }
    for (const [sellerIndex, sellerNote] of roundNotes.entries()) {
      listings.push(
        await listOne({
          note: sellerNote,
          spendSecret: sellerNote.spendSecret,
          valueAtomic: sellerNote.valueAtomic,
          lotValues: [String(e1LotValueAtomic)],
          unitPriceSats: salePrice,
          label: `E1 round ${roundIndex} LIST ${sellerIndex}`,
        }),
      );
    }
    const currentHeight = await rpc("getblockcount");
    const evaluationHeight =
      expectedEvaluationHeight ??
      Math.ceil((currentHeight + E1_BUY_LEAD_BLOCKS) / PRICE_EVAL_INTERVAL_BLOCKS) * PRICE_EVAL_INTERVAL_BLOCKS;
    const buyStartHeight = evaluationHeight - E1_BUY_LEAD_BLOCKS;
    if (buyStartHeight < currentHeight) {
      throw new Error(`E1 round ${roundIndex} listing phase overran its evaluation boundary`);
    }
    if (buyStartHeight > currentHeight) {
      await rpc("generatetoaddress", [buyStartHeight - currentHeight, minerAddress]);
    }
    const buyRows = [];
    for (let lotIndex = 0; lotIndex < E1_LOTS_PER_ROUND; lotIndex++) {
      awaitableHeight = await rpc("getblockcount");
      const listing = listings[lotIndex];
      const listedLotIndex = 0;
      const buyerCoins = await confirmedCoins(19, 2);
      const buyer = await nextBuyerKey(19);
      const statusView = marketStatusView();
      const draft = await buildBuy({
        selectedLots: [{ listingTxid: listing.txid, lotIndex: listedLotIndex }],
        buyerUtxos: [asUtxo(buyerCoins[0])],
        carrierFundingUtxo: asUtxo(buyerCoins[1]),
        carrierSigningPubKeyHex: Buffer.from(pubSchnorr(carrierSecret)).toString("hex"),
        buyerPk: buyer.ownerPk,
        walletSeedHex: buyer.seedHex,
        buyerKeyIndex: buyer.buyerKeyIndex,
        feeRateSatVb: 1,
        statusView,
      });
      if (
        BigInt(draft.grossSats) < BigInt(config.market.min_buy_total_sats) ||
        BigInt(draft.grossSats) < BigInt(config.market.min_lot_price_sats)
      ) {
        throw new Error(`E1 round ${roundIndex} BUY ${lotIndex} falls below the configured purchase minimum`);
      }
      const mined = await broadcastPair(
        draft,
        fundingSecret,
        carrierSecret,
        `E1 round ${roundIndex} BUY ${lotIndex}`,
        [],
        secret(19),
      );
      blocks = await snapshotBlocks();
      const replay = await replayMarket();
      const event = replay.events.find((row) => row.txid === mined.revealTxid && row.type === "BUY");
      if (event?.accepted !== true) {
        throw new Error(`E1 round ${roundIndex} BUY ${lotIndex} rejected in replay: ${JSON.stringify(event)}`);
      }
      buyRows.push({
        txid: mined.revealTxid,
        acceptedByCore: mined.mempoolAccepted,
        replayAccepted: event.accepted,
        grossSats: draft.grossSats,
        stateRoot: replay.stateRoot,
      });
    }
    const currentBlockHeight = await rpc("getblockcount");
    if (currentBlockHeight < evaluationHeight) {
      await rpc("generatetoaddress", [evaluationHeight - currentBlockHeight, minerAddress]);
    }
    blocks = await snapshotBlocks();
    const replay = await replayMarket();
    const event = replay.ledger.priceEvents.at(-1);
    const expectedPrice = roundIndex === MAX_PRICE_DOWN_TICKS_PER_WINDOW + 1 ? priceBefore : salePrice;
    if (replay.ledger.currentPrice !== expectedPrice || event?.from !== priceBefore || event?.to !== expectedPrice) {
      throw new Error(
        `E1 round ${roundIndex} price mismatch: ${JSON.stringify({
          priceBefore,
          salePrice,
          expectedPrice,
          currentPrice: replay.ledger.currentPrice,
          event,
        })}`,
      );
    }
    if (roundIndex === 1) firstE1DownshiftHeight = event.height;
    e1Rounds.push({
      roundIndex,
      priceBefore,
      requestedPrice: salePrice,
      priceAfter: replay.ledger.currentPrice,
      evaluationHeight,
      rateLimited: event.rateLimited === true,
      buys: buyRows,
      stateRoot: replay.stateRoot,
    });
  };
  for (let roundIndex = 1; roundIndex <= MAX_PRICE_DOWN_TICKS_PER_WINDOW + 1; roundIndex++) {
    await runE1Round({ roundIndex });
  }
  const activeDownshiftTicks = marketReplay.ledger.priceDownshifts.reduce((sum, row) => sum + row.ticks, 0);
  if (
    activeDownshiftTicks !== MAX_PRICE_DOWN_TICKS_PER_WINDOW ||
    e1Rounds[MAX_PRICE_DOWN_TICKS_PER_WINDOW].rateLimited !== true
  ) {
    throw new Error(
      `E1 seventh round must be rate-limited at six ticks: ${JSON.stringify(marketReplay.ledger.priceDownshifts)}`,
    );
  }
  const postWindowEvaluationHeight = firstE1DownshiftHeight + PRICE_DOWN_WINDOW_BLOCKS;
  const digestSubmissionBlocks = stakes.length * BLOCKS_PER_CARRIER_TRANSACTION;
  const e1ListingAndBuyLeadBlocks = E1_LOTS_PER_ROUND * BLOCKS_PER_CARRIER_TRANSACTION + E1_BUY_LEAD_BLOCKS;
  // Refresh the DIGESTs as late as the eighth round allows, so they are still current when it lists and buys.
  const digestRefreshHeight = postWindowEvaluationHeight - digestSubmissionBlocks - e1ListingAndBuyLeadBlocks;
  const heightBeforeDigestRefresh = await rpc("getblockcount");
  if (heightBeforeDigestRefresh > digestRefreshHeight) {
    throw new Error(
      `E1 round 7 ended at ${heightBeforeDigestRefresh}, after the DIGEST refresh height ${digestRefreshHeight}; ` +
        "the eighth round no longer fits before its evaluation",
    );
  }
  if (heightBeforeDigestRefresh < digestRefreshHeight) {
    await rpc("generatetoaddress", [digestRefreshHeight - heightBeforeDigestRefresh, minerAddress]);
  }
  blocks = await snapshotBlocks();
  await replayMarket({ full: true });
  const e1DigestRefreshStart = digests.length;
  for (let stakeIndex = 0; stakeIndex < stakes.length; stakeIndex++) await submitDigest(stakeIndex);
  const e1DigestRefresh = digests.slice(e1DigestRefreshStart).map(({ txid, stakeTxid, height, stateRootAfter }) => ({
    txid,
    stakeTxid,
    height,
    stateRootAfter,
  }));
  await runE1Round({
    roundIndex: MAX_PRICE_DOWN_TICKS_PER_WINDOW + 2,
    expectedEvaluationHeight: postWindowEvaluationHeight,
  });
  const e1Coverage = {
    reserveClaims: e1ClaimViews,
    reserveClaimSummary: {
      selectedRecords: selectedE1Rows.length,
      requiredAtomic: e1ReserveAtomic.toString(),
      claimedAtomic: e1ClaimViews.reduce((sum, row) => sum + BigInt(row.valueAtomic), 0n).toString(),
    },
    startingPrice: e1StartingPrice,
    floorPrice: e1Rounds[MAX_PRICE_DOWN_TICKS_PER_WINDOW - 1].priceAfter,
    maximumTicksWithinWindow: activeDownshiftTicks,
    digestRefresh: {
      startingHeight: heightBeforeDigestRefresh,
      firstDigestHeight: e1DigestRefresh[0]?.height ?? null,
      digests: e1DigestRefresh,
      nextEvaluationHeight: postWindowEvaluationHeight,
    },
    rounds: e1Rounds,
    postWindowPrice: e1Rounds[MAX_PRICE_DOWN_TICKS_PER_WINDOW + 1].priceAfter,
  };

  for (let stakeIndex = 0; stakeIndex < stakes.length; stakeIndex++) await submitDigest(stakeIndex);

  const voucherCoverage = [];
  for (const payout of ["cold", "hot"]) {
    awaitableHeight = await rpc("getblockcount");
    const coins = await confirmedCoins(19, 2);
    const statusView = {
      ...regtestRuleState(),
      config,
      height: awaitableHeight,
      mint: { closeHeight: mintReplay.state.closeHeight },
    };
    const voucherKeyIndex = usedVoucherKeyIndexes.length;
    const voucherCount = payout === "cold" ? 1 : 2;
    const voucherDestinations = protocolDestinations(config.protocol.network);
    const expectedPayoutScriptHex =
      payout === "cold" ? voucherDestinations.voucherPayoutScriptHex : voucherDestinations.voucherHotPayoutScriptHex;
    const expectedPaymentSats = (BigInt(voucherCount) * VOUCHER_PRICE_SATS).toString();
    const draft = await buildVoucherBuy({
      fundingUtxos: [asUtxo(coins[0])],
      carrierFundingUtxo: asUtxo(coins[1]),
      carrierSigningPubKeyHex: Buffer.from(pubSchnorr(carrierSecret)).toString("hex"),
      feeRateSatVb: 1,
      statusView,
      walletSeedHex: M4_VOUCHER_WALLET_SEED_HEX,
      voucherKeyIndex,
      usedVoucherKeyIndexes,
      usedViewKeyIndexes,
      count: voucherCount,
      payout,
    });
    usedVoucherKeyIndexes.push(voucherKeyIndex);
    usedViewKeyIndexes.push(draft.viewKeyIndex);
    const mined = await broadcastPair(draft, fundingSecret, carrierSecret, `VOUCHER_BUY ${payout}`);
    blocks = await snapshotBlocks();
    const replay = await replayMarket();
    const event = replay.events.find((row) => row.txid === mined.revealTxid && row.type === "VOUCHER_BUY");
    const transaction = await rpc("getrawtransaction", [mined.revealTxid, true]);
    const actualPaymentOutput = transaction.vout[draft.payload.paymentOutputIndex];
    if (
      event?.accepted !== true ||
      event.type !== "VOUCHER_BUY" ||
      event.count !== voucherCount ||
      draft.payload.count !== voucherCount ||
      !actualPaymentOutput ||
      actualPaymentOutput.scriptPubKey.hex.toLowerCase() !== expectedPayoutScriptHex.toLowerCase() ||
      satsFromBtc(actualPaymentOutput.value).toString() !== expectedPaymentSats
    ) {
      throw new Error(`VOUCHER_BUY ${payout} replay mismatch: ${JSON.stringify(event)}`);
    }
    voucherCoverage.push({
      payout,
      count: event.count,
      txid: mined.revealTxid,
      acceptedByCore: mined.mempoolAccepted,
      replayAccepted: event.accepted,
      payoutScriptMatchesExpected:
        actualPaymentOutput.scriptPubKey.hex.toLowerCase() === expectedPayoutScriptHex.toLowerCase(),
      paidSats: event.paidSats,
      stateRoot: replay.stateRoot,
    });
  }

  await rpc("generatetoaddress", [101, ownerAddresses.get(50)]);
  blocks = await snapshotBlocks();
  await replayMarket({ full: true });
  const referralPayoutScripts = [58, 59].map(
    (keyId) => `5120${Buffer.from(pubSchnorr(secret(keyId))).toString("hex")}`,
  );
  const buildRegistration = async ({ payoutScriptHex, statusView, label, proofOverride = null }) => {
    const [carrierFundingUtxo] = await confirmedCoins(19, 1);
    const claimIntent = {
      recordIds: [],
      registrationOwnerId: referralOwnerPk,
      referrerPayoutScriptHex: payoutScriptHex,
      // One regtest node: the payoutSeq is confirmed against this script's own replay, the view the CLAIM is built
      // from (a deliberately stale view stays stale, as the stale-payoutSeq coverage needs).
      confirmedPayoutSeq: String(statusViewReferrer(statusView, referralOwnerPk)?.payoutSeq ?? 0),
      carrierFundingUtxo: asUtxo(carrierFundingUtxo),
      carrierSigningPubKeyHex: Buffer.from(pubSchnorr(carrierSecret)).toString("hex"),
      feeRateSatVb: 1,
      statusView: {
        ...statusView,
        proofKeys: { ...statusView.proofKeys, claimOwner: claimOwnerVk },
      },
    };
    const prepared = await prepareClaim(claimIntent);
    const proof =
      proofOverride ??
      (await createClaimOwnerProof({
        network: "regtest",
        ownerId: referralOwnerPk,
        claimPayloadHash: prepared.claimPayloadHash,
        spendSecret: referralKey.buyerSpendSecret.toString(),
      }));
    const draft = await buildReferrerRegistration({
      ...claimIntent,
      proofResults: [{ ownerId: referralOwnerPk, proof }],
    });
    const mined = await broadcastPair(draft, fundingSecret, carrierSecret, label);
    blocks = await snapshotBlocks();
    const replay = await replayMarket();
    const event = replay.events.find((row) => row.txid === mined.revealTxid && row.type === "CLAIM");
    return { mined, replay, event, draft, proof };
  };
  const registrationView = () => ({
    ...marketStatusView(),
    height: awaitableHeight,
    mint: {
      closeHeight: mintReplay.state.closeHeight,
      entitlements: mintReplay.state.pendingEntitlements,
    },
  });
  awaitableHeight = await rpc("getblockcount");
  const firstRegistration = await buildRegistration({
    payoutScriptHex: referralPayoutScripts[0],
    statusView: registrationView(),
    label: "CLAIM referral payout registration",
  });
  if (
    firstRegistration.event?.accepted !== true ||
    firstRegistration.event.records.length !== 0 ||
    marketReplay.ledger.referrers.get(referralOwnerPk)?.payoutSeq !== "1"
  ) {
    throw new Error(
      `registration-only CLAIM did not advance payoutSeq 0→1: ${JSON.stringify(firstRegistration.event)}`,
    );
  }
  const currentReferrer = marketReplay.ledger.referrers.get(referralOwnerPk);
  const earlyChangeReason = referrerPayoutChangeRejection(currentReferrer, (await rpc("getblockcount")) + 1);
  if (!earlyChangeReason) {
    throw new Error(
      `referrer payout change unexpectedly allowed inside the ${REFERRER_REGISTRATION_GRACE_BLOCKS}-block window`,
    );
  }
  const staleRecentView = registrationView();
  const recentReferrers = new Map(staleRecentView.referrers);
  recentReferrers.set(referralOwnerPk, {
    ...currentReferrer,
    changedAtHeight: (await rpc("getblockcount")) - REFERRER_REGISTRATION_GRACE_BLOCKS - 2,
  });
  staleRecentView.referrers = recentReferrers;
  awaitableHeight = await rpc("getblockcount");
  const rejectedEarlyChange = await buildRegistration({
    payoutScriptHex: referralPayoutScripts[1],
    statusView: staleRecentView,
    label: "CLAIM early payout change",
  });
  if (rejectedEarlyChange.event?.accepted !== false || rejectedEarlyChange.event.reason !== earlyChangeReason) {
    throw new Error(`early payout change rejection mismatch: ${JSON.stringify(rejectedEarlyChange.event)}`);
  }
  const previousPayoutReferrer = {
    ...marketReplay.ledger.referrers.get(referralOwnerPk),
  };
  const firstRegistrationHeight = firstRegistration.event.height;
  const heightBeforeAllowedChange = await rpc("getblockcount");
  const blocksUntilAllowed = firstRegistrationHeight + REFERRER_REGISTRATION_GRACE_BLOCKS - heightBeforeAllowedChange;
  if (blocksUntilAllowed > 0) await rpc("generatetoaddress", [blocksUntilAllowed, minerAddress]);
  blocks = await snapshotBlocks();
  await replayMarket({ full: true });
  awaitableHeight = await rpc("getblockcount");
  const staleInitialView = registrationView();
  const staleInitialReferrers = new Map(staleInitialView.referrers);
  staleInitialReferrers.set(referralOwnerPk, {
    eligible: true,
    qualification: null,
    payoutSeq: "0",
  });
  staleInitialView.referrers = staleInitialReferrers;
  const staleInitialProof = await buildRegistration({
    payoutScriptHex: referralPayoutScripts[0],
    statusView: staleInitialView,
    label: "CLAIM replay of old payoutSeq 0 proof after change interval",
    proofOverride: firstRegistration.proof,
  });
  const expectedStaleSequenceReason = "CLAIM payoutSeq does not match the current referrer sequence";
  if (
    staleInitialProof.event?.accepted !== false ||
    staleInitialProof.event.reason !== expectedStaleSequenceReason ||
    staleInitialProof.event.height < firstRegistration.event.height + REFERRER_REGISTRATION_GRACE_BLOCKS
  ) {
    throw new Error(`old payoutSeq proof rejection mismatch: ${JSON.stringify(staleInitialProof.event)}`);
  }
  const secondRegistration = await buildRegistration({
    payoutScriptHex: referralPayoutScripts[1],
    statusView: registrationView(),
    label: "CLAIM referral payout change",
  });
  if (
    secondRegistration.event?.accepted !== true ||
    marketReplay.ledger.referrers.get(referralOwnerPk)?.payoutSeq !== "2"
  ) {
    throw new Error(`payout script change did not advance payoutSeq 1→2: ${JSON.stringify(secondRegistration.event)}`);
  }
  const payoutChangeCoverage = {
    registrationOnly: {
      txid: firstRegistration.mined.revealTxid,
      acceptedByCore: firstRegistration.mined.mempoolAccepted,
      replayAccepted: firstRegistration.event.accepted,
      payoutSeq: "0→1",
    },
    stalePayoutSeqProof: {
      txid: staleInitialProof.mined.revealTxid,
      acceptedByCore: staleInitialProof.mined.mempoolAccepted,
      replayAccepted: staleInitialProof.event.accepted,
      reason: staleInitialProof.event.reason,
    },
    earlyChange: {
      txid: rejectedEarlyChange.mined.revealTxid,
      acceptedByCore: rejectedEarlyChange.mined.mempoolAccepted,
      replayAccepted: rejectedEarlyChange.event.accepted,
      reason: rejectedEarlyChange.event.reason,
      expectedReason: earlyChangeReason,
    },
    allowedChange: {
      txid: secondRegistration.mined.revealTxid,
      acceptedByCore: secondRegistration.mined.mempoolAccepted,
      replayAccepted: secondRegistration.event.accepted,
      payoutSeq: "1→2",
    },
    finalPayoutSeq: marketReplay.ledger.referrers.get(referralOwnerPk)?.payoutSeq,
  };
  for (let stakeIndex = 0; stakeIndex < stakes.length; stakeIndex++) await submitDigest(stakeIndex);
  const buildGraceBuy = async ({ sellerNote, spendSecret, requestedPayoutScriptHex, staleReferrer, label }) => {
    const listing = await listOne({
      note: sellerNote,
      spendSecret,
      valueAtomic: String(sellerNote.valueAtomic),
      lotValues: [String(e1LotValueAtomic)],
      unitPriceSats: marketReplay.ledger.currentPrice,
      label: `${label} listing`,
    });
    awaitableHeight = await rpc("getblockcount");
    const coins = await confirmedCoins(50, 2);
    const statusView = marketStatusView();
    if (staleReferrer) {
      const referrers = new Map(statusView.referrers);
      referrers.set(referralOwnerPk, staleReferrer);
      statusView.referrers = referrers;
    }
    const buyer = await nextBuyerKey(50);
    const draft = await buildBuy({
      selectedLots: [{ listingTxid: listing.txid, lotIndex: 0 }],
      buyerUtxos: [asUtxo(coins[0])],
      carrierFundingUtxo: asUtxo(coins[1]),
      carrierSigningPubKeyHex: Buffer.from(pubSchnorr(carrierSecret)).toString("hex"),
      buyerPk: buyer.ownerPk,
      walletSeedHex: buyer.seedHex,
      buyerKeyIndex: buyer.buyerKeyIndex,
      referralCode,
      feeRateSatVb: 1,
      statusView,
    });
    const mined = await broadcastPair(
      draft,
      ownerFundingSecrets.get(50),
      carrierSecret,
      label,
      [],
      ownerFundingSecrets.get(50),
    );
    blocks = await snapshotBlocks();
    const replay = await replayMarket();
    const event = replay.events.find((row) => row.type === "BUY" && row.txid === mined.revealTxid);
    const payout = draft.outputs.find((output) => output.role === "referrer");
    const minedTransaction = await rpc("getrawtransaction", [mined.revealTxid, true]);
    const onchainPayout = minedTransaction.vout.find(
      (output) => output.scriptPubKey.hex.toLowerCase() === requestedPayoutScriptHex.toLowerCase(),
    );
    const settledListing = event ? replay.ledger.listings.get(event.listingId) : null;
    const settledLot = settledListing?.lots[event?.lotIndex];
    const replayGrossSats = settledLot?.priceSats === undefined ? null : String(settledLot.priceSats);
    const gracePayout =
      replayGrossSats === null
        ? null
        : expectedBuyPayout({
            lotGrossSats: [BigInt(replayGrossSats)],
            nodeGroupIndexByLot: [0],
            hasReferrer: draft.payload.referrerPk !== "0",
          });
    const expectedReferralSats = gracePayout?.quote.referrerSats.toString() ?? null;
    const acceptedPayoutScripts = acceptedReferrerPayoutScripts(
      replay.ledger.referrers.get(referralOwnerPk),
      event?.height,
    );
    if (
      event?.accepted !== true ||
      event?.outcome !== "sold" ||
      replayGrossSats !== listing.grossSats ||
      !payout ||
      payout.amountSats !== expectedReferralSats ||
      !onchainPayout ||
      satsFromBtc(onchainPayout.value).toString() !== expectedReferralSats ||
      payout.scriptHex.toLowerCase() !== requestedPayoutScriptHex.toLowerCase() ||
      !acceptedPayoutScripts.includes(requestedPayoutScriptHex.toLowerCase())
    ) {
      throw new Error(`${label} did not settle to the expected referrer payout: ${JSON.stringify({ event, payout })}`);
    }
    const buyerNote = await deriveMarketNote({
      txid: mined.revealTxid,
      listingTxid: listing.txid,
      lotIndex: event.lotIndex,
      valueAtomic: event.valueAtomic,
      ownerPk: buyer.ownerPk,
      domain: config.market.buy_rho_domain,
    });
    return {
      listingTxid: listing.txid,
      txid: mined.revealTxid,
      acceptedByCore: mined.mempoolAccepted,
      replayAccepted: event.accepted,
      height: event.height,
      payoutScriptHex: payout.scriptHex,
      payoutScriptMatchesExpected:
        payout.scriptHex.toLowerCase() === requestedPayoutScriptHex.toLowerCase() &&
        onchainPayout?.scriptPubKey.hex.toLowerCase() === requestedPayoutScriptHex.toLowerCase(),
      amountSats: payout.amountSats,
      onchainAmountSats: onchainPayout ? satsFromBtc(onchainPayout.value).toString() : null,
      expectedReferralSats,
      grossSats: replayGrossSats,
      acceptedPayoutScripts,
      stateRoot: replay.stateRoot,
      buyerNote: { ...buyerNote, assetId: "0", spendSecret: buyer.spendSecret },
    };
  };
  const graceBuyInside = await buildGraceBuy({
    sellerNote: e1ReserveNotes[e1GraceReserveStartIndex],
    spendSecret: e1ReserveNotes[e1GraceReserveStartIndex].spendSecret,
    requestedPayoutScriptHex: referralPayoutScripts[0],
    staleReferrer: previousPayoutReferrer,
    label: "BUY during referrer payout grace",
  });
  const blocksUntilGraceEnds =
    marketReplay.ledger.referrers.get(referralOwnerPk).changedAtHeight +
    REFERRER_REGISTRATION_GRACE_BLOCKS -
    (await rpc("getblockcount"));
  if (blocksUntilGraceEnds > 0) await rpc("generatetoaddress", [blocksUntilGraceEnds, minerAddress]);
  blocks = await snapshotBlocks();
  await replayMarket({ full: true });
  for (let stakeIndex = 0; stakeIndex < stakes.length; stakeIndex++) await submitDigest(stakeIndex);
  const graceBuyOutside = await buildGraceBuy({
    sellerNote: e1ReserveNotes[e1GraceReserveStartIndex + M4_ONE_FIFTH_TEST_PARAMETERS.e1ReferralGraceBuyCount - 1],
    spendSecret:
      e1ReserveNotes[e1GraceReserveStartIndex + M4_ONE_FIFTH_TEST_PARAMETERS.e1ReferralGraceBuyCount - 1].spendSecret,
    requestedPayoutScriptHex: referralPayoutScripts[1],
    staleReferrer: null,
    label: "BUY after referrer payout grace",
  });
  const referrerGraceBuyCoverage = {
    insideGrace: graceBuyInside,
    outsideGrace: graceBuyOutside,
  };
  const referralPayoutBuyCoverage = {
    txid: graceBuyOutside.txid,
    height: graceBuyOutside.height,
    acceptedByCore: graceBuyOutside.acceptedByCore,
    replayAccepted: graceBuyOutside.replayAccepted,
    payoutScriptHex: graceBuyOutside.payoutScriptHex,
    amountSats: graceBuyOutside.amountSats,
    expectedReferralSats: graceBuyOutside.expectedReferralSats,
    grossSats: graceBuyOutside.grossSats,
    stateRoot: graceBuyOutside.stateRoot,
  };

  const crossNodeListingA = await listOne({
    note: graceBuyInside.buyerNote,
    spendSecret: graceBuyInside.buyerNote.spendSecret,
    valueAtomic: String(graceBuyInside.buyerNote.valueAtomic),
    unitPriceSats: marketReplay.ledger.currentPrice,
    label: "cross-node seller A",
  });
  const crossNodeListingB = await listOne({
    note: graceBuyOutside.buyerNote,
    spendSecret: graceBuyOutside.buyerNote.spendSecret,
    valueAtomic: String(graceBuyOutside.buyerNote.valueAtomic),
    unitPriceSats: marketReplay.ledger.currentPrice,
    label: "cross-node seller B",
  });
  awaitableHeight = await rpc("getblockcount");
  const crossNodeCoins = await confirmedCoins(50, 2);
  const crossNodeBuyer = await nextBuyerKey(50);
  const crossNodeBuyDraft = await buildBuy({
    selectedLots: [
      { listingTxid: crossNodeListingA.txid, lotIndex: 0 },
      { listingTxid: crossNodeListingB.txid, lotIndex: 0 },
    ],
    buyerUtxos: [asUtxo(crossNodeCoins[0])],
    carrierFundingUtxo: asUtxo(crossNodeCoins[1]),
    carrierSigningPubKeyHex: Buffer.from(pubSchnorr(carrierSecret)).toString("hex"),
    buyerPk: crossNodeBuyer.ownerPk,
    walletSeedHex: crossNodeBuyer.seedHex,
    buyerKeyIndex: crossNodeBuyer.buyerKeyIndex,
    feeRateSatVb: 1,
    statusView: marketStatusView(),
  });
  const crossNodeBuy = await broadcastPair(
    crossNodeBuyDraft,
    ownerFundingSecrets.get(50),
    carrierSecret,
    "post-coverage cross-node multi-lot BUY",
    [],
    ownerFundingSecrets.get(50),
  );
  blocks = await snapshotBlocks();
  const crossNodeReplay = await replayMarket();
  const crossNodeEvents = crossNodeReplay.events.filter(
    (event) => event.txid === crossNodeBuy.revealTxid && event.type === "BUY",
  );
  if (crossNodeEvents.length !== 2 || crossNodeEvents.some((event) => !event.accepted)) {
    throw new Error(`post-coverage cross-node BUY failed: ${JSON.stringify(crossNodeEvents)}`);
  }
  const crossNodeLots = crossNodeEvents.map((event) => {
    const listing = crossNodeReplay.ledger.listings.get(event.listingId);
    const lot = listing?.lots[event.lotIndex];
    if (!lot || lot.status !== "sold") throw new Error("post-coverage cross-node BUY lot did not settle");
    return { event, listing, lot };
  });
  const crossNodeScripts = crossNodeLots.map(({ listing }) => listing.nodePayoutScriptHex.toLowerCase());
  // Plan B assigns each LIST's node at confirmation, so the two lots may share a node; record which case occurred.
  const crossNodeDistinctNodes = crossNodeScripts[0] !== crossNodeScripts[1];
  const crossNodeGrossByLot = crossNodeLots.map(({ lot }) => BigInt(lot.priceSats));
  const crossNodePayout = expectedBuyPayout({
    lotGrossSats: crossNodeGrossByLot,
    nodeGroupIndexByLot: crossNodeDistinctNodes ? [0, 1] : [0, 0],
    hasReferrer: crossNodeBuyDraft.payload.referrerPk !== "0",
  });
  const crossNodeTx = await rpc("getrawtransaction", [crossNodeBuy.revealTxid, true]);
  const crossNodeExpectedOutputs = expectedNodeFeeOutputs(crossNodeBuyDraft.payload, crossNodePayout);
  const crossNodeActualFees = crossNodeExpectedOutputs.map(({ outputIndex }, groupIndex) => {
    const output = crossNodeTx.vout[outputIndex];
    if (output?.scriptPubKey.hex.toLowerCase() !== crossNodeScripts[groupIndex]) {
      throw new Error(`cross-node BUY node fee output ${outputIndex} does not pay node group ${groupIndex}`);
    }
    return {
      scriptHex: crossNodeScripts[groupIndex],
      amountSats: satsFromBtc(output.value).toString(),
    };
  });
  const crossNodeExpectedFees = crossNodeExpectedOutputs.map(({ amountSats }) => amountSats);
  if (crossNodeActualFees.some((output, index) => output.amountSats !== crossNodeExpectedFees[index])) {
    throw new Error(`cross-node BUY node outputs mismatch: ${JSON.stringify(crossNodeActualFees)}`);
  }
  const crossNodeCoverage = {
    distinctAssignedNodes: crossNodeDistinctNodes,
    txid: crossNodeBuy.revealTxid,
    height: (await rpc("getblockheader", [crossNodeBuy.revealBlockHash])).height,
    acceptedByCore: crossNodeBuy.mempoolAccepted,
    replayAccepted: true,
    nodeFeePayments: crossNodeActualFees.map((output, index) => ({
      ...output,
      expectedAmountSats: crossNodeExpectedFees[index],
      nodeShareSats: crossNodePayout.nodeSatsByGroup[index].toString(),
      buyerFixedFeeSats: (BigInt(crossNodeExpectedFees[index]) - crossNodePayout.nodeSatsByGroup[index]).toString(),
    })),
    totalBuyerFixedFeeSats: String(crossNodePayout.quote.fixedNodeFeeSats),
    stateRoot: crossNodeReplay.stateRoot,
  };

  const unstakeTarget = stakes[3];
  const unstakeMarker = {
    sats: String(config.market.p2a_marker_sats ?? config.mint.p2a_marker_sats),
    scriptHex: String(config.market.p2a_marker_script ?? config.mint.p2a_marker_script),
  };
  const buildUnstakeDraft = async () => {
    const [fundingCoin, carrierCoin] = await confirmedCoins(19, 2);
    const fundingUtxo = asUtxo(fundingCoin);
    const carrierFundingUtxo = asUtxo(carrierCoin);
    const carrierSigningPubKeyHex = Buffer.from(pubSchnorr(carrierSecret)).toString("hex");
    const carrierCommitSats = BigInt(config.market.carrier_commit_sats ?? 50_000);
    const maximumChangeSats = BigInt(fundingUtxo.amountSats) + carrierCommitSats - BigInt(unstakeMarker.sats);
    const outputsForChange = (changeSats) => [unstakeMarker, { sats: changeSats, scriptHex: fundingUtxo.scriptHex }];
    const createDraft = (changeSats) =>
      buildUnstake({
        stakeTxid: unstakeTarget.stakeTxid,
        sig: signNodeUnstake(unstakeTarget.stakeTxid, stakeSigningSecrets[3]),
        outputs: outputsForChange(changeSats),
        fundingUtxos: [fundingUtxo],
        carrierFundingUtxo,
        carrierSigningPubKeyHex,
        feeRateSatVb: 1,
        statusView: {
          ...regtestRuleState(),
          config,
          nodes: {
            stakes: [
              {
                stakeTxid: unstakeTarget.stakeTxid,
                nodeSignPk: nodeSignPublicKey(stakeSigningSecrets[3]),
              },
            ],
          },
        },
      });
    const provisionalChangeSats = maximumChangeSats - 1_000n;
    const provisional = createDraft(provisionalChangeSats.toString());
    const changeSats = maximumChangeSats - BigInt(provisional.estimatedVsize);
    if (changeSats <= 0n) throw new Error("UNSTAKE funding leaves no positive Bitcoin change output");
    return createDraft(changeSats.toString());
  };
  const unstakeRequestDraft = await buildUnstakeDraft();
  const unstakeRequest = await broadcastPair(unstakeRequestDraft, fundingSecret, carrierSecret, "UNSTAKE request");
  blocks = await snapshotBlocks();
  const unstakeRequestReplay = await replayMarket();
  const unstakeRequestEvent = unstakeRequestReplay.events.find(
    (row) => row.type === "UNSTAKE" && row.txid === unstakeRequest.revealTxid,
  );
  if (unstakeRequestEvent?.accepted !== true) {
    throw new Error(`UNSTAKE request replay failed: ${JSON.stringify(unstakeRequestEvent)}`);
  }
  const requestedStake = unstakeRequestReplay.nodeLedger.stakes.get(unstakeTarget.stakeTxid);
  const noteCommitmentsBeforeDuplicate = [...unstakeRequestReplay.state.noteCommitments];
  const unlockHeight = requestedStake.unlockHeight;
  if (unlockHeight !== unstakeRequestEvent.height + UNSTAKE_DELAY_BLOCKS) {
    throw new Error(`UNSTAKE unlock height mismatch: ${unlockHeight}`);
  }
  const earlyRefund = await deriveMarketNote({
    txid: unstakeTarget.stakeTxid,
    lotIndex: 0,
    valueAtomic: unstakeTarget.stakeAtomic,
    ownerPk: unstakeTarget.unstakeRefundPk,
    domain: config.nodes.unstake_rho_domain,
  });
  if (unstakeRequestReplay.state.noteCommitments.includes(earlyRefund.commitment)) {
    throw new Error("UNSTAKE refund note exists before the unlock height");
  }

  const duplicateUnstakeDraft = await buildUnstakeDraft();
  const duplicateUnstake = await broadcastPair(
    duplicateUnstakeDraft,
    fundingSecret,
    carrierSecret,
    "duplicate UNSTAKE request",
  );
  blocks = await snapshotBlocks();
  const duplicateReplay = await replayMarket();
  const duplicateEvent = duplicateReplay.events.find(
    (row) => row.type === "UNSTAKE" && row.txid === duplicateUnstake.revealTxid,
  );
  if (duplicateEvent?.accepted !== false || duplicateEvent.reason !== "stake already has an UNSTAKE request") {
    throw new Error(`duplicate UNSTAKE was not rejected as specified: ${JSON.stringify(duplicateEvent)}`);
  }
  const stakeAfterDuplicate = duplicateReplay.nodeLedger.stakes.get(unstakeTarget.stakeTxid);
  const duplicateChangedStake =
    stakeAfterDuplicate.unstakeRequestedHeight !== requestedStake.unstakeRequestedHeight ||
    stakeAfterDuplicate.unlockHeight !== requestedStake.unlockHeight ||
    stakeAfterDuplicate.stakeAtomic !== requestedStake.stakeAtomic ||
    stakeAfterDuplicate.unstakeCompleted !== requestedStake.unstakeCompleted;
  const duplicateChangedNotes =
    JSON.stringify(duplicateReplay.state.noteCommitments) !== JSON.stringify(noteCommitmentsBeforeDuplicate);
  const duplicateRawTransaction = await rpc("getrawtransaction", [duplicateUnstake.revealTxid, true]);
  const duplicateInputValues = [];
  for (const input of duplicateRawTransaction.vin) {
    const previousTransaction = await rpc("getrawtransaction", [input.txid, true]);
    const previousOutput = previousTransaction.vout[input.vout];
    if (!previousOutput) throw new Error(`duplicate UNSTAKE input ${input.txid}:${input.vout} is missing`);
    duplicateInputValues.push({
      txid: input.txid,
      vout: input.vout,
      amountSats: satsFromBtc(previousOutput.value).toString(),
    });
  }
  const duplicateOutputValues = duplicateRawTransaction.vout.map((output) => ({
    vout: output.n,
    scriptHex: output.scriptPubKey.hex.toLowerCase(),
    amountSats: satsFromBtc(output.value).toString(),
  }));
  const duplicateInputTotalSats = duplicateInputValues.reduce((sum, input) => sum + BigInt(input.amountSats), 0n);
  const duplicateOutputTotalSats = duplicateOutputValues.reduce((sum, output) => sum + BigInt(output.amountSats), 0n);
  const duplicateActualFeeSats = duplicateInputTotalSats - duplicateOutputTotalSats;
  if (duplicateActualFeeSats < 0n) {
    throw new Error(`duplicate UNSTAKE value conservation mismatch: fee=${duplicateActualFeeSats}`);
  }
  // A rejected UNSTAKE may only cost its fee: the reveal's real fee is the one the wallet computed, and every output is
  // either the UNSTAKE marker or change back to the funding wallet (owner 19). Nothing reaches another script.
  const fundingWalletScript = ownerScripts.get(19).toLowerCase();
  const duplicateFeeMatches = duplicateActualFeeSats === BigInt(duplicateUnstakeDraft.feeSats);
  const duplicateForeignOutputs = duplicateOutputValues.filter(
    (output) =>
      !(output.scriptHex === unstakeMarker.scriptHex.toLowerCase() && output.amountSats === unstakeMarker.sats) &&
      output.scriptHex !== fundingWalletScript,
  );
  const duplicateMarkerCount = duplicateOutputValues.filter(
    (output) => output.scriptHex === unstakeMarker.scriptHex.toLowerCase(),
  ).length;
  const duplicateOutputsUnchanged =
    duplicateFeeMatches && duplicateForeignOutputs.length === 0 && duplicateMarkerCount === 1;
  if (duplicateChangedStake || duplicateChangedNotes || !duplicateOutputsUnchanged) {
    throw new Error(
      `rejected duplicate UNSTAKE mismatch: ${JSON.stringify({
        duplicateChangedStake,
        duplicateChangedNotes,
        duplicateActualFeeSats: duplicateActualFeeSats.toString(),
        draftFeeSats: String(duplicateUnstakeDraft.feeSats),
        duplicateForeignOutputs,
        duplicateMarkerCount,
      })}`,
    );
  }
  const preUnlockBlocks = unlockHeight - (await rpc("getblockcount")) - 1;
  if (preUnlockBlocks > 0) await rpc("generatetoaddress", [preUnlockBlocks, minerAddress]);
  blocks = await snapshotBlocks();
  const beforeUnlockReplay = await replayMarket({ full: true });
  if (beforeUnlockReplay.state.noteCommitments.includes(earlyRefund.commitment)) {
    throw new Error("UNSTAKE refund note appeared before its unlock height");
  }
  await rpc("generatetoaddress", [1, minerAddress]);
  blocks = await snapshotBlocks();
  const unlockedReplay = await replayMarket({ full: true });
  if (!unlockedReplay.state.noteCommitments.includes(earlyRefund.commitment)) {
    const releaseEvents = unlockedReplay.events.filter(
      (event) => event.type === "UNSTAKE_RELEASE" && event.stakeTxid === unstakeTarget.stakeTxid,
    );
    throw new Error(
      `UNSTAKE refund note is missing at or after its unlock height: ${JSON.stringify({
        tip: await rpc("getblockcount"),
        unlockHeight,
        stakeTxid: unstakeTarget.stakeTxid,
        expectedCommitment: earlyRefund.commitment,
        releaseEvents,
      })}`,
    );
  }
  // A fresh recipient: a new one-time spend key and a view key from the script's shared view-key allocator.
  const unstakeRefundRecipient = await nextBuyerKey(51);
  const unstakeRefundViewKeyIndex = takeViewKeyIndexes("unstake refund recipient")["unstake refund recipient"];
  const unstakeRefundTransfer = await transferRefundNote(
    {
      ...earlyRefund,
      assetId: "0",
      value: earlyRefund.valueAtomic,
      credits: "0",
      s: "0",
    },
    stakeRefundSpendSecrets[3],
    {
      spendSecret: unstakeRefundRecipient.spendSecret,
      viewSecretHex: deriveOperationalViewSecretFromSeed({
        seedHex: TEST_VIEW_SEED_HEX,
        keyIndex: unstakeRefundViewKeyIndex,
        purpose: "unstake refund recipient",
      }),
    },
  );
  const unstakeCoverage = {
    stakeTxid: unstakeTarget.stakeTxid,
    request: {
      txid: unstakeRequest.revealTxid,
      acceptedByCore: unstakeRequest.mempoolAccepted,
      replayAccepted: unstakeRequestEvent.accepted,
      unlockHeight,
      refundNoteAbsentAt: unlockHeight - 1,
      delayBlocks: UNSTAKE_DELAY_BLOCKS,
    },
    duplicateRequest: {
      txid: duplicateUnstake.revealTxid,
      coreAccepted: duplicateUnstake.mempoolAccepted,
      replayAccepted: duplicateEvent.accepted,
      reason: duplicateEvent.reason,
      stakeAndNotesUnchanged: !duplicateChangedStake && !duplicateChangedNotes,
      bitcoinOutputsUnchangedExceptFee: duplicateOutputsUnchanged,
      inputValues: duplicateInputValues,
      outputValues: duplicateOutputValues,
      inputTotalSats: duplicateInputTotalSats.toString(),
      outputTotalSats: duplicateOutputTotalSats.toString(),
      networkFeeSats: duplicateActualFeeSats.toString(),
    },
    refundTransfer: {
      txid: unstakeRefundTransfer.txid,
      replayAccepted: true,
      stateRoot: unstakeRefundTransfer.stateRoot,
    },
    refundNotePresentAt: unlockHeight,
  };
  const finalReport = {
    status: "PASS",
    network: "isolated Bitcoin Core regtest only",
    core: (await rpc("getnetworkinfo")).subversion,
    regtestParameters: {
      totalSharesCap: config.mint.max_shares,
      endBlocks: config.mint.lock_duration_blocks,
      marketOpenNodeGate: config.market.min_valid_nodes_to_open,
    },
    mintedShares: mintReplay.state.mintedShares,
    supply: {
      shares: config.mint.max_shares,
      zsatPerShare: ZSAT_PER_SHARE.toString(),
      totalZsat: (BigInt(config.mint.max_shares) * ZSAT_PER_SHARE).toString(),
      atomicPerShare: String(config.mint.zsat_atomic_per_share),
      resolution: "config atomic/share and decimals encode 1 share = 9,000 ZSAT",
    },
    marketTestConfig: {
      minLotPriceSats: config.market.min_lot_price_sats,
      minBuyTotalSats: config.market.min_buy_total_sats,
      priceUnit: "sats/ZSAT",
      atomicPerZsat: "100000000",
      atomicPerShare: String(config.mint.zsat_atomic_per_share),
    },
    mintCount: mints.length + seedMints.length + 1,
    mintCheckpoints: [...seedMints, ...mints].map((row) => ({
      txid: row.revealTxid,
      height: row.revealHeight,
      requestedShares: row.requestedShares,
      vsize: row.revealVsize,
      buyerPk: row.buyerPk,
      mintKeyIndex: row.mintKeyIndex,
      walletSeedKeyId: row.walletSeedKeyId,
    })),
    postSelloutOverpay: {
      txid: overpay.revealTxid,
      buyerPk: overpayMintKey.buyerPk,
      mintKeyIndex: overpayMintKey.mintKeyIndex,
      walletSeedKeyId: overpayMintKey.walletSeedKeyId,
      coreMempoolAcceptance: overpay.mempoolAccepted,
      validatorAccepted: rejectedOverpay.accepted,
      reason: rejectedOverpay.reason,
    },
    claimBatches: claimViews,
    rawBlockCount: blocks.length,
    // The smoke report is not a committed fixture of this machine, so it names its directory relative to e2e1.
    fixtureDir: coverageSmokeMode ? relative(root, fixtureDir) : fixtureDir,
    mintChainStateRoot: mintReplay.stateRoot,
    unclaimedEntitlements: mintReplay.state.pendingEntitlements.filter((row) => row.claimed !== true).length,
    stakes,
    digests,
    transfers,
    marketOperations: {
      ...marketOperations,
      setupTransfers: marketOperations.setupTransfers,
      listings: marketOperations.listings,
    },
    scheduleSeed: schedule.seed,
    scheduleActionCount: schedule.actionCount,
    scheduleOperationCount: schedule.operationCount,
    operationCount:
      transfers.length +
      marketOperations.listings.length +
      marketOperations.cancels.length +
      marketOperations.buys.length,
    fixtureSetupTransferCount: marketOperations.setupTransfers.length,
    reorgs,
    coverage: {
      ...(stakeChangeListing
        ? {
            stakeChangeList: {
              txid: stakeChangeListing.txid,
              noteCommitment: stakes[0].changeCommitment,
              valueAtomic: stakeChangeNote.valueAtomic,
              nullifiers: stakeChangeListing.nullifiers,
              accepted: true,
            },
          }
        : {}),
      startHeight: coverageStartHeight,
      endHeight: await rpc("getblockcount"),
      startStateRoot: coverageStartStateRoot,
      endStateRoot: marketReplay.stateRoot,
      stateRootChanged: coverageStartStateRoot !== marketReplay.stateRoot,
      smoke: coverageSmokeMode
        ? {
            fixtureDir: relative(root, fixtureDir),
            height: await rpc("getblockcount"),
            marketStateRoot: marketReplay.stateRoot,
            mintStateRoot: mintReplay.stateRoot,
            legacyTransfersSkipped: LEGACY_TRANSFER_COUNT - transferCount,
            reorgsSkipped: M4_COVERAGE_SMOKE_PARAMETERS.skipReorgs,
          }
        : null,
      e1PriceDownshift: e1Coverage,
      voucherBuys: voucherCoverage,
      referrerPayoutChange: payoutChangeCoverage,
      referrerGraceBuys: referrerGraceBuyCoverage,
      // The seed MINT that made the configured referral owner eligible for the frontend demo.
      referrerMint: {
        txid: referralQualificationMint.revealTxid,
        height: (await rpc("getblockheader", [referralQualificationMint.revealBlockHash])).height,
      },
      referralPayoutBuy: referralPayoutBuyCoverage,
      unstake: unstakeCoverage,
      crossNodeMultiLotBuy: crossNodeCoverage,
    },
    marketOpenedAtHeight: marketReplay.state.nodes.marketOpenedAtHeight,
    marketReplayStateRoot: marketReplay.stateRoot,
    finalStateRoot: marketReplay.stateRoot,
    operationReplayRootsMatch: true,
    next: "H2",
  };
  await writeFile(join(fixtureDir, "mini-chain-report.json"), JSON.stringify(finalReport, null, 2) + "\n");
  console.log(JSON.stringify(finalReport, null, 2));
} catch (error) {
  exitCode = reportScriptError(error);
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
}
await finishScript(exitCode);

async function scanStakeChangeFromNodeApi({ stake, blocks, marketReplay, config, seedHex }) {
  const scanBlock = buildStakeScanBlock({ stake, blocks, marketReplay, config });
  return scanStakeChangeFromApi({ stake, scanBlock, config, seedHex });
}

function buildStakeScanBlock({ stake, blocks, marketReplay, config }) {
  const rawBlocks = extractMarketBlocks(blocks, config.protocol.bitcoin_regtest_genesis_hash);
  const sourceBlock = rawBlocks.find((block) => block.height === stake.height);
  const transaction = sourceBlock?.transactions.find((row) => row.txid === stake.txid);
  if (!transaction) throw new Error(`STAKE ${stake.txid} is missing from extracted regtest blocks`);
  const payloadHex = transaction.marketPayloadHex ?? transaction.zsat_payload_hex;
  const decoded = decodeZsatPayloadBrowser(payloadHex);
  const event = marketReplay.events.find((row) => row.type === "STAKE" && row.txid === stake.txid) ?? {
    type: "STAKE",
    txid: stake.txid,
    outputCommitments: decoded.stakeProof.outputCommitments.map(String),
  };
  const sources = buildCommitmentSources(
    [event],
    [],
    [transaction],
    marketReplay.nodeLedger.stakes,
    marketReplay.ledger.listings,
    { maxRuleVersion: ruleVersionsFor("regtest").maxSupportedVersion },
  );
  const records = decoded.stakeProof.outputCommitments.map((commitmentValue) => {
    const commitment = String(commitmentValue);
    const leafIndex = marketReplay.ledger.noteCommitments.indexOf(commitment);
    const source = sources.get(commitment);
    if (leafIndex < 0 || typeof source?.ciphertextHex !== "string") {
      throw new Error(`STAKE output ${commitment} lacks a replay leaf or ciphertext source`);
    }
    return { leafIndex, commitment, ...source };
  });
  records.sort((left, right) => left.leafIndex - right.leafIndex);
  const firstLeafIndex = records[0].leafIndex;
  const leaves = marketReplay.ledger.noteCommitments.slice(firstLeafIndex, firstLeafIndex + records.length);
  return {
    height: stake.height,
    firstLeafIndex,
    leafCount: records.length,
    leaves,
    newCommitments: records,
    payloads: [{ txid: stake.txid, payloadHex }],
    nullifiers: event.nullifiers ?? [],
  };
}

async function scanStakeChangeFromApi({ stake, scanBlock, config, seedHex }) {
  const snapshot = {
    height: stake.height,
    blockRecords: new Map([[stake.height, scanBlock]]),
  };
  const apiServer = createNodeApiServer({
    follower: {
      stoppedAtHeight: null,
      read: async (reader) => reader(snapshot),
    },
    network: config.protocol.network,
    relayTransaction: async () => "unused",
    proofKeySha256: {},
  });
  await new Promise((resolveListen, reject) => {
    apiServer.once("error", reject);
    apiServer.listen(0, "127.0.0.1", resolveListen);
  });
  try {
    const response = await fetch(
      `http://127.0.0.1:${apiServer.address().port}/notes/scan?fromHeight=${stake.height}&limit=1`,
    );
    if (!response.ok) throw new Error(`HTTP /notes/scan failed with status ${response.status}`);
    const page = await response.json();
    const scan = await scanNotesForViewKeys({
      blocks: page.blocks,
      viewKeys: [],
      seedHex,
      changeOwnerPk: String(stake.changeOwnerPk),
      changeViewKeyIndexes: [stake.changeViewKeyIndex],
      expectedStart: {
        height: page.blocks[0].height - 1,
        leafCount: page.blocks[0].firstLeafIndex,
        noteRoot: page.blocks[0].previousNoteRoot,
      },
    });
    const note = scan.notes.find((row) => String(row.commitment) === String(stake.changeCommitment));
    if (!note) throw new Error(`HTTP /notes/scan did not recover STAKE change ${stake.changeCommitment}`);
    return {
      ...note,
      valueAtomic: String(note.value),
    };
  } finally {
    await new Promise((resolveClose, reject) => {
      apiServer.close((error) => (error ? reject(error) : resolveClose()));
    });
  }
}
