// Step 5b (coordinator, once 3 outside contributions are verified and published, each with its statement): fix the
// Bitcoin height whose block hash will be the beacon. The height must be at least 432 blocks (about 3 days) in the
// future when announced, so nobody, the coordinator included, can know the beacon while contributions are still open.
// Publish the record hash right after. A height is announced once; record-deviation.mjs can void it if too few outside
// contributions count.
// Usage: node ceremony/announce-beacon.mjs --ceremony=<dir> --height=<n> --current-tip=<n>
import { parseArgs, parseHeight } from "./lib.mjs";
import { appendToRecord, readRecord } from "./record.mjs";

const args = parseArgs(process.argv.slice(2), ["ceremony", "height", "current-tip"]);
const height = parseHeight(args.height, "height");
const atTip = parseHeight(args["current-tip"], "current-tip");
const { entries } = await readRecord(args.ceremony);
await appendToRecord(args.ceremony, entries, [{ type: "beacon-height", height, atTip }]);
console.log(`Beacon fixed to Bitcoin block ${height} (tip was ${atTip}). Publish that too, now.`);
// snarkjs keeps curve worker threads alive; exit explicitly once the work is done.
process.exit(0);
