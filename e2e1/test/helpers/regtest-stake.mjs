// Seeded notes and STAKE transactions for slow regtest tests that run several real nodes.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { buildPoseidon } from "circomlibjs";
import { schnorr } from "@noble/curves/secp256k1.js";
import { buildAndBroadcastStake } from "../../scripts/m3_strict_mini_stake_builder.mjs";
import { signCarrierInput } from "../../node-api/relay-wallet.mjs";
import { finalize } from "../../wallet-api/psbt.mjs";
import { buildStake, prepareStake } from "../../wallet-api/proof-transactions.mjs";
import { buildPsbt } from "../../wallet-api/psbt.mjs";
import { payloadCarrier } from "../../wallet-api/shared.mjs";
import { P2A_MARKER_SATS, P2A_MARKER_SCRIPT_HEX } from "../../../packages/zsat-core/src/params/consensus.mjs";
import { setWalletNetwork } from "../../wallet-api/wallet-network.mjs";

/** Notes for ZSAT_TEST_NOTE_COMMITMENTS (presign-forwarding-regtest-loader.mjs); each is worth two stakes. */
export async function createSeedNotes(config, count, credits = "2") {
  const poseidon = await buildPoseidon();
  const hashField = (...values) => poseidon.F.toObject(poseidon(values.map(BigInt))).toString();
  const valueAtomic = (BigInt(config.nodes.stake_atomic_zsat) * 2n).toString();
  return Array.from({ length: count }, (unused, index) => {
    const spendSecret = String(23456 + index);
    const ownerPk = hashField(spendSecret);
    const rho = String(888 + index);
    const commitment = hashField("0", valueAtomic, credits, ownerPk, rho);
    return {
      note: { assetId: "0", value: valueAtomic, valueAtomic, credits, ownerPk, rho, s: "0", commitment },
      spendSecret,
      commitment,
      valueAtomic,
    };
  });
}

/** Proves and broadcasts a STAKE of one seeded note, paid by the miner wallet. */
export async function sendStake({
  minerRpc,
  walletScriptHex,
  config,
  seed,
  leafCommitments,
  nodeSecretHex,
  nodePayoutScriptHex,
}) {
  setWalletNetwork("regtest");
  const build = new URL("../../build/transfer2x2-referral/", import.meta.url).pathname;
  const verificationKeyPath = join(build, "verification_key.json");
  const verificationKey = JSON.parse(await readFile(verificationKeyPath, "utf8"));
  const carrierSecretKey = new Uint8Array(32);
  carrierSecretKey[31] = 19;
  const fundingCoins = async () => {
    const rows = await minerRpc.call("listunspent", [1, 9_999_999, [], true], { exactNumbers: true });
    const selected = rows.filter((row) => row.scriptPubKey === walletScriptHex).slice(0, 2);
    if (selected.length !== 2) throw new Error(`need two confirmed stake funding coins, found ${selected.length}`);
    return selected.map((row) => ({
      txid: row.txid,
      index: Number(row.vout),
      scriptHex: row.scriptPubKey,
      amountSats: btcToSats(row.amount).toString(),
    }));
  };
  const broadcast = async (draft) => {
    const commitSigned = await minerRpc.call("walletprocesspsbt", [draft.commitPsbt, true, "DEFAULT", true]);
    const revealSigned = await minerRpc.call("walletprocesspsbt", [draft.revealPsbt, true, "DEFAULT", true]);
    const commit = finalize(commitSigned.psbt);
    const reveal = finalize(signCarrierInput(revealSigned.psbt, carrierSecretKey));
    const commitTxid = await minerRpc.call("sendrawtransaction", [commit.rawTransactionHex]);
    const revealTxid = await minerRpc.call("sendrawtransaction", [reveal.rawTransactionHex]);
    return { commitTxid, txid: revealTxid };
  };
  return buildAndBroadcastStake({
    configPath: new URL("../../config.json", import.meta.url).pathname,
    wasmPath: join(build, "transfer2x2-referral_js", "transfer2x2-referral.wasm"),
    zkeyPath: join(build, "transfer2x2-referral-local-test.zkey"),
    verificationKeyPath,
    note: seed.note,
    spendSecret: seed.spendSecret,
    leafCommitments,
    stakeAtomic: config.nodes.stake_atomic_zsat,
    nodePayoutScriptHex,
    nodeSecretHex,
    config,
    statusView: { config, ruleVersion: 1, proofKeys: { stake: verificationKey } },
    wallet: { scriptHex: walletScriptHex },
    fundingCoins,
    buildStake,
    prepareStake,
    pubSchnorr: schnorr.getPublicKey,
    secret: () => carrierSecretKey,
    broadcast,
    label: "regtest stake",
  });
}

/** Broadcasts a payload in a transaction its sender pays alone; payloadFor(change) proves it for these outputs. */
export async function sendSelfPaidPayload({ minerRpc, changeScriptHex, payloadFor }) {
  const carrierSats = 50_000n;
  // Far above 1 sat/vB for any payload, so that its size need not be estimated.
  const change = { scriptHex: changeScriptHex, amountSats: (carrierSats - P2A_MARKER_SATS - 10_000n).toString() };
  const payloadHex = await payloadFor(change);
  const secretKey = new Uint8Array(32).fill(21);
  const carrier = payloadCarrier(payloadHex, Buffer.from(schnorr.getPublicKey(secretKey)).toString("hex"));
  const scriptHex = Buffer.from(carrier.script).toString("hex");
  const [address] = await minerRpc.call("deriveaddresses", [
    (await minerRpc.call("getdescriptorinfo", [`raw(${scriptHex})`])).descriptor,
  ]);
  const commitTxid = await minerRpc.call("sendtoaddress", [address, Number(carrierSats) / 1e8]);
  const { decoded } = await minerRpc.call("gettransaction", [commitTxid, true, true]);
  const { psbt } = buildPsbt({
    inputs: [
      {
        txid: commitTxid,
        index: decoded.vout.find((output) => output.scriptPubKey.hex === scriptHex).n,
        sequence: 0xfffffffd,
        witnessUtxo: { scriptHex, amountSats: carrierSats.toString() },
        tapInternalKey: carrier.tapInternalKey,
        tapMerkleRoot: carrier.tapMerkleRoot,
        tapLeafScript: carrier.tapLeafScript,
        estimatedWitnessBytes: payloadHex.length / 2 + 200,
      },
    ],
    outputs: [{ scriptHex: P2A_MARKER_SCRIPT_HEX, amountSats: P2A_MARKER_SATS.toString() }, change],
  });
  return minerRpc.call("sendrawtransaction", [finalize(signCarrierInput(psbt, secretKey)).rawTransactionHex]);
}

export function btcToSats(value) {
  const [whole, fractional = ""] = String(value).split(".");
  return BigInt(whole) * 100_000_000n + BigInt(fractional.padEnd(8, "0"));
}
