// The rehearsal network's launch on a real regtest chain, with the real node program: the MINT times out unsold, and
// afterwards every payload type but the registration-only CLAIM is still refused, because phase two has no opening
// height. filled-mainnet-loader.mjs fills in addresses and keys and lets this network run on regtest; everything
// else is the code a node runs.
//
// Starts bitcoind: run it only while holding the regtest lock (REGTEST-LOCK.md), for example through
// with-regtest-lock.sh "rehearsal launch" npm run -s check:rehearsal-launch-regtest
import { assertRegtestLockHeld } from "../scripts/helpers/regtest-lock-guard.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pubSchnorr } from "@scure/btc-signer/utils.js";
import { findBitcoind, freePort, startRegtestBitcoind, stopChild } from "./helpers/regtest-processes.mjs";
import { startRehearsalNode } from "./helpers/rehearsal-node.mjs";

const LOADER = new URL("./helpers/filled-mainnet-loader.mjs", import.meta.url);
register(LOADER.href);
const { filledRehearsalConfig } = await import("./helpers/filled-mainnet-config.mjs");
const { craftMintDraft, mintProtocolOutputs } = await import("./helpers/craft-mint-regtest.mjs");
const { setWalletNetwork } = await import("../wallet-api/wallet-network.mjs");
const { finalize } = await import("../wallet-api/psbt.mjs");
const { buildPlannedPsbt } = await import("../wallet-api/funding.mjs");
const { payloadCarrier } = await import("../wallet-api/shared.mjs");
const { signCarrierInput } = await import("../node-api/relay-wallet.mjs");
const { createBitcoindRpc } = await import("../node-api/bitcoind-rpc.mjs");
const { createBitcoindBlockSource } = await import("../node-api/bitcoind-block-source.mjs");
const { createClaimOwnerProof } = await import("../src/claim-owner-proof.mjs");
const { computeClaimPayloadHash, encodeClaimPayload } = await import("../src/claim-payload.mjs");
const { createFormalReplayCallbacks } = await import("../src/formal-replay-callbacks.mjs");
const { replayMarketBlocks } = await import("../src/market-chain-replay.mjs");
const { createVoucherBuyPayload } = await import("../src/market-payload.mjs");
const core = "../../packages/zsat-core/src";
const { setPayloadRuleVersion } = await import(`${core}/encoding/payload-envelope.mjs`);
const { poseidonHash } = await import(`${core}/rules/note-primitives.mjs`);
const { protocolDestinations } = await import(`${core}/rules/protocol-destinations.mjs`);
const { NETWORK_MINT_PARAMETERS } = await import(`${core}/params/consensus.mjs`);

const bitcoindPath = await findBitcoind();
const NETWORK = "rehearsal";
const CREDENTIALS = { user: "rehearsal", password: "rehearsalsecret" };
const CARRIER_SECRET = Uint8Array.from([...Array(31).fill(0), 29]);
const CARRIER_PUBKEY_HEX = Buffer.from(pubSchnorr(CARRIER_SECRET)).toString("hex");
const BUYER_SECRET = "123456789";
const CARRIER_SATS = 60_000;
const FEE_SATS = 4_000;
const NOT_OPEN = "not open before phase two";
const hex = (bytes) => Buffer.from(bytes).toString("hex");
const step = (label) => process.stderr.write(`[rehearsal ${new Date().toISOString()}] ${label}\n`);

