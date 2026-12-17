// Deploy check: whether this code has an opening height for phase two on a network. Prints "none" only if it has none;
// otherwise the height, or "open" on a network that is not staged. Before phase two nobody is paid for vouchers, so
// install.sh sets up the voucher hot wallet on mainnet and the rehearsal only when this is not "none".
//   node scripts/phase-two-height.mjs --network <signet|rehearsal|mainnet>
import { launchPhaseFor } from "../../packages/zsat-core/src/params/launch-phase.mjs";

const [networkFlag, network] = process.argv.slice(2);
if (networkFlag !== "--network" || process.argv.length !== 4) {
  throw new TypeError("usage: phase-two-height.mjs --network <signet|rehearsal|mainnet>");
}
const { staged, phaseTwoOpeningHeight } = launchPhaseFor(network);
process.stdout.write(`${staged ? (phaseTwoOpeningHeight ?? "none") : "open"}\n`);
