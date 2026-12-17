// The files a mainnet node reads its proof keys from, under filled-mainnet-loader.mjs with ZSAT_TEST_MAINNET_KEY_FILES:
// every reader of a proof key is asked once, and none of the files exists before the ceremony.
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { VERIFICATION_KEY_ERROR_CODES } from "../../../packages/zsat-core/src/rules/verification-key-errors.mjs";
import { createRelayDraftValidator, createRelaySpendVerifiers } from "../../node-api/relay-validation.mjs";
import { createClaimOwnerProof } from "../../src/claim-owner-proof.mjs";
import {
  createFormalReplayCallbacks,
  loadFormalReplayProofKeySha256,
  preloadVerificationKeys,
} from "../../src/formal-replay-callbacks.mjs";
import { encodeGroth16Proof } from "../../src/groth16-proof-binary.mjs";
import { verifyHoldProof } from "../../src/hold-proof.mjs";
import { verificationKeyPathFor } from "../../src/proof-key-files.mjs";
import { loadVerificationKey } from "../../src/verification-keys.mjs";
import { filledMainnetConfig } from "./filled-mainnet-config.mjs";
import { transferRelayRequest } from "./relay-transfer-request.mjs";

const E2E_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const config = await filledMainnetConfig();
const callbacks = createFormalReplayCallbacks(config);
const spendVerifiers = createRelaySpendVerifiers({ config });
// Curve generators: no proof, but points every reader decodes before it asks for its key.
const { vk_gamma_2: generatorG2 } = await loadVerificationKey(
  "hold",
  verificationKeyPathFor("hold", "regtest"),
  "regtest",
);
const proof = encodeGroth16Proof({
  protocol: "groth16",
  curve: "bn128",
  pi_a: ["1", "2", "1"],
  pi_b: generatorG2,
  pi_c: ["1", "2", "1"],
});
const statement = {
  root: "1",
  nfRoot: "2",
  groupId: "3",
  epoch: "4",
  threshold: "5",
  groupNf: ["6", "7", "8", "9"],
  chatPkHash: "10",
};
const readers = {
  preload: () => preloadVerificationKeys("mainnet"),
  status: () => loadFormalReplayProofKeySha256("mainnet"),
  transfer: () => callbacks.verifyTransfer({ payload: {} }),
  stake: () => callbacks.verifyStake({ payload: {} }),
  claim: () => callbacks.verifyClaimOwnerProof({ ownerId: "1", claimPayloadHash: "2", proof }),
  claimProof: () =>
    createClaimOwnerProof({ ownerId: "1", claimPayloadHash: "2", spendSecret: "3", network: "mainnet" }),
  hold: () => verifyHoldProof({ statement, proof, network: "mainnet" }),
  relay: async () => createRelayDraftValidator({ config })(await transferRelayRequest()),
  relaySpendTransfer: async () => spendVerifiers.TRANSFER({}),
  relaySpendList: async () => spendVerifiers.LIST({}),
  relaySpendStake: async () => spendVerifiers.STAKE({}),
};
const paths = {};
for (const [name, read] of Object.entries(readers)) {
  paths[name] = await read().then(
    () => "read a key",
    (error) =>
      error.code === VERIFICATION_KEY_ERROR_CODES.UNREADABLE ? relative(E2E_ROOT, error.cause.path) : String(error),
  );
}
console.log(JSON.stringify(paths));
process.exit(0);
