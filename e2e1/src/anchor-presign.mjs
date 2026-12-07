// A seller's presignature over one LIST anchor: SIGHASH_SINGLE|ANYONECANPAY, so any buyer can add inputs and
// outputs to a BUY while the anchor input stays bound to the seller's payout output. One check, used by the node
// before it stores a relayed presignature and by the buyer before it builds a BUY: everything is compared with the
// lot as the chain recorded it, never with what the presignature's sender claims.
import { schnorr } from "@noble/curves/secp256k1.js";
import { SigHash, Transaction } from "@scure/btc-signer";
import { ANCHOR_REFUND_SATS_PER_SHARE } from "../../packages/zsat-core/src/params/consensus.mjs";
import { lotSellerPresignSats } from "../../packages/zsat-core/src/rules/anchor-presign.mjs";
import { isBuyableLotStatus } from "../../packages/zsat-core/src/state/market-ledger.mjs";

export const ANCHOR_PRESIGN_SIGHASH = SigHash.SINGLE_ANYONECANPAY;
// Longest base64 presignature PSBT a node accepts on POST /listings/presigs; wallets check it before uploading.
export const MAX_PRESIGN_PSBT_CHARS = 4_000;
export const ANCHOR_PRESIGN_INVALID = "ANCHOR_PRESIGN_INVALID";
// Node answers to a submitted presignature. LISTING_NOT_YET_CONFIRMED: the node has no confirmed LIST with this reveal
// txid yet (it is still in the mempool, or the node is behind), so the seller retries after the next block.
// LISTING_CLOSED: the lot is sold or cancelled and needs no presignature.
export const LISTING_NOT_YET_CONFIRMED = "LISTING_NOT_YET_CONFIRMED";
export const LISTING_CLOSED = "LISTING_CLOSED";
// The node's global submission limit; the seller retries later.
export const PRESIGN_RATE_LIMITED = "RATE_LIMITED";

const toHex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

function invalid(reason) {
  return Object.assign(new Error(`anchor presignature is invalid: ${reason}`), { code: ANCHOR_PRESIGN_INVALID });
}

/**
 * Verifies a presignature PSBT for `lot` ({ lotIndex, valueAtomic, unitPriceSats, status, anchorOutpoint,
 * anchorScriptHex } from the chain). Returns { tapKeySigHex, psbt } or throws { code: ANCHOR_PRESIGN_INVALID }.
 */
export function verifyAnchorPresign({ psbtBase64, lot }) {
  if (!lot || !isBuyableLotStatus(lot.status)) throw invalid("the lot is not open");
  if (typeof lot.anchorScriptHex !== "string" || !/^5120[0-9a-f]{64}$/.test(lot.anchorScriptHex)) {
    throw invalid("the lot has no Taproot anchor script on chain");
  }
  let tx;
  try {
    tx = Transaction.fromPSBT(
      Uint8Array.from(globalThis.atob(String(psbtBase64)), (character) => character.charCodeAt(0)),
    );
  } catch {
    throw invalid("not a PSBT");
  }
  if (tx.inputsLength !== 1 || tx.outputsLength !== 1) throw invalid("must have exactly one input and one output");
  const input = tx.getInput(0);
  const output = tx.getOutput(0);
  const outpoint = lot.anchorOutpoint;
  if (toHex(input.txid ?? []) !== String(outpoint?.txid).toLowerCase() || input.index !== outpoint.vout) {
    throw invalid("input is not the lot's anchor outpoint");
  }
  const anchorScript = Uint8Array.from(lot.anchorScriptHex.match(/.{2}/g), (byte) => Number.parseInt(byte, 16));
  if (
    !input.witnessUtxo ||
    toHex(input.witnessUtxo.script) !== lot.anchorScriptHex ||
    input.witnessUtxo.amount !== ANCHOR_REFUND_SATS_PER_SHARE
  ) {
    throw invalid("input does not spend the lot's anchor output");
  }
  const sellerSats = lotSellerPresignSats(lot.unitPriceSats, lot.valueAtomic);
  if (toHex(output.script ?? []) !== lot.anchorScriptHex || output.amount !== sellerSats) {
    throw invalid("output does not pay the seller exactly the lot's price share");
  }
  const signature = input.tapKeySig;
  if (!(signature instanceof Uint8Array) || signature.length !== 65 || signature[64] !== ANCHOR_PRESIGN_SIGHASH) {
    throw invalid("signature is not a 65-byte SIGHASH_SINGLE|ANYONECANPAY key-path signature");
  }
  const message = tx.preimageWitnessV1(0, [anchorScript], ANCHOR_PRESIGN_SIGHASH, [ANCHOR_REFUND_SATS_PER_SHARE]);
  const outputKey = anchorScript.subarray(2);
  let valid = false;
  try {
    valid = schnorr.verify(signature.subarray(0, 64), message, outputKey);
  } catch {
    valid = false;
  }
  if (!valid) throw invalid("signature does not verify against the anchor's output key");
  return { tapKeySigHex: toHex(signature), psbt: String(psbtBase64) };
}
