// CPFP on a real regtest chain: a parent below the relay minimum is refused alone, then accepted with its
// buildCpfpChild child through submitpackage, and both confirm. A three-generation chain (commit -> reveal -> child)
// is not a one-parent package and Bitcoin Core refuses it.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Transaction } from "@scure/btc-signer";
import { findBitcoind, freePort, startRegtestBitcoind, stopChild } from "./helpers/regtest-processes.mjs";
import { buildCpfpChild, buildPsbt, finalize } from "../wallet-api/index.mjs";
import { P2A_MARKER_SATS, P2A_MARKER_SCRIPT_HEX } from "../../packages/zsat-core/src/params/consensus.mjs";

const bitcoindPath = await findBitcoind();
const WALLET = "cpfptest";

test(
  "slow regtest: a CPFP child carries a below-minimum parent through submitpackage; three generations are refused",
  { skip: bitcoindPath ? false : "skipped: bitcoind was not found in PATH or /opt/homebrew/bin" },
  async () => {
    const workspace = await mkdtemp(join(tmpdir(), "zsat-cpfp-regtest-"));
    const datadir = join(workspace, "bitcoin");
    await mkdir(datadir);
    let bitcoind;
    try {
      bitcoind = await startRegtestBitcoind({
        bitcoindPath,
        datadir,
        rpcPort: await freePort(),
        user: "cpfptest",
        password: "cpfptestsecret",
        // Bitcoin Core 30+ lowered the default relay minimum to 0.1 sat/vB; pin 1 sat/vB so a parent can sit below it.
        extraArgs: ["-minrelaytxfee=0.00001000"],
      });
      const rpc = bitcoind.rpc;
      await rpc("createwallet", [WALLET]);
      const miner = await rpc("getnewaddress", ["", "bech32"], WALLET);
      // 110 blocks leave ten mature coinbase outputs; the two scenarios fund themselves from four of them.
      await rpc("generatetoaddress", [110, miner]);
      const walletScript = (await rpc("getaddressinfo", [miner], WALLET)).scriptPubKey;
      // The parent pays half the relay minimum for a 100 vB transaction, below the minimum for its real size.
      const minRelayBtcPerKvb = (await rpc("getmempoolinfo")).minrelaytxfee;
      const minRelaySatPerVb = Math.round(minRelayBtcPerKvb * 1e5);
      assert.equal(minRelaySatPerVb, 1);
      const PARENT_FEE_SATS = BigInt((minRelaySatPerVb * 100) / 2);
      const coins = (await rpc("listunspent", [1, 9_999_999, [], true], WALLET)).sort((a, b) =>
        a.txid < b.txid ? -1 : 1,
      );
      const asFunding = (coin) => ({
        txid: coin.txid,
        index: coin.vout,
        scriptHex: coin.scriptPubKey,
        amountSats: String(Math.round(coin.amount * 1e8)),
      });
      const sign = async (psbt) => finalize((await rpc("walletprocesspsbt", [psbt, true, "ALL", false], WALLET)).psbt);
      // A parent that pays PARENT_FEE_SATS in all: below the relay minimum for its size.
      const lowFeeParent = async (input) => {
        const keep = BigInt(input.amountSats) - BigInt(P2A_MARKER_SATS) - PARENT_FEE_SATS;
        const built = buildPsbt({
          inputs: [
            {
              txid: input.txid,
              index: input.index,
              witnessUtxo: { scriptHex: input.scriptHex, amountSats: input.amountSats },
            },
          ],
          outputs: [
            { scriptHex: P2A_MARKER_SCRIPT_HEX, amountSats: String(P2A_MARKER_SATS) },
            { scriptHex: walletScript, amountSats: keep.toString() },
          ],
        });
        return sign(built.psbt);
      };

      const parent = await lowFeeParent(asFunding(coins[0]));
      assert.ok(PARENT_FEE_SATS < BigInt(minRelaySatPerVb * parent.vsize), "the parent must pay below the minimum");
      await assert.rejects(rpc("sendrawtransaction", [parent.rawTransactionHex]), /min relay fee not met/);
      const child = buildCpfpChild({
        parent: { txid: parent.txid, vsize: parent.vsize, feeSats: PARENT_FEE_SATS.toString() },
        anchor: { kind: "p2a", vout: 0, amountSats: String(P2A_MARKER_SATS), scriptHex: P2A_MARKER_SCRIPT_HEX },
        fundingUtxos: [asFunding(coins[1])],
        changeScriptHex: walletScript,
        targetFeeRateSatVb: 5,
      });
      const signedChild = await sign(child.psbt);
      const accepted = await rpc("submitpackage", [[parent.rawTransactionHex, signedChild.rawTransactionHex]]);
      assert.equal(accepted.package_msg, "success");
      const mempool = await rpc("getrawmempool");
      assert.deepEqual([...mempool].sort(), [parent.txid, signedChild.txid].sort());
      await rpc("generatetoaddress", [1, miner]);
      for (const txid of [parent.txid, signedChild.txid]) {
        assert.equal((await rpc("gettransaction", [txid], WALLET)).confirmations, 1);
      }

      // Three generations: the child's package would need its grandparent too, which submitpackage does not take.
      const grandparent = await lowFeeParent(asFunding(coins[2]));
      const middleInput = {
        txid: grandparent.txid,
        index: 1,
        scriptHex: walletScript,
        amountSats: (BigInt(asFunding(coins[2]).amountSats) - BigInt(P2A_MARKER_SATS) - PARENT_FEE_SATS).toString(),
      };
      const middle = await lowFeeParent(middleInput);
      const grandchild = buildCpfpChild({
        parent: { txid: middle.txid, vsize: middle.vsize, feeSats: PARENT_FEE_SATS.toString() },
        unconfirmedAncestors: [
          { txid: grandparent.txid, vsize: grandparent.vsize, feeSats: PARENT_FEE_SATS.toString() },
        ],
        anchor: { kind: "p2a", vout: 0, amountSats: String(P2A_MARKER_SATS), scriptHex: P2A_MARKER_SCRIPT_HEX },
        fundingUtxos: [asFunding(coins[3])],
        changeScriptHex: walletScript,
        targetFeeRateSatVb: 5,
      });
      const signedGrandchild = await sign(grandchild.psbt);
      await assert.rejects(
        rpc("submitpackage", [
          [grandparent.rawTransactionHex, middle.rawTransactionHex, signedGrandchild.rawTransactionHex],
        ]),
        /package topology disallowed|not child-with-parents|package-not-child-with-parents/,
      );
      assert.equal(
        Transaction.fromRaw(Buffer.from(signedChild.rawTransactionHex, "hex"), { allowUnknownInputs: true })
          .inputsLength,
        2,
      );
    } finally {
      await stopChild(bitcoind?.process);
      await rm(workspace, { recursive: true, force: true });
    }
  },
);
