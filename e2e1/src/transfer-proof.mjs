import { BN254_SCALAR_MODULUS } from "../../packages/zsat-core/src/params/consensus.mjs";
const FIELD = BN254_SCALAR_MODULUS;
import { readFile } from "node:fs/promises";
import { getRandomBytes, getRandomBytesHex } from "./random-bytes.mjs";
import { resolve } from "node:path";
import { groth16 } from "./groth16-browser.mjs";
import { getPoseidon } from "../../packages/zsat-core/src/rules/note-primitives.mjs";
import { decryptNote, deriveViewPublicKey, encryptNote } from "./exp2/note-encryption.mjs";
import { encodeEnvelope, ENVELOPE_TYPES } from "./exp2/envelope.mjs";
import { computeHbody } from "./exp2/hbody.mjs";
import { decodeMintPayloadV4 } from "./mint-payload-v3.mjs";
import { deriveMintNotes } from "./mint-notes.mjs";
import { mintReportAllocation } from "./mint-report-allocation.mjs";
import { commitmentsForMintNotes } from "./mint-note-tree.mjs";
import { encodeMarketPayload } from "./market-payload.mjs";
import { encodeGroth16Proof, validateGroth16PublicInputs, verifyGroth16 } from "./groth16-proof-binary.mjs";
import { verificationKeyPathFor } from "./proof-key-files.mjs";
import { loadVerificationKey } from "./verification-keys.mjs";
import { deriveTransferOutputRhosForInputs } from "../../packages/zsat-core/src/rules/transfer-rho.mjs";
import { merklePathsForLeaves, prepareSpendInputs } from "./spend-witness.mjs";
import { buildTransferStatement, transferProofResult } from "./transfer-statement.mjs";
import { deriveOperationalViewSecretFromSeed } from "./market-key-derivation-primitives-browser.mjs";
import { allocateViewKeyIndexes } from "../wallet-api/view-key-index.mjs";
import { VIEW_KEY_PURPOSES } from "./view-key-purposes.mjs";

const P = (poseidon, ...xs) => poseidon.F.toObject(poseidon(xs.map(BigInt))).toString();
const rand = () => ((BigInt(`0x${getRandomBytesHex(30)}`) % (FIELD - 1n)) + 1n).toString();

/**
 * Node prover for TRANSFER: reads the config and proving files, then uses the same statement builder as the browser
 * prover (transfer-statement.mjs). `inputs` takes one or two real notes, each with its own spend secret; `note` and
 * `spendSecret` remain the one-note form. The recipient is `{ ownerPk, viewPkHex }` from its ZSAT address.
 */
export async function createKnownNoteSpendProof({
  note,
  spendSecret,
  inputs = [{ note, spendSecret }],
  leafCommitments,
  configPath,
  wasmPath,
  zkeyPath,
  extraOutputs = [],
  relayNodePayoutScriptHex,
  recipient = null,
  transferValueAtomic = null,
  recipientCredits = 0,
  creditsSpent = 0,
  seedHex,
  changeViewKeyIndex,
  usedViewKeyIndexes,
}) {
  const { change: resolvedChangeViewKeyIndex } = allocateViewKeyIndexes(["change"], {
    requested: { change: changeViewKeyIndex },
    usedViewKeyIndexes,
  });
  const config = JSON.parse(await readFile(configPath, "utf8"));
  const prepared = await prepareSpendInputs({ inputs, leafCommitments });
  const changeViewSecretHex = deriveOperationalViewSecretFromSeed({
    seedHex,
    keyIndex: resolvedChangeViewKeyIndex,
    purpose: VIEW_KEY_PURPOSES.transferChange,
  });
  // Chain-generation fixtures still name their recipients by secrets; the shared builder only ever sees the address.
  const recipientAddress =
    recipient?.spendSecret !== undefined ? await recipientAddressFromSecrets(recipient) : recipient;
  const statement = await buildTransferStatement({
    prepared,
    recipient: recipientAddress,
    transferValueAtomic,
    recipientCredits,
    creditsSpent,
    changeViewPkHex: Buffer.from(deriveViewPublicKey(Buffer.from(changeViewSecretHex, "hex"))).toString("hex"),
    markerSats: config.transfer.anchor_sats,
    markerScriptHex: config.mint.p2a_marker_script,
    extraOutputs,
    relayNodePayoutScriptHex,
  });
  const proving = await groth16.fullProve(statement.circuitInput, wasmPath, zkeyPath);
  const vkey = await loadVerificationKey(
    "transfer2x2-referral",
    verificationKeyPathFor("transfer2x2-referral", config.protocol?.network),
    config.protocol?.network,
  );
  validateGroth16PublicInputs(proving.publicSignals);
  if (!(await verifyGroth16(vkey, proving.publicSignals, proving.proof)))
    throw new Error("known note transfer proof failed local verification");
  return {
    ...transferProofResult(statement, prepared, {
      publicSignals: proving.publicSignals,
      proofBytes: encodeGroth16Proof(proving.proof),
    }),
    changeViewKeyIndex: resolvedChangeViewKeyIndex,
  };
}

