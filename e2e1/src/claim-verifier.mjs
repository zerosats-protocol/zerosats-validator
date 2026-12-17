import {
  deriveClaimNote,
  verifyClaimTransaction as verifyClaimTransactionCore,
} from "../../packages/zsat-core/src/rules/claim-verifier.mjs";
import { claimOwnerProofVerifierFor } from "./claim-owner-proof.mjs";
import { deriveBuyerOneTimeKey } from "./market-settlement.mjs";
import { rememberBuyerKeyIndex } from "./buyer-index-wallet.mjs";
import { MAX_BUYER_KEY_INDEX } from "../../packages/zsat-core/src/params/consensus.mjs";

export { deriveClaimNote };

export async function verifyClaimTransaction(options) {
  return verifyClaimTransactionCore({
    ...options,
    verifyOwnerProof: options.verifyOwnerProof ?? claimOwnerProofVerifierFor(options.config?.protocol?.network),
  });
}

export async function recoverClaimNotesFromSeed({ seedHex, claimTxid, ticket, valueAtomic, credits, config }) {
  let buyerKeyIndex;
  try {
    buyerKeyIndex = BigInt(ticket?.buyerKeyIndex);
  } catch {
    throw new TypeError("CLAIM merged ticket is invalid");
  }
  if (buyerKeyIndex < 0n || buyerKeyIndex > MAX_BUYER_KEY_INDEX) throw new TypeError("CLAIM merged ticket is invalid");
  const key = await deriveBuyerOneTimeKey({ seedHex, keyIndex: buyerKeyIndex });
  if (key.buyerPk !== String(ticket.ownerPk)) return { notes: [] };
  rememberBuyerKeyIndex(buyerKeyIndex);
  const row = {
    valueAtomic: String(valueAtomic),
    credits: Number(credits),
    oneTimeOwnerPk: key.buyerPk,
  };
  const note = await deriveClaimNote({
    txid: claimTxid,
    sequence: 0,
    row,
    config,
  });
  if (note.commitment !== String(ticket.commitment)) return { notes: [] };
  return {
    notes: [
      {
        ...note,
        ownerPk: key.buyerPk,
        valueAtomic: String(valueAtomic),
        credits: Number(credits),
        buyerKeyIndex: buyerKeyIndex.toString(),
        sequence: 0,
        claimTxid,
      },
    ],
  };
}

export async function recoverClaimNotesFromChain({ seedHex, records, config }) {
  if (!Array.isArray(records)) throw new TypeError("CLAIM chain records must be an array");
  const notes = [];
  for (const record of records) {
    const recovered = await recoverClaimNotesFromSeed({
      seedHex,
      claimTxid: record.claimTxid,
      ticket: record.ticket,
      valueAtomic: record.valueAtomic,
      credits: record.credits,
      config,
    });
    notes.push(...recovered.notes);
  }
  return { notes };
}
