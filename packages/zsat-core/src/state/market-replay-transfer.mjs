import { payloadHbodyMatches } from "./market-payload-validation.mjs";
import { hasKnownNoteRoot, rememberNoteRoot } from "./market-state.mjs";
import { appendNoteCommitments } from "./note-tree-state.mjs";
import { assertNullifiersAvailable, markNullifiersSpent } from "./market-spent-nullifiers.mjs";
import { rethrowVerificationKeyError } from "../rules/verification-key-errors.mjs";
import { accountVoucherCredits } from "./market-voucher-accounting.mjs";
export async function processTransferTransaction(context) {
  const { tx, payload, block, txIndex, config, ledger, nodeLedger, verifyTransfer, actualFeeSats, events } = context;
  if (payload?.type === "TRANSFER") {
    let validation = {
      valid: false,
      reason: "TRANSFER proof verifier is not configured",
    };
    if (!hasKnownNoteRoot(ledger, payload.root)) {
      validation = {
        valid: false,
        reason: "TRANSFER uses an unknown note root",
      };
    } else if (payloadHbodyMatches(payload, tx.outputs ?? []) && verifyTransfer) {
      try {
        validation = await verifyTransfer({
          tx,
          payload,
          block,
          txIndex,
          config,
          knownNoteRoots: ledger.knownNoteRoots,
        });
      } catch (error) {
        rethrowVerificationKeyError(error);
        validation = {
          valid: false,
          reason: `TRANSFER proof verification failed: ${error.message}`,
        };
      }
    } else if (!payloadHbodyMatches(payload, tx.outputs ?? []))
      validation = { valid: false, reason: "TRANSFER hbody mismatch" };
    if (!validation.valid) {
      events.push({
        type: "TRANSFER",
        txid: tx.txid,
        height: block.height,
        txIndex,
        accepted: false,
        reason: validation.reason,
      });
      return true;
    }
    try {
      assertNullifiersAvailable(ledger, validation.nullifiers, "TRANSFER");
    } catch (error) {
      events.push({
        type: "TRANSFER",
        txid: tx.txid,
        height: block.height,
        txIndex,
        accepted: false,
        reason: error.message,
      });
      return true;
    }
    const creditsSpent = BigInt(payload.creditsSpent ?? 0);
    accountVoucherCredits({
      ledger,
      nodeLedger,
      payoutScriptHex: payload.relayNodePayoutScriptHex,
      height: block.height,
      creditsSpent,
    });
    await appendNoteCommitments(ledger, validation.outputCommitments.map(String));
    rememberNoteRoot(ledger, block.height);
    markNullifiersSpent({
      ledger,
      nullifiers: validation.nullifiers,
      events,
      event: {
        type: "TRANSFER",
        txid: tx.txid,
        height: block.height,
        txIndex,
        accepted: true,
        root: validation.root,
        outputCommitments: validation.outputCommitments,
        actualFeeSats: String(actualFeeSats ?? 0),
        // ENCODING.md §M5 binds this optional public field; carrier indexes exist for self-paid payload carriers too.
        feePayerKind: payload.relayNodePayoutScriptHex === undefined ? "self" : "node relay",
      },
    });
    return true;
  }
  return false;
}
