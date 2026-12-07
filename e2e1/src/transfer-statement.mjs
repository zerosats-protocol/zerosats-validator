// The TRANSFER statement: output notes, ciphertexts, hbody and the full circuit input, built from prepared spend
// inputs. Shared by the Node prover (createKnownNoteSpendProof) and the browser prover; no Buffer, no node:*.
import { Bytes } from "../../packages/zsat-core/src/encoding/bytes.mjs";
import { computeHbody } from "../../packages/zsat-core/src/encoding/hbody.mjs";
import { encodeEnvelope, ENVELOPE_TYPES } from "../../packages/zsat-core/src/encoding/envelope.mjs";
import { encodeMarketPayload } from "../../packages/zsat-core/src/encoding/market-payload-payloads.mjs";
import { encryptNote } from "./exp2/note-encryption.mjs";
import { getRandomBytes } from "./random-bytes.mjs";
import {
  canonicalOwnerPk,
  randomNonzeroField,
  spendOutputCommitments,
  viewPublicKeyFromHex,
} from "./spend-witness.mjs";
import { assertSingleKindRecipientNote, RECIPIENT_OUTPUT_INDEX } from "./transfer-recipient-policy.mjs";

const bytesToHex = (bytes) => Bytes.from(bytes).toString("hex");

/** Ordered carrier outputs committed by TRANSFER hbody and sent to the relay quote endpoint. */
export function transferCarrierOutputs(markerSats, markerScriptHex, extraOutputs = []) {
  return [
    { sats: markerSats, scriptHex: markerScriptHex },
    ...extraOutputs.map((output) => ({ sats: output.sats, scriptHex: output.scriptHex })),
  ];
}

/**
 * Builds a TRANSFER from prepared inputs. With `recipient` ({ ownerPk, viewPkHex } from decodeZsatAddress) output 0
 * goes to the recipient and output 1 is change; without one the whole input is merged into output 0 (a self-merge).
 * The sender never needs the recipient's secrets: the circuit binds only the recipient's ownerPk.
 */
