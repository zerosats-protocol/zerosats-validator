// Step 5c (coordinator, only if it comes to that): record that the ceremony left its usual path.
// --discount: outside contributions that stop counting, for example because a participant says that their randomness
// leaked. The rounds stay in the chain. Fewer than 3 that count with a statement, and the ceremony is not sealed.
// --void-height: give up the announced beacon height, so that another can be announced once 3 outside contributions
// count again. Refused while 3 still count. The record says whether the block was already known.
// Usage: node ceremony/record-deviation.mjs --ceremony=<dir> --current-tip=<n> --reason=<text>
//          [--discount=<NNNN[,NNNN]>] [--void-height=<announced height>]
import { parseArgs, parseHeight } from "./lib.mjs";
import { appendToRecord, countedExternalRounds, MIN_EXTERNAL_CONTRIBUTIONS, readRecord } from "./record.mjs";

const args = parseArgs(process.argv.slice(2), ["ceremony", "reason", "current-tip"]);
const atTip = parseHeight(args["current-tip"], "current-tip");
const reason = args.reason.trim();
const additions = [];
if (typeof args.discount === "string") {
  additions.push({ type: "contributions-discounted", discountedRounds: args.discount.split(","), atTip, reason });
}
if (args["void-height"] !== undefined) {
  const voidedHeight = parseHeight(args["void-height"], "void-height");
  const blockAlreadyKnown = atTip >= voidedHeight;
  additions.push({ type: "beacon-height-voided", voidedHeight, blockAlreadyKnown, atTip, reason });
}
if (additions.length === 0) throw new TypeError("--discount or --void-height is required");

const { entries } = await readRecord(args.ceremony);
const { state } = await appendToRecord(args.ceremony, entries, additions);
const left = countedExternalRounds(state).length;
console.log(`${left} outside participants with a statement count.`);
if (left < MIN_EXTERNAL_CONTRIBUTIONS) {
  const height = state.announcedBeaconHeight;
  if (height === undefined) console.log(`Announce a height once ${MIN_EXTERNAL_CONTRIBUTIONS} count.`);
  else console.log(`Too few to seal. Invite more participants, or void height ${height} with --void-height.`);
}
// snarkjs keeps curve worker threads alive; exit explicitly once the work is done.
process.exit(0);
