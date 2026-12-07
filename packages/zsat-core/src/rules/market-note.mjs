import { MAX_BUY_LOTS } from "../params/consensus.mjs";
import { canonicalField, poseidonHash, txidHalves } from "./note-primitives.mjs";
import { computeNoteCommitment } from "./note-commitment.mjs";

export async function deriveMarketNote({ txid, lotIndex, valueAtomic, ownerPk, domain, listingTxid = null }) {
  if (!Number.isInteger(lotIndex) || lotIndex < 0 || lotIndex >= MAX_BUY_LOTS) {
    throw new RangeError(`lotIndex must be in [0, ${MAX_BUY_LOTS - 1}]`);
  }
  const owner = canonicalField(ownerPk, "note owner");
  const value = BigInt(valueAtomic);
  if (value < 0n || value > 0xffffffffffffffffn) {
    throw new RangeError("note value must fit u64");
  }
  const [high, low] = txidHalves(txid, "spending txid");
  let rho;
  if (listingTxid === null) {
    rho = await poseidonHash([canonicalField(domain, "rho domain"), high, low, lotIndex]);
  } else {
    const [listingHigh, listingLow] = txidHalves(listingTxid, "listing txid");
    const lotIdentity = await poseidonHash([listingHigh, listingLow, lotIndex]);
    rho = await poseidonHash([canonicalField(domain, "rho domain"), high, low, BigInt(lotIdentity)]);
  }
  const note = { assetId: 0, valueAtomic: value, credits: 0, rho };
  const commitment = await computeNoteCommitment(note, owner, poseidonHash);
  return {
    assetId: 0,
    valueAtomic: value.toString(),
    credits: "0",
    ownerPk: owner.toString(),
    rho,
    commitment,
  };
}
