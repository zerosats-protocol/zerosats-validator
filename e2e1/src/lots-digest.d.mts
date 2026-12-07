/** Version of the lotsDigest /market/lots returns. */
export const LOTS_DIGEST_VERSION: 1;
/** Domain string that starts the hashed message. */
export const LOTS_DIGEST_DOMAIN: "ZSAT-LOTS-DIGEST-v1\0";
/** A /market/lots lot as the wire JSON carries it; only the digested fields are read. */
export interface LotsDigestLot {
  readonly listingTxid: string;
  readonly lotIndex: number;
  readonly listedHeight: number | null;
  readonly status: string;
  readonly unitPriceSats: number;
  readonly valueAtomic: string;
  readonly assignedStakeTxid: string | null;
  readonly nodePayoutScriptHex: string | null;
}
/** The digest over every lot of a /market/lots query (all pages, in /market/lots order), as 64 lowercase hex. */
export function lotsDigest(view: {
  readonly network: string;
  readonly height: number;
  readonly blockHash: string | null;
  readonly minPriceSats?: number | null;
  readonly maxPriceSats?: number | null;
  readonly lots: readonly LotsDigestLot[];
}): string;
