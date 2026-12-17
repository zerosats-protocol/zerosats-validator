import { getMintStartHeight } from "../../packages/zsat-core/src/params/consensus.mjs";
import { isMainModule } from "./is-main-module.mjs";

function parseNetworkArgument(argumentsList) {
  if (argumentsList.length !== 2 || argumentsList[0] !== "--network") {
    throw new TypeError("usage: print-mint-start-height.mjs --network <regtest|signet|rehearsal|mainnet>");
  }
  const network = argumentsList[1];
  if (!["regtest", "signet", "rehearsal", "mainnet"].includes(network)) {
    throw new TypeError("--network must be regtest, signet, rehearsal, or mainnet");
  }
  return network;
}

try {
  if (isMainModule(import.meta.url)) {
    const network = parseNetworkArgument(process.argv.slice(2));
    process.stdout.write(`${getMintStartHeight(network)}\n`);
  }
} catch (error) {
  const errorMessage = error.code === "MINT_START_HEIGHT_NOT_FROZEN" ? error.code : error.code ?? error.message;
  process.stderr.write(`${errorMessage}\n`);
  process.exitCode = 1;
}
