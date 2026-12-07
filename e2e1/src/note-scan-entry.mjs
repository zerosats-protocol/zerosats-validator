import { hexToBytes } from "@noble/hashes/utils.js";
import { decryptNoteFields, matchDecryptedNoteToOwner } from "./note-scan-primitives.mjs";

// Internal boundary keeps candidate matching testable without adding test controls to the public scanner.
export async function scanEntry({
  entry,
  viewKeys,
  ownerPk,
  changeOwnerPk,
  changeViewKeyIndexes,
  controlledOwnerPks,
  poseidon,
  decryptFields = decryptNoteFields,
  matchOwner = matchDecryptedNoteToOwner,
  voucherBuyRho,
}) {
  if (!entry || typeof entry.ciphertextHex !== "string") return null;
  const candidateOwners = [
    ...new Set([ownerPk, changeOwnerPk, ...controlledOwnerPks].filter((owner) => owner !== undefined)),
  ];
  let ciphertext;
  try {
    ciphertext = hexToBytes(entry.ciphertextHex);
  } catch (error) {
    if (error instanceof RangeError || error instanceof TypeError) return null;
    throw error;
  }
  const rho = entry.type === "VOUCHER_BUY" ? await voucherBuyRho(entry.txid, 0) : undefined;
  for (const viewKey of viewKeys) {
    if (!Number.isSafeInteger(viewKey?.index) || typeof viewKey.secretHex !== "string") continue;
    let note;
    try {
      note = await decryptFields({
        viewSecret: hexToBytes(viewKey.secretHex),
        ciphertext,
        ...(rho === undefined ? {} : { rho }),
      });
    } catch (error) {
      if (error instanceof RangeError || error instanceof TypeError) continue;
      throw error;
    }
    if (note === null) continue;
    for (const candidateOwner of candidateOwners) {
      const recognized = await matchOwner({
        poseidon,
        note,
        ownerPk: candidateOwner,
        commitment: entry.commitment,
        assetId: entry.assetId ?? "0",
      });
      if (recognized === null) continue;
      return {
        ...recognized,
        viewKeyIndex: viewKey.index,
        txid: String(entry.txid ?? "").toLowerCase(),
        change:
          changeViewKeyIndexes.includes(viewKey.index) &&
          (String(candidateOwner) === String(changeOwnerPk) || controlledOwnerPks.has(String(candidateOwner))),
        refund: entry.kind === "REFUND" || entry.refund === true,
      };
    }
  }
  return null;
}
