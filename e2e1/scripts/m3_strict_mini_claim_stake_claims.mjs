import { buildClaim, prepareClaim } from "../wallet-api/index.mjs";
import { regtestRuleState } from "./lib/regtest-rule-state.mjs";
import { deriveBuyerOneTimeKey } from "../src/market-settlement.mjs";
import { deriveClaimNote } from "../src/claim-verifier.mjs";
import { createClaimOwnerProof } from "../src/claim-owner-proof.mjs";
import { chooseUnusedBuyerKeyIndex } from "../src/buyer-index-wallet.mjs";
import { marketOpeningPrice } from "../../packages/zsat-core/src/state/market-state.mjs";
import { priceTestClaimAtomic, priceTestReserve, STEP_2B_LISTINGS } from "./helpers/m3-price-test-reserve.mjs";
import { M3_STRICT_MINI_TEST_PARAMETERS as TEST } from "./m3-strict-mini-test-parameters.mjs";
import {
  keyFixture,
  rpc,
  fundingCoins,
  broadcast,
  snapshot,
  replay,
  acceptedEvent,
} from "./m3_strict_mini_claim_stake_support.mjs";

const MAX_MARKET_RECORDS_PER_CLAIM = 8;

/**
 * How the no-referrer owner's entitlements are claimed before market open: the 48 largest fund the pre-open STAKEs,
 * the next rows make the two post-open STAKE notes; the largest remaining rows worth the step-2c price-test
 * reservation stay unclaimed for the 2c CLAIMs; then one CLAIM per step-2b LIST, each just large enough, and the rest
 * in CLAIMs of up to 8 records. Refuses at once when
 * the entitlements cannot cover it all.
 */
