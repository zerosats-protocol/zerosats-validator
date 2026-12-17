import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { base58check } from "@scure/base";
import { sha256 } from "@noble/hashes/sha2.js";
import { Transaction } from "@scure/btc-signer";
import { pubSchnorr } from "@scure/btc-signer/utils.js";
import { finalize } from "../wallet-api/index.mjs";
import { createBitcoinRpc } from "./lib/bitcoin-rpc.mjs";
import { mineBlocks } from "./lib/bitcoin-blocks.mjs";
import { readJsonFixture } from "./lib/fixture-json.mjs";
import { verifyMintTransactionForTesting } from "./helpers/mint-verifier-testing.mjs";
import {
  validateListingTerms,
  validateMultiListingBuyPayment,
  verifyListingProof,
  verifyStakeProof,
  verifyTransferProof,
} from "../src/market-listing-verifier.mjs";
import { claimOwnerProofVerifierFor } from "../src/claim-owner-proof.mjs";
import { replayMarketBlocksWithTestConfiguration } from "../../packages/zsat-core/src/testing/market-replay.mjs";
import { M3_STRICT_MINI_TEST_PARAMETERS as TEST } from "./m3-strict-mini-test-parameters.mjs";
import { assertRegtestLockHeld } from "./helpers/regtest-lock-guard.mjs";
export const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const fixtureDir = resolve(root, process.env.M3_EVIDENCE_DIR ?? "fixtures/m3-strict-mini-final-v11");
export const datadir = resolve(process.env.M3_DATADIR ?? "/tmp/zerosats-m3-strict-mini-final-v11-run5");
export const rpcPort = TEST.rpcPort;
export const p2pPort = TEST.p2pPort;
export const configPath = join(fixtureDir, "config-mini.json");
export const checkpointPath = join(fixtureDir, "mint-checkpoint.json");
export const keyFixture = await readJsonFixture(join(fixtureDir, "test-keys.json"));
const keys = keyFixture.testOnlyPrivateKeysHex;
const bitcoind = process.env.BITCOIND ?? "/opt/homebrew/bin/bitcoind";
const bitcoinCli = process.env.BITCOIN_CLI ?? "/opt/homebrew/bin/bitcoin-cli";
const cookiePath = join(datadir, "regtest/.cookie");
const debugPath = join(datadir, "regtest/debug.log");
export function traceMemory(label, details = {}) {
  if (process.env.M3_TRACE_MEMORY !== "1") return;
  const usage = process.memoryUsage();
  const result = details.result;
  const ledger = result?.ledger;
  process.stderr.write(
    `[M3_TRACE_MEMORY] ${JSON.stringify({
      label,
      heapUsedBytes: usage.heapUsed,
      rssBytes: usage.rss,
      blockCount: details.blockCount ?? details.chain?.files?.length ?? null,
      chainHeight: details.chainHeight ?? details.chain?.height ?? null,
      transactionsProcessed: details.transactionsProcessed ?? null,
      totalTransactions: details.totalTransactions ?? null,
      events: result?.events?.length ?? null,
      noteCommitments: result?.state?.noteCommitments?.length ?? null,
      pendingEntitlements: ledger?.pendingEntitlements?.size ?? null,
      listings: ledger?.listings?.size ?? null,
      stakes: result?.nodeLedger?.stakes?.size ?? null,
    })}\n`,
  );
}
const bitcoindArgs = [
  "-regtest",
  `-datadir=${datadir}`,
  "-server=1",
  "-txindex=1",
  "-persistmempool=0",
  "-walletbroadcast=0",
  "-fallbackfee=0.0002",
  `-rpcport=${rpcPort}`,
  `-port=${p2pPort}`,
];
export let proc;
function startCore() {
  proc = spawn(bitcoind, bitcoindArgs, { stdio: "ignore" });
}
if (process.env.M3_SKIP_BITCOIND !== "1") {
  assertRegtestLockHeld();
  startCore();
}
let minerAddress;

export class InfrastructureError extends Error {}

export function secret(keyId) {
  return Uint8Array.from(Buffer.from(keys[String(keyId)], "hex"));
}

function wif(keyId) {
  return base58check(sha256).encode(Uint8Array.from([0xef, ...secret(keyId), 1]));
}

