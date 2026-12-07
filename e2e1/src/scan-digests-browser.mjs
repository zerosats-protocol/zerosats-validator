// Browser entry for the scan and lot digests alone: scanAcc (/notes/scan, /notes/scan-commitment) and lotsDigest
// (/market/lots). Its import graph is these two modules, note-scan-agreement and @noble/hashes' SHA-256, so a page that
// checks node answers does not load the proving code ./wallet-browser brings (test/consensus-browser.test.mjs enforces
// it). The functions are the same definitions ./wallet-browser exports.
export {
  SCAN_ACC_VERSION,
  scanAccSeed,
  scanAccBlockText,
  nextScanAcc,
  scanAccOverBlocks,
} from "./scan-accumulator.mjs";
export { LOTS_DIGEST_VERSION, lotsDigest } from "./lots-digest.mjs";