export function planClaimGroups({ config, mintState, noReferrerOwnerId, ownerSecrets }) {
  const ownerRows = mintState.pendingEntitlements.filter(
    (row) => row.ownerId === String(noReferrerOwnerId) && ownerSecrets.has(row.ownerId) && !row.claimed,
  );
  if (ownerRows.length < 50) throw new Error(`only ${ownerRows.length} recoverable no-referrer records are available`);
  ownerRows.sort((left, right) => {
    const valueDifference = BigInt(right.valueAtomic) - BigInt(left.valueAtomic);
    if (valueDifference !== 0n) return valueDifference > 0n ? 1 : -1;
    return left.id.localeCompare(right.id);
  });
  const claimGroups = [];
  const stakeFundingRows = ownerRows.slice(0, 48);
  if (stakeFundingRows.length > 0) claimGroups.push(stakeFundingRows);
  const marketFundingRows = ownerRows.slice(stakeFundingRows.length);
  const postOpenStakeGroups = [];
  let marketRowOffset = 0;
  const formalStakeAtomic = BigInt(config.nodes.stake_atomic_zsat);
  for (let stakeIndex = 0; stakeIndex < 2; stakeIndex += 1) {
    const rows = [];
    let accumulatedAtomic = 0n;
    while (marketRowOffset < marketFundingRows.length && accumulatedAtomic < formalStakeAtomic) {
      const row = marketFundingRows[marketRowOffset];
      rows.push(row);
      accumulatedAtomic += BigInt(row.valueAtomic);
      marketRowOffset += 1;
    }
    if (accumulatedAtomic < formalStakeAtomic) {
      throw new Error(`insufficient claim value for post-open STAKE note ${stakeIndex + 1}`);
    }
    postOpenStakeGroups.push(rows);
  }
  claimGroups.push(...postOpenStakeGroups);
  const openingPrice = marketOpeningPrice(mintState.mintedShares, config);
  const reserve = priceTestReserve({
    openingPrice,
    minLotPriceSats: config.market.min_lot_price_sats,
    lowPriceListingShareBps: TEST.lowPriceListingShareBps,
  });
  const listingCandidates = marketFundingRows.slice(marketRowOffset);
  const listingCandidateAtomic = listingCandidates.reduce((sum, row) => sum + BigInt(row.valueAtomic), 0n);
  const budget =
    `${ownerRows.length} owner rows; after the STAKEs ${listingCandidates.length} rows, ` +
    `${listingCandidateAtomic} atomic, ` +
    `remain for listings and the ${reserve.totalAtomic} atomic price-test reservation`;
  const reservedRows = [];
  let reservedAtomic = 0n;
  while (reservedAtomic < reserve.totalAtomic && listingCandidates.length > 0) {
    const row = listingCandidates.shift();
    reservedRows.push(row);
    reservedAtomic += BigInt(row.valueAtomic);
  }
  if (reservedAtomic < reserve.totalAtomic) {
    throw new Error(
      `the price-test reservation needs ${reserve.totalAtomic} atomic but only ${reservedAtomic} ` +
        `is left unclaimed (${budget})`,
    );
  }
  // The step-2b LISTs' notes, largest rows first, each just large enough; leftover rows make further CLAIMs.
  // The 2c CLAIMs take reserved rows in ledger order until each test is covered: the up test first, the down test from
  // what is left. Rows cannot be split, so check that the down test is still covered after the up test's CLAIM.
  const reservedIds = new Set(reservedRows.map((row) => row.id));
  let upClaimedAtomic = 0n;
  let downAvailableAtomic = 0n;
  for (const row of mintState.pendingEntitlements.filter((candidate) => reservedIds.has(candidate.id))) {
    if (upClaimedAtomic < reserve.upAtomic) upClaimedAtomic += BigInt(row.valueAtomic);
    else downAvailableAtomic += BigInt(row.valueAtomic);
  }
  if (downAvailableAtomic < reserve.downAtomic) {
    throw new Error(
      `after the up test's CLAIM the reserved rows hold ${downAvailableAtomic} atomic; ` +
        `the down test needs ${reserve.downAtomic}`,
    );
  }
  for (const listing of STEP_2B_LISTINGS) {
    const neededAtomic = priceTestClaimAtomic({ ...listing, minLotPriceSats: config.market.min_lot_price_sats });
    const rows = [];
    let groupAtomic = 0n;
    while (groupAtomic < neededAtomic && listingCandidates.length > 0 && rows.length < MAX_MARKET_RECORDS_PER_CLAIM) {
      const row = listingCandidates.shift();
      rows.push(row);
      groupAtomic += BigInt(row.valueAtomic);
    }
    if (groupAtomic < neededAtomic) {
      throw new Error(
        `the ${listing.label} LIST needs ${neededAtomic} atomic but its CLAIM holds ${groupAtomic} (${budget})`,
      );
    }
    claimGroups.push(rows);
  }
  for (let start = 0; start < listingCandidates.length; start += MAX_MARKET_RECORDS_PER_CLAIM) {
    claimGroups.push(listingCandidates.slice(start, start + MAX_MARKET_RECORDS_PER_CLAIM));
  }
  return { claimGroups, openingPrice, reserve, reservedRows, reservedAtomic, ownerRowCount: ownerRows.length };
}

