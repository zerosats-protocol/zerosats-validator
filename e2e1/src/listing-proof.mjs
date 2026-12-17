import { readFile } from "node:fs/promises";
import { groth16 } from "./groth16-browser.mjs";
import { loadVerificationKey } from "./verification-keys.mjs";
import { encodeGroth16Proof, validateGroth16PublicInputs, verifyGroth16 } from "./groth16-proof-binary.mjs";
import { getPoseidon } from "../../packages/zsat-core/src/rules/note-primitives.mjs";
import { decryptNote, deriveViewPublicKey, noteCommitmentMatches } from "./exp2/note-encryption.mjs";
import { createRefundRecognition } from "./market-settlement.mjs";
import { createListingPayload, createStakePayload } from "./market-payload.mjs";
import { quoteCurrentPriceListingBurn } from "./market-policy.mjs";
import { lotAmountSats } from "./price-ticks.mjs";
import { decodeMintPayloadV4 } from "./mint-payload-v3.mjs";
import { deriveMintNotes } from "./mint-notes.mjs";
import { mintReportAllocation } from "./mint-report-allocation.mjs";
import { commitmentsForMintNotes } from "./mint-note-tree.mjs";
import { prepareSpendInputs } from "./spend-witness.mjs";
import { buildListingChange, listingCircuitInput } from "./listing-statement.mjs";
import { buildStakeStatement } from "./stake-statement.mjs";
import {
  deriveOperationalViewSecretFromSeed,
  deriveRefundSpendSecretFromSeed,
} from "./market-key-derivation-primitives-browser.mjs";
import { scanEncryptedNoteFromSeed } from "./seed-note-scanning.mjs";
import { allocateViewKeyIndexes } from "../wallet-api/view-key-index.mjs";
import { VIEW_KEY_PURPOSES } from "./view-key-purposes.mjs";

const P = (poseidon, ...xs) => poseidon.F.toObject(poseidon(xs.map(BigInt))).toString();

export async function cMintLeaves({ chainReportPath, fixtureDir, config, poseidon }) {
  const report = JSON.parse(await readFile(chainReportPath, "utf8"));
  const replayByTxid = new Map();
  for (const replay of Object.values(report.oversell_replays ?? {}))
    for (const tx of replay.transactions ?? []) replayByTxid.set(tx.txid, tx);
  const leaves = [];
  const cases = [...report.cases].sort(
    (a, b) => a.reveal_height - b.reveal_height || a.actual_tx_index - b.actual_tx_index,
  );
  for (const item of cases) {
    const replayed = replayByTxid.get(item.reveal_txid);
    if (!replayed?.accepted) continue;
    const allocation = mintReportAllocation(replayed);
    const meta = JSON.parse(await readFile(`${fixtureDir}/${item.label}-payload.json`, "utf8"));
    const payload = Buffer.from(meta.payloadHex, "hex");
    const record = decodeMintPayloadV4(payload);
    const notes = await deriveMintNotes({
      record,
      txid: item.reveal_txid,
      ...allocation,
      config,
    });
    leaves.push(...commitmentsForMintNotes(notes));
  }
  return leaves;
}

async function transferNotes(path, poseidon) {
  const transfer = JSON.parse(await readFile(path, "utf8"));
  const keys = JSON.parse(await readFile(`${path}.keys.json`, "utf8"));
  const ownerPk = transfer.ownerPk;
  const notes = [
    decryptNote(Buffer.from(keys.recipientViewSecretHex, "hex"), Buffer.from(transfer.ciphertextsHex[0], "hex")),
  ];
  const change = await scanEncryptedNoteFromSeed({
    seedHex: keys.seedHex,
    firstViewKeyIndex: transfer.changeViewKeyIndex,
    lastViewKeyIndex: transfer.changeViewKeyIndex,
    ciphertextHex: transfer.ciphertextsHex[1],
    ownerPk,
    commitment: transfer.outputCommitments[1],
  });
  if (!change.ok) throw new Error(`D-stage transfer ${path} change note was not recoverable`);
  notes.push(change.note);
  for (let i = 0; i < notes.length; i++) {
    if (!(await noteCommitmentMatches(poseidon, notes[i], ownerPk, transfer.outputCommitments[i])))
      throw new Error(`D-stage transfer ${path} output note ${i} does not match its commitment`);
  }
  return { transfer, notes };
}

function requestedCreditsSpent(request) {
  let creditsSpent;
  try {
    creditsSpent = BigInt(request?.creditsSpent ?? 0);
  } catch {
    throw new RangeError("creditsSpent must be a nonnegative integer");
  }
  if (creditsSpent < 0n) throw new RangeError("creditsSpent must be a nonnegative integer");
  return creditsSpent;
}

