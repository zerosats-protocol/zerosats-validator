import { computeClaimPayloadHash, isRegistrationOnlyClaim } from "../encoding/claim-payload.mjs";
import { validateClaimSelection } from "./mint-claim.mjs";
import { canonicalField, poseidonHash, txidHalves } from "./note-primitives.mjs";
import { computeNoteCommitment } from "./note-commitment.mjs";
import { rethrowVerificationKeyError } from "./verification-key-errors.mjs";
import { isAllowedPayoutScriptHex } from "../encoding/script-validation.mjs";
import { isMintClosedAtHeight } from "./mint-height.mjs";

async function verifyOwnerProofs({ ownerIds, proofs, claimPayloadHash, verifyOwnerProof }) {
  if (typeof verifyOwnerProof !== "function") return "CLAIM owner proof verifier is not configured";
  for (const ownerId of ownerIds) {
    const proof = proofs.get(ownerId);
    if (proof === undefined || !(await verifyOwnerProof({ ownerId, claimPayloadHash, proof })))
      return `CLAIM owner proof is invalid for ${ownerId}`;
  }
  return null;
}

export async function deriveClaimNote({ txid, sequence, row, config }) {
  if (!Number.isInteger(sequence) || sequence < 0 || sequence > 0xffffffff)
    throw new RangeError("CLAIM sequence must fit u32");
  const [hi, lo] = txidHalves(txid, "CLAIM txid");
  const rho = await poseidonHash([config.mint.claim_rho_domain, hi, lo, sequence]);
  const ownerPk = row.oneTimeOwnerPk ?? row.buyerPk;
  if (ownerPk === undefined) throw new TypeError("CLAIM note is missing its one-time owner key");
  const commitment = await computeNoteCommitment(
    {
      assetId: config.protocol.asset_id,
      valueAtomic: row.valueAtomic,
      credits: row.credits,
      rho,
    },
    canonicalField(ownerPk, "CLAIM note owner"),
    poseidonHash,
  );
  return { rho, commitment };
}

