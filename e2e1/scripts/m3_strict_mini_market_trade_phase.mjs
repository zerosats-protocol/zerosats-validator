import { readFile, writeFile } from "node:fs/promises";
import { regtestRuleState } from "./lib/regtest-rule-state.mjs";
import { join } from "node:path";
import { pubSchnorr } from "@scure/btc-signer/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  buildCancel,
  buildDigest,
  buildStake,
  buildTransfer,
  prepareStake,
  setWalletNetwork,
} from "../wallet-api/index.mjs";
import { deriveTransferNullifier } from "../../packages/zsat-core/src/rules/transfer-rho.mjs";
import { loadVerificationKey } from "../src/verification-keys.mjs";
import { mergeKnownNotesForTesting } from "./helpers/merge-notes-for-testing.mjs";
import { signNodeDigest } from "../src/node-signatures.mjs";
import { nextTick, prevTick } from "../../packages/zsat-core/src/rules/price-ticks.mjs";
import { createValidatedTestConfiguration } from "../../packages/zsat-core/src/testing/test-configuration.mjs";
import { M3_STRICT_MINI_TEST_PARAMETERS as TEST } from "./m3-strict-mini-test-parameters.mjs";
import * as support from "./m3_strict_mini_claim_stake_support.mjs";
import { buildListingUnderMinimumForTesting } from "./helpers/listing-under-minimum-for-testing.mjs";
import { runMarketRefundTicketPhase } from "./m3_strict_mini_market_refund_tickets.mjs";
import { runMarketPrepareBuyPhase } from "./m3_strict_mini_market_prepare_buy.mjs";
import { runMarketRaceAndTransferSetup } from "./m3_strict_mini_market_race_setup.mjs";
import { writeMarket2bReport, writeMarket2cReport } from "./m3_strict_mini_market_reports.mjs";
import { runMarketPriceDigestPhase } from "./m3_strict_mini_market_price_digest.mjs";
import { createMarketServices } from "./m3_strict_mini_market_services.mjs";
import { registerReferrerPayoutForTesting } from "./m3_strict_mini_referrer_registration.mjs";
import { buildAndBroadcastStake } from "./m3_strict_mini_stake_builder.mjs";
import { finishScript, reportScriptError } from "./lib/script-exit.mjs";

const {
  root,
  fixtureDir,
  datadir,
  configPath,
  keyFixture,
  secret,
  rpc,
  walletScript,
  fundingCoins,
  broadcast,
  snapshot,
  replay,
  acceptedEvent,
  rpcReady,
  restartCore,
  debugTail,
  setMinerAddress,
  shutdown,
  traceMemory,
} = support;
const checkpointPath = join(fixtureDir, "market-open-checkpoint.json");
const reportPath = join(fixtureDir, "step-2b-report.json");
const listingVkPath = join(root, "build/transfer2x2-referral/verification_key.json");
const claimVkPath = join(root, "build/claim-owner/verification_key.json");
const wasmPath = join(root, "build/transfer2x2-referral/transfer2x2-referral_js/transfer2x2-referral.wasm");
const zkeyPath = join(root, "build/transfer2x2-referral/transfer2x2-referral-local-test.zkey");
const anchorInputs = new Map();
let config;
let testConfiguration;
let infrastructureFailure = false;
let exitCode = 0;

