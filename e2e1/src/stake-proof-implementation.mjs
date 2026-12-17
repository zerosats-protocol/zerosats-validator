import { readFile } from "node:fs/promises";
import { groth16 } from "./groth16-browser.mjs";
import { loadVerificationKey } from "./verification-keys.mjs";
import { encodeGroth16Proof, validateGroth16PublicInputs, verifyGroth16 } from "./groth16-proof-binary.mjs";
import { deriveViewPublicKey } from "./exp2/note-encryption.mjs";
import { prepareSpendInputs } from "./spend-witness.mjs";
import { buildStakeStatement } from "./stake-statement.mjs";
import {
  deriveOperationalViewSecretFromSeed,
  deriveRefundSpendSecretFromSeed,
} from "./market-key-derivation-primitives-browser.mjs";
import { allocateViewKeyIndexes } from "../wallet-api/view-key-index.mjs";
import { VIEW_KEY_PURPOSES } from "./view-key-purposes.mjs";

const P = (poseidon, ...values) => poseidon.F.toObject(poseidon(values.map(BigInt))).toString();

/**
 * Node prover for STAKE from one or two notes (`inputs`, or the one-note `note` and `spendSecret`). The statement
 * comes from stake-statement.mjs, shared with the browser prover.
 */
export async function createKnownNoteStakeProofImplementation({
  note,
  spendSecret,
  inputs = [{ note, spendSecret }],
  leafCommitments,
  request,
  configPath,
  wasmPath,
  zkeyPath,
  verificationKeyPath,
}) {
  const config = JSON.parse(await readFile(configPath, "utf8"));
  const prepared = await prepareSpendInputs({ inputs, leafCommitments });
  const { change: changeViewKeyIndex, refund: refundViewKeyIndex } = allocateViewKeyIndexes(["change", "refund"], {
    requested: { change: request.changeViewKeyIndex, refund: request.refundViewKeyIndex },
    usedViewKeyIndexes: request.usedViewKeyIndexes,
  });
  const changeViewSecretHex = deriveOperationalViewSecretFromSeed({
    seedHex: request.seedHex,
    keyIndex: changeViewKeyIndex,
    purpose: VIEW_KEY_PURPOSES.stakeChange,
  });
  const refundViewSecretHex = deriveOperationalViewSecretFromSeed({
    seedHex: request.seedHex,
    keyIndex: refundViewKeyIndex,
    purpose: VIEW_KEY_PURPOSES.stakeRefundRecognition,
  });
  // The refund identity is its own seed-derived key, never the input note's owner (which a MINT already published),
  // so a STAKE cannot be linked to the note it spends. The testing-only entry preserves legacy fixture overrides.
  let unstakeRefundSpendSecret = null;
  let unstakeRefundPk = request.unstakeRefundPk;
  if (unstakeRefundPk === undefined) {
    ({ refundSpendSecret: unstakeRefundSpendSecret } = await deriveRefundSpendSecretFromSeed({
      seedHex: request.seedHex,
      keyIndex: refundViewKeyIndex,
    }));
    unstakeRefundPk = P(prepared.poseidon, unstakeRefundSpendSecret);
  }
  const viewPkHex = (secretHex) => Buffer.from(deriveViewPublicKey(Buffer.from(secretHex, "hex"))).toString("hex");
  const statement = buildStakeStatement({
    prepared,
    stakeAtomic: request.stakeAtomic,
    minimumStakeAtomic: config.nodes.stake_atomic_zsat,
    changeViewPkHex: viewPkHex(changeViewSecretHex),
    refundViewPkHex: viewPkHex(refundViewSecretHex),
    unstakeRefundPk,
    nodePayoutScriptHex: request.nodePayoutScriptHex,
    nodeSignPk: request.nodeSignPk,
    outputs: request.outputs,
  });
  const proving = await groth16.fullProve(statement.circuitInput, wasmPath, zkeyPath);
  const verificationKey = await loadVerificationKey(
    "transfer2x2-referral",
    verificationKeyPath,
    config.protocol?.network,
  );
  validateGroth16PublicInputs(proving.publicSignals);
  if (!(await verifyGroth16(verificationKey, proving.publicSignals, proving.proof)))
    throw new Error("STAKE Groth16 proof failed local verification");
  return {
    stake: statement.stake,
    stakeProof: { proof: encodeGroth16Proof(proving.proof), publicSignals: proving.publicSignals.map(String) },
    root: prepared.root,
    changeNote: statement.changeNote,
    changeViewSecretHex,
    unstakeRefundViewSecretHex: refundViewSecretHex,
    unstakeRefundSpendSecret,
    changeViewKeyIndex,
    refundViewKeyIndex,
    outputCommitments: proving.publicSignals.slice(2, 4).map(String),
    nullifiers: proving.publicSignals.slice(0, 2).map(String),
    proofVerified: true,
  };
}
