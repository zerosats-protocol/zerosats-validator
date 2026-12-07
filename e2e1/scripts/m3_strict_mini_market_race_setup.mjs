import { carrierWitnessBytes as estimateCarrierWitnessBytes } from "../wallet-api/proof-carrier.mjs";
import { STEP_2B_SINGLE_LISTING } from "./helpers/m3-price-test-reserve.mjs";
import { planFunding } from "../wallet-api/index.mjs";
import { payloadCarrier } from "../wallet-api/shared.mjs";
import { bytesHex, createDigestPayloadBrowser } from "../src/market-payload-browser.mjs";
import { deriveTransferNullifier } from "../../packages/zsat-core/src/rules/transfer-rho.mjs";

async function findUnspentClaimNote(result, candidates) {
  for (const candidate of candidates) {
    if (!result.state.noteCommitments.includes(candidate.note.commitment)) continue;
    const nullifier = await deriveTransferNullifier(candidate.spendSecret, candidate.note.rho);
    if (!result.ledger.spentNullifiers.has(nullifier.toString())) return candidate;
  }
  return null;
}

export async function runMarketRaceAndTransferSetup(context) {
  const {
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
  } = context;
  let { replayed } = context;
  for (let nodeIndex = 0; nodeIndex < 3; nodeIndex++) {
    const digestState = await currentReplay();
    const height = digestState.chain.height;
    const stateRootAtHeight = digestState.result.stateRoots.find((row) => row.height === height)?.stateRoot;
    if (!stateRootAtHeight) throw new Error("replay omitted the current root needed for DIGEST refresh");
    const [fundingUtxo, carrierFundingUtxo] = await fundingCoins((await walletScript(19)).scriptHex, 2);
    const fields = {
      stakeTxid: [...digestState.result.nodeLedger.stakes.values()][nodeIndex].stakeTxid,
      height,
      blockHash: await rpc("getblockhash", [height]),
      stateRoot: stateRootAtHeight,
      running_version: 1,
      signal: { V: 0, H: 0, rule_hash: "00".repeat(32) },
    };
    const nodeSecret = secret(51 + nodeIndex);
    const carrierSigningPubKeyHex = Buffer.from(pubSchnorr(secret(37))).toString("hex");
    const carrierValue = BigInt(config.market.carrier_commit_sats ?? 50_000);
    const markerOutput = {
      sats: String(config.market.p2a_marker_sats ?? config.mint.p2a_marker_sats),
      scriptHex: String(config.market.p2a_marker_script ?? config.mint.p2a_marker_script),
    };
    const createDigestDraft = (outputs) =>
      buildDigest({
        ...fields,
        sig: signNodeDigest(fields, Buffer.from(nodeSecret).toString("hex")),
        outputs,
        fundingUtxos: [fundingUtxo],
        carrierFundingUtxo,
        carrierSigningPubKeyHex,
        feeRateSatVb: 1,
        statusView: { config },
      });
    const planOutputs = (carrierScriptHex, carrierWitnessBytes) => {
      const fundingPlan = planFunding({
        fundingUtxos: [],
        requiredInputs: [
          {
            txid: fundingUtxo.txid,
            index: fundingUtxo.index,
            witnessUtxo: { scriptHex: fundingUtxo.scriptHex, amountSats: fundingUtxo.amountSats },
            estimatedWitnessBytes: 109,
          },
          {
            txid: "00".repeat(32),
            index: 0,
            witnessUtxo: { scriptHex: carrierScriptHex, amountSats: carrierValue.toString() },
            estimatedWitnessBytes: carrierWitnessBytes,
          },
        ],
        outputs: [markerOutput],
        changeScriptHex: fundingUtxo.scriptHex,
        feeRateSatVb: 1,
        network: config.protocol.network,
      });
      return fundingPlan.outputs.map((output) => ({ sats: output.amountSats, scriptHex: output.scriptHex }));
    };
    let outputs = planOutputs(`5120${carrierSigningPubKeyHex}`, 67);
    let outputsConverged = false;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const payload = createDigestPayloadBrowser({
        ...fields,
        sig: signNodeDigest(fields, Buffer.from(nodeSecret).toString("hex")),
        digestVersion: 4,
        apiUrl: "",
        outputs,
      });
      const carrier = payloadCarrier(payload.payloadHex, carrierSigningPubKeyHex);
      const carrierWitnessBytes = estimateCarrierWitnessBytes(carrier, payload.payloadHex);
      const plannedOutputs = planOutputs(bytesHex(carrier.script), carrierWitnessBytes);
      if (JSON.stringify(plannedOutputs) === JSON.stringify(outputs)) {
        outputsConverged = true;
        break;
      }
      outputs = plannedOutputs;
    }
    if (!outputsConverged) throw new Error("DIGEST output funding plan did not converge");
    const digestDraft = createDigestDraft(outputs);
    await broadcast(digestDraft, "2b refresh DIGEST " + nodeIndex);
  }
  const beforeInvalidList = await currentReplay();
  let invalidListEvent = beforeInvalidList.result.events.find(
    (event) =>
      event.type === "LIST" &&
      !event.accepted &&
      /minimum lot price|below the minimum/i.test(String(event.reason ?? event.rejectReason ?? event.error ?? "")),
  );
  let invalidListTxid = invalidListEvent?.txid;
  let lowPriceStateRootBefore;
  let lowPriceStateRootAfter;
  let lowPriceComparableBefore;
  let lowPriceComparableAfter;
  if (invalidListEvent) {
    const beforeRejectedBlock = await replay(
      beforeInvalidList.chain.files.slice(0, invalidListEvent.height),
      config,
      testConfiguration,
    );
    const afterRejectedBlock = await replay(
      beforeInvalidList.chain.files.slice(0, invalidListEvent.height + 1),
      config,
      testConfiguration,
    );
    lowPriceStateRootBefore = beforeRejectedBlock.stateRoot;
    lowPriceStateRootAfter = afterRejectedBlock.stateRoot;
    lowPriceComparableBefore = beforeRejectedBlock;
    lowPriceComparableAfter = afterRejectedBlock;
  } else {
    const lowPriceWallet = await walletScript(19);
    const lowPriceCoins = await ensureFundingCoins(lowPriceWallet, 2, 19);
    const currentHeight = await rpc("getblockcount");
    if ((currentHeight + 2) % 6 === 0) await support.mine(1);
    const txBuildState = await currentReplay();
    const lowPriceNodeScript = beforeInvalidList.result.nodeLedger.stakes.values().next().value.nodePayoutScriptHex;
    const invalidList = buildListingUnderMinimumForTesting({
      fundingUtxo: lowPriceCoins[0],
      carrierFundingUtxo: lowPriceCoins[1],
      ownerWallet: lowPriceWallet,
      fundingSecret: secret(19),
      carrierSecret: secret(37),
      anchorSecret: secret(58),
      carrierValueSats: "50000",
      nodePayoutScriptHex: lowPriceNodeScript,
      noteRoot: txBuildState.result.ledger.noteTreeRoot,
      refHeight: txBuildState.result.ledger.priceHistory.at(-1).height,
      currentPrice: txBuildState.result.ledger.priceHistory.at(-1).price,
    });
    await rpc("sendrawtransaction", [invalidList.raws[0].rawTransactionHex]);
    await support.mine(1);
    await rpc("sendrawtransaction", [invalidList.raws[1].rawTransactionHex]);
    await support.mine(1);
    const afterInvalidList = await currentReplay();
    invalidListEvent = afterInvalidList.result.events.find((event) => event.txid === invalidList.raws[1].txid);
    invalidListTxid = invalidList.raws[1].txid;
    const beforeRejectedBlock = await replay(
      afterInvalidList.chain.files.slice(0, invalidListEvent.height),
      config,
      testConfiguration,
    );
    const afterRejectedBlock = await replay(
      afterInvalidList.chain.files.slice(0, invalidListEvent.height + 1),
      config,
      testConfiguration,
    );
    lowPriceStateRootBefore = beforeRejectedBlock.stateRoot;
    lowPriceStateRootAfter = afterRejectedBlock.stateRoot;
    lowPriceComparableBefore = beforeRejectedBlock;
    lowPriceComparableAfter = afterRejectedBlock;
    replayed = afterInvalidList.result;
  }
  if (!invalidListEvent || invalidListEvent.accepted) throw new Error("99,999-sat LIST was not rejected during replay");
  if (!lowPriceComparableBefore || !lowPriceComparableAfter) {
    const beforeRejectedBlock = await replay(
      beforeInvalidList.chain.files.slice(0, invalidListEvent.height),
      config,
      testConfiguration,
    );
    const afterRejectedBlock = await replay(
      beforeInvalidList.chain.files.slice(0, invalidListEvent.height + 1),
      config,
      testConfiguration,
    );
    lowPriceComparableBefore = beforeRejectedBlock;
    lowPriceComparableAfter = afterRejectedBlock;
  }
  const lowPriceComparableStateBefore = JSON.stringify(
    stateWithoutHeightFields({
      state: lowPriceComparableBefore.state,
      ledger: lowPriceComparableBefore.ledger,
      nodeLedger: lowPriceComparableBefore.nodeLedger,
    }),
  );
  const lowPriceComparableStateAfter = JSON.stringify(
    stateWithoutHeightFields({
      state: lowPriceComparableAfter.state,
      ledger: lowPriceComparableAfter.ledger,
      nodeLedger: lowPriceComparableAfter.nodeLedger,
    }),
  );
  if (lowPriceComparableStateBefore !== lowPriceComparableStateAfter)
    throw new Error(
      "rejected 99,999-sat LIST changed non-height replay state: " +
        JSON.stringify(
          differingStatePaths(
            stateWithoutHeightFields({
              state: lowPriceComparableBefore.state,
              ledger: lowPriceComparableBefore.ledger,
              nodeLedger: lowPriceComparableBefore.nodeLedger,
            }),
            stateWithoutHeightFields({
              state: lowPriceComparableAfter.state,
              ledger: lowPriceComparableAfter.ledger,
              nodeLedger: lowPriceComparableAfter.nodeLedger,
            }),
          ),
        ),
    );
  replayed = (await currentReplay()).result;
  let raceEvidence;
  let finalReplay;
  const recordedRace = previous2bReport.race;
  if (recordedRace?.blockHash && recordedRace?.winnerTxid && recordedRace?.loserTxid) {
    const raceState = await currentReplay();
    const confirmedWinner = acceptedEvent(raceState.result, recordedRace.winnerTxid, "BUY");
    const recordedBlock = await rpc("getblock", [recordedRace.blockHash, 2]);
    if (!recordedBlock.tx.some((row) => row.txid === recordedRace.winnerTxid))
      throw new Error("recorded same-interval race block does not contain its winner");
    if (recordedBlock.tx.some((row) => row.txid === recordedRace.loserTxid))
      throw new Error("recorded same-interval race block contains its loser");
    const confirmedWinnerTx = await rpc("getrawtransaction", [recordedRace.winnerTxid, true]);
    const winnerAnchorSpendCount = confirmedWinnerTx.vin.filter(
      (input) =>
        input.txid === recordedRace.sharedAnchorOutpoint.txid && input.vout === recordedRace.sharedAnchorOutpoint.vout,
    ).length;
    if (winnerAnchorSpendCount !== 1)
      throw new Error("recorded race winner did not spend its shared anchor exactly once");
    raceEvidence = {
      ...recordedRace,
      height: confirmedWinner.height,
      winnerReplayAccepted: true,
      winnerOnChainAnchorSpendCount: winnerAnchorSpendCount,
      blockTxids: recordedBlock.tx.map((row) => row.txid),
    };
    finalReplay = raceState;
  } else {
    let raceListing;
    const anchor58Script = anchorScriptForKey(58).toLowerCase();
    const reusableRaceEvent = [...replayed.events].reverse().find((event) => {
      if (event.type !== "LIST" || !event.accepted) return false;
      const listing = replayed.ledger.listings.get(event.txid);
      const hasOpenLot = listing?.lots.length === 1 && listing.lots[0].anchorScriptHex.toLowerCase() === anchor58Script;
      const alreadyBought = replayed.events.some(
        (trade) => trade.type === "BUY" && trade.accepted && trade.listingId === event.txid && trade.lotIndex === 0,
      );
      return hasOpenLot && !alreadyBought;
    });
    if (reusableRaceEvent) {
      const listing = replayed.ledger.listings.get(reusableRaceEvent.txid);
      const recoveredAnchorSecret = recoverAnchorInput(listing, reusableRaceEvent, 58);
      raceListing = {
        txid: reusableRaceEvent.txid,
        event: reusableRaceEvent,
        listing,
        anchorSecret: recoveredAnchorSecret,
      };
    } else {
      const reusableClaimNote = await findUnspentClaimNote(replayed, availableClaimNotes);
      const raceNote = reusableClaimNote ?? (await claimNote(replayed, 4));
      replayed = (await currentReplay()).result;
      raceListing = await listNote(
        raceNote,
        58,
        "2b same-interval race LIST",
        replayed,
        STEP_2B_SINGLE_LISTING.lotCount,
        STEP_2B_SINGLE_LISTING.unitPriceSats,
        STEP_2B_SINGLE_LISTING.lotShareBps,
      );
      listings.push(raceListing);
      replayed = (await currentReplay()).result;
    }
    const raceState = await currentReplay();
    const raceSelections = [{ listingTxid: raceListing.txid, lotIndex: 0 }];
    const ownerWallet = await walletScript(19);
    const ownerCoins = await ensureFundingCoins(ownerWallet, 6, 19);
    const winnerCandidate = await buildBuyDraft(
      raceState.result,
      raceSelections,
      19,
      {
        buyerUtxos: [ownerCoins[0], ownerCoins[1]],
        carrierFundingUtxo: ownerCoins[2],
      },
      2,
    );
    const loserCandidate = await buildBuyDraft(raceState.result, raceSelections, 50, {
      buyerUtxos: [ownerCoins[3], ownerCoins[4]],
      carrierFundingUtxo: ownerCoins[5],
    });
    const winnerRaw = signBuiltDraft(winnerCandidate.draft, [19]);
    const loserRaw = signBuiltDraft(loserCandidate.draft, [50]);
    for (const raw of [winnerRaw[0], loserRaw[0]]) await rpc("sendrawtransaction", [raw.rawTransactionHex]);
    await support.mine(1);
    await rpc("sendrawtransaction", [winnerRaw[1].rawTransactionHex]);
    const winnerDecoded = await rpc("decoderawtransaction", [winnerRaw[1].rawTransactionHex]);
    const loserDecoded = await rpc("decoderawtransaction", [loserRaw[1].rawTransactionHex]);
    const expectedAnchor = raceState.result.ledger.listings.get(raceListing.txid).lots[0].anchorOutpoint;
    const spendsExpectedAnchor = (decoded) =>
      decoded.vin.some((input) => input.txid === expectedAnchor.txid && input.vout === expectedAnchor.vout);
    if (!spendsExpectedAnchor(winnerDecoded) || !spendsExpectedAnchor(loserDecoded)) {
      throw new Error(
        "same-interval candidates do not both spend the same anchor: " +
          JSON.stringify({
            expectedAnchor,
            winnerInputs: winnerDecoded.vin.map((input) => ({
              txid: input.txid,
              vout: input.vout,
              sequence: input.sequence,
            })),
            loserInputs: loserDecoded.vin.map((input) => ({
              txid: input.txid,
              vout: input.vout,
              sequence: input.sequence,
            })),
          }),
      );
    }
    let coreRejectReason;
    try {
      await rpc("sendrawtransaction", [loserRaw[1].rawTransactionHex]);
      const mempool = await rpc("getrawmempool");
      throw new Error(
        "same-interval race loser was unexpectedly accepted by Core: " +
          JSON.stringify({
            winnerTxid: winnerRaw[1].txid,
            loserTxid: loserRaw[1].txid,
            winnerInMempool: mempool.includes(winnerRaw[1].txid),
            loserInMempool: mempool.includes(loserRaw[1].txid),
            winnerSequence: winnerDecoded.vin.map((input) => input.sequence),
            loserSequence: loserDecoded.vin.map((input) => input.sequence),
          }),
      );
    } catch (error) {
      if (String(error.message).includes("unexpectedly accepted")) throw error;
      coreRejectReason = String(error.message);
      if (
        !/txn-mempool-conflict|missing-inputs|mempool conflict|insufficient fee|rejecting replacement/i.test(
          coreRejectReason,
        )
      )
        throw error;
    }
    await support.mine(1);
    const raceBlockHash = await rpc("getbestblockhash");
    const raceBlock = await rpc("getblock", [raceBlockHash, 2]);
    if (!raceBlock.tx.some((row) => row.txid === winnerRaw[1].txid)) throw new Error("race block omitted BUY winner");
    if (raceBlock.tx.some((row) => row.txid === loserRaw[1].txid)) throw new Error("race block included BUY loser");
    finalReplay = await currentReplay();
    const winnerEvent = acceptedEvent(finalReplay.result, winnerRaw[1].txid, "BUY");
    const raceLot = raceState.result.ledger.listings.get(raceListing.txid).lots[0];
    const winnerTx = await rpc("getrawtransaction", [winnerRaw[1].txid, true]);
    const anchorSpendCount = winnerTx.vin.filter(
      (input) => input.txid === raceLot.anchorOutpoint.txid && input.vout === raceLot.anchorOutpoint.vout,
    ).length;
    if (anchorSpendCount !== 1) throw new Error("race winner anchor spend count was not exactly one");
    raceEvidence = {
      height: winnerEvent.height,
      sharedAnchorOutpoint: raceLot.anchorOutpoint,
      winnerTxid: winnerRaw[1].txid,
      winnerAccepted: winnerEvent.accepted,
      loserTxid: loserRaw[1].txid,
      coreRejected: true,
      coreRejectReason,
      blockHash: raceBlockHash,
      blockTxids: raceBlock.tx.map((row) => row.txid),
      winnerReplayAccepted: true,
      winnerOnChainAnchorSpendCount: anchorSpendCount,
    };
  }
  return {
    replayed,
    finalReplay,
    invalidListEvent,
    invalidListTxid,
    lowPriceStateRootBefore,
    lowPriceStateRootAfter,
    raceEvidence,
    transferView,
    transferFunding,
    broadcastTransferDraft,
    makeTransfer,
  };
}
