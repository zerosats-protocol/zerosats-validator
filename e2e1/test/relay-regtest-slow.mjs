import { assertRegtestLockHeld } from "../scripts/helpers/regtest-lock-guard.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, join } from "node:path";
import { tmpdir } from "node:os";
import net from "node:net";
import { schnorr } from "@noble/curves/secp256k1.js";
import { buildPoseidon } from "circomlibjs";
import { Transaction } from "@scure/btc-signer";
import {
  createNodeLedger,
  registerStakedNode,
  submitStakeDigest,
} from "../../packages/zsat-core/src/state/node-ledger.mjs";
import { replayMarketBlocks } from "../../packages/zsat-core/src/state/market-replay.mjs";
import { appendStateMmrValue } from "../../packages/zsat-core/src/state/state-root-v2.mjs";
import { withSyntheticPayloadCarriers } from "./helpers/payload-carrier-fixture.mjs";
import { createKnownNoteSpendProof } from "../src/transfer-proof.mjs";
import { createListingSpendProof } from "../src/listing-proof.mjs";
import {
  buildCancel,
  buildList,
  buildPsbt,
  cancelAnchorInputs,
  finalize,
  listRefHeight,
  prepareList,
  prepareListRelayQuoteRequest,
} from "../wallet-api/index.mjs";
import { buildStatusView } from "../../packages/zsat-core/src/status-view-raw.mjs";
import {
  buildRelayedTransactionDraft,
  requestRelayQuote,
  submitRelayedTransaction,
} from "../wallet-api/relay-client.mjs";
import { setWalletNetwork } from "../wallet-api/wallet-network.mjs";
import { createFormalReplayCallbacks, loadFormalReplayProofKeySha256 } from "../src/formal-replay-callbacks.mjs";
import { decodeCanonicalBinaryPayload } from "../src/market-payload.mjs";
import { verifyTransferProof } from "../src/market-proof-verifier.mjs";
import { createRelayQuoteService, RELAY_COMMITTED_TIMEOUT_BLOCKS } from "../node-api/relay-quotes.mjs";
import { createRelayDraftValidator } from "../node-api/relay-validation.mjs";
import { createRelayCurrentStateValidator } from "../node-api/relay-state-validation.mjs";
import { createNodeApiServer } from "../node-api/server.mjs";
import { createPrivateRelayQuoteRequest, createPrivateRelaySubmitDraft } from "../wallet-api/relay-draft.mjs";
import { createBitcoindRpc } from "../node-api/bitcoind-rpc.mjs";
import { createBitcoindRelayWallet } from "../node-api/relay-wallet.mjs";
import { signCarrierInput } from "../node-api/relay-carrier-crypto.mjs";
import { createBitcoindBlockSource } from "../node-api/bitcoind-block-source.mjs";
import { createChainFollower } from "../node-api/chain-follower.mjs";
import { scanNotesForViewKeys } from "../src/market-settlement-browser.mjs";
import { createMarketChainState } from "../../packages/zsat-core/src/state/market-chain-state.mjs";
import { schnorr as schnorrModule } from "@noble/curves/secp256k1.js";
import {
  ANCHOR_REFUND_SATS_PER_SHARE,
  P2A_MARKER_SATS,
  P2A_MARKER_SCRIPT_HEX,
} from "../../packages/zsat-core/src/params/consensus.mjs";

const bitcoindPath = await findBitcoind();
const runCancelWithoutPresign = process.env.ZSAT_CANCEL_WITHOUT_PRESIGN !== undefined;

async function runRelayRegtest(t) {
  if (!bitcoindPath) {
    t.skip("skipped: bitcoind was not found in PATH or /opt/homebrew/bin");
    return;
  }
  const workspace = await mkdtemp(join(tmpdir(), "zsat-relay-regtest-"));
  const datadir = join(workspace, "bitcoin");
  await mkdir(datadir);
  const credentialsPath = join(workspace, "rpc.credentials");
  await writeFile(credentialsPath, "relaytest:relaytestsecret\n", {
    mode: 0o600,
  });
  const port = await freePort();
  const argumentsList = [
    `-datadir=${datadir}`,
    "-regtest=1",
    "-server=1",
    "-daemon=1",
    "-listen=0",
    "-discover=0",
    "-dnsseed=0",
    "-connect=",
    "-proxy=0",
    "-fallbackfee=0.00001000",
    "-rpcbind=127.0.0.1",
    "-rpcallowip=127.0.0.1",
    `-rpcport=${port}`,
    "-rpcuser=relaytest",
    "-rpcpassword=relaytestsecret",
  ];
  const started = spawnSync(bitcoindPath, argumentsList, {
    encoding: "utf8",
    timeout: 30_000,
  });
  if (started.error || started.status !== 0) {
    const reason = started.error?.message ?? started.stderr.trim();
    t.skip(`skipped: bitcoind could not start with the temporary -datadir: ${reason}`);
    await removeTemporaryWorkspace(workspace);
    return;
  }
  const rpcUrl = `http://127.0.0.1:${port}`;
  const rpc = createBitcoindRpc({ url: rpcUrl, credentialsPath });
  let walletRpc;
  try {
    if (!(await waitForRpc(rpc, t))) return;
    await rpc.call("createwallet", ["relay-test"]);
    walletRpc = createBitcoindRpc({
      url: `${rpcUrl}/wallet/relay-test`,
      credentialsPath,
    });
    const miningAddress = await walletRpc.call("getnewaddress", ["", "bech32"]);
    await walletRpc.call("generatetoaddress", [110, miningAddress]);
    await walletRpc.call("rescanblockchain", [0, 110]);
    const minedCoins = await walletRpc.call("listunspent", [0, 9_999_999, [], true], { exactNumbers: true });
    assert.ok(minedCoins.length >= 2, `regtest wallet found ${minedCoins.length} spendable outputs after mining`);
    const carrierSecretKey = new Uint8Array(32);
    carrierSecretKey[31] = 19;
    const wallet = createBitcoindRelayWallet({
      rpc: walletRpc,
      getCarrierKey: async () => ({ secretKey: carrierSecretKey }),
    });
    const requests = [
      {
        operation: "TRANSFER",
        outputs: [
          {
            scriptHex: P2A_MARKER_SCRIPT_HEX,
            amountSats: P2A_MARKER_SATS.toString(),
          },
        ],
      },
      {
        operation: "LIST",
        lotCount: 1,
        outputs: [
          {
            scriptHex: P2A_MARKER_SCRIPT_HEX,
            amountSats: P2A_MARKER_SATS.toString(),
          },
          {
            scriptHex: `5120${Buffer.from(schnorr.getPublicKey(carrierSecretKey)).toString("hex")}`,
            amountSats: ANCHOR_REFUND_SATS_PER_SHARE.toString(),
          },
        ],
      },
    ];
    const minedTxids = [];
    for (const request of requests) {
      const plan = await wallet.createFundingQuote(request);
      const quote = {
        operation: request.operation,
        lotCount: request.lotCount,
        carrierSigningPubKeyHex: Buffer.from(schnorr.getPublicKey(carrierSecretKey)).toString("hex"),
        commit: plan.commit,
        reveal: plan.reveal,
      };
      const txids = await wallet.signAndBroadcast({
        draft: { payloadHex: "aabb" },
        quote,
        plan,
      });
      await rpc.call("generatetoaddress", [1, miningAddress]);
      const committedReveal = await walletRpc.call("gettransaction", [txids.revealTxid, true]);
      assert.equal(committedReveal.confirmations > 0, true);
      minedTxids.push(txids.commitTxid, txids.revealTxid);
    }
    assert.equal(minedTxids.length, 4);
    await runExpiredCarrierSweep({ rpc, walletRpc, wallet, miningAddress });
    await runInterruptedCancellationRestart({ rpc, walletRpc, wallet });
    await runNodeOnlyRestartWithActiveQuote({ rpc, walletRpc, wallet });
    await runProofBackedTransferRelay({
      rpc,
      walletRpc,
      wallet,
      miningAddress,
      workspace,
      carrierSecretKey,
    });
    const stopResult = await rpc.call("stop");
    assert.equal(typeof stopResult, "string");
  } catch (error) {
    try {
      await rpc.call("stop");
    } catch (stopError) {
      if (stopError?.code !== -28 && stopError?.code !== -342) throw stopError;
    }
    if (error?.code === "BITCOIND_SANDBOX_START") {
      t.skip(`skipped: ${error.message}`);
      return;
    }
    throw error;
  } finally {
    await waitForShutdown(rpc);
    await removeTemporaryWorkspace(workspace);
  }
}

