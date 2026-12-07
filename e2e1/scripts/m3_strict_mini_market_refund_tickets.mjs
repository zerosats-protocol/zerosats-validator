import { deriveTransferNullifier } from "../../packages/zsat-core/src/rules/transfer-rho.mjs";
import { ATOMIC_PER_ZSAT, nextTick } from "../../packages/zsat-core/src/rules/price-ticks.mjs";
import { listingBurnBps } from "../../packages/zsat-core/src/rules/market-policy.mjs";
import { satsFromBtc } from "./m3_strict_mini_market_recovery.mjs";
import { btcFromSats } from "./lib/btc-amount.mjs";
import { deriveBuyerOneTimeKeyFromSeed } from "../src/market-settlement-browser.mjs";

// The M3 BUY helper derives each buyer's one-time key from the payer's wallet seed, at key indexes counting up from
// 9000 (m3_strict_mini_market_buy.mjs). A BUY event does not name its buyer, so recovery tries these keys in order.
const M3_BUYER_KEY_INDEX_START = 9000n;
const M3_BUYER_KEY_INDEX_COUNT = 64n;

async function buyerKeyCandidates(secret, payerKeyId) {
  const seedHex = Buffer.from(secret(payerKeyId)).toString("hex");
  const candidates = [];
  for (let offset = 0n; offset < M3_BUYER_KEY_INDEX_COUNT; offset += 1n) {
    const key = await deriveBuyerOneTimeKeyFromSeed({ seedHex, keyIndex: M3_BUYER_KEY_INDEX_START + offset });
    candidates.push({ spendSecret: String(key.buyerSpendSecret), ownerPk: String(key.buyerPk) });
  }
  return candidates;
}

// Refund-ticket, single-cancel and two-lot batch-cancel LISTs are deliberately priced above the market: the source
// notes are smaller than MIN_LOT_PRICE_SATS at the market price, the seller may choose any higher tick, and each of
// these listings is cancelled right away, so the price never trades. A price above the market also carries no listing
// burn (listingBurnBps is 0 when unitPrice >= currentPrice). The consensus minimum itself is unchanged.
function minimumLotPrice(config, valueAtomic, currentPrice) {
  const minimumGrossSats = BigInt(config.market.min_lot_price_sats);
  const lotValueAtomic = BigInt(valueAtomic);
  const atomicPerZsat = BigInt(ATOMIC_PER_ZSAT);
  const requiredPrice = (minimumGrossSats * atomicPerZsat + lotValueAtomic - 1n) / lotValueAtomic;
  let unitPriceSats = nextTick(currentPrice);
  for (let attempt = 0; BigInt(unitPriceSats) < requiredPrice; attempt += 1) {
    if (attempt >= 10_000) throw new Error("no valid price tick reaches the minimum refund-ticket LIST gross");
    unitPriceSats = nextTick(unitPriceSats);
  }
  if (listingBurnBps(unitPriceSats, currentPrice) !== 0n) throw new Error("refund-ticket LIST must not carry a burn");
  return unitPriceSats;
}

