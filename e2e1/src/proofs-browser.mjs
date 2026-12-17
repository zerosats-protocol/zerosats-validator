// Browser provers for TRANSFER and the chat holding proof. They take the proving files as URLs or bytes, check
// them against the wallet network's pins, build the circuit input with the same functions the Node provers use, and
// verify the proof locally against the pinned verification key before returning it.
import {
  NETWORK_MARKET_PARAMETERS,
  P2A_MARKER_SATS,
  P2A_MARKER_SCRIPT_HEX,
  verificationKeyCanonicalSha256For,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { canonicalVerificationKeySha256 } from "../../packages/zsat-core/src/rules/protocol-destinations.mjs";
import { proofArtifactsFor } from "../../packages/zsat-core/src/params/proof-artifacts.mjs";
import { x25519 } from "@noble/curves/ed25519.js";
import { VIEW_KEY_PURPOSES } from "./view-key-purposes.mjs";
import { walletNetworkSetting } from "../wallet-api/wallet-network.mjs";

// LIST witnesses (they hold spend secrets) stay in this module; callers only hold an empty token that refers to one.
const listingWitnesses = new WeakMap();

const hexToBytes = (hex) => Uint8Array.from(hex.match(/.{2}/g), (byte) => Number.parseInt(byte, 16));
const bytesToHex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

function requirePinnedVerificationKey(verificationKey, pinnedName, network) {
  const pinned =
    verificationKeyCanonicalSha256For(network)[pinnedName] ??
    proofArtifactsFor(network)[pinnedName]?.verificationKeyCanonicalSha256;
  if (!pinned || canonicalVerificationKeySha256(verificationKey) !== pinned) {
    throw Object.assign(new Error(`${pinnedName} verification key differs from the pinned key`), {
      code: "VERIFICATION_KEY_MISMATCH",
    });
  }
}

async function proveAndVerify(circuit, pinnedKeyName, circuitInput, { wasm, zkey, verificationKey }) {
  const network = walletNetworkSetting();
  requirePinnedVerificationKey(verificationKey, pinnedKeyName, network);
  const { groth16 } = await import("./groth16-browser.mjs");
  const { loadPinnedProofArtifact } = await import("./proof-artifacts-browser.mjs");
  const { encodeGroth16Proof, validateGroth16PublicInputs, verifyGroth16 } = await import("./groth16-proof-binary.mjs");
  const [wasmFile, zkeyFile] = await Promise.all([
    loadPinnedProofArtifact(circuit, "wasm", wasm, network),
    loadPinnedProofArtifact(circuit, "zkey", zkey, network),
  ]);
  const proving = await groth16.fullProve(circuitInput, wasmFile, zkeyFile);
  const publicSignals = proving.publicSignals.map(String);
  validateGroth16PublicInputs(publicSignals);
  if (!(await verifyGroth16(verificationKey, publicSignals, proving.proof))) {
    throw new Error(`${circuit} proof failed local verification`);
  }
  return { publicSignals, proofBytes: encodeGroth16Proof(proving.proof) };
}

/**
 * TRANSFER from one or two of the wallet's notes. `recipient` is `{ ownerPk, viewPkHex }` from decodeZsatAddress, or
 * null to merge the inputs into one note of the wallet's own. Change goes to a seed-derived view key.
 */
export async function createTransferProofInBrowser({
  inputs,
  leafCommitments,
  noteTree,
  recipient = null,
  transferValueAtomic = null,
  recipientCredits = 0,
  creditsSpent = 0,
  seedHex,
  changeViewKeyIndex,
  usedViewKeyIndexes,
  extraOutputs = [],
  relayNodePayoutScriptHex,
  wasm,
  zkey,
  verificationKey,
}) {
  const { allocateViewKeyIndexes } = await import("../wallet-api/view-key-index.mjs");
  const { deriveOperationalViewSecretFromSeed } = await import("./market-key-derivation-primitives-browser.mjs");
  const { prepareSpendInputs } = await import("./spend-witness.mjs");
  const { buildTransferStatement, transferProofResult } = await import("./transfer-statement.mjs");
  const { change } = allocateViewKeyIndexes(["change"], {
    requested: { change: changeViewKeyIndex },
    usedViewKeyIndexes,
  });
  const changeViewSecretHex = deriveOperationalViewSecretFromSeed({
    seedHex,
    keyIndex: change,
    purpose: VIEW_KEY_PURPOSES.transferChange,
  });
  const prepared = await prepareSpendInputs({ inputs, leafCommitments, noteTree });
  const statement = await buildTransferStatement({
    prepared,
    recipient,
    transferValueAtomic,
    recipientCredits,
    creditsSpent,
    changeViewPkHex: bytesToHex(x25519.getPublicKey(hexToBytes(changeViewSecretHex))),
    markerSats: Number(P2A_MARKER_SATS),
    markerScriptHex: P2A_MARKER_SCRIPT_HEX,
    extraOutputs,
    relayNodePayoutScriptHex,
  });
  const proof = await proveAndVerify("transfer2x2Referral", "transfer2x2Referral", statement.circuitInput, {
    wasm,
    zkey,
    verificationKey,
  });
  return { ...transferProofResult(statement, prepared, proof), changeViewKeyIndex: change };
}

/**
 * STAKE from one or two of the wallet's notes (two notes together can reach MIN_STAKE when one cannot). The refund
 * identity and both view keys come from the seed, so the STAKE cannot be linked to the notes it spends.
 */
export async function createStakeProofInBrowser({
  inputs,
  leafCommitments,
  noteTree,
  seedHex,
  stakeAtomic,
  nodePayoutScriptHex,
  nodeSignPk,
  outputs,
  changeViewKeyIndex,
  refundViewKeyIndex,
  usedViewKeyIndexes,
  wasm,
  zkey,
  verificationKey,
}) {
  const { allocateViewKeyIndexes } = await import("../wallet-api/view-key-index.mjs");
  const { deriveOperationalViewSecretFromSeed, deriveRefundSpendSecretFromSeed } = await import(
    "./market-key-derivation-primitives-browser.mjs"
  );
  const { prepareSpendInputs } = await import("./spend-witness.mjs");
  const { buildStakeStatement } = await import("./stake-statement.mjs");
  const { change, refund } = allocateViewKeyIndexes(["change", "refund"], {
    requested: { change: changeViewKeyIndex, refund: refundViewKeyIndex },
    usedViewKeyIndexes,
  });
  const viewPkHex = (keyIndex, purpose) =>
    bytesToHex(x25519.getPublicKey(hexToBytes(deriveOperationalViewSecretFromSeed({ seedHex, keyIndex, purpose }))));
  const prepared = await prepareSpendInputs({ inputs, leafCommitments, noteTree });
  const { refundSpendSecret } = await deriveRefundSpendSecretFromSeed({ seedHex, keyIndex: refund });
  const unstakeRefundPk = prepared.poseidon.F.toObject(prepared.poseidon([BigInt(refundSpendSecret)])).toString();
  const statement = buildStakeStatement({
    prepared,
    stakeAtomic,
    // The minimum is per network (signet 1,000 ZSAT, mainnet and regtest 100,000 ZSAT), as the node ledger checks it.
    minimumStakeAtomic: NETWORK_MARKET_PARAMETERS[walletNetworkSetting()].minimumStakeAtomic,
    changeViewPkHex: viewPkHex(change, VIEW_KEY_PURPOSES.stakeChange),
    refundViewPkHex: viewPkHex(refund, VIEW_KEY_PURPOSES.stakeRefundRecognition),
    unstakeRefundPk,
    nodePayoutScriptHex,
    nodeSignPk,
    outputs,
  });
  const proof = await proveAndVerify("transfer2x2Referral", "transfer2x2Referral", statement.circuitInput, {
    wasm,
    zkey,
    verificationKey,
  });
  return {
    stake: statement.stake,
    hbody: statement.unsigned.hbody,
    stakeProof: { proof: proof.proofBytes, publicSignals: proof.publicSignals },
    root: prepared.root,
    changeNote: statement.changeNote,
    changeViewKeyIndex: change,
    refundViewKeyIndex: refund,
    outputCommitments: proof.publicSignals.slice(2, 4),
    nullifiers: proof.publicSignals.slice(0, 2),
  };
}

/**
 * LIST step 1, before prepareList: the change note and the seller refund identity, both seed-derived, which the LIST
 * payload (and so its hbody) carries. `vPubOutAtomic` is the lot principal plus seller burn that prepareList quotes.
 * The result holds the spend witness; pass it unchanged to createListingProofInBrowser.
 */
export async function createListingChangeInBrowser({
  inputs,
  leafCommitments,
  noteTree,
  seedHex,
  vPubOutAtomic,
  creditsSpent = 0,
  changeViewKeyIndex,
  refundViewKeyIndex,
  usedViewKeyIndexes,
}) {
  const { allocateViewKeyIndexes } = await import("../wallet-api/view-key-index.mjs");
  const { deriveOperationalViewSecretFromSeed } = await import("./market-key-derivation-primitives-browser.mjs");
  const { createRefundRecognition } = await import("./market-settlement.mjs");
  const { prepareSpendInputs } = await import("./spend-witness.mjs");
  const { buildListingChange } = await import("./listing-statement.mjs");
  const { change, refund } = allocateViewKeyIndexes(["change", "refund"], {
    requested: { change: changeViewKeyIndex, refund: refundViewKeyIndex },
    usedViewKeyIndexes,
  });
  const prepared = await prepareSpendInputs({ inputs, leafCommitments, noteTree });
  const changeViewSecretHex = deriveOperationalViewSecretFromSeed({
    seedHex,
    keyIndex: change,
    purpose: VIEW_KEY_PURPOSES.listingStakeChange,
  });
  const listingChange = buildListingChange({
    prepared,
    vPubOutAtomic,
    creditsSpent,
    changeViewPkHex: bytesToHex(x25519.getPublicKey(hexToBytes(changeViewSecretHex))),
  });
  const refundTerms = await createRefundRecognition({ seedHex, viewKeyIndex: refund });
  return {
    noteRoot: prepared.root,
    changeCiphertextHex: listingChange.changeCiphertextHex,
    sellerRefundPk: refundTerms.sellerRefundPk,
    sellerRefundViewPkHex: refundTerms.sellerRefundViewPkHex,
    sellerRecognitionCiphertextHex: refundTerms.ciphertextHex,
    changeNote: listingChange.changeNote,
    changeViewKeyIndex: change,
    refundViewKeyIndex: refund,
    witness: listingWitnessToken({ prepared, listingChange }),
  };
}

function listingWitnessToken(witness) {
  const token = Object.freeze({});
  listingWitnesses.set(token, witness);
  return token;
}

/** LIST step 2, after prepareList fixed hbody: the listing proof buildList takes as `listingProof`. */
export async function createListingProofInBrowser({ listingChange, hbody, wasm, zkey, verificationKey }) {
  const { listingCircuitInput } = await import("./listing-statement.mjs");
  const witness = listingWitnesses.get(listingChange?.witness);
  if (!witness) throw new TypeError("listingChange must come from createListingChangeInBrowser in this page");
  const { prepared, listingChange: change } = witness;
  const circuitInput = listingCircuitInput({ prepared, change, hbody });
  const proof = await proveAndVerify("transfer2x2Referral", "transfer2x2Referral", circuitInput, {
    wasm,
    zkey,
    verificationKey,
  });
  return {
    proof: proof.proofBytes,
    publicSignals: proof.publicSignals,
    nullifiers: proof.publicSignals.slice(0, 2),
    outputCommitments: proof.publicSignals.slice(2, 4),
  };
}

/** The chat holding proof from a circuit input built by buildHoldProofInput. */
export async function createHoldProofInBrowser({ circuitInput, wasm, zkey, verificationKey }) {
  const { publicSignals, proofBytes } = await proveAndVerify("hold", "hold", circuitInput, {
    wasm,
    zkey,
    verificationKey,
  });
  return { proof: proofBytes, publicSignals };
}
