/** Version of the scanAcc a /notes/scan block carries and /notes/scan-commitment returns. */
export const SCAN_ACC_VERSION: 1;
/** Domain string of the scanAcc seed: SHA256(UTF8(SCAN_ACC_DOMAIN + network)). */
export const SCAN_ACC_DOMAIN: "ZSAT-SCAN-ACC-v1\0";
/** A /notes/scan block as parsed from the wire JSON. */
export type ScanAccWireBlock = Readonly<Record<string, unknown>>;
/** The scanAcc before the network's first replayed block (its MINT start height), as 64 lowercase hex. */
export function scanAccSeed(network: string): string;
/** The canonical JSON text of a block that scanAcc hashes (sorted keys, derivable fields removed). */
export function scanAccBlockText(wireBlock: ScanAccWireBlock): string;
/** scanAcc after `wireBlock`, given the value after the block before it (or scanAccSeed for the first block). */
export function nextScanAcc(previousScanAcc: string, wireBlock: ScanAccWireBlock): string;
/** scanAcc after the last of consecutive `wireBlocks`, starting from `previousScanAcc`. */
export function scanAccOverBlocks(previousScanAcc: string, wireBlocks: readonly ScanAccWireBlock[]): string;