/** Verify a CLAIM against the canonical pending-entitlement map at its block position. */
export async function verifyClaimTransaction({
  payload,
  txid,
  height,
  closeHeight,
  entitlements,
  config,
  verifyOwnerProof,
  expectedPayoutSeq = undefined,
  // "btc-10pct": a registration-only CLAIM is allowed once the MINT window has started (the replay passes whether it
  // has), so referrers can be paid during the MINT. Undefined keeps the original rule: from the close height on.
  registrationOnlyOpen = undefined,
}) {
  try {
    if (payload.type !== "CLAIM" || payload.version !== 3) return { ok: false, reason: "unsupported CLAIM version" };
    if (
      payload.referrerPayoutScriptHex !== undefined &&
      !isAllowedPayoutScriptHex(String(payload.referrerPayoutScriptHex))
    )
      return { ok: false, reason: "CLAIM referrer payout script is invalid" };
    if (payload.referrerPayoutScriptHex !== undefined && payload.payoutSeq === undefined) {
      return { ok: false, reason: "CLAIM payoutSeq is required with a referrer payout script" };
    }
    const rows = payload.records;
    if (!Array.isArray(rows) || rows.some((row) => !row || Object.keys(row).some((key) => key !== "recordId")))
      return {
        ok: false,
        reason: `CLAIM v${payload.version} records may contain only recordId`,
      };
    const ids = rows.map((row) => String(row.recordId ?? ""));
    if (ids.some((id) => !id) || new Set(ids).size !== ids.length)
      return {
        ok: false,
        reason: "CLAIM contains a missing or duplicate entitlement record",
      };
    if (isRegistrationOnlyClaim(payload)) {
      if (registrationOnlyOpen === undefined ? !isMintClosedAtHeight(height, closeHeight) : !registrationOnlyOpen)
        return {
          ok: false,
          reason:
            registrationOnlyOpen === undefined
              ? `CLAIM is available at mint close height ${closeHeight} or later`
              : "registration-only CLAIM is available from the mint start height",
        };
      if (!Array.isArray(payload.proofs) || payload.proofs.length !== 1)
        return { ok: false, reason: "registration-only CLAIM must contain exactly one owner proof" };
      const ownerId = String(payload.proofs[0]?.ownerId ?? "");
      if (!ownerId) return { ok: false, reason: "CLAIM proof ownerId is missing" };
      canonicalField(ownerId, "CLAIM proof owner");
      const claimPayloadHash = computeClaimPayloadHash(payload, {
        network: config?.protocol?.network,
        expectedPayoutSeq,
      });
      const ownerProofError = await verifyOwnerProofs({
        ownerIds: [ownerId],
        proofs: new Map([[ownerId, payload.proofs[0].proof]]),
        claimPayloadHash,
        verifyOwnerProof,
      });
      if (ownerProofError) return { ok: false, reason: ownerProofError };
      return {
        ok: true,
        claimPayloadHash,
        notes: [],
        recordIds: [],
        totalValueAtomic: "0",
        totalCredits: 0,
        owners: [ownerId],
      };
    }
    const expected = rows.map((row) => {
      const entitlement = entitlements.get(String(row.recordId));
      if (!entitlement || entitlement.claimed)
        throw new Error(`entitlement ${row.recordId} is missing or already claimed`);
      return { recordId: String(row.recordId), entitlement };
    });
    const selected = validateClaimSelection({
      rows,
      ownerIds: expected.map((item) => String(item.entitlement.ownerId)),
      height,
      closeHeight,
    });
    if (!selected.ok) return selected;
    const claimPayloadHash = computeClaimPayloadHash(payload, {
      network: config?.protocol?.network,
      expectedPayoutSeq,
    });
    const proofRows = payload.proofs ?? [];
    if (!Array.isArray(proofRows)) {
      return { ok: false, reason: "CLAIM proofs must be an array" };
    }
    const proofOwnerIds = proofRows.map((item) => String(item?.ownerId ?? ""));
    if (proofOwnerIds.some((ownerId) => !ownerId)) {
      return { ok: false, reason: "CLAIM proof ownerId is missing" };
    }
    if (new Set(proofOwnerIds).size !== proofOwnerIds.length) {
      return { ok: false, reason: "CLAIM contains duplicate owner proofs" };
    }
    if (payload.referrerPayoutScriptHex !== undefined && selected.owners.length !== 1) {
      return { ok: false, reason: "CLAIM referrer payout registration needs exactly one proven owner" };
    }
    if (proofRows.length !== selected.owners.length) {
      return {
        ok: false,
        reason: "CLAIM proof count must equal distinct owner count",
      };
    }
    const proofs = new Map(proofRows.map((item) => [String(item.ownerId), item.proof]));
    const ownerProofError = await verifyOwnerProofs({
      ownerIds: selected.owners,
      proofs,
      claimPayloadHash,
      verifyOwnerProof,
    });
    if (ownerProofError) return { ok: false, reason: ownerProofError };
    const totalValueAtomic = expected.reduce((sum, item) => sum + BigInt(item.entitlement.valueAtomic), 0n).toString();
    const totalCredits = expected.reduce((sum, item) => sum + Number(item.entitlement.credits), 0);
    if (!Number.isSafeInteger(totalCredits) || totalCredits < 0)
      return { ok: false, reason: "CLAIM aggregate credits are invalid" };
    const note = await deriveClaimNote({
      txid,
      sequence: 0,
      row: {
        valueAtomic: totalValueAtomic,
        credits: totalCredits,
        oneTimeOwnerPk: String(payload.ticket?.ownerPk ?? ""),
      },
      config,
    });
    const notes = [
      {
        ...note,
        valueAtomic: totalValueAtomic,
        credits: totalCredits,
        ownerPk: String(payload.ticket.ownerPk),
        buyerKeyIndex: payload.ticket.buyerKeyIndex,
        sequence: 0,
      },
    ];
    return {
      ok: true,
      claimPayloadHash,
      notes,
      recordIds: ids,
      totalValueAtomic,
      totalCredits,
      owners: selected.owners,
    };
  } catch (error) {
    rethrowVerificationKeyError(error);
    return { ok: false, reason: error.message };
  }
}
