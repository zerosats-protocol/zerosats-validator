import { assertRegtestLockHeld } from "./helpers/regtest-lock-guard.mjs";
import { createBitcoinRpc } from "./lib/bitcoin-rpc.mjs";
import { regtestRuleState } from "./lib/regtest-rule-state.mjs";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { base58check } from "@scure/base";
import { sha256 } from "@noble/hashes/sha2.js";
import { Transaction } from "@scure/btc-signer";
import config from "../config.json" with { type: "json" };
import { buildClaim, prepareClaim, finalize, setWalletNetwork } from "../wallet-api/index.mjs";
import { createMintPayloadV4 } from "../src/mint-builder.mjs";
import { createClaimOwnerProof } from "../src/claim-owner-proof.mjs";
import { chooseUnusedBuyerKeyIndex } from "../src/buyer-index-wallet.mjs";
import { ATOMIC_PER_SHARE } from "../../packages/zsat-core/src/params/consensus.mjs";

// Builders take destinations from the wallet's own network (W4); this chain is regtest.
setWalletNetwork("regtest");

const port = 24000 + Math.floor(Math.random() * 12000),
  p2p = port + 1;
const datadir = await mkdtemp(join(tmpdir(), "z1-wallet-claim-"));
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
  requestId: "z1-wallet-api",
});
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
  const fundingSecret = new Uint8Array(32);
  fundingSecret[31] = 19;
  const wif = base58check(sha256).encode(Uint8Array.from([0xef, ...fundingSecret, 1]));
  const descriptorInfo = await rpc("getdescriptorinfo", [`wpkh(${wif})`]);
  const privateDescriptor = `wpkh(${wif})#${descriptorInfo.checksum}`;
  const importResult = await rpc(
    "importdescriptors",
    [[{ desc: privateDescriptor, timestamp: "now", active: false, label: "wallet-api-claim" }]],
    "z1-api",
  );
  const [address] = await rpc("deriveaddresses", [privateDescriptor]);
  if (!importResult?.[0]?.success) throw new Error(`descriptor import failed: ${JSON.stringify(importResult)}`);
  await rpc("generatetoaddress", [101, address]);
  const coin = (await rpc("listunspent", [101, 9999999, [], true, { minimumAmount: 0.0001 }], "z1-api")).sort(
    (a, b) => b.amount - a.amount,
  )[0];
  const spendUtxo = {
    txid: coin.txid,
    index: coin.vout,
    scriptHex: coin.scriptPubKey,
    amountSats: String(Math.round(coin.amount * 1e8)),
  };
  const mint = await createMintPayloadV4({
    requestedShares: 1,
    outputs: [
      { sats: config.mint.p2a_marker_sats, scriptHex: config.mint.p2a_marker_script },
      { sats: 125000, scriptHex: config.mint.treasury_script },
      { sats: 25000, scriptHex: config.mint.voucher_pool_script },
    ],
    config,
    buyerSpendSecret: "123456789",
  });
  const recordId = "a1".repeat(32),
    ownerId = String(mint.buyerPk);
  const carrierSecret = new Uint8Array(32);
  carrierSecret[31] = 37;
  const { pubSchnorr } = await import("@scure/btc-signer/utils.js");
  const statusView = {
    ...regtestRuleState(),
    config,
    height: 25,
    mint: {
      closeHeight: 20,
      entitlements: [{ recordId, ownerId, valueAtomic: ATOMIC_PER_SHARE.toString(), credits: 5, claimed: false }],
    },
    proofKeys: {
      claimOwner: JSON.parse(
        await readFile(new URL("../build/claim-owner/verification_key.json", import.meta.url), "utf8"),
      ),
    },
  };
  const args = {
    recordIds: [recordId],
    // The wallet accepts only a buyer key index it issued itself.
    recipient: { ownerPk: ownerId, buyerKeyIndex: chooseUnusedBuyerKeyIndex(() => 42n) },
    carrierFundingUtxo: spendUtxo,
    carrierSigningPubKeyHex: Buffer.from(pubSchnorr(carrierSecret)).toString("hex"),
    feeRateSatVb: 1,
    statusView,
  };
  const prepared = await prepareClaim(args);
  const proof = await createClaimOwnerProof({
    network: "regtest",
    ownerId,
    claimPayloadHash: prepared.claimPayloadHash,
    spendSecret: mint.keys.buyerSpendSecret,
  });
  const draft = await buildClaim({ ...args, proofResults: [{ ownerId, proof }] });
  const commit = Transaction.fromPSBT(Uint8Array.from(Buffer.from(draft.psbts[0], "base64")));
  commit.sign(fundingSecret);
  const reveal = Transaction.fromPSBT(Uint8Array.from(Buffer.from(draft.psbts[1], "base64")));
  reveal.sign(carrierSecret);
  const raws = finalize([
    Buffer.from(commit.toPSBT()).toString("base64"),
    Buffer.from(reveal.toPSBT()).toString("base64"),
  ]);
  const commitTxid = await rpc("sendrawtransaction", [raws[0].rawTransactionHex]);
  await rpc("generatetoaddress", [1, address]);
  const accepted = (await rpc("testmempoolaccept", [[raws[1].rawTransactionHex]]))[0];
  if (!accepted.allowed) throw new Error(`CLAIM reveal rejected: ${JSON.stringify(accepted)}`);
  const revealTxid = await rpc("sendrawtransaction", [raws[1].rawTransactionHex]);
  await rpc("generatetoaddress", [1, address]);
  console.log(
    JSON.stringify(
      {
        status: "passed",
        network: "isolated Bitcoin Core regtest",
        core: (await rpc("getnetworkinfo")).subversion,
        commitTxid,
        revealTxid,
        claimPayloadBytes: Buffer.from(draft.payloadHex, "hex").length,
        revealVsize: raws[1].vsize,
        testmempoolaccept: accepted,
        height: await rpc("getblockcount"),
      },
      null,
      2,
    ),
  );
} finally {
  try {
    await rpc("stop");
  } catch {}
  // bitcoind may have exited before the listener is attached; wait only while it runs (as wallet_api_mint does).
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
// snarkjs keeps its curve worker threads alive after proving in Node, so a successful run ends the process itself.
process.exit(0);
