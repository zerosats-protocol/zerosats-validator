// The wallet's side of relayed LIST anchor presignatures: the seller publishes them to every listed node after the
// LIST is broadcast (and again where one is missing); a buyer fetches them from any node, verifies each against the
// lot in its own statusView, and attaches the verified anchor input so buildBuy can spend the lot.
import { Transaction } from "@scure/btc-signer";
import { LISTING_NOT_YET_CONFIRMED, PRESIGN_RATE_LIMITED, verifyAnchorPresign } from "../src/anchor-presign.mjs";

// A node that has not seen the LIST confirmed yet answers LISTING_NOT_YET_CONFIRMED (and a busy node RATE_LIMITED);
// the submission is retried once per expected block interval (ten minutes), at most this many times.
export const PRESIGN_RETRY_LIMIT = 6;
export const PRESIGN_RETRY_DELAY_MS = 600_000;

const RETRYABLE_PRESIGN_ERRORS = new Set([LISTING_NOT_YET_CONFIRMED, PRESIGN_RATE_LIMITED]);

const waitMs = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function presignEndpoint(nodeUrl, path) {
  const base = new URL(nodeUrl);
  if (base.protocol !== "https:" && base.hostname !== "localhost" && base.hostname !== "127.0.0.1") {
    throw new TypeError("node URL must use HTTPS outside localhost");
  }
  base.pathname = `${base.pathname.replace(/\/$/, "")}${path}`;
  base.search = "";
  base.hash = "";
  return base.toString();
}

async function submitOnePresign({ nodeUrl, revealTxid, lotIndex, psbt, fetchImpl }) {
  try {
    const response = await fetchImpl(presignEndpoint(nodeUrl, "/listings/presigs"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ revealTxid, lotIndex, psbt }),
    });
    const body = await response.json();
    return { nodeUrl, lotIndex, ...(response.ok ? body : { error: body?.error?.code ?? "REJECTED" }) };
  } catch (error) {
    return { nodeUrl, lotIndex, error: error.message };
  }
}

/**
 * Sends each signed presignature to every node; returns one { nodeUrl, lotIndex, stored, duplicate, error } per node
 * and lot, in nodeUrls then presigns order. A node that already holds a lot's presignature answers duplicate, so
 * calling this again only fills the gaps. Each round sends its submissions to all nodes at once. Submissions answered
 * LISTING_NOT_YET_CONFIRMED or RATE_LIMITED are sent again after PRESIGN_RETRY_DELAY_MS, at most PRESIGN_RETRY_LIMIT
 * times by default; their result is the last answer. maxRounds limits total submission rounds, including the first.
 * `wait` replaces the timer (tests pass one that returns at once).
 */
export async function submitAnchorPresigns({
  nodeUrls,
  revealTxid,
  presigns,
  fetchImpl = globalThis.fetch,
  wait = waitMs,
  maxRounds = PRESIGN_RETRY_LIMIT + 1,
}) {
  if (!Array.isArray(nodeUrls) || !Array.isArray(presigns)) throw new TypeError("nodeUrls and presigns are arrays");
  if (!Number.isSafeInteger(maxRounds) || maxRounds < 1) {
    throw new TypeError("maxRounds must be a positive safe integer");
  }
  const submissions = nodeUrls.flatMap((nodeUrl) =>
    presigns.map(({ lotIndex, psbt }) => ({ nodeUrl, lotIndex, psbt })),
  );
  const results = new Array(submissions.length);
  let pending = submissions.map((_, index) => index);
  for (let retry = 0; pending.length > 0; retry += 1) {
    if (retry > 0) await wait(PRESIGN_RETRY_DELAY_MS);
    const answers = await Promise.all(
      pending.map((index) => submitOnePresign({ ...submissions[index], revealTxid, fetchImpl })),
    );
    pending.forEach((index, position) => {
      results[index] = answers[position];
    });
    if (retry + 1 === maxRounds) break;
    pending = pending.filter((index) => RETRYABLE_PRESIGN_ERRORS.has(results[index].error));
  }
  return results;
}

/** The anchor input buildBuy spends, from a verified presignature PSBT. */
export function anchorInputFromPresign(psbtBase64) {
  const tx = Transaction.fromPSBT(Uint8Array.from(globalThis.atob(psbtBase64), (character) => character.charCodeAt(0)));
  const input = tx.getInput(0);
  const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return {
    witnessUtxo: { scriptHex: hex(input.witnessUtxo.script), amountSats: input.witnessUtxo.amount.toString() },
    tapInternalKey: input.tapInternalKey,
    tapKeySig: input.tapKeySig,
    sighashType: input.sighashType,
    estimatedWitnessBytes: 67,
  };
}

/**
 * Fetches a listing's presignatures from one node, re-verifies each against the lot in `statusView` (the buyer's own
 * view of the chain), and sets lot.anchorInput for those that verify. Returns the lot indexes now buyable.
 */
export async function attachAnchorPresigs({ nodeUrl, statusView, listingTxid, fetchImpl = globalThis.fetch }) {
  const listing = (statusView?.market?.listings ?? []).find((row) => row.id === String(listingTxid).toLowerCase());
  if (!listing) throw new RangeError("the listing is not open in the status view");
  const response = await fetchImpl(presignEndpoint(nodeUrl, `/listings/${listing.id}/presigs`));
  if (!response.ok) throw new Error(`node answered ${response.status} for the listing's presignatures`);
  const { presigs } = await response.json();
  const attached = [];
  for (const { lotIndex, psbt } of Array.isArray(presigs) ? presigs : []) {
    const lot = listing.lots.find((row) => row.lotIndex === lotIndex);
    try {
      verifyAnchorPresign({ psbtBase64: psbt, lot });
    } catch {
      continue;
    }
    lot.anchorInput = anchorInputFromPresign(psbt);
    attached.push(lotIndex);
  }
  return attached;
}
