// Where each network's proof files are. The test networks' development keys are in build/<circuit>/, mainnet's sealed
// keys in build/mainnet/<circuit>/ and the rehearsal's own in build/rehearsal/<circuit>/. So installing one set never
// replaces another: checkouts may share one build directory, and a replaced development key would stop every regtest
// and signet node that runs from it.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { NETWORK_PROOF_KEY_SET } from "../../packages/zsat-core/src/params/consensus.mjs";

// A path alone refuses no network: loading a key does (verification-keys.mjs), with the code that stops a node.
const KEY_SET_DIRECTORY = { mainnet: "mainnet", rehearsal: "rehearsal" };
const BUILD_ROOT = fileURLToPath(new URL("../build", import.meta.url));

export function proofFilesDir(circuit, network, buildRoot = BUILD_ROOT) {
  return resolve(buildRoot, KEY_SET_DIRECTORY[NETWORK_PROOF_KEY_SET[network]] ?? ".", circuit);
}

export function verificationKeyPathFor(circuit, network) {
  return resolve(proofFilesDir(circuit, network), "verification_key.json");
}
