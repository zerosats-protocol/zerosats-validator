// Test fixture for presignature tests that need a real lot: a listing whose anchors pay a known seller key, and that
// seller's SIGHASH_SINGLE|ANYONECANPAY presignatures.
import { p2tr, SigHash, Transaction } from "@scure/btc-signer";
import { schnorr } from "@noble/curves/secp256k1.js";
import { buildAnchorPresignPsbt } from "../../wallet-api/psbt.mjs";
import { lotSellerPresignSats } from "../../../packages/zsat-core/src/rules/anchor-presign.mjs";

const sellerSecret = new Uint8Array(32).fill(5);
const sellerKey = schnorr.getPublicKey(sellerSecret);
const anchorScriptHex = Buffer.from(p2tr(sellerKey).script).toString("hex");
export const LISTING = "ee".repeat(32);

/** Puts LISTING with `lotCount` open lots into a test node's ledger (node-api-fixture.mjs startNode). */
export function addListing(node, lotCount) {
  node.chainState.ledger.listings.set(LISTING, {
    id: LISTING,
    assignedStakeTxid: null,
    nodePayoutScriptHex: `5120${"77".repeat(32)}`,
    rulesVersion: 1,
    lots: Array.from({ length: lotCount }, (unused, lotIndex) => ({
      lotIndex,
      unitPriceSats: 120,
      valueAtomic: 100_000_000_000_000_000n,
      status: "open",
      anchorOutpoint: { txid: LISTING, vout: lotIndex },
      anchorScriptHex,
    })),
  });
}

/** The seller's presignature for one lot of LISTING (SigHash.ALL gives one that does not verify). */
export function presign(lotIndex, sighash = SigHash.SINGLE_ANYONECANPAY) {
  const built = buildAnchorPresignPsbt(
    {
      txid: LISTING,
      index: lotIndex,
      witnessUtxo: { scriptHex: anchorScriptHex, amountSats: "330" },
      tapInternalKey: sellerKey,
      sighashType: sighash,
      estimatedWitnessBytes: 67,
    },
    { scriptHex: anchorScriptHex, amountSats: lotSellerPresignSats(120, 100_000_000_000_000_000n).toString() },
  );
  const tx = Transaction.fromPSBT(Buffer.from(built.psbt, "base64"));
  tx.sign(sellerSecret, [sighash]);
  return Buffer.from(tx.toPSBT()).toString("base64");
}

export { SigHash };