try {
  await rpcReady();
  let previous2bReport;
  let hasStep2bReport = true;
  try {
    previous2bReport = JSON.parse(await readFile(reportPath, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    hasStep2bReport = false;
    previous2bReport = {
      buys: [],
      race: null,
      confirmedAfterDoubleSpend: null,
    };
  }
  const checkpoint = JSON.parse(await readFile(checkpointPath, "utf8"));
  const currentHeight = await rpc("getblockcount");
  if (!hasStep2bReport && currentHeight > checkpoint.height) {
    const firstUncheckpointedBlock = await rpc("getblockhash", [checkpoint.height + 1]);
    await rpc("invalidateblock", [firstUncheckpointedBlock]);
    await restartCore();
  }
  if ((await rpc("getblockhash", [checkpoint.height])) !== checkpoint.blockHash)
    throw new Error("market-open checkpoint hash mismatch");
  const wallets = await rpc("listwallets");
  if (!wallets.includes("z1-mini")) await rpc("loadwallet", ["z1-mini"]);
  const owner = await walletScript(19);
  setMinerAddress(owner.address);
  config = JSON.parse(await readFile(configPath, "utf8"));
  traceMemory?.("trade-phase:configuration-loaded");
  setWalletNetwork(config.protocol.network);
  config.mint.lock_duration_blocks = TEST.lockDurationBlocks;
  testConfiguration = createValidatedTestConfiguration(config);
  await registerReferrerPayoutForTesting({ config, testConfiguration });
  const services = await createMarketServices({
    config,
    testConfiguration,
    anchorInputs,
    paths: { claimVkPath, listingVkPath, wasmPath, zkeyPath },
    traceMemory,
  });
  traceMemory?.("trade-phase:services-created");
  const {
    currentReplay,
    marketView,
    fieldHash,
    anchorScriptForKey,
    anchorKeyIds,
    claimNote,
    listNote,
    buildBuyDraft,
    ensureFundingCoins,
    signBuiltDraft,
    buyLots,
    buyLotsBatch,
    recoverBuyBySelections,
    recoverAnchorInput,
    transferView,
    transferFunding,
    broadcastTransferDraft,
    makeTransfer,
    poseidon,
    stateWithoutHeightFields,
    differingStatePaths,
  } = services;
  const prepareBuyResult = await runMarketPrepareBuyPhase({
    currentReplay,
    checkpoint,
    deriveBuyerOneTimeKey: services.deriveBuyerOneTimeKey,
    keyFixture,
    deriveClaimNote: services.deriveClaimNote,
    poseidon,
    config,
    anchorKeyIds,
    anchorScriptForKey,
    recoverAnchorInput,
    listNote,
    recoverBuyBySelections,
    buyLots,
    buyLotsBatch,
    walletScript,
    sha256,
    traceMemory,
  });
  traceMemory?.("trade-phase:prepare-buy-complete", { result: prepareBuyResult.replayed });
  const {
    replayed,
    initialRoot,
    freshNotes,
    listings,
    extraNote,
    twentyListing,
    reserveListing,
    singleBuy,
    multiBuy,
    twentyBuy,
    referralBuy,
    availableClaimNotes,
    postOpenStakeNotes,
    payer50Referrer,
  } = prepareBuyResult;
  const stakeVerificationKey = await loadVerificationKey("transfer2x2-referral", listingVkPath, "regtest");
  let stakeReplay = await currentReplay();
  traceMemory?.("trade-phase:post-open-stakes-start", stakeReplay);
  for (let nodeIndex = 0; nodeIndex < 2; nodeIndex += 1) {
    const stakeNote = postOpenStakeNotes[nodeIndex];
    if (!stakeNote || BigInt(stakeNote.note.value) < BigInt(config.nodes.stake_atomic_zsat)) {
      throw new Error(`no unspent CLAIM note can fund post-open stake ${nodeIndex + 1}`);
    }
    const stakeNullifier = await deriveTransferNullifier(stakeNote.spendSecret, stakeNote.note.rho);
    if (stakeReplay.result.ledger.spentNullifiers.has(stakeNullifier.toString())) {
      throw new Error(`post-open stake CLAIM note ${nodeIndex + 1} was already spent`);
    }
    const unusedNodeKeyIds = [51, 52, 53, 54].filter((candidateId) => {
      const payoutScriptHex = `5120${Buffer.from(pubSchnorr(secret(candidateId))).toString("hex")}`;
      return ![...stakeReplay.result.nodeLedger.stakes.values()].some(
        (stake) => stake.nodePayoutScriptHex === payoutScriptHex && !stake.unstakeCompleted,
      );
    });
    const nodeKeyId = unusedNodeKeyIds[0];
    if (nodeKeyId === undefined) throw new Error("no unused node signing key is available for post-open STAKE");
    const nodeSecretHex = Buffer.from(secret(nodeKeyId)).toString("hex");
    const nodePayoutScriptHex = `5120${Buffer.from(pubSchnorr(secret(nodeKeyId))).toString("hex")}`;
    const ownerWallet = await walletScript(19);
    const stakeAtomic = BigInt(config.nodes.stake_atomic_zsat);
    const { mined } = await buildAndBroadcastStake({
      note: stakeNote.note,
      spendSecret: stakeNote.spendSecret,
      leafCommitments: stakeReplay.result.state.noteCommitments,
      stakeAtomic,
      nodePayoutScriptHex,
      nodeSecretHex,
      config,
      configPath,
      wasmPath,
      zkeyPath,
      verificationKeyPath: listingVkPath,
      statusView: { ...regtestRuleState(), config, proofKeys: { stake: stakeVerificationKey } },
      wallet: ownerWallet,
      fundingCoins,
      buildStake,
      prepareStake,
      pubSchnorr,
      secret,
      broadcast,
      label: `post-open STAKE node ${nodeKeyId}`,
    });
    stakeReplay = await currentReplay();
    traceMemory?.(`trade-phase:post-open-stake-${nodeIndex + 1}-complete`, stakeReplay);
    acceptedEvent(stakeReplay.result, mined.txid, "STAKE");
  }
  traceMemory?.("trade-phase:race-setup-start", { result: stakeReplay.result });
  const raceSetup = await runMarketRaceAndTransferSetup({
    rpc,
    support,
    currentReplay,
    fundingCoins,
    walletScript,
    buildDigest,
    signNodeDigest,
    secret,
    pubSchnorr,
    config,
    broadcast,
    acceptedEvent,
    replay,
    testConfiguration,
    ensureFundingCoins,
    buildListingUnderMinimumForTesting,
    anchorScriptForKey,
    recoverAnchorInput,
    claimNote,
    listNote,
    listings,
    checkpoint,
    previous2bReport,
    initialRoot,
    availableClaimNotes,
    reserveListing,
    singleBuy,
    multiBuy,
    twentyBuy,
    referralBuy,
    sha256,
    payer50Referrer,
    traceMemory,
    buildBuyDraft,
    signBuiltDraft,
    anchorKeyIds,
    configPath,
    wasmPath,
    zkeyPath,
    stateWithoutHeightFields,
    differingStatePaths,
    transferView,
    transferFunding,
    broadcastTransferDraft,
    makeTransfer,
  });
  traceMemory?.("trade-phase:race-setup-complete", { result: raceSetup.finalReplay });
  const {
    finalReplay: raceFinalReplay,
    invalidListEvent,
    invalidListTxid,
    lowPriceStateRootBefore,
    lowPriceStateRootAfter,
    raceEvidence,
  } = raceSetup;
  const ticketPhase = await runMarketRefundTicketPhase({
    buildCancel,
    walletScript,
    ensureFundingCoins,
    pubSchnorr,
    secret,
    marketView,
    rpc,
    broadcast,
    anchorKeyIds,
    acceptedEvent,
    currentReplay,
    reserveListing,
    previous2bReport,
    singleBuy,
    multiBuy,
    twentyBuy,
    referralBuy,
    listNote,
    makeTransfer,
    deriveMarketNote: services.deriveMarketNote,
    config,
    fieldHash,
    poseidon,
    transferFunding,
    stateWithoutHeightFields,
    buildTransfer,
    broadcastTransferDraft,
    transferView,
    differingStatePaths,
    finalReplay: raceFinalReplay,
    traceMemory,
  });
  traceMemory?.("trade-phase:refund-ticket-phase-complete", { result: ticketPhase.step2bFinalReplay });
  const {
    cancelEvidence,
    step2bFinalReplay,
    transferableNotes,
    ticketNotes,
    ticketSpendEvidence,
    invalidAnchorTransfer,
    duplicateSent,
    duplicateStateRootBefore,
    duplicateStateRootAfter,
    duplicateStateDifferences,
    duplicateEvent,
  } = ticketPhase;
  const priceDigestPhase = await runMarketPriceDigestPhase({
    ...ticketPhase,
    mergeKnownNotesForTesting,
    configPath,
    wasmPath,
    zkeyPath,
    transferFunding,
    buildTransfer,
    pubSchnorr,
    secret,
    transferView,
    rpc,
    broadcastTransferDraft,
    currentReplay,
    acceptedEvent,
    claimNote,
    poseidon,
    config,
    anchorKeyIds,
    listNote,
    buyLots,
    buyLotsBatch,
    support,
    nextTick,
    prevTick,
    walletScript,
    ensureFundingCoins,
    buildDigest,
    signNodeDigest,
    broadcast,
    makeTransfer,
    transferableNotes,
    raceEvidence,
    invalidListTxid,
    traceMemory,
  });
  traceMemory?.("trade-phase:price-digest-phase-complete", { result: priceDigestPhase.finalReplay });
  const {
    finalReplay,
    priceConsolidationEvidence,
    priceEvidence,
    deviantEvidence,
    digestEvidence,
    digestRoot,
    deviantConsensus,
    postDigestTransfer,
    postDigestTransferEvent,
  } = priceDigestPhase;
  await writeMarket2cReport({
    datadir,
    checkpoint,
    cancelEvidence,
    invalidAnchorTransfer,
    acceptedEvent,
    transferableNotes,
    ticketNotes,
    ticketSpendEvidence,
    duplicateSent,
    duplicateEvent,
    duplicateStateRootBefore,
    duplicateStateRootAfter,
    duplicateStateDifferences,
    priceEvidence,
    deviantEvidence,
    raceEvidence,
    invalidListTxid,
    finalReplay,
    priceConsolidationEvidence,
    fixtureDir,
    writeFile,
    join,
  });
  await writeMarket2bReport({
    step2bFinalReplay,
    previous2bReport,
    checkpoint,
    initialRoot,
    listings,
    anchorKeyIds,
    singleBuy,
    multiBuy,
    twentyBuy,
    referralBuy,
    payer50Referrer,
    raceEvidence,
    invalidListTxid,
    invalidListEvent,
    lowPriceStateRootBefore,
    lowPriceStateRootAfter,
    datadir,
    fixtureDir,
    reportPath,
    writeFile,
    join,
  });
} catch (error) {
  if (error && error.name === "InfrastructureError") {
    infrastructureFailure = true;
    process.stderr.write(String(error) + "\n" + (await debugTail()) + "\n");
  }
  exitCode = reportScriptError(error);
} finally {
  await shutdown(infrastructureFailure);
}
await finishScript(exitCode);