if (process.env.ZSAT_CANCEL_WITHOUT_PRESIGN !== "module") {
  test(
    runCancelWithoutPresign
      ? "slow regtest CANCEL and payload-free refunds use real node status and scan APIs"
      : "slow regtest accepts a LIST built from the node status view at market opening through real bitcoind",
    runRelayRegtest,
  );
}

export { runRelayRegtest };

async function runProofBackedTransferRelay({ rpc, walletRpc, wallet, miningAddress, workspace, carrierSecretKey }) {
  const configPath = new URL("../config.json", import.meta.url).pathname;
  const config = JSON.parse(await readFile(configPath, "utf8"));
  const poseidon = await buildPoseidon();
  const fieldHash = (...values) => poseidon.F.toObject(poseidon(values.map(BigInt))).toString();
  const spendSecret = "12345";
  const ownerPk = fieldHash(spendSecret);
  const rho = "777";
  const salt = "888";
  const valueAtomic = "1000000000000000000";
  const noteCredits = "100";
  const commitment = fieldHash("0", valueAtomic, noteCredits, ownerPk, rho, salt);
  const nodePayoutScriptHex = `0014${"66".repeat(20)}`;
  const note = {
    ownerPk,
    rho,
    s: salt,
    valueAtomic,
    credits: noteCredits,
    commitment,
  };
  const proofOptions = {
    note,
    spendSecret,
    seedHex: "42".repeat(32),
    changeViewKeyIndex: 1,
    leafCommitments: [commitment],
    configPath,
    wasmPath: new URL(
      "../build/transfer2x2-referral/transfer2x2-referral_js/transfer2x2-referral.wasm",
      import.meta.url,
    ).pathname,
    zkeyPath: new URL("../build/transfer2x2-referral/transfer2x2-referral-local-test.zkey", import.meta.url).pathname,
    relayNodePayoutScriptHex: nodePayoutScriptHex,
  };
  const preliminaryProof = await createKnownNoteSpendProof({
    ...proofOptions,
    creditsSpent: 0,
  });
  const stakeTxid = "77".repeat(32);
  const nodeLedger = createNodeLedger(config);
  registerStakedNode(nodeLedger, {
    stakeTxid,
    stakeAtomic: config.nodes.stake_atomic_zsat,
    nodePayoutScriptHex,
    nodeSignPk: "88".repeat(32),
    unstakeRefundPk: "1",
    unstakeRefundViewPkHex: "99".repeat(32),
    height: 0,
    proofValid: true,
    ruleVersion: 1,
  });
  submitStakeDigest(nodeLedger, {
    stakeTxid,
    height: 0,
    currentHeight: 0,
    stateRoot: "aa".repeat(32),
    signatureValid: true,
    network: config.protocol.network,
  });
  nodeLedger.marketOpenedAtHeight = 0;
  let replay = await replayMarketBlocks({
    blocks: [],
    config,
    initialNoteCommitments: [commitment],
    initialMintedAtomic: valueAtomic,
    initialCirculatingAtomic: valueAtomic,
    initialNodeLedger: nodeLedger,
    ...createFormalReplayCallbacks(config),
  });
  assert.equal(replay.ledger.knownNoteRoots.has(preliminaryProof.root), true);

  const follower = {
    read: (reader) =>
      reader({
        ledger: replay.ledger,
        nodeLedger: replay.nodeLedger,
        height: 110,
        stateRoot: "99".repeat(32),
        blockRecords: new Map(),
      }),
  };
  const draftValidator = createRelayDraftValidator({ config });
  const stateValidator = createRelayCurrentStateValidator({ follower, rpc });
  const relayQuoteService = createRelayQuoteService({
    enabled: true,
    ownPayoutScriptHex: nodePayoutScriptHex,
    getHeight: () => 110,
    createFundingQuote: wallet.createFundingQuote,
    releaseInputs: wallet.releaseInputs,
    restoreInputs: wallet.restoreInputs,
    validateDraft: draftValidator,
    validateCurrentState: stateValidator,
    signAndBroadcast: async (args) => {
      try {
        return await wallet.signAndBroadcast(args);
      } catch (error) {
        throw Object.assign(new Error(`regtest relay signing failed: ${error.message}`), {
          code: "REGTEST_SIGNING_FAILED",
        });
      }
    },
  });
  const server = createNodeApiServer({
    proofKeySha256: await loadFormalReplayProofKeySha256("regtest"),
    follower,
    network: "regtest",
    relayTransaction: (rawTransactionHex) => rpc.sendRawTransaction(rawTransactionHex),
    relayQuoteService,
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const serverAddress = server.address();
  const apiUrl = `http://127.0.0.1:${serverAddress.port}`;
  try {
    const quoteRequest = createPrivateRelayQuoteRequest({
      operation: "TRANSFER",
      outputs: [
        {
          scriptHex: P2A_MARKER_SCRIPT_HEX,
          amountSats: P2A_MARKER_SATS.toString(),
        },
      ],
      nullifiers: preliminaryProof.nullifiers,
    });
    const quoteResponse = await postJson(`${apiUrl}/relay/quote`, quoteRequest);
    assert.equal(quoteResponse.status, 200, JSON.stringify(quoteResponse.body));
    const quote = quoteResponse.body;
    const proof = await createKnownNoteSpendProof({
      ...proofOptions,
      extraOutputs: quote.reveal.outputs.slice(1).map((output) => ({
        sats: Number(BigInt(output.amountSats)),
        scriptHex: output.scriptHex,
      })),
      creditsSpent: Number(quote.requiredVouchers),
    });
    const payload = decodeCanonicalBinaryPayload(Buffer.from(proof.payloadHex, "hex"), "TRANSFER");
    const submitDraft = createPrivateRelaySubmitDraft({
      quote,
      payload,
      payloadHex: proof.payloadHex,
      outputs: quote.reveal.outputs,
      creditsSpent: proof.creditsSpent,
      commitVsize: quote.commit.vsize,
      revealVsize: quote.reveal.vsize,
      nowMs: Date.now(),
    });
    const proofValidation = await verifyTransferProof({
      payload,
      config,
      verificationKeyPath: new URL("../build/transfer2x2-referral/verification_key.json", import.meta.url).pathname,
    });
    assert.equal(proofValidation.valid, true, proofValidation.reason);
    const draftValidation = await draftValidator({ draft: submitDraft, quote });
    assert.equal(draftValidation.valid, true, draftValidation.reason);
    assert.deepEqual(await stateValidator({ payload: draftValidation.payload, quote }), { valid: true });
    const submitResponse = await postJson(`${apiUrl}/relay/submit`, submitDraft);
    assert.equal(submitResponse.status, 200, JSON.stringify(submitResponse.body));
    await rpc.call("generatetoaddress", [1, miningAddress]);

    const confirmedReveal = await walletRpc.call("gettransaction", [submitResponse.body.revealTxid, true]);
    const verboseReveal = await walletRpc.call(
      "getrawtransaction",
      [submitResponse.body.revealTxid, true, confirmedReveal.blockhash],
      { exactNumbers: true },
    );
    const replayTransaction = {
      txid: verboseReveal.txid,
      inputs: [],
      outputs: verboseReveal.vout.map((output) => ({
        sats: btcToSats(String(output.value)),
        scriptHex: output.scriptPubKey.hex,
      })),
      marketPayloadHex: proof.payloadHex,
    };
    // The replay sees the relayed reveal with a synthetic segwit v1 carrier input; the real carrier is checked by Core.
    replay = await replayMarketBlocks({
      blocks: withSyntheticPayloadCarriers([{ height: 111, transactions: [replayTransaction] }]),
      config,
      initialLedger: replay.ledger,
      initialNodeLedger: replay.nodeLedger,
      ...createFormalReplayCallbacks(config),
    });
    const accepted = replay.events.find((event) => event.txid === verboseReveal.txid);
    assert.equal(accepted?.accepted, true, JSON.stringify(accepted));
    assert.equal(replay.nodeLedger.stakes.get(stakeTxid).vouchersOwed, quote.requiredVouchers);

    const listRelayArguments = {
      rpc,
      walletRpc,
      wallet,
      miningAddress,
      workspace,
      config,
      replay,
      stakeTxid,
      nodePayoutScriptHex,
      spendSecret,
      valueAtomic,
      noteCredits,
      commitment,
      transferProof: proof,
      apiUrl,
      draftValidator,
    };
    const listed = await runProofBackedListRelay({
      ...listRelayArguments,
      priceHistory: [{ height: 0, price: 10 }],
      expectedRefHeight: 0,
    });
    replay = listed.replay;
    if (runCancelWithoutPresign) {
      await runCancelWithoutPresignScenario({
        rpc,
        walletRpc,
        miningAddress,
        config,
        replay,
        listingTxid: listed.listingTxid,
        anchorSecretKey: listed.anchorSecretKey,
        carrierSecretKey,
        seedHex: "43".repeat(32),
      });
    }
    // Known to-do (2026-11-03): a second LIST after the first price evaluation needs its own source note carried
    // through this replay; the allowed heights after an evaluation are covered by the node-api unit tests for now.
  } finally {
    await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
}

async function runProofBackedListRelay({
  rpc,
  walletRpc,
  wallet,
  miningAddress,
  workspace,
  config,
  replay,
  stakeTxid,
  nodePayoutScriptHex,
  spendSecret,
  valueAtomic,
  noteCredits,
  commitment,
  transferProof,
  apiUrl,
  draftValidator,
  priceHistory,
  expectedRefHeight,
}) {
  setWalletNetwork("regtest");
  replay.ledger.currentPrice = 10;
  replay.ledger.resetHeight = 0;
  replay.ledger.priceHistory = [];
  replay.ledger.priceEvents = [];
  appendStateMmrValue("price/history", replay.ledger.priceHistory, priceHistory[0]);
  appendStateMmrValue("price/events", replay.ledger.priceEvents, {
    height: 0,
    from: null,
    to: 10,
    trigger: "market_open_last_mint_stage",
  });
  for (const checkpoint of priceHistory.slice(1)) {
    appendStateMmrValue("price/history", replay.ledger.priceHistory, checkpoint);
  }
  const previouslyOwedVouchers = replay.nodeLedger.stakes.get(stakeTxid).vouchersOwed;
  const anchorSecretKey = new Uint8Array(32);
  anchorSecretKey[31] = 23;
  const anchorSigningPubKeyHex = Buffer.from(schnorrModule.getPublicKey(anchorSecretKey)).toString("hex");
  const lot = { valueAtomic: "100000000000000000", unitPriceSats: 120 };
  const lots =
    runCancelWithoutPresign === true
      ? [0, 1].map(() => ({
          valueAtomic: (BigInt(lot.valueAtomic) / 2n).toString(),
          unitPriceSats: lot.unitPriceSats,
        }))
      : [lot];
  const baseOutputs = [
    ...lots.map(() => ({
      scriptHex: `5120${anchorSigningPubKeyHex}`,
      amountSats: ANCHOR_REFUND_SATS_PER_SHARE.toString(),
    })),
    {
      scriptHex: P2A_MARKER_SCRIPT_HEX,
      amountSats: P2A_MARKER_SATS.toString(),
    },
  ];
  const transferNote = transferProof.outputNotes[0];
  const refHeight = expectedRefHeight;
  const proofFiles = {
    configPath: new URL("../config.json", import.meta.url).pathname,
    chainReportPath: join(workspace, "empty-chain-report.json"),
    fixtureDir: workspace,
    sourceMintKeysPath: join(workspace, "listing-keys.json"),
    wasmPath: new URL(
      "../build/transfer2x2-referral/transfer2x2-referral_js/transfer2x2-referral.wasm",
      import.meta.url,
    ).pathname,
    zkeyPath: new URL("../build/transfer2x2-referral/transfer2x2-referral-local-test.zkey", import.meta.url).pathname,
    verificationKeyPath: new URL("../build/transfer2x2-referral/verification_key.json", import.meta.url).pathname,
    additionalPriorCommitments: [commitment, ...transferProof.outputCommitments],
    priorTransferPaths: [],
  };
  await writeFile(proofFiles.chainReportPath, JSON.stringify({ cases: [] }));
  await writeFile(proofFiles.sourceMintKeysPath, JSON.stringify({ buyerSpendSecret: spendSecret }));
  const requestFor = (outputs, creditsSpent) => ({
    operation: "LIST",
    shareTableAtomic: lots.map((entry) => entry.valueAtomic),
    sharePricesSats: lots.map((entry) => entry.unitPriceSats),
    currentPrice: 10,
    refHeight,
    rulesVersion: Number(config.market.market_rules_version ?? 1),
    outputs: outputs.map((output) => ({
      scriptHex: output.scriptHex,
      sats: Number(output.amountSats),
    })),
    creditsSpent,
    seedHex: "43".repeat(32),
    changeViewKeyIndex: 2,
    refundViewKeyIndex: 3,
    spendSecretOverride: spendSecret,
    spendOwnerPkOverride: transferNote.ownerPk,
    spendNoteOverride: {
      assetId: transferNote.assetId,
      value: transferNote.valueAtomic,
      credits: transferNote.credits,
      rho: transferNote.rho,
      s: transferNote.s,
      commitment: transferNote.commitment,
    },
    spendAdditionalIndex: 1,
    // Plan B: a LIST names no node; a relayed LIST that spends vouchers names the relay node it credits.
    ...(creditsSpent > 0 ? { relayNodePayoutScriptHex: nodePayoutScriptHex } : {}),
    anchorSigningPubKeyHex,
    ...proofFiles,
  });
  const preliminary = await createListingSpendProof({
    request: requestFor(baseOutputs, 0),
    ...proofFiles,
  });
  const statusRawResponse = await fetch(`${apiUrl}/status-view`);
  const statusRaw = await statusRawResponse.json();
  assert.equal(statusRawResponse.status, 200);
  const openingStatusView = buildStatusView(statusRaw, {
    network: "regtest",
    config,
    proofKeys: { listing: JSON.parse(await readFile(proofFiles.verificationKeyPath, "utf8")) },
  });
  const expectedAllowedRefHeights = expectedRefHeight === 0 ? [0] : [0, 6];
  assert.deepEqual(openingStatusView.market.allowedRefHeights, expectedAllowedRefHeights);
  assert.equal(listRefHeight(openingStatusView), expectedRefHeight);
  const quoteRequest = prepareListRelayQuoteRequest({
    statusView: openingStatusView,
    lots,
    anchorSigningPubKeyHex,
    estimatedCommitVsize: 100,
    estimatedRevealVsize: 300,
    nullifiers: preliminary.nullifiers,
  });
  // The wallet's own relay client: the same calls the frontend makes.
  const quote = await requestRelayQuote({
    nodeUrl: apiUrl,
    operation: "LIST",
    outputs: quoteRequest.outputs,
    nullifiers: quoteRequest.nullifiers,
    lotCount: quoteRequest.lotCount,
  });
  const finalProof = await createListingSpendProof({
    request: requestFor(
      quote.reveal.outputs.map((output) => ({
        scriptHex: output.scriptHex,
        amountSats: output.amountSats,
      })),
      Number(quote.requiredVouchers),
    ),
    ...proofFiles,
  });
  assert.deepEqual(finalProof.nullifiers, preliminary.nullifiers);
  const preparedList = await prepareList({
    lots,
    noteRoot: finalProof.payload.noteRoot,
    changeCiphertextHex: finalProof.payload.changeCiphertextHex,
    sellerRefundPk: finalProof.payload.sellerRefundPk,
    sellerRefundViewPkHex: finalProof.payload.sellerRefundViewPkHex,
    sellerRecognitionCiphertextHex: finalProof.payload.sellerRecognitionCiphertextHex,
    carrierSigningPubKeyHex: quote.carrierSigningPubKeyHex,
    anchorSigningPubKeyHex,
    privacyMode: "full_private",
    availableCredits: Number(transferNote.credits),
    relayQuote: quote,
    nowMs: Date.now(),
    refHeight,
    statusView: openingStatusView,
  });
  assert.equal(preparedList.refHeight, expectedRefHeight);
  const statusView = openingStatusView;
  const payload = finalProof.payload;
  const builtDraft = await buildList({
    lots,
    noteRoot: payload.noteRoot,
    changeCiphertextHex: payload.changeCiphertextHex,
    sellerRefundPk: payload.sellerRefundPk,
    sellerRefundViewPkHex: payload.sellerRefundViewPkHex,
    sellerRecognitionCiphertextHex: payload.sellerRecognitionCiphertextHex,
    listingProof: payload.listingProof,
    carrierSigningPubKeyHex: quote.carrierSigningPubKeyHex,
    anchorSigningPubKeyHex,
    privacyMode: "full_private",
    availableCredits: Number(transferNote.credits),
    relayQuote: quote,
    nowMs: Date.now(),
    refHeight,
    statusView,
  });
  assert.deepEqual(builtDraft.signingPlan, [], "node-funded LIST relay drafts do not ask the wallet to sign inputs");
  assert.deepEqual(quote.nullifiers, finalProof.nullifiers);
  assert.deepEqual(builtDraft.payload.listingProof.nullifiers, quote.nullifiers);
  const relayDraft = builtDraft.relayDraft;
  assert.equal(relayDraft.operation, "LIST");
  // The same draft through the wallet's draft builder is identical (one implementation of the voucher formula).
  assert.deepEqual(
    buildRelayedTransactionDraft({
      quote,
      payload: relayDraft.payload,
      payloadHex: relayDraft.payloadHex,
      outputs: relayDraft.outputs,
      creditsSpent: relayDraft.creditsSpent,
      commitVsize: relayDraft.commitVsize,
      revealVsize: relayDraft.revealVsize,
      nowMs: Date.now(),
    }),
    relayDraft,
  );
  const validation = await draftValidator({ draft: relayDraft, quote });
  assert.equal(validation.valid, true, validation.reason);
  assert.deepEqual(validation.payload.nullifiers, quote.nullifiers);
  const submitted = await submitRelayedTransaction({ nodeUrl: apiUrl, draft: relayDraft });
  const submitResponse = { status: 200, body: submitted };
  await rpc.call("generatetoaddress", [1, miningAddress]);
  const confirmed = await walletRpc.call("gettransaction", [submitResponse.body.revealTxid, true]);
  const verbose = await walletRpc.call(
    "getrawtransaction",
    [submitResponse.body.revealTxid, true, confirmed.blockhash],
    { exactNumbers: true },
  );
  const replayTransaction = {
    txid: verbose.txid,
    inputs: [],
    outputs: verbose.vout.map((output) => ({
      sats: btcToSats(String(output.value)),
      scriptHex: output.scriptPubKey.hex,
    })),
    marketPayloadHex: payload.payloadHex,
  };
  const result = await replayMarketBlocks({
    blocks: withSyntheticPayloadCarriers([{ height: 112, transactions: [replayTransaction] }]),
    config,
    initialLedger: replay.ledger,
    initialNodeLedger: replay.nodeLedger,
    ...createFormalReplayCallbacks(config),
  });
  const accepted = result.events.find((event) => event.txid === verbose.txid);
  assert.equal(accepted?.accepted, true, JSON.stringify(accepted));
  assert.equal(result.ledger.listings.has(verbose.txid), true);
  assert.equal(result.ledger.listings.get(verbose.txid).lots[0].status, "open");
  assert.equal(
    result.nodeLedger.stakes.get(stakeTxid).vouchersOwed,
    (BigInt(previouslyOwedVouchers) + BigInt(quote.requiredVouchers)).toString(),
  );
  return {
    replay: result,
    listingTxid: verbose.txid,
    anchorSecretKey,
  };
}

async function runCancelWithoutPresignScenario({
  rpc,
  walletRpc,
  miningAddress,
  config,
  replay,
  listingTxid,
  anchorSecretKey,
  carrierSecretKey,
  seedHex,
}) {
  const replayHeight = replay.stateRoots.at(-1)?.height;
  assert.ok(Number.isSafeInteger(replayHeight), "the confirmed LIST replay must have a checkpoint height");
  const bitcoinHeight = await rpc.call("getblockcount");
  assert.ok(bitcoinHeight >= replayHeight, "the confirmed LIST must be in the real regtest chain");
  if (bitcoinHeight > replayHeight) {
    const emptyBlocks = [];
    for (let height = replayHeight + 1; height <= bitcoinHeight; height += 1) {
      emptyBlocks.push({ height, transactions: [] });
    }
    replay = await replayMarketBlocks({
      blocks: emptyBlocks,
      config,
      initialLedger: replay.ledger,
      initialNodeLedger: replay.nodeLedger,
      ...createFormalReplayCallbacks(config),
    });
  }
  assert.equal(replay.stateRoots.at(-1)?.height, bitcoinHeight);

  const chainState = await createMarketChainState({
    config,
    initialLedger: replay.ledger,
    initialNodeLedger: replay.nodeLedger,
    startHeight: bitcoinHeight + 1,
    ...createFormalReplayCallbacks(config),
  });
  const blockSource = createBitcoindBlockSource({
    rpc,
    genesisHash: config.protocol.bitcoin_regtest_genesis_hash,
  });
  const follower = createChainFollower({
    chainState,
    blockSource,
    checkpointHash: await rpc.call("getblockhash", [bitcoinHeight]),
  });
  const apiServer = createNodeApiServer({
    follower,
    network: "regtest",
    relayTransaction: (rawTransactionHex) => rpc.call("sendrawtransaction", [rawTransactionHex]),
    proofKeySha256: await loadFormalReplayProofKeySha256("regtest"),
  });
  await new Promise((resolveListen, reject) => {
    apiServer.once("error", reject);
    apiServer.listen(0, "127.0.0.1", resolveListen);
  });
  try {
    await follower.sync();
    const apiUrl = `http://127.0.0.1:${apiServer.address().port}`;
    const statusRawResponse = await fetch(`${apiUrl}/status-view`);
    assert.equal(statusRawResponse.status, 200);
    const statusView = buildStatusView(await statusRawResponse.json(), {
      network: "regtest",
      config,
    });
    const anchorSigningPubKeyHex = Buffer.from(schnorrModule.getPublicKey(anchorSecretKey)).toString("hex");
    const listing = statusView.market.listings.find((entry) => entry.id.toLowerCase() === listingTxid.toLowerCase());
    assert.ok(listing, "real /status-view must publish the confirmed LIST");
    assert.equal(listing.lots.length, 2);
    const cancelInput = cancelAnchorInputs(statusView, listingTxid, anchorSigningPubKeyHex, [0]);
    assert.equal(cancelInput[0].witnessUtxo.amount, ANCHOR_REFUND_SATS_PER_SHARE);

    // exactNumbers keeps every JSON number as text (amounts stay exact), so vout arrives as a decimal string.
    const fundingCoins = await walletRpc.call("listunspent", [1, 9_999_999, [], true], { exactNumbers: true });
    const fundingCoin = fundingCoins.find((coin) => btcToSats(String(coin.amount)) >= 60_000n);
    assert.ok(fundingCoin, "confirmed regtest wallet must have a CANCEL carrier funding coin");
    const ordinarySpendFundingCoin = fundingCoins.find(
      (coin) => coin.txid !== fundingCoin.txid && btcToSats(String(coin.amount)) >= 5_000n,
    );
    assert.ok(ordinarySpendFundingCoin, "a separate confirmed coin must fund the payload-free spend fee");
    const fundingUtxo = {
      txid: fundingCoin.txid,
      index: Number(fundingCoin.vout),
      scriptHex: fundingCoin.scriptPubKey,
      amountSats: btcToSats(String(fundingCoin.amount)).toString(),
    };
    const carrierSigningPubKeyHex = Buffer.from(schnorrModule.getPublicKey(carrierSecretKey)).toString("hex");
    const cancelDraft = buildCancel({
      selectedLots: [{ listingTxid, lotIndex: 0 }],
      fundingUtxo,
      carrierSigningPubKeyHex,
      anchorSigningPubKeyHex,
      feeRateSatVb: 1,
      statusView,
    });
    const signedCommit = await walletRpc.call("walletprocesspsbt", [cancelDraft.commitPsbt, true, "DEFAULT", true]);
    assert.equal(typeof signedCommit.psbt, "string");
    const commitTxid = await rpc.call("sendrawtransaction", [finalize(signedCommit.psbt).rawTransactionHex]);
    assert.match(commitTxid, /^[0-9a-f]{64}$/);
    const revealTransaction = Transaction.fromPSBT(Buffer.from(cancelDraft.revealPsbt, "base64"));
    revealTransaction.sign(anchorSecretKey);
    const anchorSignedReveal = Buffer.from(revealTransaction.toPSBT()).toString("base64");
    const carrierSignedReveal = signCarrierInput(anchorSignedReveal, carrierSecretKey);
    const cancelTxid = await rpc.call("sendrawtransaction", [finalize(carrierSignedReveal).rawTransactionHex]);

    const secondLot = listing.lots.find((lot) => lot.lotIndex === 1);
    assert.ok(secondLot, "LIST must contain the second independent anchor lot");
    const ordinarySpendPsbt = buildPsbt({
      inputs: [
        {
          txid: secondLot.anchorOutpoint.txid,
          index: secondLot.anchorOutpoint.vout,
          witnessUtxo: {
            scriptHex: secondLot.anchorScriptHex,
            amountSats: ANCHOR_REFUND_SATS_PER_SHARE.toString(),
          },
          tapInternalKey: Buffer.from(anchorSigningPubKeyHex, "hex"),
          estimatedWitnessBytes: 67,
        },
        {
          txid: ordinarySpendFundingCoin.txid,
          index: Number(ordinarySpendFundingCoin.vout),
          witnessUtxo: {
            scriptHex: ordinarySpendFundingCoin.scriptPubKey,
            amountSats: btcToSats(String(ordinarySpendFundingCoin.amount)).toString(),
          },
        },
      ],
      outputs: [
        { scriptHex: P2A_MARKER_SCRIPT_HEX, amountSats: P2A_MARKER_SATS.toString() },
        {
          scriptHex: ordinarySpendFundingCoin.scriptPubKey,
          amountSats: (btcToSats(String(ordinarySpendFundingCoin.amount)) - 1_000n).toString(),
        },
      ],
    });
    const walletSignedOrdinarySpend = await walletRpc.call("walletprocesspsbt", [
      ordinarySpendPsbt.psbt,
      true,
      "DEFAULT",
      true,
    ]);
    assert.equal(typeof walletSignedOrdinarySpend.psbt, "string");
    const ordinarySpend = Transaction.fromPSBT(Buffer.from(walletSignedOrdinarySpend.psbt, "base64"));
    ordinarySpend.sign(anchorSecretKey);
    const ordinarySpendTxid = await rpc.call("sendrawtransaction", [
      finalize(Buffer.from(ordinarySpend.toPSBT()).toString("base64")).rawTransactionHex,
    ]);
    await rpc.call("generatetoaddress", [1, miningAddress]);
    const acceptedCancel = await walletRpc.call("gettransaction", [cancelTxid, true]);
    const acceptedOrdinarySpend = await walletRpc.call("gettransaction", [ordinarySpendTxid, true]);
    assert.equal(acceptedCancel.confirmations > 0, true);
    assert.equal(acceptedOrdinarySpend.confirmations > 0, true);

    await follower.sync();
    const cancelEvent = chainState.lastBlockEvents.find(
      (event) => String(event.txid).toLowerCase() === cancelTxid.toLowerCase() && event.type === "CANCEL",
    );
    const ordinarySpendEvent = chainState.lastBlockEvents.find(
      (event) => String(event.txid).toLowerCase() === ordinarySpendTxid.toLowerCase(),
    );
    assert.equal(cancelEvent?.accepted, true);
    assert.equal(ordinarySpendEvent?.type, "UNKNOWN");
    assert.equal(ordinarySpendEvent?.outcome, "refunded");
    assert.equal(ordinarySpendEvent?.cause, "SPEND_WITHOUT_VALID_BUY");
    assert.equal(chainState.ledger.listings.get(listingTxid).lots[0].status, "refunded");
    assert.equal(chainState.ledger.listings.get(listingTxid).lots[1].status, "refunded");

    const scanBlocks = [];
    let fromHeight = 0;
    while (fromHeight !== null) {
      const response = await fetch(`${apiUrl}/notes/scan?fromHeight=${fromHeight}&limit=144`);
      assert.equal(response.status, 200);
      const page = await response.json();
      scanBlocks.push(...page.blocks);
      fromHeight = page.nextHeight;
    }
    // This node starts from a seeded replay whose note tree is not empty, so its first block is anchored to that tree.
    const [firstScanBlock] = scanBlocks;
    const sellerScan = await scanNotesForViewKeys({
      blocks: scanBlocks,
      viewKeys: [],
      seedHex,
      expectedStart: {
        height: firstScanBlock.height - 1,
        leafCount: firstScanBlock.firstLeafIndex,
        noteRoot: firstScanBlock.previousNoteRoot,
      },
    });
    const cancelRefund = sellerScan.notes.find((note) => note.listingTxid === listingTxid && note.lotIndex === 0);
    const ordinaryRefund = sellerScan.notes.find((note) => note.listingTxid === listingTxid && note.lotIndex === 1);
    assert.equal(cancelRefund?.valueAtomic, listing.lots.find((lot) => lot.lotIndex === 0).valueAtomic);
    assert.equal(ordinaryRefund?.valueAtomic, listing.lots.find((lot) => lot.lotIndex === 1).valueAtomic);
  } finally {
    await new Promise((resolveClose, reject) => {
      apiServer.close((error) => (error ? reject(error) : resolveClose()));
    });
  }
}

// RB4 on a real chain: the commit confirms, the reveal is rejected, the quote expires after the committed timeout, and
// the node's carrier sweep (no P2A output) is accepted and confirmed by bitcoind; then the entry is deleted.
async function runExpiredCarrierSweep({ rpc, walletRpc, wallet, miningAddress }) {
  const ownPayoutScriptHex = `0014${"66".repeat(20)}`;
  let journal = { version: 1, quotes: [], pendingNullifiers: [], advanceLedger: [] };
  const service = createRelayQuoteService({
    enabled: true,
    ownPayoutScriptHex,
    getHeight: () => rpc.call("getblockcount"),
    createFundingQuote: (request) => wallet.createFundingQuote(request),
    validateDraft: async ({ quote }) => ({ valid: true, payload: { nullifiers: quote.nullifiers } }),
    loadQuoteJournal: async () => journal,
    saveQuoteJournal: async (snapshot) => {
      journal = structuredClone(snapshot);
    },
    releaseInputs: (plan) => wallet.releaseInputs(plan),
    restoreInputs: (plan) => wallet.restoreInputs(plan),
    // bitcoind accepts the commit; the reveal is refused, as when its fee is too low or a nullifier is taken.
    signAndBroadcast: async (args) => {
      if (args.revealOnly) throw new Error("reveal rejected");
      return wallet.signAndBroadcast({
        ...args,
        onCommitBroadcast: async (commitTxid) => {
          await args.onCommitBroadcast(commitTxid);
          throw new Error("reveal rejected");
        },
      });
    },
    isTransactionKnown: (txid) => wallet.isTransactionKnown(txid),
    getCommitStatus: (txid) => wallet.getCommitStatus(txid),
    areCommitInputsUnspent: (inputs) => wallet.areCommitInputsUnspent(inputs),
    broadcastRawTransaction: (rawHex) => wallet.broadcastRawTransaction(rawHex),
    releaseCommitOutputs: (txid) => wallet.releaseCommitOutputs(txid),
    sweepCarrierOutput: (args) => wallet.sweepCarrierOutput(args),
    // The quote's nullifier is spent elsewhere, so the sweep need not wait for RELAY_CARRIER_SWEEP_DELAY_BLOCKS.
    isNullifierSpent: async () => true,
  });
  const quote = await service.createQuote({
    operation: "TRANSFER",
    outputs: [{ scriptHex: P2A_MARKER_SCRIPT_HEX, amountSats: P2A_MARKER_SATS.toString() }],
    nullifiers: ["987654321"],
  });
  await assert.rejects(
    service.submit({
      quoteId: quote.quoteId,
      operation: "TRANSFER",
      outputs: quote.reveal.outputs,
      creditsSpent: quote.requiredVouchers,
      payload: { relayNodePayoutScriptHex: ownPayoutScriptHex, creditsSpent: quote.requiredVouchers },
      payloadHex: "aabb",
    }),
    /reveal rejected/,
  );
  const [committed] = journal.quotes;
  assert.equal(committed.status, "committed");
  await rpc.call("generatetoaddress", [1, miningAddress]);
  assert.equal(await wallet.getCommitStatus(committed.commitTxid), "confirmed");
  // The harness refuses every reveal, including the automatic retries, so the quote reaches its timeout.
  await rpc.call("generatetoaddress", [RELAY_COMMITTED_TIMEOUT_BLOCKS, miningAddress]);
  await service.reconcileMempoolReservations();
  const [expired] = journal.quotes;
  assert.equal(expired.status, "expired_committed");
  assert.match(expired.sweepTxid ?? "", /^[0-9a-f]{64}$/);
  const sweep = Transaction.fromRaw(Buffer.from(await rpc.call("getrawtransaction", [expired.sweepTxid]), "hex"), {
    allowUnknownOutputs: true,
  });
  assert.equal(Buffer.from(sweep.getInput(0).txid).toString("hex"), committed.commitTxid);
  assert.equal(sweep.getInput(0).index, 0);
  assert.equal(sweep.outputsLength, 1);
  assert.notEqual(Buffer.from(sweep.getOutput(0).script).toString("hex"), P2A_MARKER_SCRIPT_HEX);
  await rpc.call("generatetoaddress", [1, miningAddress]);
  const sweepTransaction = await walletRpc.call("gettransaction", [expired.sweepTxid]);
  assert.equal(sweepTransaction.confirmations, 1);
  await service.reconcileMempoolReservations();
  assert.deepEqual(journal.quotes, []);
}

function relayQuoteServiceOnWallet({ rpc, wallet, loadQuoteJournal, saveQuoteJournal }) {
  return createRelayQuoteService({
    enabled: true,
    ownPayoutScriptHex: `0014${"67".repeat(20)}`,
    getHeight: () => rpc.call("getblockcount"),
    createFundingQuote: (request) => wallet.createFundingQuote(request),
    loadQuoteJournal,
    saveQuoteJournal,
    releaseInputs: (plan) => wallet.releaseInputs(plan),
    restoreInputs: (plan) => wallet.restoreInputs(plan),
    // These quotes are only created, cancelled and restored; nothing is submitted.
    validateDraft: async () => {
      throw new Error("no submission is expected in this scenario");
    },
    signAndBroadcast: async () => {
      throw new Error("no submission is expected in this scenario");
    },
  });
}

async function lockedOutpointKeys(walletRpc) {
  const rows = await walletRpc.call("listlockunspent", []);
  return new Set(rows.map((row) => `${row.txid}:${Number(row.vout)}`));
}

// A cancellation interrupted after the wallet unlock, on a real bitcoind: the "cancelled" tombstone write fails, so the
// journal on disk still says "cancelling" while the inputs are already unlocked. Bitcoin Core refuses to unlock them
// again, so the restarted node must finish the row without a second unlock, start, and lock nothing.
async function runInterruptedCancellationRestart({ rpc, walletRpc, wallet }) {
  let journalOnDisk = { version: 1, quotes: [], pendingNullifiers: [], advanceLedger: [] };
  let failTombstoneWrite = true;
  const stopped = relayQuoteServiceOnWallet({
    rpc,
    wallet,
    loadQuoteJournal: async () => journalOnDisk,
    saveQuoteJournal: async (snapshot) => {
      if (failTombstoneWrite && snapshot.quotes.some((row) => row.status === "cancelled")) {
        throw new Error("tombstone journal unavailable");
      }
      journalOnDisk = structuredClone(snapshot);
    },
  });
  const request = {
    operation: "TRANSFER",
    outputs: [{ scriptHex: P2A_MARKER_SCRIPT_HEX, amountSats: P2A_MARKER_SATS.toString() }],
    nullifiers: ["987654322"],
  };
  const quote = await stopped.createQuote(request);
  const { plan } = journalOnDisk.quotes[0];
  const inputKeys = [...plan.commit.inputs, ...plan.reveal.inputs].map((input) => `${input.txid}:${input.vout}`);
  const lockedAfterQuote = await lockedOutpointKeys(walletRpc);
  assert.deepEqual(
    inputKeys.filter((key) => !lockedAfterQuote.has(key)),
    [],
  );

  await assert.rejects(stopped.cancelQuote(quote.quoteId), /tombstone journal unavailable/);
  assert.deepEqual(
    journalOnDisk.quotes.map((row) => row.status),
    ["cancelling"],
  );
  const lockedAfterUnlock = await lockedOutpointKeys(walletRpc);
  assert.deepEqual(
    inputKeys.filter((key) => lockedAfterUnlock.has(key)),
    [],
  );

  let restartedJournal;
  const restarted = relayQuoteServiceOnWallet({
    rpc,
    wallet,
    // Through JSON, as relay-journal.mjs writes and reads the file.
    loadQuoteJournal: async () => JSON.parse(JSON.stringify(journalOnDisk)),
    saveQuoteJournal: async (snapshot) => {
      restartedJournal = structuredClone(snapshot);
    },
  });
  assert.equal(await restarted.restoreActiveQuotes(), 0);
  assert.deepEqual(restartedJournal.quotes, []);
  const lockedAfterRestart = await lockedOutpointKeys(walletRpc);
  assert.deepEqual(
    inputKeys.filter((key) => lockedAfterRestart.has(key)),
    [],
  );
  // The restarted node can quote the same nullifier again, and release that quote.
  const replacement = await restarted.createQuote(request);
  assert.notEqual(replacement.quoteId, quote.quoteId);
  assert.deepEqual(await restarted.cancelQuote(replacement.quoteId), { cancelled: true });

  // The stopped service's retry finishes its own cancellation without a second unlock.
  failTombstoneWrite = false;
  assert.deepEqual(await stopped.cancelQuote(quote.quoteId), { cancelled: true });
  assert.deepEqual(journalOnDisk.quotes, []);
}

// Only the node restarts while a quote is active; bitcoind keeps running and still holds the quote's input locks,
// which Bitcoin Core refuses to take twice. The restarted node must restore the quote, and still cancel it.
async function runNodeOnlyRestartWithActiveQuote({ rpc, walletRpc, wallet }) {
  let journalOnDisk = { version: 1, quotes: [], pendingNullifiers: [], advanceLedger: [] };
  const saveToDisk = async (snapshot) => {
    journalOnDisk = structuredClone(snapshot);
  };
  // The stopped process does nothing after it stops: its quote expiry timer must not touch the wallet or the journal.
  let processStopped = false;
  const stopped = relayQuoteServiceOnWallet({
    rpc,
    wallet: {
      createFundingQuote: (request) => wallet.createFundingQuote(request),
      releaseInputs: async (plan) => (processStopped ? undefined : wallet.releaseInputs(plan)),
      restoreInputs: async (plan) => (processStopped ? undefined : wallet.restoreInputs(plan)),
    },
    loadQuoteJournal: async () => journalOnDisk,
    saveQuoteJournal: async (snapshot) => (processStopped ? undefined : saveToDisk(snapshot)),
  });
  const quote = await stopped.createQuote({
    operation: "TRANSFER",
    outputs: [{ scriptHex: P2A_MARKER_SCRIPT_HEX, amountSats: P2A_MARKER_SATS.toString() }],
    nullifiers: ["987654323"],
  });
  const { plan } = journalOnDisk.quotes[0];
  const inputKeys = [...plan.commit.inputs, ...plan.reveal.inputs].map((input) => `${input.txid}:${input.vout}`);
  processStopped = true;

  const restarted = relayQuoteServiceOnWallet({
    rpc,
    wallet,
    loadQuoteJournal: async () => JSON.parse(JSON.stringify(journalOnDisk)),
    saveQuoteJournal: saveToDisk,
  });
  assert.equal(await restarted.restoreActiveQuotes(), 1);
  const lockedAfterRestart = await lockedOutpointKeys(walletRpc);
  assert.deepEqual(
    inputKeys.filter((key) => !lockedAfterRestart.has(key)),
    [],
  );
  assert.deepEqual(await restarted.cancelQuote(quote.quoteId), { cancelled: true });
  const lockedAfterCancel = await lockedOutpointKeys(walletRpc);
  assert.deepEqual(
    inputKeys.filter((key) => lockedAfterCancel.has(key)),
    [],
  );
  assert.deepEqual(journalOnDisk.quotes, []);
}

async function postJson(url, body) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

function btcToSats(value) {
  const [whole, fractional = ""] = value.split(".");
  return BigInt(whole) * 100_000_000n + BigInt(fractional.padEnd(8, "0"));
}

async function findBitcoind() {
  assertRegtestLockHeld();
  const candidates = [
    ...String(process.env.PATH ?? "")
      .split(delimiter)
      .map((directory) => join(directory, "bitcoind")),
    "/opt/homebrew/bin/bitcoind",
  ];
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch (error) {
      if (error?.code !== "ENOENT" && error?.code !== "EACCES") throw error;
    }
  }
  return null;
}

async function waitForShutdown(rpc) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      await rpc.call("getblockchaininfo");
      await new Promise((resolve) => setTimeout(resolve, 100));
    } catch (error) {
      if (error instanceof Error) return;
      throw new TypeError("unexpected non-error while waiting for bitcoind shutdown");
    }
  }
}

async function removeTemporaryWorkspace(workspace) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      await rm(workspace, { recursive: true, force: true });
      return;
    } catch (error) {
      if (error?.code !== "ENOTEMPTY" && error?.code !== "EBUSY") throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  await rm(workspace, { recursive: true, force: true });
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  return address.port;
}

async function waitForRpc(rpc, t) {
  const deadline = Date.now() + 30_000;
  let lastError;
  while (Date.now() < deadline) {
    try {
      await rpc.call("getblockchaininfo");
      return true;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  try {
    await rpc.call("stop");
  } catch (stopError) {
    if (stopError?.code !== -28 && stopError?.code !== -342) throw stopError;
  }
  t.skip(`skipped: bitcoind did not start in the sandbox: ${lastError?.message ?? "RPC timeout"}`);
  return false;
}
