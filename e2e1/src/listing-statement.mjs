// The LIST statement from prepared spend inputs, shared by the Node LIST prover and the browser prover; no Buffer,
// no node:*. A LIST is built in two steps because the change ciphertext is part of the payload (and so of hbody):
// first the change note, then, once prepareList has fixed hbody, the circuit input.
import { Bytes } from "../../packages/zsat-core/src/encoding/bytes.mjs";
import { encryptNote } from "./exp2/note-encryption.mjs";
import { getRandomBytes } from "./random-bytes.mjs";
import { randomNonzeroField, viewPublicKeyFromHex } from "./spend-witness.mjs";

/** The change note left after `vPubOutAtomic` (lot principal plus seller burn) and `creditsSpent` leave the notes. */
export function buildListingChange({ prepared, vPubOutAtomic, creditsSpent = 0, changeViewPkHex }) {
  const vPubOut = BigInt(vPubOutAtomic);
  const credits = BigInt(creditsSpent);
  if (vPubOut <= 0n || vPubOut > prepared.totalValueAtomic) {
    throw new RangeError("LIST notes cannot cover the listed lot principal plus seller burn");
  }
  if (credits < 0n || credits > prepared.totalCredits) throw new RangeError("LIST credit spend exceeds the notes");
  const changeViewPk = viewPublicKeyFromHex(changeViewPkHex, "change view key");
  const changeNote = {
    assetId: 0,
    value: (prepared.totalValueAtomic - vPubOut).toString(),
    credits: (prepared.totalCredits - credits).toString(),
    rho: prepared.outputRhos[0],
    s: randomNonzeroField(),
    memoHash: getRandomBytes(32),
  };
  const changeCiphertextHex = Bytes.from(encryptNote(changeViewPk, changeNote)).toString("hex");
  return { changeNote, changeCiphertextHex, vPubOutAtomic: vPubOut.toString(), creditsSpent: credits.toString() };
}

/** The circuit input once the LIST payload's hbody is known. */
export function listingCircuitInput({ prepared, change, hbody }) {
  return {
    ...prepared.circuitInputs,
    assetId: "0",
    vPubOut: change.vPubOutAtomic,
    creditsSpent: change.creditsSpent,
    listingMode: "1",
    listingAmount: change.vPubOutAtomic,
    hbody: String(hbody),
    valueOut: [change.changeNote.value, "0"],
    creditsOut: [change.changeNote.credits, "0"],
    ownerPkOut: [prepared.ownerPk, prepared.secondInputOwnerPk],
    rhoOut: prepared.outputRhos,
    sOut: [change.changeNote.s, randomNonzeroField()],
  };
}
