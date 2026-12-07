import {
  outpoint,
  openLotsAtPrice,
  payloadHbodyMatches,
  buyerPayerScript,
  scriptHash,
  rememberNoteRoot,
} from "./market-state.mjs";
import { isBuyableLotStatus, settleMarketAnchorSpend } from "./market-ledger.mjs";
import { appendStateMmrValue } from "./state-root-v2.mjs";
import { markLedgerStateKeyDirty } from "./state-root-v2-cache.mjs";
import { safeBuyerPaidSatsNumber, summarizeBuyerPaidOutputs } from "../rules/buyer-paid-outputs.mjs";
import { lotAmountSats } from "../rules/price-ticks.mjs";
import { qualifyReferrerFromBuy } from "./market-referrer-qualification.mjs";
import { sumMarketLotPriceSats } from "../rules/market-policy.mjs";
import { ReplayContextError } from "../rules/referral-grace.mjs";
import { rethrowVerificationKeyError } from "../rules/verification-key-errors.mjs";
import { activeRuleVersionAt } from "./upgrade-enforcement.mjs";
export async function processMarketSpendTransaction(context) {
  const { tx, payload, block, txIndex, config, ledger, resolved, verifyMultiBuy, events, ruleVersionError } = context;
  const { nodeLedger } = context;
  const spent = (tx.inputs ?? [])
    .map((input) => ({
      input,
      market: ledger.anchorIndex.get(outpoint(input)),
    }))
    .filter((x) => x.market);
  if (spent.length) {
    const earliestAtCurrentPrice = openLotsAtPrice(ledger, ledger.currentPrice)[0] ?? null;
    const payloadValid =
      payload !== null && !payload.invalidReason && !ruleVersionError && payloadHbodyMatches(payload, tx.outputs ?? []);
    const multiBuy = payload?.type === "BUY";
    const multiAnchorsMatchInputs =
      multiBuy &&
      Array.isArray(payload.anchors) &&
      payload.anchors.length === spent.length &&
      payload.anchors.every((anchor, index) => {
        const input = tx.inputs?.[index];
        const market = spent[index]?.market;
        const listing = market && ledger.listings.get(market.listingId);
        const anchorOutpoint = listing?.lots[market.lotIndex]?.anchorOutpoint;
        return (
          input &&
          market &&
          String(anchor.listingTxid).toLowerCase() === market.listingId &&
          anchor.lotIndex === market.lotIndex &&
          anchorOutpoint &&
          outpoint(input) === `${anchorOutpoint.txid}:${anchorOutpoint.vout}`
        );
      });
    let multiValidation = null;
    const buyerAddressScript = buyerPayerScript(
      tx,
      resolved,
      spent.map(({ input }) => outpoint(input)),
      payload?.invalidReason ? null : payload?.carrierInputIndex,
    );
    const buyerBindingKey = buyerAddressScript ? scriptHash(buyerAddressScript) : null;
    let declaredBuyGrossSats = null;
    const boundReferrerPk = buyerBindingKey ? ledger.referralBindings.get(buyerBindingKey) : undefined;
    const referralContext = {
      payerScriptHex: buyerAddressScript,
      payerBindingKey: buyerBindingKey,
      boundReferrerPk,
      referrers: ledger.referrers,
      inclusionHeight: block.height,
    };
    if (multiBuy && payloadValid && multiAnchorsMatchInputs) {
      const declaredLots = payload.anchors.map((anchor) => {
        const listing = ledger.listings.get(String(anchor.listingTxid).toLowerCase());
        return listing.lots[anchor.lotIndex];
      });
      const listings = new Map(
        payload.anchors.map((anchor) => {
          const id = String(anchor.listingTxid).toLowerCase();
          return [id, ledger.listings.get(id)];
        }),
      );
      const invalidBuy = (reason) => {
        const buyerPaid = summarizeBuyerPaidOutputs(payload.buyerPaidOutputIndexes, tx.outputs);
        return {
          valid: false,
          reason,
          buyerPaidSats: buyerPaid.valid ? safeBuyerPaidSatsNumber(buyerPaid.amountSats) : 0,
        };
      };
      // The buyer pays for every declared lot, so a BUY that names any lot it cannot settle is invalid as a whole. On a
      // valid chain this cannot void a paid BUY: a lot is sold or refunded only once its anchor is spent, and this BUY
      // spends the same anchor, so any earlier spend makes it a double spend that never confirms.
      if (!declaredLots.every((lot) => isBuyableLotStatus(lot.status))) {
        multiValidation = invalidBuy("BUY declares a lot that is not open for sale");
      } else {
        try {
          declaredBuyGrossSats = sumMarketLotPriceSats(declaredLots);
        } catch {
          multiValidation = invalidBuy("BUY lot price is missing or invalid");
        }
      }
      if (multiValidation === null && verifyMultiBuy) {
        try {
          multiValidation = await verifyMultiBuy({
            tx,
            payload,
            listings,
            txIndex,
            referralContext,
            grossSats: declaredBuyGrossSats,
          });
        } catch (error) {
          if (error instanceof ReplayContextError) throw error;
          // A missing rule-version table entry is a node defect, not an invalid BUY (Fable review 2026-11-22, 7).
          rethrowVerificationKeyError(error);
          multiValidation = {
            valid: false,
            reason: `multi-listing BUY verification failed: ${error.message}`,
          };
        }
      } else if (multiValidation === null)
        multiValidation = {
          valid: false,
          reason: "multi-listing BUY requires rule verifier",
          buyerPaidSats: 0,
        };
    } else if (multiBuy) {
      const buyerPaid = summarizeBuyerPaidOutputs(payload.buyerPaidOutputIndexes, tx.outputs);
      multiValidation = {
        valid: false,
        reason: buyerPaid.valid ? "BUY anchor list does not match ordered transaction inputs" : buyerPaid.reason,
        buyerPaidSats: safeBuyerPaidSatsNumber(buyerPaid.amountSats),
      };
    }
    const soldLots = [];
    for (let i = 0; i < spent.length; i++) {
      const { market } = spent[i];
      const listing = ledger.listings.get(market.listingId);
      const declared =
        payloadValid &&
        multiBuy &&
        Array.isArray(payload.anchors) &&
        payload.anchors.some(
          (anchor) =>
            String(anchor.listingTxid).toLowerCase() === market.listingId && anchor.lotIndex === market.lotIndex,
        );
      let validation = {
        valid: false,
        reason:
          ruleVersionError ??
          payload?.invalidReason ??
          (payload?.type === "BUY" ? "BUY payload or hbody invalid" : "no valid BUY envelope on anchor spend"),
        buyerPaidSats: 0,
      };
      if (multiBuy && declared) {
        validation = multiValidation ?? {
          valid: false,
          reason: "multi-listing BUY payload is invalid",
          buyerPaidSats: 0,
        };
      }
      const isCancel =
        payloadValid &&
        payload?.type === "CANCEL" &&
        payload.listingTxid === market.listingId &&
        payload.lotIndexes.includes(market.lotIndex);
      const kind = isCancel ? "CANCEL" : declared ? "BUY" : "UNKNOWN";
      const result = await settleMarketAnchorSpend(ledger, {
        listingId: market.listingId,
        lotIndex: market.lotIndex,
        spendingTxid: tx.txid,
        kind,
        valid: isCancel || (declared && validation.valid === true),
        buyerPk: payload?.buyerPk,
        buyerPaidSats: i === 0 ? (validation.buyerPaidSats ?? 0) : 0,
        buyerNoteListingTxid: market.listingId,
        config,
        reason: isCancel ? null : (validation.reason ?? null),
      });
      events.push({
        type: kind,
        txid: tx.txid,
        listingId: market.listingId,
        lotIndex: market.lotIndex,
        height: block.height,
        txIndex,
        accepted: isCancel ? result.outcome === "refunded" : result.outcome === "sold",
        outcome: result.outcome,
        // H2 design §Constraints: BUY gets full lot value; CANCEL never refunds the burn already recorded by LIST.
        burnAtomic: "0",
        cause: result.note ? listing.lots[market.lotIndex].refundCause : null,
        reason: isCancel ? null : (validation.reason ?? result.reason ?? null),
        noteCommitment: result.note?.commitment ?? null,
        valueAtomic: result.note?.valueAtomic ?? listing.lots[market.lotIndex].valueAtomic,
      });
      if (result.outcome === "sold" && validation.bindReferrerPk && buyerBindingKey && boundReferrerPk === undefined) {
        markLedgerStateKeyDirty(ledger, "referral-bindings", buyerBindingKey);
        ledger.referralBindings.set(buyerBindingKey, String(validation.bindReferrerPk));
      }
      if (result.outcome === "sold") {
        soldLots.push(listing.lots[market.lotIndex]);
        ledger.sales.push({
          height: block.height,
          unitPriceSats: listing.lots[market.lotIndex].unitPriceSats,
          listingId: listing.id,
          lotIndex: market.lotIndex,
        });
        appendStateMmrValue("price/round-sales", ledger.roundSales, {
          height: block.height,
          txIndex,
          listingId: listing.id,
          lotIndex: market.lotIndex,
          unitPriceSats: listing.lots[market.lotIndex].unitPriceSats,
          amountSats: lotAmountSats(
            listing.lots[market.lotIndex].unitPriceSats,
            listing.lots[market.lotIndex].valueAtomic,
          ).toString(),
        });
        if (earliestAtCurrentPrice?.listingId === listing.id && earliestAtCurrentPrice.lotIndex === market.lotIndex)
          ledger.resetHeight = block.height;
      }
      if (result.note) {
        rememberNoteRoot(ledger, block.height);
      }
    }
    const buyerOwnerPk = String(payload?.buyerPk ?? "");
    if (soldLots.length > 0 && buyerOwnerPk) {
      qualifyReferrerFromBuy({
        ledger,
        buyerPk: buyerOwnerPk,
        txid: tx.txid,
        grossSats: sumMarketLotPriceSats(soldLots),
        payerBindingKey: buyerBindingKey,
        ruleVersion: activeRuleVersionAt(nodeLedger, block.height),
      });
    }
  }
  return true;
}
