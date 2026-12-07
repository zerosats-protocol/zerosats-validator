import { BN254_SCALAR_MODULUS } from "../../packages/zsat-core/src/params/consensus.mjs";
import { SigHash, TaprootControlBlock, Transaction, p2tr } from "@scure/btc-signer";
import { tapLeafHash } from "@scure/btc-signer/payment.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { schnorr } from "@noble/curves/secp256k1.js";
import { isTick, lotAmountSats, tickDistance } from "../src/price-ticks.mjs";
import {
  bytesHex,
  createCancelPayloadBrowser,
  createDigestPayloadBrowser,
  createListingPayloadBrowser,
  createMultiListingBuyPayloadBrowser,
  createStakePayloadBrowser,
  decodeMarketPayloadBrowser,
  hexBytes,
} from "../src/market-payload-browser.mjs";
import {
  computeClaimPayloadHashBrowser,
  decodeClaimPayloadBrowser,
  encodeClaimPayloadBrowser,
} from "../src/claim-payload-browser.mjs";
import { createMintPayloadV4Browser, decodeMintPayloadV4Browser } from "../src/mint-payload-browser.mjs";
import { quoteMintPayment, unitPriceAtShare } from "../src/mint-pricing.mjs";
import { decodeCanonicalBinaryPayloadBrowser } from "../src/market-payload-browser.mjs";
import {
  decodeGroth16Proof,
  encodeGroth16Proof,
  validateGroth16PublicInputs,
  verifyGroth16,
} from "../src/groth16-proof-binary.mjs";

import { fromHex, amount } from "./shared.mjs";
import { P2A_MARKER_SCRIPT_HEX } from "../../packages/zsat-core/src/params/consensus.mjs";

function scriptType(script) {
  if (script.startsWith("5120")) return "P2TR";
  if (script.startsWith("0020")) return "P2WSH";
  if (script.startsWith("0014")) return "P2WPKH";
  if (script.startsWith("76a914")) return "P2PKH";
  return "unknown";
}

export function estimateWitnessBytes(input) {
  if (Number.isSafeInteger(input.estimatedWitnessBytes) && input.estimatedWitnessBytes > 0)
    return input.estimatedWitnessBytes;
  const script = fromHex(input.witnessUtxo.scriptHex, "witnessUtxo.scriptHex");
  if (script.length === 22 && script[0] === 0 && script[1] === 20) return 109;
  // P2WPKH: item-count + max DER signature + compressed pubkey.
  if (script.length === 34 && script[0] === 0x51 && script[1] === 32 && !input.tapLeafScript) return 67;
  // P2TR key path: 65-byte sighash signature.
  if (script.length === 34 && script[0] === 0x51 && script[1] === 32 && input.tapLeafScript) {
    throw new TypeError("Taproot script-path input needs estimatedWitnessBytes");
  }
  throw new TypeError("unsupported witness input type; provide estimatedWitnessBytes");
}

/** Create a browser-safe PSBT v0. The caller supplies protocol-derived outputs and the
 * Taproot script-path metadata; signing secrets remain in the wallet. */
