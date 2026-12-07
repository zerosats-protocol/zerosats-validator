import { compareCodePoints } from "../../packages/zsat-core/src/encoding/canonical-order.mjs";
import {
  MINT_BASE_SATS_PER_SHARE,
  REFERRAL_REWARD_ATOMIC_PER_SHARE,
} from "../../packages/zsat-core/src/params/consensus.mjs";

const V1_OVERSELL_POLICY = "partial_fill_no_refund_record_overpayment";

/** Deterministic protocol state replay for mint events in canonical block/tx order. */
export function replayMintEvents(
  inputEvents,
  {
    maxShares,
    cutoffHeight = null,
    oversellPolicy = V1_OVERSELL_POLICY,
    satsPerShare = Number(MINT_BASE_SATS_PER_SHARE),
    referralAtomicPerShare = REFERRAL_REWARD_ATOMIC_PER_SHARE,
  } = {},
) {
  if (!Number.isSafeInteger(maxShares) || maxShares < 1)
    throw new RangeError("maxShares must be a positive safe integer");
  if (oversellPolicy !== V1_OVERSELL_POLICY)
    throw new TypeError(`oversell policy ${oversellPolicy} is unsupported for v1; use ${V1_OVERSELL_POLICY}`);
  const events = [...inputEvents].sort(
    (a, b) => a.height - b.height || a.txIndex - b.txIndex || compareCodePoints(a.txid, b.txid),
  );
  const bindings = Object.create(null);
  const results = [];
  let mintedShares = 0;
  let oversellSats = 0;
  let unpaidSats = 0;
  let lastPosition = null;
  for (const event of events) {
    if (
      !Number.isSafeInteger(event.height) ||
      !Number.isSafeInteger(event.txIndex) ||
      event.height < 0 ||
      event.txIndex < 0
    )
      throw new TypeError(`invalid chain position for ${event.txid}`);
    const position = `${event.height}:${event.txIndex}`;
    if (position === lastPosition) throw new TypeError(`duplicate transaction position ${position}`);
    lastPosition = position;
    const payer = event.inputAddresses?.[0] ?? event.payer;
    const suppliedReferrer = event.referrer ?? null;
    const referrer = bindings[payer] ?? suppliedReferrer;
    const requested = event.requestedShares;
    const paidShares = event.paidShares ?? requested;
    const voucherSats = event.voucherSats ?? 25000;
    let reason = null;
    if (!payer) reason = "missing first input payer address";
    else if (!Number.isSafeInteger(requested) || requested < 1 || !Number.isSafeInteger(paidShares) || paidShares < 1)
      reason = "share count must be a positive integer";
    else if (!Number.isSafeInteger(event.paymentSats) || event.paymentSats !== paidShares * satsPerShare)
      reason = "treasury payment does not match paid share count";
    else if (cutoffHeight !== null && event.height > cutoffHeight) reason = "mint cutoff reached";

    const remainingShares = maxShares - mintedShares;
    const available = remainingShares > 0 ? remainingShares : 0;
    let acceptedShares = 0;
    let pendingRefundShares = 0;
    if (!reason) acceptedShares = requested < available ? requested : available;

    const accepted = reason === null && acceptedShares > 0;
    if (accepted) {
      mintedShares += acceptedShares;
      if (suppliedReferrer !== null && bindings[payer] === undefined) bindings[payer] = suppliedReferrer;
    }
    const unpaidShares = paidShares - acceptedShares - pendingRefundShares;
    const excessPaidShares = unpaidShares > 0 ? unpaidShares : 0;
    const overpaymentSats = accepted
      ? excessPaidShares * satsPerShare
      : reason === null
        ? Number(event.paymentSats ?? 0) + voucherSats
        : Number.isSafeInteger(event.paymentSats)
          ? event.paymentSats
          : 0;
    unpaidSats += overpaymentSats;
    oversellSats += overpaymentSats;
    results.push({
      txid: event.txid,
      height: event.height,
      txIndex: event.txIndex,
      payer,
      referrer,
      accepted,
      reason: reason ?? (acceptedShares < requested ? "partial fill" : null),
      requestedShares: requested,
      acceptedShares: accepted ? acceptedShares : 0,
      pendingRefundShares: accepted ? pendingRefundShares : 0,
      buyerCredits: accepted ? 5 : 0,
      referrerCreditAtomic:
        accepted && referrer !== null ? (BigInt(acceptedShares) * BigInt(referralAtomicPerShare)).toString() : "0",
      referrerCreditShares: accepted && referrer !== null ? acceptedShares : 0,
      overpaymentSats,
    });
  }
  return {
    events: results,
    bindings,
    mintedShares,
    remainingShares: maxShares - mintedShares,
    oversellSats,
    unpaidSats,
  };
}