export async function runClaims({
  config,
  mintReplay,
  closeHeight,
  testConfiguration,
  ownerSecrets,
  noReferrerOwnerId,
  ownerWallet,
  claimVk,
  carrierPubkey,
}) {
  const { claimGroups } = planClaimGroups({ config, mintState: mintReplay.state, noReferrerOwnerId, ownerSecrets });
  const claimRows = [];
  const entitlementView = mintReplay.state.pendingEntitlements.map((row) => ({
    ...row,
  }));
  let current = null;
  let replayed = null;
  const tipAtResume = await rpc("getblockcount");
  if (tipAtResume > closeHeight) {
    current = await snapshot();
    replayed = await replay(current.files, config, testConfiguration);
    for (let index = 0; index < claimGroups.length; index++) {
      const group = claimGroups[index];
      const expectedRecords = group.map((row) => row.id);
      const priorEvent = replayed.events.find(
        (event) => event.type === "CLAIM" && JSON.stringify(event.records) === JSON.stringify(expectedRecords),
      );
      if (!priorEvent) continue;
      if (priorEvent.accepted !== true) throw new Error(`resumed CLAIM rejected: ${priorEvent.reason}`);
      const buyerKeyIndex = BigInt(7000 + index);
      const recipient = await deriveBuyerOneTimeKey({
        seedHex: keyFixture.regtestSeedHex,
        keyIndex: buyerKeyIndex,
      });
      const credits = group.reduce((sum, row) => sum + row.credits, 0);
      const note = await deriveClaimNote({
        txid: priorEvent.txid,
        sequence: 0,
        row: {
          oneTimeOwnerPk: recipient.buyerPk,
          valueAtomic: priorEvent.totalValueAtomic,
          credits,
        },
        config,
      });
      for (const row of group) entitlementView.find((candidate) => candidate.id === row.id).claimed = true;
      claimRows[index] = {
        txid: priorEvent.txid,
        commitTxid: null,
        recordCount: group.length,
        valueAtomic: priorEvent.totalValueAtomic,
        credits,
        event: priorEvent,
        note: {
          assetId: "0",
          value: priorEvent.totalValueAtomic,
          valueAtomic: priorEvent.totalValueAtomic,
          credits: String(credits),
          ownerPk: recipient.buyerPk,
          rho: note.rho,
          s: "0",
          commitment: note.commitment,
        },
        spendSecret: recipient.buyerSpendSecret,
      };
    }
  }
  for (let index = 0; index < claimGroups.length; index++) {
    if (claimRows[index]) continue;
    const group = claimGroups[index];
    const [carrierFundingUtxo] = await fundingCoins(ownerWallet.scriptHex, 1);
    const buyerKeyIndex = chooseUnusedBuyerKeyIndex(() => BigInt(7000 + index));
    const recipient = await deriveBuyerOneTimeKey({
      seedHex: keyFixture.regtestSeedHex,
      keyIndex: buyerKeyIndex,
    });
    const statusView = {
      ...regtestRuleState(),
      config,
      height: await rpc("getblockcount"),
      mint: { closeHeight, entitlements: entitlementView },
      proofKeys: { claimOwner: claimVk },
    };
    const claimArgs = {
      recordIds: group.map((row) => row.id),
      recipient: { ownerPk: recipient.buyerPk, buyerKeyIndex },
      carrierFundingUtxo,
      carrierSigningPubKeyHex: carrierPubkey,
      feeRateSatVb: 1,
      statusView,
    };
    const prepared = await prepareClaim(claimArgs);
    const proofResults = await Promise.all(
      prepared.owners.map(async (ownerId) => ({
        ownerId,
        proof: await createClaimOwnerProof({
          network: "regtest",
          ownerId,
          claimPayloadHash: prepared.claimPayloadHash,
          spendSecret: ownerSecrets.get(ownerId),
        }),
      })),
    );
    const draft = await buildClaim({
      ...claimArgs,
      proofResults,
    });
    const mined = await broadcast(draft, `CLAIM bucket ${group.length}`);
    if (mined.txid !== draft.txid) throw new Error("CLAIM txid changed after finalization");
    for (const row of group) {
      const entitlement = entitlementView.find((candidate) => candidate.id === row.id);
      entitlement.claimed = true;
    }
    const note = await deriveClaimNote({
      txid: mined.txid,
      sequence: 0,
      row: {
        oneTimeOwnerPk: recipient.buyerPk,
        valueAtomic: draft.valueAtomic,
        credits: draft.credits,
      },
      config,
    });
    claimRows.push({
      ...mined,
      recordCount: group.length,
      valueAtomic: draft.valueAtomic,
      credits: draft.credits,
      note: {
        assetId: "0",
        value: draft.valueAtomic,
        valueAtomic: draft.valueAtomic,
        credits: String(draft.credits),
        ownerPk: recipient.buyerPk,
        rho: note.rho,
        s: "0",
        commitment: draft.commitment,
      },
      spendSecret: recipient.buyerSpendSecret,
    });
  }

  if (!replayed || !claimRows.every(Boolean)) {
    current = await snapshot();
    replayed = await replay(current.files, config, testConfiguration);
  }
  for (const row of claimRows) row.event = acceptedEvent(replayed, row.txid, "CLAIM");
  return { claimRows, current, replayed };
}
