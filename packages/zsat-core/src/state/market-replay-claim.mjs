import { verifyClaimTransaction } from "../rules/claim-verifier.mjs";
import { rememberNoteRoot } from "./market-state.mjs";
import { appendNoteCommitments } from "./note-tree-state.mjs";
import { markLedgerStateKeyDirty } from "./state-root-v2-cache.mjs";
import { payoutScriptConflict } from "../rules/payout-script-roles.mjs";
import { referrerPayoutChangeRejection } from "../rules/referral-grace.mjs";
import { mintHeightStatus } from "../rules/mint-height.mjs";
import { referrerPayoutSeq } from "../rules/referrer-payout-seq.mjs";
import { ensurePayoutScriptIndexes, updateReferrerPayoutScriptIndex } from "./payout-script-index.mjs";
import { isBtcReferralMint } from "../params/consensus.mjs";
import { protocolScriptSet } from "../rules/protocol-destinations.mjs";

export const BTC_REFERRAL_REGISTRATION_REJECTIONS = Object.freeze({
  ineligible: "CLAIM referrer payout registration needs a qualified referrer (a MINT of at least one share)",
  protocolScript: "CLAIM referrer payout script is a protocol script",
});
export async function processClaimTransaction(context) {
  const {
    tx,
    payload,
    block,
    txIndex,
    config,
    ledger,
    nodeLedger,
    verifyClaimOwnerProof,
    claimAware,
    actualFeeSats,
    events,
  } = context;
  if (payload?.type === "CLAIM") {
    let validation = {
      ok: false,
      reason: payload.invalidReason ?? "CLAIM requires claim-aware replay",
    };
    const mintStatus = mintHeightStatus(block.height, ledger.mintCloseHeight);
    const btcReferral = isBtcReferralMint(config);
    if (!payload.invalidReason && claimAware && mintStatus.closeHeightKnown) {
      if (actualFeeSats < 0n || BigInt(payload.fees?.feeSats ?? -1) !== actualFeeSats)
        validation = {
          ok: false,
          reason: "CLAIM declared fee does not match raw transaction fee",
        };
      else if (
        !Number.isInteger(payload.fees?.feeOutputIndex) ||
        payload.fees.feeOutputIndex < 0 ||
        payload.fees.feeOutputIndex >= (tx.outputs ?? []).length
      )
        validation = {
          ok: false,
          reason: "CLAIM fee output index is invalid",
        };
      else
        validation = await verifyClaimTransaction({
          payload,
          txid: tx.txid,
          height: block.height,
          closeHeight: ledger.mintCloseHeight,
          entitlements: ledger.pendingEntitlements,
          config,
          expectedPayoutSeq: referrerPayoutSeq(ledger.referrers.get(String(payload.proofs?.[0]?.ownerId))),
          verifyOwnerProof: verifyClaimOwnerProof,
          registrationOnlyOpen: btcReferral
            ? Number.isSafeInteger(ledger.mintStartHeight) && block.height >= ledger.mintStartHeight
            : undefined,
        });
    }
    // R3: a payout script registration or change is checked before the CLAIM changes any state, so a refused
    // change invalidates the whole CLAIM.
    let payoutRegistration = null;
    if (validation.ok && payload.referrerPayoutScriptHex) {
      payoutRegistration = classifyPayoutRegistration({
        ledger,
        referrer: ledger.referrers.get(String(validation.owners[0])),
        scriptHex: payload.referrerPayoutScriptHex.toLowerCase(),
        height: block.height,
        nodeLedger,
        btcReferral,
        network: config?.protocol?.network,
      });
      if (payoutRegistration.rejection) validation = { ok: false, reason: payoutRegistration.rejection };
    }
    if (validation.ok) {
      for (const recordId of validation.recordIds) {
        const row = ledger.pendingEntitlements.get(recordId);
        markLedgerStateKeyDirty(ledger, "entitlements", recordId);
        row.claimed = true;
        ledger.pendingClaimAtomic -= BigInt(row.valueAtomic);
      }
      // The payout script is registered under the single owner proven by claim_owner, never under the
      // caller-chosen ticket owner (audit H1). Only that owner can therefore change it later (R3).
      if (payoutRegistration) {
        registerReferrerPayoutScript(ledger, {
          referrerOwnerPk: String(validation.owners[0]),
          scriptHex: payload.referrerPayoutScriptHex.toLowerCase(),
          height: block.height,
          txid: String(tx.txid).toLowerCase(),
          kind: payoutRegistration.kind,
        });
      }
      ledger.circulatingAtomic += BigInt(validation.totalValueAtomic);
      ledger.shieldedPoolAtomic = BigInt(ledger.shieldedPoolAtomic ?? 0n) + BigInt(validation.totalValueAtomic);
      if (validation.notes.length > 0) {
        await appendNoteCommitments(ledger, [String(validation.notes[0].commitment)]);
        rememberNoteRoot(ledger, block.height);
      }
    }
    events.push({
      type: "CLAIM",
      txid: tx.txid,
      height: block.height,
      txIndex,
      accepted: validation.ok,
      reason: validation.ok ? null : validation.reason,
      records: validation.ok ? validation.recordIds : [],
      totalValueAtomic: validation.ok ? validation.totalValueAtomic : "0",
      claimNote:
        validation.ok && validation.notes[0]
          ? {
              ...validation.notes[0],
              assetId: config.protocol.asset_id,
            }
          : null,
    });
    return true;
  }
  return false;
}