function satsFromBtc(value) {
  const parts = String(value).split(".");
  if (parts.length > 2 || !/^\d+$/.test(parts[0]) || (parts[1] && !/^\d+$/.test(parts[1]))) {
    throw new TypeError("Bitcoin Core returned a non-canonical BTC amount");
  }
  const fractional = `${parts[1] ?? ""}00000000`.slice(0, 8);
  return BigInt(parts[0]) * 100_000_000n + BigInt(fractional);
}

export const rpc = createBitcoinRpc({
  rpcPort,
  cookiePath,
  requestId: "m3-claim-stake",
  onTransportError: (error) => new InfrastructureError(`RPC transport failure: ${String(error)}`),
  onResponseError: (error) => new InfrastructureError(`RPC response failure: ${String(error)}`),
});

async function batch(calls) {
  const auth = (await readFile(cookiePath, "utf8")).trim();
  let response;
  try {
    response = await fetch(`http://127.0.0.1:${rpcPort}`, {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(auth).toString("base64")}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(calls.map((call, id) => ({ jsonrpc: "1.0", id, ...call }))),
    });
  } catch (error) {
    throw new InfrastructureError(`RPC batch transport failure: ${String(error)}`);
  }
  const rows = await response.json();
  const byId = new Map(rows.map((row) => [row.id, row]));
  return calls.map((call, id) => {
    const row = byId.get(id);
    if (row?.error) throw new Error(`${call.method}: ${JSON.stringify(row.error)}`);
    return row.result;
  });
}

export async function mine(count) {
  await mineBlocks(rpc, count, minerAddress);
}

export async function walletScript(keyId) {
  const descriptorInfo = await rpc("getdescriptorinfo", [`wpkh(${wif(keyId)})`]);
  const descriptor = `wpkh(${wif(keyId)})#${descriptorInfo.checksum}`;
  const imported = await rpc(
    "importdescriptors",
    [
      [
        {
          desc: descriptor,
          timestamp: "now",
          active: false,
          label: `m3-test-key-${keyId}`,
        },
      ],
    ],
    "z1-mini",
  );
  if (!imported[0]?.success) throw new Error(`wallet key ${keyId} could not be imported`);
  const [address] = await rpc("deriveaddresses", [descriptor]);
  const info = await rpc("getaddressinfo", [address], "z1-mini");
  return { address, scriptHex: info.scriptPubKey.toLowerCase() };
}

export async function fundingCoins(scriptHex, count) {
  const rows = await rpc("listunspent", [1, 9999999, [], true, { minimumAmount: 0.0001 }], "z1-mini");
  const tipHeight = await rpc("getblockcount", [], "z1-mini");
  const matches = rows
    .filter((row) => row.scriptPubKey.toLowerCase() === scriptHex)
    .sort((left, right) => {
      const a = satsFromBtc(left.amount);
      const b = satsFromBtc(right.amount);
      return a > b ? -1 : a < b ? 1 : left.txid.localeCompare(right.txid) || left.vout - right.vout;
    });
  if (matches.length < count) throw new Error(`need ${count} confirmed funding UTXOs for key 19`);
  return matches.slice(0, count).map((coin) => ({
    txid: coin.txid,
    index: coin.vout,
    scriptHex: coin.scriptPubKey,
    amountSats: satsFromBtc(coin.amount).toString(),
    confirmedHeight: tipHeight - coin.confirmations + 1,
  }));
}

export function signPair(draft, extraKeyIds = []) {
  const signed = draft.psbts.map((psbt) => {
    const tx = Transaction.fromPSBT(Uint8Array.from(Buffer.from(psbt, "base64")));
    for (const keyId of [19, 37, ...extraKeyIds]) {
      const signingSecret = secret(keyId);
      const signingPubkey = Buffer.from(pubSchnorr(signingSecret));
      for (let inputIndex = 0; inputIndex < tx.inputsLength; inputIndex++) {
        const input = tx.getInput(inputIndex);
        if (input.tapKeySig && input.tapInternalKey && Buffer.from(input.tapInternalKey).equals(signingPubkey)) {
          const unsignedInput = { ...input };
          delete unsignedInput.tapKeySig;
          delete unsignedInput.sighashType;
          tx.updateInput(inputIndex, unsignedInput, true);
        }
      }
      try {
        tx.sign(signingSecret);
      } catch (error) {
        if (error.message !== "No inputs signed") throw error;
      }
    }
    return Buffer.from(tx.toPSBT()).toString("base64");
  });
  return finalize(signed);
}

