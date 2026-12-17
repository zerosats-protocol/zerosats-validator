// Deploy check: the verification keys in a build directory are the ones pinned for the target network, so a wrong key
// stops the deployment instead of the node's start. Prints one line per key the network needs:
// the key's directory within <directory>, where the node reads it (src/proof-key-files.mjs).
// A network with mainnet's rules must first pass the launch guard's key check, which refuses rehearsal keys on mainnet.
//   node scripts/check-deploy-keys.mjs --network <signet|rehearsal|mainnet> --build <directory>
import { relative, resolve } from "node:path";
import { hasMainnetRules, NETWORK_PROOF_KEY_SET } from "../../packages/zsat-core/src/params/consensus.mjs";
import { assertMainnetProofKeys } from "../../packages/zsat-core/src/params/launch-proof-keys.mjs";
import { proofFilesDir } from "../src/proof-key-files.mjs";
import { isVerificationKeyPinned, loadVerificationKey } from "../src/verification-keys.mjs";

const [networkFlag, network, buildFlag, buildDirectory] = process.argv.slice(2);
if (networkFlag !== "--network" || buildFlag !== "--build" || !buildDirectory || process.argv.length !== 6) {
  throw new TypeError("usage: check-deploy-keys.mjs --network <signet|rehearsal|mainnet> --build <directory>");
}
try {
  if (hasMainnetRules(network)) assertMainnetProofKeys(undefined, NETWORK_PROOF_KEY_SET[network]);
  for (const circuit of ["transfer2x2-referral", "claim-owner", "hold"]) {
    // hold is a chat circuit: a network that has not pinned it runs without it. The other two are always needed.
    if (circuit === "hold" && !isVerificationKeyPinned(circuit, network)) continue;
    const directory = proofFilesDir(circuit, network, resolve(buildDirectory));
    await loadVerificationKey(circuit, resolve(directory, "verification_key.json"), network);
    process.stdout.write(`${relative(resolve(buildDirectory), directory)}\n`);
  }
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
