import { validateListingShareTableAtomic } from "../encoding/listing-share-table.mjs";
import { openLotsAtPrice, payloadHbodyMatches, currentPriceAt, hasKnownNoteRoot } from "./market-state.mjs";
import { registerMarketListing } from "./market-ledger.mjs";
import { rememberNoteRoot } from "./market-state.mjs";
import { appendNoteCommitments } from "./note-tree-state.mjs";
import { ANCHOR_REFUND_SATS_PER_SHARE } from "../params/consensus.mjs";
import { markLedgerStateKeyDirty } from "./state-root-v2-cache.mjs";
import { assertNullifiersAvailable, markNullifiersSpent } from "./market-spent-nullifiers.mjs";
import { lotSparseKey } from "./state-root-projection.mjs";
import { rethrowVerificationKeyError } from "../rules/verification-key-errors.mjs";
import { accountVoucherCredits } from "./market-voucher-accounting.mjs";
import { allowedListRefHeights } from "../rules/list-ref-heights.mjs";
import { resolveListingNodeAssignment } from "./market-listing-node.mjs";
import { activeRuleVersionAt } from "./upgrade-enforcement.mjs";
export async function processListingTransaction(context) {
  const { tx, payload, block, txIndex, config, ledger, nodeLedger, verifyListing, events } = context;
  const { blockHash, listingNodeCandidates, noNodePayoutScriptHex } = context;
  if (payload?.type === "LIST") {
    try {
      validateListingShareTableAtomic(payload.shareTableAtomic);
    } catch (error) {
      events.push({
        type: "LIST",
        txid: tx.txid,
        height: block.height,
        txIndex,
        accepted: false,
        code: "INVALID_LIST_SHARE_TABLE",
        reason: error.message,
      });
      return true;
    }
    if (context.marketGateEnabled && nodeLedger.marketOpenedAtHeight === null) {
      events.push({
        type: "LIST",
        txid: tx.txid,
        height: block.height,
        txIndex,
        accepted: false,
        reason: "market node threshold and warmup gate are not open",
      });
      return true;
    }
    if (!payloadHbodyMatches(payload, tx.outputs)) {
      events.push({
        type: "LIST",
        txid: tx.txid,
        height: block.height,
        txIndex,
        accepted: false,
        reason: "LIST hbody mismatch",
      });
      return true;
    }
    const lots = payload.shareTableAtomic.map((valueAtomic, lotIndex) => ({
      valueAtomic,
      priceSats: payload.lotGrossPricesSats?.[lotIndex],
      unitPriceSats: payload.unitPriceSats?.[lotIndex] ?? payload.sharePricesSats?.[lotIndex],
      anchorScriptHex: tx.outputs?.[payload.anchorOutputIndexes?.[lotIndex] ?? lotIndex]?.scriptHex,
      anchorOutpoint: {
        txid: tx.txid,
        vout: payload.anchorOutputIndexes?.[lotIndex] ?? lotIndex,
      },
    }));
    if (
      lots.some((lot) => BigInt(tx.outputs?.[lot.anchorOutpoint.vout]?.sats ?? -1) !== ANCHOR_REFUND_SATS_PER_SHARE)
    ) {
      events.push({
        type: "LIST",
        txid: tx.txid,
        height: block.height,
        txIndex,
        accepted: false,
        reason: "LIST anchor value or output index mismatch",
      });
      return true;
    }
    let listingValidation = {
      valid: false,
      reason: "market LIST requires a listing proof verifier",
    };
    if (verifyListing) {
      const allowedRefHeights = allowedListRefHeights(ledger.priceHistory, block.height);
      try {
        listingValidation = await verifyListing({
          tx,
          payload,
          lots,
          block,
          txIndex,
          config,
          noteTreeRoot: ledger.noteTreeRoot,
          knownNoteRoots: ledger.knownNoteRoots,
          allowedRefHeights,
          priceAtRefHeight: (height) => currentPriceAt(ledger, height),
          ruleVersion: activeRuleVersionAt(nodeLedger, block.height),
        });
      } catch (error) {
        rethrowVerificationKeyError(error);
        listingValidation = {
          valid: false,
          reason: `LIST proof verification failed: ${error.message}`,
        };
      }
    }
    if (!hasKnownNoteRoot(ledger, payload.noteRoot)) {
      events.push({
        type: "LIST",
        txid: tx.txid,
        height: block.height,
        txIndex,
        accepted: false,
        reason: "LIST proof root is not in the known note-root window",
      });
      return true;
    }
    if (listingValidation.valid !== true) {
      events.push({
        type: "LIST",
        txid: tx.txid,
        height: block.height,
        txIndex,
        accepted: false,
        reason: listingValidation.reason ?? "market LIST proof is invalid",
      });
      return true;
    }
    // Outside the rejection try: a missing block hash is a chain sync error, never a rejected LIST.
    const assignment = resolveListingNodeAssignment({
      candidates: listingNodeCandidates ?? [],
      blockHash: blockHash ?? null,
      listingTxid: String(tx.txid).toLowerCase(),
      fallbackPayoutScriptHex: noNodePayoutScriptHex,
    });
    try {
      assertNullifiersAvailable(ledger, listingValidation.nullifiers ?? [], "LIST");
      const sellerBurnAtomic = BigInt(payload.sellerBurnAtomic ?? 0);
      if (sellerBurnAtomic > ledger.circulatingAtomic)
        throw new Error("LIST seller burn exceeds circulating atomic value");
      // The LIST proof's public vPubOut signal is built from payload.vPubOutAtomic, so this amount is proof-bound.
      const publicOutputAtomic = BigInt(payload.vPubOutAtomic ?? -1);
      if (publicOutputAtomic < 0n || publicOutputAtomic > BigInt(ledger.shieldedPoolAtomic ?? 0n))
        throw new Error("LIST public output exceeds shielded pool");
      const registered = registerMarketListing(ledger, {
        listingTxid: tx.txid,
        lots,
        sellerRefundPk: payload.sellerRefundPk,
        sellerRefundViewPkHex: payload.sellerRefundViewPkHex,
        sellerRecognitionCiphertextHex: payload.sellerRecognitionCiphertextHex,
        rulesVersion: payload.rulesVersion,
        ruleSnapshot: payload.ruleSnapshot ?? null,
        assignedStakeTxid: assignment.assignedStakeTxid,
        nodePayoutScriptHex: assignment.nodePayoutScriptHex,
      });
      ledger.circulatingAtomic -= sellerBurnAtomic;
      ledger.burnedAtomic += sellerBurnAtomic;
      ledger.shieldedPoolAtomic = BigInt(ledger.shieldedPoolAtomic ?? 0n) - publicOutputAtomic;
      for (const lot of registered.listing.lots) {
        markLedgerStateKeyDirty(ledger, "lots", lotSparseKey(registered.listing.id, lot.lotIndex));
        lot.confirmedHeight = block.height;
        lot.confirmedTxIndex = txIndex;
      }
      if (
        openLotsAtPrice(ledger, ledger.currentPrice).length ===
          registered.listing.lots.filter((lot) => lot.unitPriceSats === ledger.currentPrice && lot.status === "open")
            .length &&
        registered.listing.lots.some((lot) => lot.unitPriceSats === ledger.currentPrice && lot.status === "open")
      )
        ledger.resetHeight = block.height;
      await appendNoteCommitments(
        ledger,
        (
          listingValidation.outputCommitments ??
          (listingValidation.changeCommitment ? [listingValidation.changeCommitment] : [])
        ).map(String),
      );
      accountVoucherCredits({
        ledger,
        nodeLedger,
        payoutScriptHex: payload.relayNodePayoutScriptHex,
        height: block.height,
        creditsSpent: payload.creditsSpent,
      });
      rememberNoteRoot(ledger, block.height);
      markNullifiersSpent({
        ledger,
        nullifiers: listingValidation.nullifiers ?? [],
        events,
        event: {
          type: "LIST",
          txid: tx.txid,
          height: block.height,
          txIndex,
          accepted: true,
          lots: registered.listing.lots.map((lot) => ({
            amountAtomic: String(lot.valueAtomic),
            priceSats: String(lot.priceSats),
          })),
          sellerBurnAtomic: sellerBurnAtomic.toString(),
          assignedStakeTxid: assignment.assignedStakeTxid,
          nodePayoutScriptHex: assignment.nodePayoutScriptHex,
        },
      });
    } catch (error) {
      events.push({
        type: "LIST",
        txid: tx.txid,
        height: block.height,
        txIndex,
        accepted: false,
        reason: error.message,
      });
    }
  }
  return false;
}