// R3: classify what a CLAIM's referrerPayoutScriptHex does to the proven owner's entry. The same result is used
// during validation and application. Kinds are "register", "unchanged", and "change".
// New registrations, changes, and unchanged re-registrations all advance payoutSeq.
function classifyPayoutRegistration({ ledger, referrer, scriptHex, height, nodeLedger, btcReferral, network }) {
  // "btc-10pct" (project decision 2026-12-07): only a qualified referrer may register or change a payout script, so
  // the referrer table cannot be filled by anyone, and never with a script the protocol itself pays.
  if (btcReferral && referrer?.payoutScriptHex !== scriptHex) {
    if (!referrer?.eligible) return { kind: null, rejection: BTC_REFERRAL_REGISTRATION_REJECTIONS.ineligible };
    if (protocolScriptSet(network).has(scriptHex)) {
      return { kind: null, rejection: BTC_REFERRAL_REGISTRATION_REJECTIONS.protocolScript };
    }
  }
  if (!referrer?.payoutScriptHex) {
    return {
      kind: "register",
      rejection: activeStakeRejection(nodeLedger, ledger, scriptHex),
    };
  }
  if (referrer.payoutScriptHex === scriptHex) return { kind: "unchanged", rejection: null };
  return {
    kind: "change",
    rejection: activeStakeRejection(nodeLedger, ledger, scriptHex) ?? referrerPayoutChangeRejection(referrer, height),
  };
}

function activeStakeRejection(nodeLedger, ledger, scriptHex) {
  const indexes = ensurePayoutScriptIndexes(ledger, nodeLedger);
  return payoutScriptConflict({
    scriptHex,
    newRole: "referrer",
    ...{
      referrerPayoutScriptIndex: indexes.referrers,
      activeStakePayoutScriptIndex: indexes.stakes,
    },
  });
}

function registerReferrerPayoutScript(ledger, { referrerOwnerPk, scriptHex, height, txid, kind }) {
  const existing = ledger.referrers.get(referrerOwnerPk);
  const registration = { type: "CLAIM", txid };
  const payoutSeq = (referrerPayoutSeq(existing) + 1n).toString();
  updateReferrerPayoutScriptIndex(ledger, referrerOwnerPk, existing?.payoutScriptHex, scriptHex);
  if (kind === "register") {
    markLedgerStateKeyDirty(ledger, "referrers", referrerOwnerPk);
    ledger.referrers.set(referrerOwnerPk, {
      ...(existing ?? { eligible: false, qualification: null }),
      payoutScriptHex: scriptHex,
      registrationHeight: height,
      payoutRegistration: registration,
      payoutSeq,
    });
  } else if (kind === "change") {
    // The previous script stays payable for the grace period after changedAtHeight.
    markLedgerStateKeyDirty(ledger, "referrers", referrerOwnerPk);
    ledger.referrers.set(referrerOwnerPk, {
      ...existing,
      payoutScriptHex: scriptHex,
      previousPayoutScriptHex: existing.payoutScriptHex,
      changedAtHeight: height,
      payoutRegistration: registration,
      payoutSeq,
    });
  } else if (kind === "unchanged") {
    markLedgerStateKeyDirty(ledger, "referrers", referrerOwnerPk);
    ledger.referrers.set(referrerOwnerPk, { ...existing, payoutSeq });
  }
}