export function buildPsbtCore({ inputs, outputs, lockTime = 0 }, { allowZeroEstimateOutputs = false } = {}) {
  if (!Array.isArray(inputs) || inputs.length < 1) throw new TypeError("at least one funding input is required");
  if (!Array.isArray(outputs) || outputs.length < 1) throw new TypeError("at least one transaction output is required");
  for (const [index, row] of outputs.entries()) {
    const script = String(row.scriptHex ?? "").toLowerCase();
    // The protocol's 240-sat P2A marker is a consensus carrier marker, not a
    // spendable payment output. Every ordinary output must meet Core's type rule.
    if (script === P2A_MARKER_SCRIPT_HEX) continue;
    const outputAmount = amount(row.amountSats, `outputs[${index}].amountSats`);
    if (outputAmount === 0n && allowZeroEstimateOutputs) continue;
    const threshold =
      script.startsWith("5120") && script.length === 68
        ? 330
        : script.startsWith("0020") && script.length === 68
          ? 330
          : script.startsWith("0014") && script.length === 44
            ? 294
            : script.startsWith("76a914") && script.endsWith("88ac") && script.length === 50
              ? 546
              : 546;
    if (outputAmount < BigInt(threshold)) {
      throw new RangeError(`output ${index} is below dust threshold for ${scriptType(script)} (${threshold} sats)`);
    }
  }
  if (!Number.isSafeInteger(lockTime) || lockTime < 0 || lockTime > 0xffffffff)
    throw new RangeError("lockTime must fit u32");

  const tx = new Transaction({ PSBTVersion: 0, lockTime, allowUnknownOutputs: true, allowUnknownInputs: true });
  let totalIn = 0n;
  const witnessBytes = [];
  const preparedInputs = [];
  for (const [index, input] of inputs.entries()) {
    if (
      !/^[0-9a-f]{64}$/i.test(String(input.txid)) ||
      !Number.isSafeInteger(input.index) ||
      input.index < 0 ||
      input.index > 0xffffffff
    ) {
      throw new TypeError(`input ${index} needs a 32-byte txid and u32 index`);
    }
    if (!input.witnessUtxo) throw new TypeError(`input ${index} requires witnessUtxo`);
    const script = fromHex(input.witnessUtxo.scriptHex, `input ${index} witnessUtxo.scriptHex`);
    const value = amount(input.witnessUtxo.amountSats, `input ${index} witnessUtxo.amountSats`);
    totalIn += value;
    witnessBytes.push(estimateWitnessBytes(input));
    const { estimatedWitnessBytes: _estimate, witnessUtxo, ...psbtFields } = input;
    preparedInputs.push({ ...psbtFields, txid: input.txid.toLowerCase(), witnessUtxo: { script, amount: value } });
  }

  let totalOut = 0n;
  for (const [index, output] of outputs.entries()) {
    const script = fromHex(output.scriptHex, `output ${index} scriptHex`);
    const value = amount(output.amountSats, `output ${index} amountSats`);
    totalOut += value;
    tx.addOutput({ script, amount: value });
  }
  // SINGLE|ANYONECANPAY seller signatures bind same-index outputs. Add outputs before
  // signed anchor metadata so PSBT mutation guards cannot accidentally reorder them.
  for (const input of preparedInputs) tx.addInput(input);
  if (totalOut > totalIn) throw new RangeError("transaction outputs exceed input value (negative fee)");
  const feeSats = totalIn - totalOut;
  const unsignedLength = tx.unsignedTx.length;
  const weight = unsignedLength * 4 + 2 + witnessBytes.reduce((sum, bytes) => sum + bytes, 0); // marker/flag
  const bytes = tx.toPSBT(0);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return {
    psbt: globalThis.btoa(binary),
    unsignedTxHex: Array.from(tx.unsignedTx, (byte) => byte.toString(16).padStart(2, "0")).join(""),
    // consensus-math-allow: converts transaction weight units to virtual bytes.
    estimatedVsize: Math.ceil(weight / 4),
    feeSats: feeSats.toString(),
  };
}

/** Public PSBT construction always applies output dust policy. */
export function buildPsbt(args) {
  return buildPsbtCore(args);
}

// Internal fee planning may use zero placeholders, but exposes only the vsize.
export function estimatePsbtVsize(args) {
  return buildPsbtCore(args, { allowZeroEstimateOutputs: true }).estimatedVsize;
}

// A SIGHASH_SINGLE|ANYONECANPAY anchor signature is intentionally created before
// the buyer's funding inputs exist. Its one-output PSBT therefore has a negative
// apparent fee; the completed BUY supplies the corresponding BTC inputs.
export function buildAnchorPresignPsbt(input, output) {
  const tx = new Transaction({ PSBTVersion: 0, allowUnknownOutputs: true, allowUnknownInputs: true });
  const script = fromHex(output.scriptHex, "anchor presign output script");
  const value = amount(output.amountSats, "anchor presign output amount");
  tx.addOutput({ script, amount: value });
  const inputScript = fromHex(input.witnessUtxo.scriptHex, "anchor presign input script");
  const { estimatedWitnessBytes: _estimatedWitnessBytes, ...psbtInput } = input;
  tx.addInput({
    ...psbtInput,
    txid: input.txid.toLowerCase(),
    witnessUtxo: { script: inputScript, amount: amount(input.witnessUtxo.amountSats, "anchor presign input amount") },
  });
  const unsignedLength = tx.unsignedTx.length,
    weight = unsignedLength * 4 + 2 + 67;
  const bytes = tx.toPSBT();
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return {
    psbt: globalThis.btoa(binary),
    unsignedTxHex: bytesHex(tx.unsignedTx),
    // consensus-math-allow: converts transaction weight units to virtual bytes.
    estimatedVsize: Math.ceil(weight / 4),
    feeSats: (BigInt(input.witnessUtxo.amountSats) - BigInt(output.amountSats)).toString(),
  };
}
const OP_CHECKSIG = 0xac;