export async function runMarketRefundTicketPhase(context) {
  const {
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
    deriveMarketNote,
    config,
    fieldHash,
    transferFunding,
    stateWithoutHeightFields,
    buildTransfer,
    broadcastTransferDraft,
    transferView,
    differingStatePaths,
  } = context;
  let { finalReplay } = context;
  const cancelEvidence = [];
  const step2bFinalReplay = finalReplay;
  const currentReserveListing = finalReplay.result.ledger.listings.get(reserveListing.txid);
  const openReserveLots = currentReserveListing.lots.filter((lot) => lot.status === "open").map((lot) => lot.lotIndex);
  if (openReserveLots.length >= 2) {
    const wallet = await walletScript(19);
    const [fundingUtxo] = await ensureFundingCoins(wallet, 1, 19);
    const cancelDraft = buildCancel({
      selectedLots: openReserveLots.slice(0, 2).map((lotIndex) => ({
        listingTxid: reserveListing.txid,
        lotIndex,
      })),
      fundingUtxo,
      carrierSigningPubKeyHex: Buffer.from(pubSchnorr(secret(37))).toString("hex"),
      anchorSigningPubKeyHex: Buffer.from(pubSchnorr(secret(anchorKeyIds[0]))).toString("hex"),
      feeRateSatVb: 1,
      statusView: marketView(finalReplay.result, await rpc("getblockcount")),
    });
    const canceled = await broadcast(cancelDraft, "2c batch CANCEL", [anchorKeyIds[0]]);
    const canceledEvent = acceptedEvent((await currentReplay()).result, canceled.txid, "CANCEL");
    cancelEvidence.push({
      txid: canceled.txid,
      amountSats: cancelDraft.outputs
        .filter((row) => row.role === "anchor-refund")
        .reduce((sum, row) => sum + BigInt(row.amountSats), 0n)
        .toString(),
      lotIndexes: openReserveLots.slice(0, 2),
      accepted: canceledEvent.accepted,
    });
    finalReplay = await currentReplay();
  }
  const transferableNotes = [];
  // Payer wallets of the 2b BUYs; their seeds derive the buyers' one-time keys.
  const historicalBuyerKeys = [19, 50];
  const priorBuys = previous2bReport.buys.length
    ? previous2bReport.buys
    : [singleBuy, multiBuy, twentyBuy, referralBuy];
  const buyerKeys = [];
  for (const payerKeyId of new Set(historicalBuyerKeys))
    buyerKeys.push(...(await buyerKeyCandidates(secret, payerKeyId)));
  for (const buy of priorBuys) {
    const boughtLots = finalReplay.result.events.filter(
      (event) => event.type === "BUY" && event.accepted && event.txid === buy.txid,
    );
    for (const event of boughtLots) {
      const listing = finalReplay.result.ledger.listings.get(event.listingId);
      const lot = listing?.lots.find((row) => row.lotIndex === event.lotIndex);
      if (!listing || !lot) continue;
      let recovered = null;
      for (const candidate of buyerKeys) {
        const note = await deriveMarketNote({
          txid: event.txid,
          lotIndex: event.lotIndex,
          valueAtomic: lot.valueAtomic,
          ownerPk: candidate.ownerPk,
          domain: config.market.buy_rho_domain,
          listingTxid: listing.id,
        });
        if (String(lot.noteCommitment) === String(note.commitment)) {
          recovered = { note, spendSecret: candidate.spendSecret };
          break;
        }
      }
      if (recovered === null) continue;
      const nullifier = await deriveTransferNullifier(recovered.spendSecret, recovered.note.rho);
      if (finalReplay.result.ledger.spentNullifiers.has(nullifier.toString())) continue;
      transferableNotes.push({
        note: {
          ...recovered.note,
          s: "0",
          value: recovered.note.valueAtomic,
        },
        spendSecret: recovered.spendSecret,
      });
    }
  }
  if (transferableNotes.length < 4)
    throw new Error("2c could not recover three unspent buyer notes from accepted 2b BUY events");
  const ticketListings = [];
  for (let index = 0; index < 2; index++) {
    const source = transferableNotes[index];
    const refundTicketPrice = minimumLotPrice(config, source.note.valueAtomic, finalReplay.result.ledger.currentPrice);
    const row = await listNote(
      source,
      anchorKeyIds[index],
      `2c refund-ticket LIST ${index}`,
      finalReplay.result,
      1,
      refundTicketPrice,
      10000,
    );
    ticketListings.push({ ...row, anchorKeyId: anchorKeyIds[index] });
    finalReplay = await currentReplay();
  }
  const singleCancelPrice = minimumLotPrice(
    config,
    transferableNotes[3].note.valueAtomic,
    finalReplay.result.ledger.currentPrice,
  );
  const singleCancelListing = await listNote(
    transferableNotes[3],
    anchorKeyIds[2],
    "2c single-cancel LIST",
    finalReplay.result,
    1,
    singleCancelPrice,
    10000,
  );
  finalReplay = await currentReplay();
  const singleCancelWallet = await walletScript(19);
  const [singleCancelFunding] = await ensureFundingCoins(singleCancelWallet, 1, 19);
  const singleCancelDraft = buildCancel({
    selectedLots: [{ listingTxid: singleCancelListing.txid, lotIndex: 0 }],
    fundingUtxo: singleCancelFunding,
    carrierSigningPubKeyHex: Buffer.from(pubSchnorr(secret(37))).toString("hex"),
    anchorSigningPubKeyHex: Buffer.from(pubSchnorr(secret(anchorKeyIds[2]))).toString("hex"),
    feeRateSatVb: 1,
    statusView: marketView(finalReplay.result, await rpc("getblockcount")),
  });
  const singleCanceled = await broadcast(singleCancelDraft, "2c single CANCEL", [anchorKeyIds[2]]);
  finalReplay = await currentReplay();
  const singleCancelEvent = acceptedEvent(finalReplay.result, singleCanceled.txid, "CANCEL");
  cancelEvidence.push({
    txid: singleCanceled.txid,
    amountSats: singleCancelDraft.outputs
      .filter((row) => row.role === "anchor-refund")
      .reduce((sum, row) => sum + BigInt(row.amountSats), 0n)
      .toString(),
    lotIndexes: [0],
    accepted: singleCancelEvent.accepted,
  });
  // Two lots split the note evenly, so each lot must reach the minimum on its own half.
  const batchCancelPrice = minimumLotPrice(
    config,
    BigInt(transferableNotes[4].note.valueAtomic) / 2n,
    finalReplay.result.ledger.currentPrice,
  );
  const batchCancelListing = await listNote(
    transferableNotes[4],
    anchorKeyIds[0],
    "2c two-lot batch-cancel LIST",
    finalReplay.result,
    2,
    batchCancelPrice,
    10000,
  );
  finalReplay = await currentReplay();
  const batchCancelWallet = await walletScript(19);
  const [batchCancelFunding] = await ensureFundingCoins(batchCancelWallet, 1, 19);
  const batchCancelDraft = buildCancel({
    selectedLots: [0, 1].map((lotIndex) => ({
      listingTxid: batchCancelListing.txid,
      lotIndex,
    })),
    fundingUtxo: batchCancelFunding,
    carrierSigningPubKeyHex: Buffer.from(pubSchnorr(secret(37))).toString("hex"),
    anchorSigningPubKeyHex: Buffer.from(pubSchnorr(secret(anchorKeyIds[0]))).toString("hex"),
    feeRateSatVb: 1,
    statusView: marketView(finalReplay.result, await rpc("getblockcount")),
  });
  const batchCanceled = await broadcast(batchCancelDraft, "2c batch CANCEL", [anchorKeyIds[0]]);
  finalReplay = await currentReplay();
  const batchCancelEvent = acceptedEvent(finalReplay.result, batchCanceled.txid, "CANCEL");
  cancelEvidence.push({
    txid: batchCanceled.txid,
    amountSats: batchCancelDraft.outputs
      .filter((row) => row.role === "anchor-refund")
      .reduce((sum, row) => sum + BigInt(row.amountSats), 0n)
      .toString(),
    listingTxid: batchCancelListing.txid,
    lotIndexes: [0, 1],
    accepted: batchCancelEvent.accepted,
  });
  const refundSource = transferableNotes[2];
  const invalidAnchorTransfer = await makeTransfer({
    note: refundSource.note,
    spendSecret: refundSource.spendSecret,
    result: finalReplay.result,
    anchorRows: ticketListings.map((row) => ({
      listing: row.listing,
      lotIndex: 0,
      anchorKeyId: row.anchorKeyId,
    })),
    label: "2c TRANSFER spends two listing anchors",
  });
  const anchorRefundEvents = invalidAnchorTransfer.after.result.events.filter(
    (row) => row.txid === invalidAnchorTransfer.sent.txid && row.type === "UNKNOWN" && row.noteCommitment,
  );
  if (anchorRefundEvents.length !== 2) throw new Error("TRANSFER anchor spend did not refund both listing lots");
  const ticketNotes = [];
  for (const row of anchorRefundEvents) {
    const listingRow = ticketListings.find((candidate) => candidate.txid === row.listingId);
    if (!listingRow) throw new Error("refund event has no matching listing terms");
    const note = await deriveMarketNote({
      txid: row.txid,
      lotIndex: row.lotIndex,
      valueAtomic: row.valueAtomic,
      ownerPk: listingRow.listing.sellerRefundPk,
      domain: config.market.refund_rho_domain,
      listingTxid: listingRow.txid,
    });
    if (String(note.commitment) !== String(row.noteCommitment))
      throw new Error("recovered refund ticket commitment differs from replay");
    ticketNotes.push({
      note,
      spendSecret: listingRow.refundTerms.spendSecret,
      listingTxid: listingRow.txid,
    });
  }
  if (ticketNotes.length !== 2 || ticketNotes[0].note.commitment === ticketNotes[1].note.commitment)
    throw new Error("same-index refund ticket commitments were not distinct");
  const ticketSpendEvidence = [];
  const ticketSpendProofs = [];
  let repeatedProof;
  let repeatedFundingSats;
  for (let index = 0; index < ticketNotes.length; index++) {
    const ticket = ticketNotes[index];
    if (fieldHash(BigInt(ticket.spendSecret)) !== String(ticket.note.ownerPk)) {
      throw new Error(`2c refund ticket ${index} spend key does not match its public owner for ${ticket.listingTxid}`);
    }
    const current = await currentReplay();
    const transfer = await makeTransfer({
      note: ticket.note,
      spendSecret: ticket.spendSecret,
      result: current.result,
      label: `2c refund ticket TRANSFER ${index}`,
    });
    const accepted = acceptedEvent(transfer.after.result, transfer.sent.txid, "TRANSFER");
    ticketSpendEvidence.push({
      txid: transfer.sent.txid,
      listingTxid: ticket.listingTxid,
      amountAtomic: ticket.note.valueAtomic,
      accepted: accepted.accepted,
      nullifiers: transfer.proof.nullifiers,
    });
    ticketSpendProofs.push(transfer.proof);
    if (index === 0) {
      repeatedProof = transfer.proof;
      repeatedFundingSats = BigInt(transfer.fundingCoin.amountSats);
    }
    finalReplay = transfer.after;
  }
  // The repeated proof binds the first TRANSFER's wallet change, so the repeat is funded by a coin of exactly the same
  // amount; any other coin would leave the difference as fee, which the wallet refuses above its construction limit.
  const duplicateWallet = await walletScript(19);
  const exactAmountBtc = btcFromSats(repeatedFundingSats);
  const exactTxid = await rpc("sendtoaddress", [duplicateWallet.address, exactAmountBtc], "z1-mini");
  // Core runs with -walletbroadcast=0, so the wallet only records the payment: relay it, then mine it.
  const exactRecord = await rpc("gettransaction", [exactTxid, true, true], "z1-mini");
  await rpc("sendrawtransaction", [exactRecord.hex]);
  await rpc("generatetoaddress", [1, duplicateWallet.address]);
  const exactTx = exactRecord.decoded;
  const exactOutput = exactTx.vout.find(
    (output) =>
      output.scriptPubKey.hex.toLowerCase() === duplicateWallet.scriptHex.toLowerCase() &&
      BigInt(satsFromBtc(output.value)) === repeatedFundingSats,
  );
  if (!exactOutput) throw new Error("2c repeated TRANSFER funding coin was not created");
  const duplicateCarrier = (await transferFunding(3)).find(
    (coin) => !(coin.txid === exactTxid && coin.index === exactOutput.n),
  );
  const duplicateFunding = [
    {
      txid: exactTxid,
      index: exactOutput.n,
      scriptHex: exactOutput.scriptPubKey.hex,
      amountSats: repeatedFundingSats.toString(),
    },
    duplicateCarrier,
  ];
  const duplicateStateBefore = stateWithoutHeightFields({
    state: finalReplay.result.state,
    ledger: finalReplay.result.ledger,
    nodeLedger: finalReplay.result.nodeLedger,
  });
  const duplicateStateRootBefore = finalReplay.result.stateRoot;
  const duplicateDraft = await buildTransfer({
    proofResult: repeatedProof,
    outputs: repeatedProof.outputs,
    fundingUtxos: [duplicateFunding[0]],
    carrierFundingUtxo: duplicateFunding[1],
    carrierSigningPubKeyHex: Buffer.from(pubSchnorr(secret(37))).toString("hex"),
    feeRateSatVb: 1,
    feeMode: "self",
    statusView: transferView(finalReplay.result, await rpc("getblockcount")),
  });
  const duplicateSent = await broadcastTransferDraft(duplicateDraft, "2c repeated TRANSFER nullifier");
  finalReplay = await currentReplay();
  const duplicateStateAfter = stateWithoutHeightFields({
    state: finalReplay.result.state,
    ledger: finalReplay.result.ledger,
    nodeLedger: finalReplay.result.nodeLedger,
  });
  const duplicateStateDifferences = differingStatePaths(duplicateStateBefore, duplicateStateAfter);
  const duplicateStateRootAfter = finalReplay.result.stateRoot;
  const duplicateEvent = finalReplay.result.events.find((row) => row.txid === duplicateSent.txid);
  if (
    duplicateEvent?.type !== "TRANSFER" ||
    duplicateEvent.accepted ||
    duplicateEvent.reason !== "TRANSFER reuses a spent note nullifier"
  ) {
    throw new Error("duplicate TRANSFER nullifier was not rejected with the expected reason");
  }
  if (duplicateStateDifferences.length !== 0) {
    throw new Error(`rejected duplicate nullifier changed ZSAT state: ${duplicateStateDifferences.join(", ")}`);
  }
  return {
    finalReplay,
    cancelEvidence,
    step2bFinalReplay,
    transferableNotes,
    ticketListings,
    ticketNotes,
    ticketSpendEvidence,
    ticketSpendProofs,
    repeatedProof,
    invalidAnchorTransfer,
    duplicateSent,
    duplicateStateRootBefore,
    duplicateStateRootAfter,
    duplicateStateDifferences,
    duplicateEvent,
  };
}
