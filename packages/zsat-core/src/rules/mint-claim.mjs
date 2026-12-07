import { MAX_CLAIM_OWNERS, MAX_CLAIM_RECORDS } from "../params/consensus.mjs";

export { MAX_CLAIM_RECORDS };
export function validateMintStartHeight(height, mintStartHeight) {
  if (!Number.isSafeInteger(height) || height < 0) return "invalid MINT block height";
  if (!Number.isSafeInteger(mintStartHeight) || mintStartHeight < 0) {
    throw new RangeError("mintStartHeight must be a nonnegative block height");
  }
  return height < mintStartHeight ? "mint has not started" : null;
}

export function assertMintStarted(height, mintStartHeight) {
  const rejection = validateMintStartHeight(height, mintStartHeight);
  if (rejection === "mint has not started") {
    throw Object.assign(new RangeError(rejection), { code: "MINT_NOT_STARTED" });
  }
  if (rejection !== null) throw new RangeError(rejection);
}

export function computeMintCloseHeight({ startHeight, soldOutHeight = null, durationBlocks }) {
  if (!Number.isSafeInteger(durationBlocks)) throw new TypeError("durationBlocks must be explicitly provided");
  if (!Number.isSafeInteger(startHeight) || startHeight < 0) {
    throw new RangeError("startHeight must be a nonnegative block height");
  }
  if (!Number.isSafeInteger(durationBlocks) || durationBlocks < 1) {
    throw new RangeError("durationBlocks must be positive");
  }
  const timeout = startHeight + durationBlocks;
  if (soldOutHeight === null) return timeout;
  if (!Number.isSafeInteger(soldOutHeight) || soldOutHeight < startHeight) {
    throw new RangeError("soldOutHeight must be at or after startHeight");
  }
  // consensus-math-allow: selects the earlier of two block heights.
  return Math.min(timeout, soldOutHeight);
}

/**
 * Sold-out height recovered from the ledger's mint close height: the mint closes early only by selling out, so a close
 * height below the timeout is the sold-out height. Returns null while the mint is open or closed by timeout.
 */
export function mintSoldOutHeightFromClose({ startHeight, closeHeight, durationBlocks }) {
  if (closeHeight === null || closeHeight === undefined) return null;
  const timeout = computeMintCloseHeight({ startHeight, durationBlocks });
  if (!Number.isSafeInteger(closeHeight) || closeHeight < startHeight) {
    throw new RangeError("closeHeight must be at or after startHeight");
  }
  return closeHeight < timeout ? closeHeight : null;
}

export function validateClaimSelection({ rows, height, closeHeight, ownerIds = null }) {
  if (!Number.isSafeInteger(height) || !Number.isSafeInteger(closeHeight)) {
    return { ok: false, reason: "invalid claim or close height" };
  }
  if (height < closeHeight) return { ok: false, reason: "claim is before mint close height" };
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > MAX_CLAIM_RECORDS) {
    return {
      ok: false,
      reason: `CLAIM must contain between 1 and ${MAX_CLAIM_RECORDS} entitlement records`,
    };
  }
  const ids = rows.map((row) => String(row?.recordId ?? row?.id ?? ""));
  if (ids.some((id) => !id) || new Set(ids).size !== ids.length) {
    return {
      ok: false,
      reason: "CLAIM contains a missing or duplicate entitlement record",
    };
  }
  const owners = ownerIds ?? rows.map((row) => String(row?.ownerId ?? ""));
  if (owners.some((owner) => !owner) || new Set(owners).size > MAX_CLAIM_OWNERS) {
    return {
      ok: false,
      reason: `CLAIM may contain at most ${MAX_CLAIM_OWNERS} distinct owners`,
    };
  }
  return { ok: true, rows: rows.length, owners: [...new Set(owners)] };
}
