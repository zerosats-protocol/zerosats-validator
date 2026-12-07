import { createKnownNoteStakeProofImplementation } from "../stake-proof-implementation.mjs";

export async function createKnownNoteStakeProofForTesting(options) {
  return createKnownNoteStakeProofImplementation(options);
}