export async function buildTransferStatement({
  prepared,
  recipient = null,
  transferValueAtomic = null,
  recipientCredits = 0,
  creditsSpent = 0,
  changeViewPkHex,
  markerSats,
  markerScriptHex,
  extraOutputs = [],
  relayNodePayoutScriptHex,
}) {
  const fee = BigInt(creditsSpent);
  if (fee < 0n || fee > prepared.totalCredits || fee > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError("TRANSFER credit spend exceeds the input notes' credits");
  }
  const changeViewPk = viewPublicKeyFromHex(changeViewPkHex, "change view key");
  const salts = [randomNonzeroField(), randomNonzeroField()];
  let outputs;
  let viewKeys;
  if (recipient !== null) {
    if (!recipient || typeof recipient.ownerPk !== "string" || recipient.spendSecret !== undefined) {
      throw new TypeError("recipient must be the { ownerPk, viewPkHex } of its ZSAT address");
    }
    const recipientNote = assertSingleKindRecipientNote(
      transferValueAtomic ?? prepared.totalValueAtomic,
      recipientCredits,
    );
    if (recipientNote.valueAtomic > prepared.totalValueAtomic) {
      throw new RangeError("transfer value must not exceed the input notes");
    }
    if (recipientNote.credits + fee > prepared.totalCredits) {
      throw new RangeError("recipientCredits and fee credits must be within available input credits");
    }
    outputs = [
      {
        valueAtomic: recipientNote.valueAtomic.toString(),
        credits: recipientNote.credits.toString(),
        ownerPk: canonicalOwnerPk(recipient.ownerPk, "recipient ownerPk"),
        s: salts[0],
      },
      {
        valueAtomic: (prepared.totalValueAtomic - recipientNote.valueAtomic).toString(),
        credits: (prepared.totalCredits - recipientNote.credits - fee).toString(),
        ownerPk: prepared.ownerPk,
        s: salts[1],
      },
    ];
    viewKeys = [viewPublicKeyFromHex(recipient.viewPkHex, "recipient viewPkHex"), changeViewPk];
  } else {
    outputs = [
      {
        valueAtomic: prepared.totalValueAtomic.toString(),
        credits: (prepared.totalCredits - fee).toString(),
        ownerPk: prepared.ownerPk,
        s: salts[0],
      },
      { valueAtomic: "0", credits: "0", ownerPk: prepared.secondInputOwnerPk, s: salts[1] },
    ];
    viewKeys = [changeViewPk, changeViewPk];
  }
  const commitments = await spendOutputCommitments(prepared, outputs);
  const ciphertexts = outputs.map((output, index) =>
    encryptNote(viewKeys[index], {
      assetId: 0,
      value: output.valueAtomic,
      credits: output.credits,
      rho: prepared.outputRhos[index],
      s: output.s,
      memoHash: getRandomBytes(32),
    }),
  );
  const envelope = encodeEnvelope({
    type: ENVELOPE_TYPES.TRANSFER,
    version: 1,
    assetId: 0,
    memoHash: getRandomBytes(32),
  });
  const carrierOutputs = transferCarrierOutputs(markerSats, markerScriptHex, extraOutputs);
  const hbody = computeHbody({
    outputs: carrierOutputs.map((output) => ({ valueSats: output.sats, script: Bytes.from(output.scriptHex, "hex") })),
    envelope: Bytes.from(envelope),
    noteCiphertext: Bytes.concat(ciphertexts.map((ciphertext) => Bytes.from(ciphertext))),
    ...(relayNodePayoutScriptHex === undefined ? {} : { relayNodePayoutScriptHex }),
  }).toString();
  return {
    root: prepared.root,
    hbody,
    creditsSpent: Number(fee),
    relayNodePayoutScriptHex,
    envelopeHex: bytesToHex(envelope),
    ciphertextsHex: ciphertexts.map(bytesToHex),
    carrierOutputs,
    recipientOutputIndex: recipient === null ? null : RECIPIENT_OUTPUT_INDEX,
    outputNotes: outputs.map((output, index) => ({
      assetId: "0",
      valueAtomic: output.valueAtomic,
      credits: output.credits,
      ownerPk: output.ownerPk,
      rho: prepared.outputRhos[index],
      s: output.s,
      commitment: String(commitments[index]),
    })),
    circuitInput: {
      ...prepared.circuitInputs,
      assetId: "0",
      vPubOut: "0",
      creditsSpent: fee.toString(),
      listingMode: "0",
      listingAmount: "0",
      hbody,
      valueOut: outputs.map((output) => output.valueAtomic),
      creditsOut: outputs.map((output) => output.credits),
      ownerPkOut: outputs.map((output) => output.ownerPk),
      rhoOut: prepared.outputRhos,
      sOut: outputs.map((output) => output.s),
    },
  };
}

/** The proof result shape buildTransfer consumes, from a statement and its Groth16 proof. */
export function transferProofResult(statement, prepared, { publicSignals, proofBytes }) {
  const signals = publicSignals.map(String);
  const payload = {
    type: "TRANSFER",
    version: 1,
    root: statement.root,
    creditsSpent: statement.creditsSpent,
    ...(statement.relayNodePayoutScriptHex === undefined
      ? {}
      : { relayNodePayoutScriptHex: statement.relayNodePayoutScriptHex }),
    hbody: statement.hbody,
    envelopeHex: statement.envelopeHex,
    ciphertextsHex: statement.ciphertextsHex,
    publicSignals: signals,
    proof: proofBytes,
  };
  const [marker] = statement.carrierOutputs;
  return {
    root: statement.root,
    creditsSpent: statement.creditsSpent,
    hbody: statement.hbody,
    outputCommitments: statement.outputNotes.map((note) => note.commitment),
    outputNotes: statement.outputNotes,
    nullifiers: signals.slice(0, 2),
    publicSignals: signals,
    proofVerified: true,
    payloadHex: bytesToHex(encodeMarketPayload("TRANSFER", payload)),
    output: { valueSats: marker.sats, scriptHex: marker.scriptHex },
    outputs: statement.carrierOutputs,
    ciphertextsHex: statement.ciphertextsHex,
    valueIn: prepared.circuitInputs.valueIn,
    creditsIn: prepared.circuitInputs.creditsIn,
    valueOut: statement.circuitInput.valueOut,
    creditsOut: statement.circuitInput.creditsOut,
    ownerPkOut: statement.circuitInput.ownerPkOut,
    ownerPk: prepared.ownerPk,
    recipientOutputIndex: statement.recipientOutputIndex,
  };
}