export async function createListingSpendProof({
  request,
  configPath,
  chainReportPath,
  fixtureDir,
  sourceMintKeysPath,
  priorTransferPaths,
  spendTransferPath,
  wasmPath,
  zkeyPath,
  verificationKeyPath,
  additionalPriorCommitments = [],
}) {
  // Checked before any proving work: a STAKE statement requires signal 8 (credits spent) to be zero.
  const creditsSpent = requestedCreditsSpent(request);
  if (request?.operation === "STAKE" && creditsSpent !== 0n) throw new RangeError("STAKE creditsSpent must be zero");
  const [config, sourceKeys] = await Promise.all([
    readFile(configPath, "utf8").then(JSON.parse),
    readFile(sourceMintKeysPath, "utf8").then(JSON.parse),
  ]);
  const poseidon = await getPoseidon();
  const leaves = await cMintLeaves({
    chainReportPath,
    fixtureDir,
    config,
    poseidon,
  });
  let spendNote, spendOwner, spendIndex;
  for (const path of priorTransferPaths) {
    const transfer = await transferNotes(path, poseidon);
    if (path === spendTransferPath) {
      spendNote = transfer.notes[0];
      spendOwner = transfer.transfer.ownerPk;
      spendIndex = leaves.length;
    }
    leaves.push(...transfer.transfer.outputCommitments);
  }
  const baseLeafCount = leaves.length;
  leaves.push(...additionalPriorCommitments.map(String));
  if (request.spendNoteOverride) {
    spendNote = request.spendNoteOverride;
    spendOwner = String(request.spendOwnerPkOverride);
    spendIndex = baseLeafCount + Number(request.spendAdditionalIndex);
  }
  if (!spendNote) throw new Error("D-stage LIST input note was not found");
  if (BigInt(spendNote.credits) + BigInt(spendNote.value) === 0n) throw new Error("D-stage LIST input note is empty");
  if (spendIndex === undefined) throw new Error("D-stage LIST note commitment index was not set");
  if (!(await noteCommitmentMatches(poseidon, spendNote, spendOwner, leaves[spendIndex])))
    throw new Error("D-stage LIST input note commitment mismatch");
  const spendSecret = String(request.spendSecretOverride ?? sourceKeys.buyerSpendSecret);
  if (P(poseidon, spendSecret) !== String(spendOwner))
    throw new Error("D-stage LIST spend key does not control the input note");
  // The same input construction as every other spend (spend-witness.mjs).
  const prepared = await prepareSpendInputs({
    inputs: [
      {
        note: { ...spendNote, ownerPk: String(spendOwner), commitment: String(leaves[spendIndex]) },
        spendSecret,
      },
    ],
    leafCommitments: leaves,
  });
  const root = prepared.root;

  const isStake = request.operation === "STAKE";
  const { change: changeIndex, refund: refundIndex } = allocateViewKeyIndexes(["change", "refund"], {
    requested: { change: request.changeViewKeyIndex, refund: request.refundViewKeyIndex },
    usedViewKeyIndexes: request.usedViewKeyIndexes,
  });
  const sellerRefundTerms = isStake
    ? null
    : await createRefundRecognition({
        seedHex: request.seedHex,
        viewKeyIndex: refundIndex,
      });
  let burn = 0n,
    shareTotal = 0n;
  if (!isStake) {
    shareTotal = request.shareTableAtomic.reduce((sum, value) => sum + BigInt(value), 0n);
    const lots = request.shareTableAtomic.map((valueAtomic, i) => ({
      valueAtomic,
      unitPriceSats: request.sharePricesSats[i],
      priceSats: Number(lotAmountSats(request.sharePricesSats[i], valueAtomic)),
    }));
    burn = BigInt(
      quoteCurrentPriceListingBurn({
        currentPrice: request.currentPrice,
        lots,
      }).sellerBurnAtomic,
    );
  }
  const vPubOut = isStake ? BigInt(request.stakeAtomic ?? config.nodes.stake_atomic_zsat) : shareTotal + burn;
  if (creditsSpent > BigInt(spendNote.credits)) {
    throw new RangeError("D-stage LIST credit spend exceeds the input note credits");
  }
  if (isStake && vPubOut < BigInt(config.nodes.stake_atomic_zsat))
    throw new RangeError("STAKE vPub is below NODE_STAKE_MIN");
  if (BigInt(spendNote.value) < vPubOut)
    throw new RangeError("D-stage note cannot cover listed lot principal plus seller burn");

  const changeViewSecretHex = deriveOperationalViewSecretFromSeed({
    seedHex: request.seedHex,
    keyIndex: changeIndex,
    purpose: VIEW_KEY_PURPOSES.listingStakeChange,
  });
  const changeViewSecret = Buffer.from(changeViewSecretHex, "hex");
  const changeViewPkHex = Buffer.from(deriveViewPublicKey(changeViewSecret)).toString("hex");
  const outputs = request.outputs;
  let payloadFields,
    unsignedPayload,
    input,
    changeNote,
    stakeRecognition = null,
    unstakeRefundViewSecretHex = null,
    unstakeRefundSpendSecret = null;
  if (isStake) {
    const refundSpend = await deriveRefundSpendSecretFromSeed({
      seedHex: request.seedHex,
      keyIndex: refundIndex,
    });
    unstakeRefundSpendSecret = refundSpend.refundSpendSecret;
    unstakeRefundViewSecretHex = deriveOperationalViewSecretFromSeed({
      seedHex: request.seedHex,
      keyIndex: refundIndex,
      purpose: VIEW_KEY_PURPOSES.stakeRefundRecognition,
    });
    const statement = buildStakeStatement({
      prepared,
      stakeAtomic: vPubOut,
      minimumStakeAtomic: config.nodes.stake_atomic_zsat,
      changeViewPkHex,
      refundViewPkHex: Buffer.from(deriveViewPublicKey(Buffer.from(unstakeRefundViewSecretHex, "hex"))).toString("hex"),
      unstakeRefundPk: P(poseidon, unstakeRefundSpendSecret),
      nodePayoutScriptHex: request.nodePayoutScriptHex,
      nodeSignPk: request.nodeSignPk,
      outputs,
    });
    stakeRecognition = statement.stake.unstakeRecognitionCiphertextHex;
    payloadFields = { ...statement.stake, outputs };
    unsignedPayload = statement.unsigned;
    changeNote = statement.changeNote;
    input = statement.circuitInput;
  } else {
    const change = buildListingChange({ prepared, vPubOutAtomic: vPubOut, creditsSpent, changeViewPkHex });
    changeNote = change.changeNote;
    payloadFields = {
      ...request,
      sharePricesSats: request.sharePricesSats,
      currentPrice: request.currentPrice,
      outputs,
      sellerRefundPk: sellerRefundTerms.sellerRefundPk,
      sellerRefundViewPkHex: sellerRefundTerms.sellerRefundViewPkHex,
      sellerRecognitionCiphertextHex: sellerRefundTerms.ciphertextHex,
      noteRoot: root,
      changeCiphertextHex: change.changeCiphertextHex,
    };
    unsignedPayload = createListingPayload(payloadFields);
    input = listingCircuitInput({ prepared, change, hbody: unsignedPayload.hbody });
  }
  const proofStarted = performance.now();
  const proving = await groth16.fullProve(input, wasmPath, zkeyPath);
  const proofTimeMs = performance.now() - proofStarted;
  const verificationKey = await loadVerificationKey(
    "transfer2x2-referral",
    verificationKeyPath,
    config.protocol?.network,
  );
  validateGroth16PublicInputs(proving.publicSignals);
  if (!(await verifyGroth16(verificationKey, proving.publicSignals, proving.proof)))
    throw new Error("LIST Groth16 proof failed local verification");
  const proofPackage = {
    proof: encodeGroth16Proof(proving.proof),
    publicSignals: proving.publicSignals.map(String),
    nullifiers: proving.publicSignals.slice(0, 2).map(String),
    outputCommitments: proving.publicSignals.slice(2, 4).map(String),
  };
  const payload = isStake
    ? createStakePayload({ ...payloadFields, stakeProof: proofPackage })
    : createListingPayload({ ...payloadFields, listingProof: proofPackage });
  if (payload.hbody !== unsignedPayload.hbody) throw new Error("LIST hbody changed when attaching the proof");
  return {
    payload,
    sellerRefundTerms,
    unstakeRefundViewSecretHex,
    unstakeRefundSpendSecret,
    changeViewKeyIndex: changeIndex,
    refundViewKeyIndex: refundIndex,
    stakeRecognition,
    changeViewSecretHex: changeViewSecret.toString("hex"),
    changeNote: {
      ...changeNote,
      memoHash: Buffer.from(changeNote.memoHash).toString("hex"),
    },
    proofTimeMs,
    publicSignals: proofPackage.publicSignals,
    nullifiers: proofPackage.publicSignals.slice(0, 2),
    outputCommitments: proofPackage.publicSignals.slice(2, 4),
    vPubOutAtomic: vPubOut.toString(),
    inputValueAtomic: spendNote.value,
    changeValueAtomic: changeNote.value,
    root,
  };
}