export async function broadcast(draft, label, extraKeyIds = []) {
  const raws = signPair(draft, extraKeyIds);
  const commitTxid = await rpc("sendrawtransaction", [raws[0].rawTransactionHex]);
  await rpc("generatetoaddress", [1, minerAddress]);
  const accept = (await rpc("testmempoolaccept", [[raws[1].rawTransactionHex]]))[0];
  if (!accept.allowed) throw new Error(`${label} reveal rejected by Core: ${JSON.stringify(accept)}`);
  const txid = await rpc("sendrawtransaction", [raws[1].rawTransactionHex]);
  const blockHash = (await rpc("generatetoaddress", [1, minerAddress]))[0];
  return {
    txid,
    commitTxid,
    height: (await rpc("getblockheader", [blockHash])).height,
    networkFeeSats: String(draft.networkFeeSats ?? draft.feeSats ?? "0"),
  };
}

export async function snapshot() {
  const height = await rpc("getblockcount");
  const files = [];
  for (let start = 0; start <= height; start += 200) {
    const heights = Array.from({ length: Math.min(200, height - start + 1) }, (_, index) => start + index);
    const hashes = await batch(heights.map((value) => ({ method: "getblockhash", params: [value] })));
    const blocks = await batch(hashes.map((hash) => ({ method: "getblock", params: [hash, 0] })));
    for (let index = 0; index < heights.length; index++) {
      const blockHeight = heights[index];
      const filename = `chain-${String(blockHeight).padStart(6, "0")}.bin`;
      const path = join(fixtureDir, filename);
      await writeFile(path, Buffer.from(blocks[index], "hex"));
      files.push({ height: blockHeight, path: filename });
    }
    traceMemory("snapshot:batch-complete", { blockCount: files.length, chainHeight: height });
  }
  return { height, blockHash: await rpc("getblockhash", [height]), files };
}

