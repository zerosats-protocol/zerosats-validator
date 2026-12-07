import { BN254_SCALAR_MODULUS } from "../params/consensus.mjs";
import { decodeGroth16Proof, verifyGroth16 } from "../encoding/proof-binary.mjs";
import {
  validateListingProofStatement,
  validateStakeProofStatement,
  validateTransferProofStatement,
} from "./proof-statements.mjs";

export async function verifyListingProof({ payload, verificationKey }) {
  try {
    const proofPackage = payload.listingProof;
    if (
      !(proofPackage?.proof instanceof Uint8Array) ||
      proofPackage.nullifiers?.length !== 2 ||
      proofPackage.outputCommitments?.length !== 2
    ) {
      throw new Error("LIST Groth16 proof package is missing or malformed");
    }

    const signals = [
      ...proofPackage.nullifiers,
      ...proofPackage.outputCommitments,
      (BigInt(payload.hbody) ** 2n % BN254_SCALAR_MODULUS).toString(),
      String(payload.noteRoot),
      "0",
      String(payload.vPubOutAtomic),
      String(payload.creditsSpent ?? 0),
      "1",
      String(payload.vPubOutAtomic),
      String(payload.hbody),
    ];
    if (!(await verifyGroth16(verificationKey, signals, decodeGroth16Proof(proofPackage.proof)))) {
      throw new Error("LIST Groth16 proof is invalid");
    }
    return {
      valid: true,
      ...validateListingProofStatement({ payload, signals }),
    };
  } catch (error) {
    return { valid: false, reason: error.message };
  }
}

export async function verifyStakeProof({ payload, verificationKey }) {
  try {
    const proofPackage = payload.stakeProof;
    if (
      !(proofPackage?.proof instanceof Uint8Array) ||
      proofPackage.nullifiers?.length !== 2 ||
      proofPackage.outputCommitments?.length !== 2
    ) {
      throw new Error("STAKE Groth16 proof package is missing or malformed");
    }

    const signals = [
      ...proofPackage.nullifiers,
      ...proofPackage.outputCommitments,
      (BigInt(payload.hbody) ** 2n % BN254_SCALAR_MODULUS).toString(),
      String(payload.noteRoot),
      "0",
      String(payload.stakeAtomic),
      "0",
      "1",
      String(payload.stakeAtomic),
      String(payload.hbody),
    ];
    if (!(await verifyGroth16(verificationKey, signals, decodeGroth16Proof(proofPackage.proof)))) {
      throw new Error("STAKE Groth16 proof is invalid");
    }
    return {
      valid: true,
      ...validateStakeProofStatement({ payload, signals }),
    };
  } catch (error) {
    return { valid: false, reason: error.message };
  }
}

export async function verifyTransferProof({ payload, verificationKey }) {
  try {
    if (
      !(payload?.proof instanceof Uint8Array) ||
      payload.nullifiers?.length !== 2 ||
      payload.outputCommitments?.length !== 2
    ) {
      throw new Error("TRANSFER Groth16 proof is missing or malformed");
    }

    const signals = [
      ...payload.nullifiers,
      ...payload.outputCommitments,
      (BigInt(payload.hbody) ** 2n % BN254_SCALAR_MODULUS).toString(),
      String(payload.root),
      "0",
      "0",
      String(payload.creditsSpent),
      "0",
      "0",
      String(payload.hbody),
    ];
    if (!(await verifyGroth16(verificationKey, signals, decodeGroth16Proof(payload.proof)))) {
      throw new Error("TRANSFER Groth16 proof is invalid");
    }
    return {
      valid: true,
      ...validateTransferProofStatement({ payload, signals }),
    };
  } catch (error) {
    return { valid: false, reason: error.message };
  }
}
