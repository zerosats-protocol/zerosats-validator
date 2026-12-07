import { createKnownNoteStakeProofImplementation } from "./stake-proof-implementation.mjs";

const STAKE_REFUND_KEY_NOT_ALLOWED = "STAKE_REFUND_KEY_NOT_ALLOWED";

export async function createKnownNoteStakeProof(options) {
  if (options?.request?.unstakeRefundPk !== undefined) {
    throw Object.assign(new Error("STAKE refund public key must be derived from the wallet seed"), {
      code: STAKE_REFUND_KEY_NOT_ALLOWED,
    });
  }
  return createKnownNoteStakeProofImplementation(options);
}