export async function replay(files, config, testConfiguration) {
  const allEvents = [];
  const allRoots = [];
  let result = null;
  let ledger = null;
  let nodeLedger = null;
  const replayWorkDir = resolve(process.env.M3_REPLAY_WORK_DIR ?? fixtureDir);
  await mkdir(replayWorkDir, { recursive: true });
  const manifestPath = join(replayWorkDir, "step-2a-replay-manifest.json");
  const extractionManifestPath = join(datadir, "step-2a-replay-manifest-absolute.json");
  await mkdir(datadir, { recursive: true });
  const resolvedFiles = files.map(({ height, path }) => ({
    height,
    path: isAbsolute(path) ? path : resolve(fixtureDir, path),
  }));
  traceMemory("replay:extraction-start", { blockCount: resolvedFiles.length });
  await writeFile(
    manifestPath,
    JSON.stringify(
      resolvedFiles.map(({ height, path }) => ({
        height,
        path: relative(fixtureDir, path),
      })),
    ),
  );
  await writeFile(extractionManifestPath, JSON.stringify(resolvedFiles));
  const extracted = spawnSync(
    "python3",
    [
      join(root, "scripts/extract_chain_transactions.py"),
      "--genesis-hash",
      config.protocol.bitcoin_regtest_genesis_hash,
      "--manifest",
      extractionManifestPath,
    ],
    { cwd: root, encoding: "utf8", maxBuffer: 512 * 1024 * 1024 },
  );
  if (extracted.error) throw extracted.error;
  if (extracted.status !== 0) throw new Error(`raw market-block extraction failed: ${extracted.stderr.trim()}`);
  const blocks = JSON.parse(extracted.stdout).blocks;
  const extractedTransactionCount = blocks.reduce((count, block) => count + block.transactions.length, 0);
  traceMemory("replay:extraction-complete", {
    blockCount: blocks.length,
    totalTransactions: extractedTransactionCount,
  });
  let transactionsProcessed = 0;
  for (let offset = 0; offset < blocks.length; offset += 200) {
    const end = Math.min(offset + 200, blocks.length);
    for (let blockIndex = offset; blockIndex < end; blockIndex += 1) {
      transactionsProcessed += blocks[blockIndex].transactions.length;
    }
    result = await replayMarketBlocksWithTestConfiguration(
      {
        blocks: blocks.slice(offset, offset + 200),
        config,
        claimAware: true,
        includeStateProjection: false,
        initialLedger: ledger ?? undefined,
        initialNodeLedger: nodeLedger ?? undefined,
        verifyClaimOwnerProof: claimOwnerProofVerifierFor("regtest"),
        verifyMint: (context) =>
          verifyMintTransactionForTesting(
            {
              payload: Buffer.from(context.tx.zsat_payload_hex ?? context.tx.marketPayloadHex, "hex"),
              decodedPayload: context.payload,
              outputs: context.tx.outputs,
              config,
              mintedShares: context.mintedShares,
              mintSoldAtomic: context.mintSoldAtomic,
              txid: context.tx.txid,
              referralRewardOwnerPk: context.referralRewardOwnerPk,
              mintReferral: context.mintReferral,
            },
            testConfiguration,
          ),
        verifyStake: (context) =>
          verifyStakeProof({
            network: "regtest",
            payload: context.payload,
            verificationKeyPath: join(root, "build/transfer2x2-referral/verification_key.json"),
          }),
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
          if (!terms.valid) return terms;
          return verifyListingProof({
            payload: context.payload,
            config,
            verificationKeyPath: join(root, "build/transfer2x2-referral/verification_key.json"),
          });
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
        verifyTransfer: async (context) =>
          verifyTransferProof({
            network: "regtest",
            payload: context.payload,
            verificationKeyPath: join(root, "build/transfer2x2-referral/verification_key.json"),
          }),
      },
      testConfiguration,
    );
    ledger = result.ledger;
    nodeLedger = result.nodeLedger;
    allEvents.push(...result.events);
    allRoots.push(...result.stateRoots);
    traceMemory("replay:batch-complete", {
      blockCount: end,
      transactionsProcessed,
      totalTransactions: extractedTransactionCount,
      result,
    });
  }
  // This helper returns a completed snapshot for fixture assertions, not an incremental rollback checkpoint.
  // Keep the consensus state and roots, but release the per-block undo log and full undo base before callers retain
  // results across later trade subphases.
  delete result.ledger.__marketUndoHistory;
  delete result.ledger.__marketUndoBase;
  delete result.ledger.__marketCurrentUndo;
  return { ...result, events: allEvents, stateRoots: allRoots };
}

export function acceptedEvent(result, txid, type) {
  const event = result.events.find((row) => row.type === type && row.txid === txid);
  if (!event || event.accepted !== true) {
    throw new Error(`${type} ${txid} missing or rejected in raw replay: ${JSON.stringify(event ?? null)}`);
  }
  return event;
}

export async function rpcReady() {
  for (let attempt = 0; attempt < 240; attempt++) {
    try {
      await rpc("getblockcount");
      return;
    } catch (error) {
      if (error instanceof InfrastructureError && proc.exitCode !== null) throw error;
      await delay(250);
    }
  }
  throw new InfrastructureError("Bitcoin Core did not become reachable on 127.0.0.1:18443");
}

export async function restartCore() {
  await rpc("stop");
  if (proc.exitCode === null) await Promise.race([new Promise((done) => proc.once("exit", done)), delay(5000)]);
  startCore();
  await delay(250);
  await rpcReady();
}

export async function debugTail() {
  try {
    return (await readFile(debugPath, "utf8")).trimEnd().split("\n").slice(-15).join("\n");
  } catch (error) {
    return `debug.log unavailable: ${String(error)}`;
  }
}

export function setMinerAddress(address) {
  minerAddress = address;
}

export async function shutdown(infrastructureFailure) {
  try {
    execFileSync(bitcoinCli, ["-regtest", `-datadir=${datadir}`, `-rpcport=${rpcPort}`, "stop"], {
      stdio: "ignore",
    });
  } catch (error) {
    if (infrastructureFailure) process.stderr.write(`${String(error)}\n${await debugTail()}\n`);
  }
  if (proc.exitCode === null) await Promise.race([new Promise((done) => proc.once("exit", done)), delay(5000)]);
}
