import { Address, NETWORK, TEST_NETWORK, OutScript, SigHash, Transaction } from "@scure/btc-signer";
import { tapLeafHash } from "@scure/btc-signer/payment.js";
import { TaprootControlBlock } from "@scure/btc-signer/psbt.js";
import { protocolDestinations } from "../../packages/zsat-core/src/rules/protocol-destinations.mjs";
import { P2A_MARKER_SCRIPT_HEX } from "../../packages/zsat-core/src/params/consensus.mjs";

const NETWORKS = Object.freeze({
  mainnet: NETWORK,
  signet: TEST_NETWORK,
  rehearsal: TEST_NETWORK,
  regtest: Object.freeze({ ...TEST_NETWORK, bech32: "bcrt" }),
});

function scriptHex(script) {
  return Array.from(script, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function outputRole(script, destinations, ownScriptHexes) {
  const hex = scriptHex(script);
  if (hex === destinations.p2aScriptHex) return "P2A";
  if (hex === destinations.treasuryScriptHex) return "TREASURY";
  if (hex === destinations.voucherPayoutScriptHex) return "VOUCHER_POOL";
  if (hex === destinations.noReferrerPayoutScriptHex) return "NO_REFERRER_PAYOUT";
  if (ownScriptHexes.has(hex)) return "CHANGE";
  return "PAYMENT";
}

function decodePsbt(psbtBase64) {
  if (typeof psbtBase64 !== "string" || psbtBase64.length === 0) {
    throw new TypeError("psbtBase64 must be a non-empty base64 string");
  }
  const raw = globalThis.atob(psbtBase64);
  return Transaction.fromPSBT(
    Uint8Array.from(raw, (character) => character.charCodeAt(0)),
    {
      disableScriptCheck: true,
    },
  );
}

function alreadySigned(input) {
  return Boolean(
    input.finalScriptWitness?.length || input.finalScriptSig?.length || input.tapKeySig || input.tapScriptSig?.length,
  );
}

/** Read carrier signing material from the exact PSBT input, never from builder parameters. */
function carrierFieldsFromInput(input) {
  const witnessScript = input.witnessUtxo?.script;
  const leaf = input.tapLeafScript?.[0];
  if (
    !witnessScript ||
    witnessScript.length !== 34 ||
    witnessScript[0] !== 0x51 ||
    witnessScript[1] !== 0x20 ||
    !leaf ||
    !leaf[0]?.internalKey ||
    !leaf[1]?.length
  ) {
    return null;
  }
  const scriptWithVersion = leaf[1];
  if (scriptWithVersion.length < 2) return null;
  const tapLeafScript = scriptWithVersion.subarray(0, -1);
  if (tapLeafScript.length === 0) return null;
  return {
    tapLeafScriptHex: scriptHex(tapLeafScript),
    controlBlockHex: scriptHex(TaprootControlBlock.encode(leaf[0])),
    outputKeyHex: scriptHex(witnessScript.subarray(2)),
  };
}

/**
 * What the wallet must sign in one PSBT, read from the PSBT itself: every input not yet signed (a seller's BUY
 * presignature, for example, is already there). A tapscript input (the payload carrier) is signed on its script path
 * with the untweaked key named in the leaf (disableTweak: true); any other input is signed by the address that owns
 * it. `role` names the PSBT's purpose for anchor presignatures; otherwise carrier and funding are told apart by the
 * tapscript leaf. Shared by every builder's signingPlan and by describePsbt.
 */
export function psbtSigningPlan(psbtBase64, { psbtIndex = 0, network, role = null } = {}) {
  if (!Object.hasOwn(NETWORKS, network)) throw new TypeError(`unsupported network ${network}`);
  const tx = decodePsbt(psbtBase64);
  const addressCoder = Address(NETWORKS[network]);
  const plan = [];
  for (let inputIndex = 0; inputIndex < tx.inputsLength; inputIndex += 1) {
    const input = tx.getInput(inputIndex);
    if (alreadySigned(input)) continue;
    const script = input.witnessUtxo?.script;
    // A P2A anchor input (a CPFP child) is spent with an empty witness: there is nothing to sign.
    if (script && scriptHex(script) === P2A_MARKER_SCRIPT_HEX) continue;
    let address = null;
    try {
      address = script ? addressCoder.encode(OutScript.decode(script)) : null;
    } catch {
      address = null;
    }
    const leaf = input.tapLeafScript?.[0];
    const leafScript = leaf ? leaf[1].subarray(0, -1) : null;
    const carrierFields = carrierFieldsFromInput(input);
    const isTaproot = script?.[0] === 0x51 && script?.[1] === 0x20;
    plan.push({
      psbtIndex,
      inputIndex,
      role: role ?? (leaf ? "carrier" : "funding"),
      address,
      scriptHex: script ? scriptHex(script) : null,
      sighashType: input.sighashType ?? (isTaproot ? SigHash.DEFAULT : SigHash.ALL),
      ...(leaf ? { tapLeafHashHex: scriptHex(tapLeafHash(leafScript, leaf[1].at(-1))) } : {}),
      ...(input.tapInternalKey ? { tapInternalKeyHex: scriptHex(input.tapInternalKey) } : {}),
      ...(carrierFields ?? {}),
      disableTweak: Boolean(leaf),
    });
  }
  return plan;
}

/** One signing batch: the draft's PSBTs, then any LIST anchor presignature PSBTs, signed together in that order. */
export function draftSigningBatch(draft) {
  return [...(draft.psbts ?? []), ...(draft.anchorPresignPsbts ?? [])];
}

/** The signing plan for a builder's draft; psbtIndex points into draftSigningBatch(draft). */
export function draftSigningPlan(draft, network) {
  const mainCount = (draft.psbts ?? []).length;
  const plan = (draft.psbts ?? []).flatMap((psbt, psbtIndex) => psbtSigningPlan(psbt, { psbtIndex, network }));
  const anchors = (draft.anchorPresignPsbts ?? []).flatMap((psbt, anchorIndex) =>
    psbtSigningPlan(psbt, { psbtIndex: mainCount + anchorIndex, network, role: "anchor-presig" }),
  );
  return [...plan, ...anchors];
}

/** W4: describe outputs from the exact PSBT the wallet is asked to sign. */
export function describePsbt(psbtBase64, { network, ownScriptHexes = [] } = {}) {
  if (!Object.hasOwn(NETWORKS, network)) throw new TypeError(`unsupported network ${network}`);
  if (!Array.isArray(ownScriptHexes)) throw new TypeError("ownScriptHexes must be an array");
  const ownScripts = new Set(
    ownScriptHexes.map((value) => {
      if (typeof value !== "string" || !/^(?:[0-9a-f]{2})+$/i.test(value)) {
        throw new TypeError("ownScriptHexes entries must be non-empty hexadecimal scripts");
      }
      return value.toLowerCase();
    }),
  );
  const tx = decodePsbt(psbtBase64);
  const destinations = protocolDestinations(network);
  const addressCoder = Address(NETWORKS[network]);
  let totalInputSats = 0n;
  let inputsHaveWitnessAmounts = true;
  for (let index = 0; index < tx.inputsLength; index += 1) {
    const witnessUtxo = tx.getInput(index).witnessUtxo;
    if (!witnessUtxo || typeof witnessUtxo.amount !== "bigint") {
      inputsHaveWitnessAmounts = false;
      break;
    }
    totalInputSats += witnessUtxo.amount;
  }
  let totalOutputSats = 0n;
  const outputs = Array.from({ length: tx.outputsLength }, (_, index) => {
    const output = tx.getOutput(index);
    totalOutputSats += output.amount;
    const script = output.script;
    let address = null;
    try {
      address = addressCoder.encode(OutScript.decode(script));
    } catch {
      address = null;
    }
    return {
      index,
      address,
      amountSats: output.amount.toString(),
      scriptHex: scriptHex(script),
      role: outputRole(script, destinations, ownScripts),
    };
  });
  Object.defineProperty(outputs, "feeSats", {
    value: inputsHaveWitnessAmounts ? (totalInputSats - totalOutputSats).toString() : null,
    enumerable: false,
  });
  // The same signing plan the builders return (psbtIndex 0: this PSBT on its own).
  Object.defineProperty(outputs, "signingPlan", { value: psbtSigningPlan(psbtBase64, { network }), enumerable: false });
  return outputs;
}
