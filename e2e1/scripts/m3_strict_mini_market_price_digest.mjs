import { deriveTransferNullifier } from "../../packages/zsat-core/src/rules/transfer-rho.mjs";
import { createDigestPayloadBrowser } from "../src/market-payload-browser.mjs";
import { checkDownTestBurn, PRICE_TEST_OWNER_KEY_ID, priceTestClaimAtomic } from "./helpers/m3-price-test-reserve.mjs";
import { plannedCarrierOutputs, proveWithPlannedChange, sizingChangeOutput } from "./helpers/proof-carrier-change.mjs";
import { M3_STRICT_MINI_TEST_PARAMETERS as TEST } from "./m3-strict-mini-test-parameters.mjs";
export async function runMarketPriceDigestPhase(context) {
  const {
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
    finalReplay: initialReplay,
    claimNote,
    config,
    anchorKeyIds,
    listNote,
    buyLots,
    buyLotsBatch,
    support,
    nextTick,
    prevTick,
    transferableNotes,
    walletScript,
    ensureFundingCoins,
    buildDigest,
    signNodeDigest,
    broadcast,
    makeTransfer,
    stateWithoutHeightFields,
    differingStatePaths,
    ...ticketContext
  } = context;
  let finalReplay = initialReplay;
  const {
    ticketNotes,
    ticketSpendEvidence,
    invalidAnchorTransfer,
    duplicateSent,
    duplicateStateRootBefore,
    duplicateStateRootAfter,
    duplicateStateDifferences,
    duplicateEvent,
    cancelEvidence,
    step2bFinalReplay,
    raceEvidence,
    invalidListTxid,
  } = ticketContext;
  const priceConsolidationEvidence = [];
  const mergeNotesOnChain = async (left, right, label) => {
    const coins = await transferFunding(2);
    // The outputs are bound into the proof, so the wallet change is planned by the wallet before proving.
    const prove = (extraOutputs) =>
      mergeKnownNotesForTesting({
        notes: [left.note, right.note],
        spendSecrets: [left.spendSecret, right.spendSecret],
        leafCommitments: finalReplay.result.state.noteCommitments,
        configPath,
        wasmPath,
        zkeyPath,
        extraOutputs,
      });
    const proof = await proveWithPlannedChange({
      prove,
      fundingUtxo: coins[0],
      marker: { sats: config.transfer.anchor_sats, scriptHex: config.mint.p2a_marker_script },
      carrierSigningPubKeyHex: Buffer.from(pubSchnorr(secret(37))).toString("hex"),
      feeRateSatVb: 1,
      changeScriptHex: coins[0].scriptHex,
      network: config.protocol.network,
    });
    const draft = await buildTransfer({
      proofResult: proof,
      outputs: proof.outputs,
      fundingUtxos: [coins[0]],
      carrierFundingUtxo: coins[1],
      carrierSigningPubKeyHex: Buffer.from(pubSchnorr(secret(37))).toString("hex"),
      feeRateSatVb: 1,
      feeMode: "self",
      statusView: transferView(finalReplay.result, await rpc("getblockcount")),
    });
    const sent = await broadcastTransferDraft(draft, label);
    finalReplay = await currentReplay();
    const event = acceptedEvent(finalReplay.result, sent.txid, "TRANSFER");
    priceConsolidationEvidence.push({
      txid: sent.txid,
      amountAtomic: proof.outputNote.valueAtomic,
      inputsAtomic: proof.valueIn,
      accepted: event.accepted,
    });
    return {
      note: proof.outputNote,
      spendSecret: left.spendSecret,
    };
  };
  // The price notes still unspent, by the consensus TRANSFER nullifier rule.
  const unspentPriceNotes = async () => {
    const unspent = [];
    for (const candidate of transferableNotes) {
      const nullifier = await deriveTransferNullifier(candidate.spendSecret, candidate.note.rho);
      if (!finalReplay.result.ledger.spentNullifiers.has(nullifier.toString())) unspent.push(candidate);
    }
    return unspent;
  };
  const byValueDescending = (left, right) => {
    const difference = BigInt(right.note.value) - BigInt(left.note.value);
    return difference > 0n ? 1 : difference < 0n ? -1 : 0;
  };
  // Each price test claims the entitlement rows reserved for it before market open, as much as the test needs at the
  // price it lists at (m3-price-test-reserve.mjs).
  const priceClaimNote = (index, unitPriceSats, lotShareBps) =>
    claimNote(finalReplay.result, index, 50, {
      ownerKeyId: PRICE_TEST_OWNER_KEY_ID,
      minimumAtomic: priceTestClaimAtomic({
        unitPriceSats,
        minLotPriceSats: config.market.min_lot_price_sats,
        lotShareBps,
      }),
    });
  const gatherPriceInputs = async (label, firstNote, minimumCount, unitPriceSats, lotShareBps) => {
    const requiredAtomic = priceTestClaimAtomic({
      unitPriceSats,
      minLotPriceSats: config.market.min_lot_price_sats,
      lotShareBps,
      marginBps: 10_000,
    });
    const inputs = [firstNote];
    let totalAtomic = BigInt(firstNote.note.value);
    for (const candidate of (await unspentPriceNotes()).sort(byValueDescending)) {
      if (inputs.length >= minimumCount && totalAtomic >= requiredAtomic) break;
      inputs.push(candidate);
      totalAtomic += BigInt(candidate.note.value);
    }
    if (inputs.length < minimumCount) {
      throw new Error(`${label} requires ${minimumCount} unspent notes, found ${inputs.length}`);
    }
    if (totalAtomic < requiredAtomic) {
      throw new Error(`${label} needs ${requiredAtomic} atomic for three lots; the unspent notes hold ${totalAtomic}`);
    }
    return inputs;
  };
  const priceBeforeUp = finalReplay.result.ledger.currentPrice;
  const higherPrice = nextTick(priceBeforeUp);
  const highPriceInputs = await gatherPriceInputs(
    "2c next-tick LIST",
    await priceClaimNote(9, higherPrice, 10_000),
    4,
    higherPrice,
    10_000,
  );
  finalReplay = await currentReplay();
  let priceSource = highPriceInputs[0];
  for (const [index, inputNote] of highPriceInputs.slice(1).entries()) {
    priceSource = await mergeNotesOnChain(priceSource, inputNote, `2c high-price note merge ${index}`);
  }
  const higherListing = await listNote(
    priceSource,
    anchorKeyIds[0],
    "2c next-tick LIST",
    finalReplay.result,
    3,
    higherPrice,
    10000,
  );
  finalReplay = await currentReplay();
  const higherBuys = await buyLotsBatch(
    finalReplay.result,
    Array.from({ length: 3 }, (_, lotIndex) => ({ listingTxid: higherListing.txid, lotIndex })),
    19,
    "2c next-tick BUY",
  );
  finalReplay = await currentReplay();
  while ((await rpc("getblockcount")) % 6 !== 0) await support.mine(1);
  finalReplay = await currentReplay();
  const priceUpEvent = finalReplay.result.ledger.priceEvents.find(
    (row) => row.from === priceBeforeUp && row.to === higherPrice,
  );
  if (!priceUpEvent) throw new Error("market did not advance exactly one tick after the higher-price sale");
  const priceBeforeDown = finalReplay.result.ledger.currentPrice;
  const lowerPrice = prevTick(priceBeforeDown);
  checkDownTestBurn({
    marketPrice: priceBeforeDown,
    lowPriceListingShareBps: TEST.lowPriceListingShareBps,
  });
  const lowPriceClaimNote = await priceClaimNote(11, lowerPrice, TEST.lowPriceListingShareBps);
  finalReplay = await currentReplay();
  const lowPriceInputs = await gatherPriceInputs(
    "2c prev-tick LIST",
    lowPriceClaimNote,
    7,
    lowerPrice,
    TEST.lowPriceListingShareBps,
  );
  let lowPriceSource = lowPriceInputs[0];
  for (const [index, inputNote] of lowPriceInputs.slice(1).entries()) {
    lowPriceSource = await mergeNotesOnChain(lowPriceSource, inputNote, `2c low-price note merge ${index}`);
  }
  const lowerListing = await listNote(
    lowPriceSource,
    anchorKeyIds[1],
    "2c prev-tick LIST with burn",
    finalReplay.result,
    3,
    lowerPrice,
    TEST.lowPriceListingShareBps,
  );
  finalReplay = await currentReplay();
  const lowerBuys = await buyLotsBatch(
    finalReplay.result,
    Array.from({ length: 3 }, (_, lotIndex) => ({ listingTxid: lowerListing.txid, lotIndex })),
    19,
    "2c prev-tick BUY",
  );
  finalReplay = await currentReplay();
  while ((await rpc("getblockcount")) % 6 !== 0) await support.mine(1);
  finalReplay = await currentReplay();
  const priceDownEvent = finalReplay.result.ledger.priceEvents.find(
    (row) => row.from === priceBeforeDown && row.to === lowerPrice,
  );
  if (!priceDownEvent) throw new Error("market did not retreat exactly one tick after the lower-price sale");
  const priceEvidence = {
    increase: {
      txids: higherBuys.map((row) => row.txid),
      amountSats: higherBuys.reduce((sum, row) => sum + BigInt(row.grossSats), 0n).toString(),
      from: String(priceBeforeUp),
      to: String(higherPrice),
      event: priceUpEvent,
    },
    decrease: {
      txids: lowerBuys.map((row) => row.txid),
      amountSats: lowerBuys.reduce((sum, row) => sum + BigInt(row.grossSats), 0n).toString(),
      from: String(priceBeforeDown),
      to: String(lowerPrice),
      event: priceDownEvent,
      lowPriceListingTxid: lowerListing.txid,
      sellerBurnAtomic: lowerListing.sellerBurnAtomic,
    },
  };
  const digestState = await currentReplay();
  const digestHeight = digestState.chain.height;
  const digestRoot = digestState.result.stateRoots.find((row) => row.height === digestHeight)?.stateRoot;
  if (!digestRoot) throw new Error("2c DIGEST requires the current computed state root");
  const digestFundingWallet = await walletScript(19);
  const digestCarrier = config.market.p2a_marker_sats ?? config.mint.p2a_marker_sats;
  const digestMarker = {
    sats: String(digestCarrier),
    scriptHex: String(config.market.p2a_marker_script ?? config.mint.p2a_marker_script),
  };
  const digestEvidence = [];
  for (let nodeIndex = 0; nodeIndex < 3; nodeIndex++) {
    const nodeKeyId = 51 + nodeIndex;
    const nodeStake = [...digestState.result.nodeLedger.stakes.values()][nodeIndex];
    const nodeFundingCoins = await ensureFundingCoins(digestFundingWallet, 2, 19);
    const markerOutput = {
      sats: String(digestMarker.sats),
      scriptHex: String(digestMarker.scriptHex),
    };
    const deviantRoot = digestRoot === "ff".repeat(32) ? "ee".repeat(32) : "ff".repeat(32);
    const nodeRoot = nodeIndex === 2 ? deviantRoot : digestRoot;
    const fields = {
      stakeTxid: nodeStake.stakeTxid,
      height: digestHeight,
      blockHash: await rpc("getblockhash", [digestHeight]),
      stateRoot: nodeRoot,
      running_version: 1,
      signal: { V: 0, H: 0, rule_hash: "00".repeat(32) },
    };
    const sig = signNodeDigest(fields, Buffer.from(secret(nodeKeyId)).toString("hex"));
    const carrierSigningPubKeyHex = Buffer.from(pubSchnorr(secret(37))).toString("hex");
    // The DIGEST outputs are bound into its payload, so the wallet plans the change for the payload's carrier size.
    const payload = createDigestPayloadBrowser({
      ...fields,
      sig,
      digestVersion: 4,
      apiUrl: "",
      outputs: [markerOutput, sizingChangeOutput(nodeFundingCoins[0].scriptHex)],
    });
    const outputs = plannedCarrierOutputs({
      payloadHex: payload.payloadHex,
      fundingUtxo: nodeFundingCoins[0],
      marker: markerOutput,
      carrierSigningPubKeyHex,
      changeScriptHex: nodeFundingCoins[0].scriptHex,
      feeRateSatVb: 1,
      network: config.protocol.network,
    });
    const changeSats = BigInt(outputs[1]?.sats ?? 0);
    const draft = buildDigest({
      ...fields,
      sig,
      apiUrl: "",
      outputs,
      fundingUtxos: [nodeFundingCoins[0]],
      carrierFundingUtxo: nodeFundingCoins[1],
      carrierSigningPubKeyHex,
      feeRateSatVb: 1,
      statusView: { config },
    });
    // The change was planned for the sizing payload; a larger real payload would pay less than the planned fee.
    if (draft.payloadHex.length > payload.payloadHex.length)
      throw new Error("2c DIGEST payload is larger than the payload its change was planned for");
    const sent = await broadcast(draft, `2c ${nodeIndex === 2 ? "DEVIANT " : "majority "}DIGEST`, [nodeKeyId]);
    const digestReplay = await currentReplay();
    const event = acceptedEvent(digestReplay.result, sent.txid, "DIGEST");
    digestEvidence.push({
      txid: sent.txid,
      amountSats: changeSats.toString(),
      stakeTxid: nodeStake.stakeTxid,
      submittedStateRoot: nodeRoot,
      accepted: event.accepted,
    });
    finalReplay = digestReplay;
  }
  const deviantConsensus = finalReplay.result.nodeLedger.digestConsensusByHeight?.find(
    (row) => row.height === digestHeight,
  );
  if (!deviantConsensus?.deviantStakeTxids?.length)
    throw new Error("DEVIANT DIGEST did not produce a divergent root against the majority");
  const postDigestSource = (await unspentPriceNotes())[0];
  if (!postDigestSource) throw new Error("2c has no remaining note for post-DEVIANT user transfer");
  const postDigestTransfer = await makeTransfer({
    note: postDigestSource.note,
    spendSecret: postDigestSource.spendSecret,
    result: finalReplay.result,
    label: "2c user TRANSFER after DEVIANT DIGEST",
  });
  finalReplay = postDigestTransfer.after;
  const postDigestTransferEvent = acceptedEvent(finalReplay.result, postDigestTransfer.sent.txid, "TRANSFER");
  const deviantEvidence = {
    transactions: digestEvidence,
    amountSats: digestEvidence[2].amountSats,
    accepted: digestEvidence.every((row) => row.accepted),
    submittedStateRoot: digestEvidence[2].submittedStateRoot,
    computedStateRoot: digestRoot,
    deviants: deviantConsensus.deviantStakeTxids,
    majorityRoot: deviantConsensus.majorityRoot,
    postDigestUserTransfer: {
      txid: postDigestTransfer.sent.txid,
      amountAtomic: postDigestSource.note.valueAtomic,
      accepted: postDigestTransferEvent.accepted,
    },
  };
  return {
    finalReplay,
    priceConsolidationEvidence,
    priceEvidence,
    deviantEvidence,
    digestEvidence,
    digestRoot,
    deviantConsensus,
    postDigestTransfer,
    postDigestTransferEvent,
  };
}