// The Schnorr signature must verify against this input's BIP341 script-path sighash, as consensus will check it;
// otherwise finalize would return a txid for a transaction no node accepts.
function assertTapscriptSignature(tx, inputIndex, { script, leafVersion, pubKey, signature }) {
  if (signature.length !== 64 && signature.length !== 65) {
    throw new TypeError("Taproot script signature must be 64 or 65 bytes");
  }
  const sighash = signature.length === 64 ? SigHash.DEFAULT : signature[64];
  if (signature.length === 65 && sighash === SigHash.DEFAULT) {
    throw new TypeError("a 65-byte Taproot signature must not use the default sighash byte");
  }
  const prevOutScripts = [];
  const amounts = [];
  for (let index = 0; index < tx.inputsLength; index++) {
    const witnessUtxo = tx.getInput(index).witnessUtxo;
    if (!witnessUtxo) throw new TypeError(`input ${index} lacks witnessUtxo, so its sighash cannot be checked`);
    prevOutScripts.push(witnessUtxo.script);
    amounts.push(witnessUtxo.amount);
  }
  const message = tx.preimageWitnessV1(inputIndex, prevOutScripts, sighash, amounts, -1, script, leafVersion);
  if (!schnorr.verify(signature.subarray(0, 64), message, pubKey)) {
    throw new TypeError("Taproot script signature does not verify for this input");
  }
}

// The virtual size from the serialized bytes. The library's own vsize requires every input to carry a final witness,
// which a P2A input (spent with an empty witness) never does; for every other transaction the two agree.
function serializedVsize(tx) {
  const baseBytes = tx.toBytes(true, false).length;
  const totalBytes = tx.toBytes(true, tx.hasWitnesses).length;
  // consensus-math-allow: converts transaction weight units to virtual bytes.
  return Math.ceil((baseBytes * 3 + totalBytes) / 4);
}

export function finalize(signedPsbt) {
  const values = Array.isArray(signedPsbt) ? signedPsbt : [signedPsbt];
  if (!values.length || values.some((value) => typeof value !== "string"))
    throw new TypeError("finalize expects a signed PSBT base64 string or an ordered array of them");
  const finalized = values.map((value, index) => {
    try {
      const raw = globalThis.atob(value);
      const bytes = Uint8Array.from(raw, (char) => char.charCodeAt(0));
      const tx = Transaction.fromPSBT(bytes);
      if (tx.fee < 0n) throw new RangeError("signed transaction has a negative fee");
      for (let inputIndex = 0; inputIndex < tx.inputsLength; inputIndex++) {
        const input = tx.getInput(inputIndex);
        if (input.finalScriptSig?.length || input.finalScriptWitness?.length) continue;
        // A P2A anchor input is spent with an empty witness, which the transaction serializer writes for an input
        // that has no final witness; Bitcoin Core's policy requires it to be empty.
        if (input.witnessUtxo && bytesHex(input.witnessUtxo.script) === P2A_MARKER_SCRIPT_HEX) continue;
        if (input.tapKeySig || !input.tapLeafScript || !input.tapScriptSig) {
          tx.finalizeIdx(inputIndex);
          continue;
        }
        if (input.tapLeafScript.length !== 1 || input.tapScriptSig.length !== 1) {
          throw new TypeError("payload carrier PSBT must contain exactly one signed Taproot leaf");
        }
        const [leafControl, scriptWithVersion] = input.tapLeafScript[0];
        const [signatureKey, signature] = input.tapScriptSig[0];
        const script = scriptWithVersion.subarray(0, -1);
        const leafVersion = scriptWithVersion.at(-1);
        const expectedLeafHash = tapLeafHash(script, leafVersion);
        if (bytesHex(signatureKey.leafHash) !== bytesHex(expectedLeafHash)) {
          throw new TypeError("Taproot script signature leaf hash does not match the finalized leaf");
        }
        // The control block's first byte is the leaf version with the output key parity in its lowest bit.
        if (leafVersion !== (leafControl.version & 0xfe)) {
          throw new TypeError("Taproot leaf version differs from the control block");
        }
        // Payload carrier leaves are <32-byte key> OP_CHECKSIG followed by the payload; the key must be the signer's.
        if (
          script.length < 34 ||
          script[0] !== 0x20 ||
          script[33] !== OP_CHECKSIG ||
          bytesHex(signatureKey.pubKey) !== bytesHex(script.subarray(1, 33))
        ) {
          throw new TypeError("Taproot script signature public key does not match the finalized leaf");
        }
        assertTapscriptSignature(tx, inputIndex, { script, leafVersion, pubKey: signatureKey.pubKey, signature });
        const witness = [signature, scriptWithVersion.subarray(0, -1), TaprootControlBlock.encode(leafControl)];
        tx.updateInput(inputIndex, { finalScriptWitness: witness }, true);
      }
      return { rawTransactionHex: tx.hex, txid: tx.id, vsize: serializedVsize(tx) };
    } catch (error) {
      throw new Error(`PSBT ${index} could not be finalized: ${error.message}`);
    }
  });
  return Array.isArray(signedPsbt) ? finalized : finalized[0];
}