test(
  "slow regtest: after the rehearsal's MINT times out, phase two types are still refused",
  {
    skip: bitcoindPath ? false : "skipped: bitcoind was not found in PATH or /opt/homebrew/bin",
    timeout: 1_800_000,
  },
  async () => {
    assertRegtestLockHeld();
    setWalletNetwork(NETWORK);
    setPayloadRuleVersion(4);
    const workspace = await mkdtemp(join(tmpdir(), "zsat-rehearsal-launch-regtest-"));
    const datadir = join(workspace, "bitcoin");
    const credentialsPath = join(workspace, "rpc.credentials");
    const config = await filledRehearsalConfig();
    await mkdir(datadir);
    await writeFile(credentialsPath, `${CREDENTIALS.user}:${CREDENTIALS.password}\n`, { mode: 0o600 });
    const rpcPort = await freePort();
    const apiPort = await freePort();
    let bitcoind;
    let node;
    try {
      bitcoind = await startRegtestBitcoind({ bitcoindPath, datadir, rpcPort, ...CREDENTIALS });
      const { rpc } = bitcoind;
      await rpc("createwallet", ["rehearsal"]);
      const address = await rpc("getnewaddress", ["", "bech32"]);
      const { scriptPubKey: walletScript } = await rpc("getaddressinfo", [address]);
      const tip = () => rpc("getblockcount");
      const mine = (count = 1) => rpc("generatetoaddress", [count, address]);
      await mine(130);

      const startNode = async (env) => {
        node = await startRehearsalNode({ workspace, config, credentialsPath, rpcPort, apiPort, env });
      };
      const statusAtTip = async () => node.statusAt(await tip());
      const explorerTx = async (txid) => {
        await statusAtTip();
        return node.get(`/explorer/tx/${txid}`);
      };
      const send = async (txHex) => rpc("sendrawtransaction", [txHex]);

      // Without the marker output a transaction has no payload.
      const marker = { sats: 240, scriptHex: protocolDestinations(NETWORK).p2aScriptHex };
      const defaultOutputs = [marker, { sats: CARRIER_SATS - FEE_SATS - marker.sats, scriptHex: walletScript }];

      // Spends a carrier output with `payloadHex` in its witness; `outputs` and a 4,000 sat fee use up its value.
      const sendPayload = async (payloadHex, outputs = null) => {
        const carrier = payloadCarrier(payloadHex, CARRIER_PUBKEY_HEX);
        const carrierScript = hex(carrier.script);
        const { address: carrierAddress } = (await rpc("decodescript", [carrierScript])) ?? {};
        const commitTxid = await rpc("sendtoaddress", [carrierAddress, CARRIER_SATS / 1e8]);
        const commit = await rpc("getrawtransaction", [commitTxid, true]);
        const index = commit.vout.findIndex((output) => output.scriptPubKey.hex === carrierScript);
        const reveal = buildPlannedPsbt({
          inputs: [
            {
              txid: commitTxid,
              index,
              witnessUtxo: { scriptHex: carrierScript, amountSats: String(CARRIER_SATS) },
              tapInternalKey: carrier.tapInternalKey,
              tapMerkleRoot: carrier.tapMerkleRoot,
              tapLeafScript: carrier.tapLeafScript,
              estimatedWitnessBytes: carrier.leaves[0].script.length + carrier.leaves[0].controlBlock.length + 75,
            },
          ],
          outputs: (outputs ?? defaultOutputs).map((row) => ({
            scriptHex: row.scriptHex,
            amountSats: String(row.sats),
          })),
          feeRateSatVb: 1,
          network: NETWORK,
        });
        return send(finalize(signCarrierInput(reveal.psbt, CARRIER_SECRET)).rawTransactionHex);
      };

      const ownerId = await poseidonHash([BUYER_SECRET]);
      const claim = async (fields) => {
        const payload = {
          type: "CLAIM",
          version: 3,
          records: [],
          ticket: { ownerPk: "42", buyerKeyIndex: "7" },
          fees: { feeSats: FEE_SATS, feeOutputIndex: 0 },
          proofs: [],
          ...fields,
        };
        // The statement names this network; the development key that makes the proof is the one the loader pins for it.
        const claimPayloadHash = computeClaimPayloadHash(payload, { network: NETWORK });
        const proof = await createClaimOwnerProof({
          network: "regtest",
          ownerId,
          claimPayloadHash,
          spendSecret: BUYER_SECRET,
        });
        payload.proofs.push({ ownerId, proof });
        return hex(encodeClaimPayload(payload));
      };
      const registration = (payoutSeq) => claim({ referrerPayoutScriptHex: walletScript, payoutSeq });
      const { payloads } = JSON.parse(
        await readFile(new URL("./fixtures/phase-two-payloads.json", import.meta.url), "utf8"),
      );
      const expected = new Map();
      // Every phase two type, and a purchase of vouchers that is valid but for the phase.
      const sendPhaseTwoTypes = async (mintTxid) => {
        for (const [type, { payloadHex }] of Object.entries(payloads)) {
          expected.set(await sendPayload(payloadHex), `${type}: ${NOT_OPEN}`);
        }
        const { voucherPayoutScriptHex } = protocolDestinations(NETWORK);
        const outputs = [
          marker,
          { sats: 25_000, scriptHex: voucherPayoutScriptHex },
          { sats: CARRIER_SATS - FEE_SATS - 25_240, scriptHex: walletScript },
        ];
        const purchase = createVoucherBuyPayload({
          count: 5,
          paymentSats: 25_000n,
          paymentOutputIndex: 1,
          buyerPk: "1",
          buyerViewPkHex: "22".repeat(32),
          buyerCiphertextHex: "33".repeat(176),
          outputs,
        });
        expected.set(await sendPayload(purchase.payloadHex, outputs), `VOUCHER_BUY: ${NOT_OPEN}`);
        const recordId = createHash("sha256").update(`${mintTxid}:buyer`).digest("hex");
        expected.set(await sendPayload(await claim({ records: [{ recordId }] })), `CLAIM: ${NOT_OPEN}`);
      };
      const coins = async () =>
        (await rpc("listunspent", [1]))
          .sort((left, right) => right.amount - left.amount)
          .slice(0, 2)
          .map((row) => ({
            txid: row.txid,
            index: row.vout,
            scriptHex: row.scriptPubKey,
            amountSats: String(Math.round(row.amount * 1e8)),
          }));
      const sendMint = async () => {
        const [funding, carrierFunding] = await coins();
        const draft = await craftMintDraft({
          config,
          requestedShares: 1,
          paymentSats: 100_000n,
          buyerSpendSecret: BUYER_SECRET,
          payOutputs: mintProtocolOutputs(config, 100_000n),
          fundingUtxos: [funding],
          carrierFundingUtxo: carrierFunding,
          carrierSigningPubKeyHex: CARRIER_PUBKEY_HEX,
        });
        const sign = async (psbt) => (await rpc("walletprocesspsbt", [psbt, true, "DEFAULT", true])).psbt;
        await send(finalize(await sign(draft.commitPsbt)).rawTransactionHex);
        return send(finalize(signCarrierInput(await sign(draft.revealPsbt), CARRIER_SECRET)).rawTransactionHex);
      };

      step("the node refuses this regtest bitcoind, until the loader lets the rehearsal run on it");
      await startNode({ ZSAT_TEST_REHEARSAL_ON_REGTEST: "" });
      const refused = await node.stopped();
      assert.equal(refused.exitCode, 1);
      assert.match(refused.stderr, /BITCOIN_CHAIN_MISMATCH: ZSAT_NETWORK=rehearsal needs a bitcoind on signet/);

      await startNode();
      step("MINT and phase two types while the MINT is open");
      const mintTxid = await sendMint();
      expected.set(mintTxid, null);
      await mine();
      expected.set(await sendPayload(await registration("0")), null);
      await sendPhaseTwoTypes(mintTxid);
      await mine();
      assert.equal((await explorerTx(mintTxid)).valid, true);
      const open = await statusAtTip();
      assert.deepEqual(open.launchPhase, { phase: 1, phaseTwoOpeningHeight: null, openAtNextBlock: false });

      step("the MINT times out");
      const lastMintHeight = NETWORK_MINT_PARAMETERS.rehearsal.mintStartHeight + config.mint.lock_duration_blocks - 1;
      await mine(lastMintHeight + 20 - (await tip()));
      await statusAtTip();
      const lateMint = await sendMint();
      await sendPhaseTwoTypes(mintTxid);
      expected.set(await sendPayload(await registration("1")), null);
      await mine(3);
      const closed = await statusAtTip();
      assert.deepEqual(closed.launchPhase, { phase: 1, phaseTwoOpeningHeight: null, openAtNextBlock: false });
      assert.deepEqual(await rpc("getrawmempool"), []);
      // What the node shows for every transaction: [its place and expected reason, valid or the answer's error].
      const shown = [];
      for (const [txid, reason] of [...expected, [lateMint, "late MINT"]]) {
        const answer = await node.get(`/explorer/tx/${txid}`, (status) => status !== 429);
        shown.push([`${shown.length} ${reason}`, answer.valid ?? answer.error.code]);
      }
      assert.deepEqual(
        shown,
        [...expected.values(), "late MINT"].map((reason, index) => [`${index} ${reason}`, reason === null]),
      );

      step("a restart replays the same chain to the same root");
      await stopChild(node?.process);
      await startNode();
      const restarted = await statusAtTip();
      assert.equal(restarted.stateRoot, closed.stateRoot);
      assert.equal(restarted.height, closed.height);

      step("a formal replay of the same blocks gives the same root, and the reasons");
      const client = createBitcoindRpc({ url: `http://127.0.0.1:${rpcPort}`, credentialsPath });
      const source = createBitcoindBlockSource({ rpc: client, genesisHash: await rpc("getblockhash", [0]) });
      const blocks = [];
      for (let height = 1; height <= closed.height; height += 1) blocks.push(await source.getMarketBlock(height));
      const result = await replayMarketBlocks({
        blocks,
        config,
        claimAware: true,
        prevoutSource: "block",
        ...createFormalReplayCallbacks(config),
      });
      assert.equal(result.stateRoot, closed.stateRoot);
      const eventOf = (txid) => result.events.find((event) => event.txid === txid);
      for (const [txid, reason] of expected) {
        const event = eventOf(txid);
        assert.equal(event?.accepted, reason === null, `${event?.type} ${event?.reason}`);
        if (reason !== null) assert.equal(event.reason, reason);
      }
      step(`late MINT: ${eventOf(lateMint).reason}`);
      assert.equal(eventOf(lateMint).accepted, false);
      assert.equal(result.ledger.mintCloseHeight, lastMintHeight + 1);
      step(`${expected.size} transactions checked at height ${closed.height}, root ${closed.stateRoot}`);
    } finally {
      await stopChild(node?.process);
      await stopChild(bitcoind?.process);
      await rm(workspace, { recursive: true, force: true });
    }
  },
);
