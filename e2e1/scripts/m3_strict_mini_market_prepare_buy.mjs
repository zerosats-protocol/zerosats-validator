import { STEP_2B_SINGLE_LISTING, STEP_2B_TWENTY_LOT_LISTING } from "./helpers/m3-price-test-reserve.mjs";
import { deriveTransferNullifier } from "../../packages/zsat-core/src/rules/transfer-rho.mjs";

export async function runMarketPrepareBuyPhase(context) {
  const {
    currentReplay,
    checkpoint,
    deriveBuyerOneTimeKey,
    deriveClaimNote,
    keyFixture,
    config,
    anchorKeyIds,
    anchorScriptForKey,
    recoverAnchorInput,
    listNote,
    recoverBuyBySelections,
    buyLots,
    walletScript,
    sha256,
    traceMemory,
  } = context;
  let replayed = await currentReplay();
  const initialRoot = replayed.result.stateRoot;
  const availableClaimNotes = [];
  const acceptedClaims = replayed.result.events
    .filter((event) => event.type === "CLAIM" && event.accepted && BigInt(event.totalValueAtomic ?? "0") > 0n)
    .sort((left, right) => left.height - right.height || left.txIndex - right.txIndex);
  traceMemory?.("prepare-buy:accepted-claims-ready", { result: replayed.result });
  for (const event of acceptedClaims) {
    const recordIds = new Set(event.records.map((record) => String(record)));
    traceMemory?.("prepare-buy:entitlements-expand-start", { result: replayed.result });
    const pendingEntitlements = [...replayed.result.ledger.pendingEntitlements.values()];
    traceMemory?.("prepare-buy:entitlements-expand-complete", { result: replayed.result });
    const credits = pendingEntitlements
      .filter((row) => recordIds.has(String(row.id)))
      .reduce((sum, row) => sum + BigInt(row.credits), 0n)
      .toString();
    const candidateKeyIndexes = [
      ...Array.from({ length: 21 }, (_, index) => 7000n + BigInt(index)),
      ...Array.from({ length: 21 }, (_, index) => 8100n + BigInt(index)),
    ];
    let matchedNote = null;
    for (const buyerKeyIndex of candidateKeyIndexes) {
      const recipient = await deriveBuyerOneTimeKey({
        seedHex: keyFixture.regtestSeedHex,
        keyIndex: buyerKeyIndex,
      });
      const noteData = await deriveClaimNote({
        txid: event.txid,
        sequence: 0,
        row: {
          oneTimeOwnerPk: recipient.buyerPk,
          valueAtomic: event.totalValueAtomic,
          credits,
        },
        config,
      });
      if (!replayed.result.state.noteCommitments.includes(noteData.commitment)) continue;
      matchedNote = {
        txid: event.txid,
        note: {
          assetId: "0",
          value: String(event.totalValueAtomic),
          valueAtomic: String(event.totalValueAtomic),
          credits,
          ownerPk: recipient.buyerPk,
          rho: noteData.rho,
          s: "0",
          commitment: noteData.commitment,
        },
        spendSecret: recipient.buyerSpendSecret,
        recordCount: event.records.length,
      };
      break;
    }
    if (!matchedNote) throw new Error(`cannot recover CLAIM note commitment for ${event.txid}`);
    const nullifier = await deriveTransferNullifier(matchedNote.spendSecret, matchedNote.note.rho);
    if (!replayed.result.ledger.spentNullifiers.has(nullifier.toString())) availableClaimNotes.push(matchedNote);
  }
  const existingListings = replayed.result.events
    .filter((event) => event.type === "LIST" && event.accepted && event.height > checkpoint.height)
    .sort((left, right) => left.height - right.height);
  const existingSingleListingCount = existingListings.filter(
    (event) => replayed.result.ledger.listings.get(event.txid)?.lots.length === 1,
  ).length;
  const missingSingleListingCount = Math.max(0, 3 - existingSingleListingCount);
  const hasTwentyLotListing = existingListings.some(
    (event) => replayed.result.ledger.listings.get(event.txid)?.lots.length === 20,
  );
  const postOpenStakeNotes = availableClaimNotes
    .filter((candidate) => BigInt(candidate.note.value) >= BigInt(config.nodes.stake_atomic_zsat))
    .slice(0, 2);
  if (postOpenStakeNotes.length !== 2) {
    throw new Error("two reserved CLAIM notes with formal minimum stake value are required for post-open STAKEs");
  }
  const listingClaimNotes = availableClaimNotes.filter((candidate) => !postOpenStakeNotes.includes(candidate));
  const requiredClaimNotes = missingSingleListingCount + (hasTwentyLotListing ? 0 : 1);
  if (listingClaimNotes.length < requiredClaimNotes) {
    throw new Error(
      `${requiredClaimNotes} unspent CLAIM notes are required for remaining market listings; ` +
        `found ${listingClaimNotes.length}`,
    );
  }
  // The listing CLAIM notes come in the order the claim phase sized them for (STEP_2B_LISTINGS): singles, then 20-lot.
  const freshNotes = listingClaimNotes.slice(0, missingSingleListingCount);
  const extraNote = hasTwentyLotListing ? null : listingClaimNotes[missingSingleListingCount];
  const listings = [];
  for (let index = 0; index < existingListings.length; index++) {
    const event = existingListings[index];
    const listing = replayed.result.ledger.listings.get(event.txid);
    const anchorScript = listing.lots[0].anchorScriptHex.toLowerCase();
    const anchorKeyId = anchorKeyIds.find((candidate) => anchorScriptForKey(candidate) === anchorScript);
    if (anchorKeyId === undefined) throw new Error("unknown seller key for recovered listing");
    const anchorSecret = recoverAnchorInput(listing, event, anchorKeyId);
    listings.push({
      txid: event.txid,
      event,
      listing,
      anchorSecret,
      grossSats: String(listing.lots[0].priceSats),
    });
  }
  const recoveredSingleListings = listings.filter((row) => row.listing.lots.length === 1).length;
  for (let index = recoveredSingleListings; index < 3; index++) {
    const row = await listNote(
      freshNotes[index - recoveredSingleListings],
      anchorKeyIds[index],
      "2b seller " + (index + 1) + " LIST",
      replayed.result,
      STEP_2B_SINGLE_LISTING.lotCount,
      STEP_2B_SINGLE_LISTING.unitPriceSats,
      STEP_2B_SINGLE_LISTING.lotShareBps,
    );
    listings.push(row);
    replayed = await currentReplay();
  }
  let twentyListing = listings.find((row) => row.listing.lots.length === 20);
  if (!twentyListing) {
    twentyListing = await listNote(
      extraNote,
      anchorKeyIds[0],
      "2b 20-lot LIST",
      replayed.result,
      STEP_2B_TWENTY_LOT_LISTING.lotCount,
      STEP_2B_TWENTY_LOT_LISTING.unitPriceSats,
      STEP_2B_TWENTY_LOT_LISTING.lotShareBps,
    );
    listings.push(twentyListing);
    replayed = await currentReplay();
  }
  let reserveListing = listings.find((row) => row.listing.lots.length === 4);
  if (!reserveListing) {
    reserveListing = await listNote(
      {
        note: twentyListing.changeNote,
        spendSecret: twentyListing.spendSecret,
      },
      anchorKeyIds[0],
      "2b reserve-lot LIST",
      replayed.result,
      4,
      500,
    );
    listings.push(reserveListing);
    replayed = await currentReplay();
  }
  const singleSelection = [{ listingTxid: reserveListing.txid, lotIndex: 0 }];
  let singleBuy = await recoverBuyBySelections(replayed.result, singleSelection);
  if (!singleBuy) {
    const executed = await buyLots(replayed.result, singleSelection, 19, "2b single-seller BUY");
    singleBuy = executed;
    replayed = executed.replay.result;
  }
  replayed = (await currentReplay()).result;
  const sellerOnlyListings = listings.filter((row) => row.listing.lots.length === 1).slice(0, 3);
  if (sellerOnlyListings.length !== 3)
    throw new Error("three distinct single-lot sellers are required for the multi-seller BUY");
  const multiSelections = sellerOnlyListings.map((row) => ({
    listingTxid: row.txid,
    lotIndex: 0,
  }));
  const payer60 = await walletScript(60);
  const payer60Binding = Buffer.from(sha256(Buffer.from(payer60.scriptHex, "hex"))).toString("hex");
  const payer60Code = replayed.ledger.referralBindings.get(payer60Binding);
  const payer60Referrer = payer60Code ? replayed.ledger.referrers.get(String(payer60Code)) : null;
  if (!payer60Code || !payer60Referrer?.eligible || !payer60Referrer.payoutScriptHex) {
    throw new Error(
      "payer key 50 is not bound to an eligible third-party referrer in replay state: " +
        JSON.stringify({
          bindingPresent: payer60Code !== undefined,
          referrerEligible: payer60Referrer?.eligible ?? false,
          payoutRegistered: Boolean(payer60Referrer?.payoutScriptHex),
          bindingCount: replayed.ledger.referralBindings.size,
          referrerCount: replayed.ledger.referrers.size,
        }),
    );
  }
  let multiBuy = await recoverBuyBySelections(replayed, multiSelections, payer60Referrer.payoutScriptHex);
  if (!multiBuy) {
    multiBuy = await buyLots(replayed, multiSelections, 60, "2b three-seller referral BUY");
    replayed = multiBuy.replay.result;
  } else {
    replayed = (await currentReplay()).result;
  }
  const twentySelections = Array.from({ length: 20 }, (_, lotIndex) => ({
    listingTxid: twentyListing.txid,
    lotIndex,
  }));
  let twentyBuy = await recoverBuyBySelections(replayed, twentySelections);
  if (!twentyBuy) {
    twentyBuy = await buyLots(replayed, twentySelections, 19, "2b 20-lot BUY");
    replayed = twentyBuy.replay.result;
  } else {
    replayed = (await currentReplay()).result;
  }
  const referralSelection = [{ listingTxid: reserveListing.txid, lotIndex: 1 }];
  let referralBuy = await recoverBuyBySelections(replayed, referralSelection, payer60Referrer.payoutScriptHex);
  if (!referralBuy) {
    referralBuy = await buyLots(replayed, referralSelection, 60, "2b third-party referral BUY");
    replayed = referralBuy.replay.result;
  } else {
    replayed = (await currentReplay()).result;
  }
  return {
    replayed,
    initialRoot,
    freshNotes,
    availableClaimNotes,
    postOpenStakeNotes,
    listings,
    extraNote,
    twentyListing,
    reserveListing,
    singleBuy,
    multiBuy,
    twentyBuy,
    referralBuy,
    payer50Referrer: payer60Referrer,
  };
}
