import { readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pubSchnorr } from "@scure/btc-signer/utils.js";
import { buildPoseidon } from "circomlibjs";
import { p2tr, SigHash, Transaction } from "@scure/btc-signer";
import {
  buildBuy,
  buildClaim,
  buildList,
  buildTransfer,
  prepareClaim,
  prepareList,
  finalize,
} from "../wallet-api/index.mjs";
import { createListingSpendProof } from "../src/listing-proof.mjs";
import { createKnownNoteSpendProof } from "../src/transfer-proof.mjs";
import { createClaimOwnerProof } from "../src/claim-owner-proof.mjs";
import { deriveClaimNote } from "../src/claim-verifier.mjs";
import { deriveBuyerOneTimeKey, createRefundRecognition } from "../src/market-settlement.mjs";
import { lotAmountSats } from "../../packages/zsat-core/src/rules/price-ticks.mjs";
import { deriveMarketNote } from "../../packages/zsat-core/src/rules/market-note.mjs";
import { chooseUnusedBuyerKeyIndex } from "../src/buyer-index-wallet.mjs";
import { buildAnchorPresignPsbt } from "../wallet-api/psbt.mjs";
import { createClaimListingBuilders } from "./m3_strict_mini_market_claim_listing.mjs";
import { createMarketBuyBuilders } from "./m3_strict_mini_market_buy.mjs";
import { createMarketReplayContext } from "./m3_strict_mini_market_replay_context.mjs";
import { createMarketTransferOperations } from "./m3_strict_mini_market_transfer_ops.mjs";
import {
  createMarketRecovery,
  stateWithoutHeightFields,
  differingStatePaths,
} from "./m3_strict_mini_market_recovery.mjs";
import * as support from "./m3_strict_mini_claim_stake_support.mjs";
import { sha256 } from "@noble/hashes/sha2.js";

export async function createMarketServices({ config, testConfiguration, anchorInputs, paths, traceMemory = null }) {
  const poseidon = await buildPoseidon();
  const fieldHash = (value) => poseidon.F.toObject(poseidon([BigInt(value)])).toString();
  const anchorScriptForKey = (keyId) => Buffer.from(p2tr(pubSchnorr(support.secret(keyId))).script).toString("hex");
  const anchorKeyIds = [57, 58, 59];
  const { fixtureDir, datadir, configPath } = support;
  const { claimVkPath, listingVkPath, wasmPath, zkeyPath } = paths;
  const { currentReplay, marketView } = createMarketReplayContext({
    snapshot: support.snapshot,
    replay: support.replay,
    config,
    testConfiguration,
    anchorInputs,
    listingVkPath,
    readFileSync,
    traceMemory,
  });
  const { recoverAcceptedBuy, recoverBuyBySelections, recoverAnchorInput } = createMarketRecovery({
    rpc: support.rpc,
    secret: support.secret,
    pubSchnorr,
    config,
    buildAnchorPresignPsbt,
    anchorInputs,
    SigHash,
    Transaction,
  });
  const claimListingBuilders = createClaimListingBuilders({
    readFile,
    writeFile,
    join,
    pubSchnorr,
    buildClaim,
    prepareClaim,
    prepareList,
    createListingSpendProof,
    createClaimOwnerProof,
    deriveClaimNote,
    deriveBuyerOneTimeKey,
    createRefundRecognition,
    lotAmountSats,
    chooseUnusedBuyerKeyIndex,
    Transaction,
    SigHash,
    config,
    keyFixture: support.keyFixture,
    walletScript: support.walletScript,
    fundingCoins: support.fundingCoins,
    secret: support.secret,
    rpc: support.rpc,
    fieldHash,
    claimVkPath,
    marketView,
    datadir,
    configPath,
    fixtureDir,
    wasmPath,
    zkeyPath,
    listingVkPath,
    anchorInputs,
    buildList,
    buildTransfer,
    broadcast: support.broadcast,
    currentReplay,
    acceptedEvent: support.acceptedEvent,
  });
  const marketBuyBuilders = createMarketBuyBuilders({
    rpc: support.rpc,
    config,
    walletScript: support.walletScript,
    fundingCoins: support.fundingCoins,
    sha256,
    fieldHash,
    secret: support.secret,
    pubSchnorr,
    buildBuy,
    Transaction,
    SigHash,
    chooseUnusedBuyerKeyIndex,
    marketView,
    support,
    anchorKeyIds,
    anchorScriptForKey,
    buildAnchorPresignPsbt,
    finalize,
    currentReplay,
    acceptedEvent: support.acceptedEvent,
  });
  const transferOperations = await createMarketTransferOperations({
    listingVkPath,
    readFile,
    marketView,
    walletScript: support.walletScript,
    ensureFundingCoins: marketBuyBuilders.ensureFundingCoins,
    signBuiltDraft: marketBuyBuilders.signBuiltDraft,
    rpc: support.rpc,
    support,
    createKnownNoteSpendProof,
    configPath,
    wasmPath,
    zkeyPath,
    buildTransfer,
    pubSchnorr,
    secret: support.secret,
    currentReplay,
    config,
  });
  return {
    currentReplay,
    marketView,
    fieldHash,
    anchorScriptForKey,
    anchorKeyIds,
    ...claimListingBuilders,
    ...marketBuyBuilders,
    recoverAcceptedBuy,
    recoverBuyBySelections,
    recoverAnchorInput,
    poseidon,
    stateWithoutHeightFields,
    differingStatePaths,
    deriveBuyerOneTimeKey,
    deriveClaimNote,
    deriveMarketNote,
    ...transferOperations,
  };
}