/** Test fixtures that know a recipient's secrets turn them into the public `{ ownerPk, viewPkHex }` first. */
export async function recipientAddressFromSecrets({ spendSecret, viewSecretHex }) {
  const poseidon = await getPoseidon();
  return {
    ownerPk: P(poseidon, String(spendSecret)),
    viewPkHex: Buffer.from(deriveViewPublicKey(Buffer.from(viewSecretHex, "hex"))).toString("hex"),
  };
}

export async function createReferralSpendProof({
  mintMetadataPath,
  keysPath,
  configPath,
  wasmPath,
  zkeyPath,
  creditsSpent = 0,
  txid,
  allocatedShares,
  chainReportPath = null,
  fixtureDir = null,
  extraOutputs = [],
  relayNodePayoutScriptHex,
  seedHex,
  changeViewKeyIndex,
  usedViewKeyIndexes,
}) {
  const { change: resolvedChangeViewKeyIndex } = allocateViewKeyIndexes(["change"], {
    requested: { change: changeViewKeyIndex },
    usedViewKeyIndexes,
  });
  const [meta, keys, config] = await Promise.all(
    [mintMetadataPath, keysPath, configPath].map(async (p) => JSON.parse(await readFile(p, "utf8"))),
  );
  const poseidon = await getPoseidon();
  const payloadBytes = Buffer.from(meta.payloadHex, "hex");
  const record = decodeMintPayloadV4(payloadBytes);
  const buyerRecognition = decryptNote(Buffer.from(keys.buyerViewSecretKeyHex, "hex"), record.buyerCiphertext);
  const rewardRecognition = decryptNote(Buffer.from(keys.viewSecretKeyHex, "hex"), record.referral.referrerCiphertext);
  if (buyerRecognition.value !== "0" || rewardRecognition.value !== "0")
    throw new Error("C1 recognition ciphertext scan failed");
  if (!chainReportPath || !fixtureDir) {
    throw new TypeError("C1 MINT proof requires the exact chain report and fixture directory");
  }
  const report = JSON.parse(await readFile(chainReportPath, "utf8"));
  const replay = Object.values(report.oversell_replays).find((item) => item.transactions?.length)?.transactions ?? [];
  const replayByTxid = new Map(replay.map((item) => [item.txid, item]));
  const targetReplay = replayByTxid.get(txid);
  if (!targetReplay?.accepted || targetReplay.shares !== allocatedShares) {
    throw new TypeError("C1 MINT allocation does not match the chain report");
  }
  const targetAllocation = mintReportAllocation(targetReplay);
  const derived = await deriveMintNotes({
    record,
    txid,
    ...targetAllocation,
    config,
  });
  const buyer = derived.buyer,
    reward = derived.referral;
  if (!buyer || !reward || BigInt(reward.credits) !== 0n) throw new Error("C1 derived spend notes are missing");
  const creditsAvailable = Number(buyer.credits) + Number(reward.credits);
  if (creditsSpent > creditsAvailable)
    throw new RangeError(`insufficient transfer credits: requested ${creditsSpent}, available ${creditsAvailable}`);
  const leaves = [];
  let targetRewardIndex, targetBuyerIndex;
  const targetLabel = report.cases.find((item) => resolve(item.payload_meta) === resolve(mintMetadataPath))?.label;
  for (const item of [...report.cases].sort(
    (left, right) => left.reveal_height - right.reveal_height || left.actual_tx_index - right.actual_tx_index,
  )) {
    const replayed = replayByTxid.get(item.reveal_txid);
    if (!replayed?.accepted) continue;
    const replayAllocation = mintReportAllocation(replayed);
    const metaPath = `${fixtureDir}/${item.label}-payload.json`;
    const replayMeta = JSON.parse(await readFile(metaPath, "utf8"));
    const replayRecord = decodeMintPayloadV4(Buffer.from(replayMeta.payloadHex, "hex"));
    const notePair = await deriveMintNotes({
      record: replayRecord,
      txid: item.reveal_txid,
      ...replayAllocation,
      config,
    });
    if (item.label === targetLabel) {
      targetBuyerIndex = leaves.length;
      targetRewardIndex = notePair.referral ? leaves.length + 1 : undefined;
    }
    leaves.push(...commitmentsForMintNotes(notePair));
  }
  if (targetBuyerIndex === undefined) throw new Error("target C1 mint was not found in raw-chain fixture order");
  // Confirm the two decrypted C1 leaves match the public mint commitments.
  if (BigInt(record.buyerPk) !== BigInt(buyer.ownerPk) || BigInt(record.referral.referrerPk) !== BigInt(reward.ownerPk))
    throw new Error("C1 derived notes do not match MINT public owners");
  if (targetRewardIndex === undefined) throw new Error("target C1 mint has no referral note to spend");
  // Both real inputs' paths come from the shared depth-32 tree helper.
  const [rewardPath, buyerPath] = merklePathsForLeaves(poseidon, leaves, [targetRewardIndex, targetBuyerIndex]);
  const pathElements = [rewardPath.pathElements, buyerPath.pathElements];
  const pathIndices = [rewardPath.pathIndices, buyerPath.pathIndices];
  const root = buyerPath.root;
  const outRho = await deriveTransferOutputRhosForInputs(
      [keys.spendSecret, keys.buyerSpendSecret],
      [reward.rho, buyer.rho],
    ),
    outSalt = [rand(), rand()],
    creditsOut = [String(5 - creditsSpent), "0"];
  const values = [(BigInt(buyer.value) + BigInt(reward.value)).toString(), "0"];
  const ownerOut = [buyer.ownerPk, buyer.ownerPk];
  const changeViewSecretHex = deriveOperationalViewSecretFromSeed({
    seedHex,
    keyIndex: resolvedChangeViewKeyIndex,
    purpose: VIEW_KEY_PURPOSES.referralTransferChange,
  });
  const recipientViewPublic = Uint8Array.from(record.buyerViewPk);
  const changeViewPublic = deriveViewPublicKey(Buffer.from(changeViewSecretHex, "hex"));
  const memoHash = getRandomBytes(32);
  const notes = values.map((value, i) => ({
    assetId: 0,
    value,
    credits: creditsOut[i],
    rho: outRho[i],
    s: outSalt[i],
    memoHash,
  }));
  const ciphertexts = notes.map((note, index) =>
    Buffer.from(encryptNote(index === 0 ? recipientViewPublic : changeViewPublic, note)),
  );
  const marker = { valueSats: config.transfer.anchor_sats, script: Buffer.from(config.mint.p2a_marker_script, "hex") };
  const envelope = Buffer.from(encodeEnvelope({ type: ENVELOPE_TYPES.TRANSFER, version: 1, assetId: 0, memoHash }));
  const ciphertextBundle = Buffer.concat(ciphertexts);
  const carrierOutputs = [
    marker,
    ...extraOutputs.map((x) => ({ valueSats: x.sats, script: Buffer.from(x.scriptHex, "hex") })),
  ];
  const hbody = computeHbody({
    outputs: carrierOutputs,
    envelope,
    noteCiphertext: ciphertextBundle,
    ...(relayNodePayoutScriptHex === undefined ? {} : { relayNodePayoutScriptHex }),
  }).toString();
  const input = {
    root,
    assetId: "0",
    vPubOut: "0",
    creditsSpent: String(creditsSpent),
    listingMode: "0",
    listingAmount: "0",
    hbody,
    valueIn: [reward.value, buyer.value],
    creditsIn: [String(reward.credits), String(buyer.credits)],
    ownerPkIn: [reward.ownerPk, buyer.ownerPk],
    rhoIn: [reward.rho, buyer.rho],
    sIn: ["0", "0"],
    sk: [keys.spendSecret, keys.buyerSpendSecret],
    pathElements,
    pathIndices,
    valueOut: values,
    creditsOut,
    ownerPkOut: ownerOut,
    rhoOut: outRho,
    sOut: outSalt,
  };
  const proving = await groth16.fullProve(input, wasmPath, zkeyPath);
  const vkey = await loadVerificationKey(
    "transfer2x2-referral",
    verificationKeyPathFor("transfer2x2-referral", config.protocol?.network),
    config.protocol?.network,
  );
  validateGroth16PublicInputs(proving.publicSignals);
  if (!(await verifyGroth16(vkey, proving.publicSignals, proving.proof)))
    throw new Error("locally generated transfer proof failed verification");
  const proofBytes = encodeGroth16Proof(proving.proof);
  const payload = {
    type: "TRANSFER",
    version: 1,
    root,
    creditsSpent,
    ...(relayNodePayoutScriptHex === undefined ? {} : { relayNodePayoutScriptHex }),
    hbody,
    envelopeHex: envelope.toString("hex"),
    ciphertextsHex: ciphertexts.map((x) => x.toString("hex")),
    publicSignals: proving.publicSignals,
    proof: proofBytes,
  };
  return {
    root,
    creditsSpent,
    ownerPk: buyer.ownerPk,
    valueIn: [reward.value, buyer.value],
    creditsIn: [reward.credits, buyer.credits],
    valueOut: values,
    creditsOut,
    outputCommitments: proving.publicSignals.slice(2, 4),
    nullifiers: proving.publicSignals.slice(0, 2),
    publicSignals: proving.publicSignals,
    proof: proofBytes,
    hbody,
    envelopeHex: envelope.toString("hex"),
    ciphertextsHex: ciphertexts.map((x) => x.toString("hex")),
    payloadHex: encodeMarketPayload("TRANSFER", payload).toString("hex"),
    output: { valueSats: marker.valueSats, scriptHex: marker.script.toString("hex") },
    extraOutputs,
    outputs: [{ sats: marker.valueSats, scriptHex: marker.script.toString("hex") }, ...extraOutputs],
    proofVerified: true,
    changeViewKeyIndex: resolvedChangeViewKeyIndex,
  };
}
