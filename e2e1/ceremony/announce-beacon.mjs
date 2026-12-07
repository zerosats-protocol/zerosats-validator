// Step 5b (coordinator, before the last contribution is accepted): fix the Bitcoin height whose block hash will be
// the beacon. The height must be in the future when announced (about 1 day ahead), so nobody, the coordinator
// included, can know the beacon while contributions are still open. Publish the transcript right after.
// Usage: node ceremony/announce-beacon.mjs --ceremony=<dir> --height=<n> --current-tip=<n>
import { resolve } from "node:path";
import { parseArgs, readJson, writeJson } from "./lib.mjs";

const MIN_BLOCKS_AHEAD = 144;
const args = parseArgs(process.argv.slice(2), ["ceremony", "height", "current-tip"]);
const height = Number(args.height);
const tip = Number(args["current-tip"]);
if (!Number.isSafeInteger(height) || !Number.isSafeInteger(tip)) throw new TypeError("heights must be integers");
if (height < tip + MIN_BLOCKS_AHEAD)
  throw new RangeError(`beacon height must be at least ${MIN_BLOCKS_AHEAD} blocks ahead`);
const path = resolve(args.ceremony, "transcript.json");
const transcript = await readJson(path);
if (transcript.announcedBeaconHeight !== undefined) throw new Error("a beacon height was already announced");
transcript.announcedBeaconHeight = height;
transcript.announcedAtTip = tip;
await writeJson(path, transcript);
console.log(`Beacon fixed to Bitcoin block ${height} (tip was ${tip}). Publish transcript.json now.`);
// snarkjs keeps curve worker threads alive; exit explicitly once the work is done.
process.exit(0);
