import {
  payoutScriptHasActiveStake,
  registerStakedNode,
  submitStakeDigest,
  requestNodeUnstake,
} from "./node-ledger.mjs";
import { verifyNodeDigest, verifyNodeUnstake } from "./node-signatures.mjs";
import { payloadHbodyMatches } from "./market-payload-validation.mjs";
import { hasKnownNoteRoot, rememberNoteRoot } from "./market-state.mjs";
import { observeUpgradeDigest } from "./upgrade-voting.mjs";
import { mintSoldOutHeightFromClose } from "../rules/mint-claim.mjs";
import { adjudicateDigestHeight } from "./digest-consensus.mjs";
import { appendNoteCommitments } from "./note-tree-state.mjs";
import { assertNullifiersAvailable, markNullifiersSpent } from "./market-spent-nullifiers.mjs";
import { rethrowVerificationKeyError } from "../rules/verification-key-errors.mjs";
import { payoutScriptConflict } from "../rules/payout-script-roles.mjs";
import { ensurePayoutScriptIndexes } from "./payout-script-index.mjs";
import { activeRuleVersionAt } from "./upgrade-enforcement.mjs";
export async function processNodeTransaction(context) {
  const {
    tx,
    payload,
    block,
    txIndex,
    config,
    ledger,
    nodeLedger,
    verifyStake,
    stateRoots,
    events,
    mintStartHeight,
    mintDurationBlocks,
  } = context;
  if (["STAKE", "DIGEST", "UNSTAKE"].includes(payload?.type)) {
    let accepted = false,
      reason = null;
    let spentNullifiers = [];
    const hbodyMatches = payloadHbodyMatches(payload, tx.outputs ?? []);
    if (!hbodyMatches) reason = `${payload.type} hbody mismatch`;
    else
      try {
        if (payload.type === "STAKE") {
          const proof = verifyStake
            ? await verifyStake({
                tx,
                payload,
                block,
                txIndex,
                config,
                knownNoteRoots: ledger.knownNoteRoots,
                noteTreeRoot: ledger.noteTreeRoot,
              })
            : {
                valid: false,
                reason: "STAKE vPub proof verifier is not configured",
              };
          if (proof.valid !== true) throw new Error(proof.reason ?? "STAKE vPub proof is invalid");
          if (!hasKnownNoteRoot(ledger, payload.noteRoot))
            throw new Error("STAKE proof root is not in the known note-root window");
          spentNullifiers = assertNullifiersAvailable(ledger, proof.nullifiers ?? [], "STAKE");
          if (payoutScriptHasActiveStake(nodeLedger, payload.nodePayoutScriptHex))
            throw new Error("node payout script already has a registered stake");
          // Symmetric to R3 rule 5: a node may not take a script a referrer already receives on.
          const indexes = ensurePayoutScriptIndexes(ledger, nodeLedger);
          const roleConflict = payoutScriptConflict({
            scriptHex: payload.nodePayoutScriptHex,
            newRole: "stake",
            referrerPayoutScriptIndex: indexes.referrers,
            activeStakePayoutScriptIndex: indexes.stakes,
          });
          if (roleConflict) throw new Error(roleConflict);
          const stakeAtomic = BigInt(payload.stakeAtomic);
          if (stakeAtomic > ledger.circulatingAtomic) throw new Error("STAKE amount exceeds circulating atomic value");
          const publicOutputAtomic = BigInt(payload.stakeAtomic);
          // validateStakeProofStatement already rejects a vPubOutAtomic that differs from the proven stakeAtomic.
          if (publicOutputAtomic < 0n || publicOutputAtomic > BigInt(ledger.shieldedPoolAtomic ?? 0n))
            throw new Error("STAKE public output exceeds shielded pool");
          registerStakedNode(nodeLedger, {
            stakeTxid: tx.txid,
            stakeAtomic: payload.stakeAtomic,
            nodePayoutScriptHex: payload.nodePayoutScriptHex,
            nodeSignPk: payload.nodeSignPk,
            unstakeRefundPk: payload.unstakeRefundPk,
            unstakeRefundViewPkHex: payload.unstakeRefundViewPkHex,
            height: block.height,
            proofValid: true,
            ruleVersion: activeRuleVersionAt(nodeLedger, block.height),
            network: config?.protocol?.network ?? null,
          });
          ledger.circulatingAtomic -= stakeAtomic;
          ledger.lockedAtomic += stakeAtomic;
          ledger.shieldedPoolAtomic = BigInt(ledger.shieldedPoolAtomic ?? 0n) - publicOutputAtomic;
          await appendNoteCommitments(ledger, (proof.outputCommitments ?? []).map(String));
          rememberNoteRoot(ledger, block.height);
          accepted = true;
        } else if (payload.type === "DIGEST") {
          const stake = nodeLedger.stakes.get(String(payload.stakeTxid).toLowerCase());
          if (!stake) throw new Error("DIGEST references unknown stake");
          if (payload.height >= block.height)
            throw new Error("DIGEST height must be strictly before the containing block");
          const reportedRow =
            stateRoots.find((row) => row.height === payload.height) ??
            nodeLedger.computedStateRootHistory?.find((row) => row.height === payload.height) ??
            null;
          const computed = reportedRow?.stateRoot ?? null;
          const digestStateRoot = payload.state_root;
          const blockHash = reportedRow?.blockHash ?? null;
          if (blockHash === null) {
            throw new Error(`DIGEST height ${payload.height} has no known block hash`);
          }
          if (payload.digestVersion !== 4) throw new Error("DIGEST message version must be 4");
          submitStakeDigest(nodeLedger, {
            stakeTxid: payload.stakeTxid,
            height: payload.height,
            currentHeight: block.height,
            stateRoot: digestStateRoot,
            runningVersion: payload.running_version,
            apiUrl: payload.apiUrl ?? "",
            network: config?.protocol?.network,
            computedStateRoot: computed,
            signatureValid: verifyNodeDigest({
              ...payload,
              stateRoot: digestStateRoot,
              blockHash,
              nodeSignPk: stake.nodeSignPk,
              apiUrl: payload.apiUrl ?? "",
            }),
          });
          adjudicateDigestHeight(nodeLedger, payload.height);
          observeUpgradeDigest(
            nodeLedger,
            {
              stakeTxid: String(payload.stakeTxid).toLowerCase(),
              height: block.height,
              signal: payload.signal,
            },
            // Read only by the rule version 3 guardian check, so earlier versions never evaluate it.
            {
              network: config?.protocol?.network,
              mintStartHeight,
              get mintSoldOutHeight() {
                return mintSoldOutHeightFromClose({
                  startHeight: mintStartHeight,
                  closeHeight: ledger.mintCloseHeight ?? null,
                  durationBlocks: mintDurationBlocks,
                });
              },
            },
          );
          accepted = true;
        } else {
          const stake = nodeLedger.stakes.get(String(payload.stakeTxid).toLowerCase());
          if (!stake) throw new Error("UNSTAKE references unknown stake");
          requestNodeUnstake(nodeLedger, {
            stakeTxid: payload.stakeTxid,
            height: block.height,
            signatureValid: verifyNodeUnstake({
              ...payload,
              nodeSignPk: stake.nodeSignPk,
            }),
          });
          accepted = true;
        }
      } catch (error) {
        rethrowVerificationKeyError(error);
        reason = error.message;
      }
    const event = {
      type: payload.type,
      txid: tx.txid,
      height: block.height,
      txIndex,
      accepted,
      reason,
    };
    if (accepted && payload.type === "STAKE") {
      event.stakeAtomic = String(payload.stakeAtomic);
      event.nodePayoutScriptHex = String(payload.nodePayoutScriptHex).toLowerCase();
      markNullifiersSpent({
        ledger,
        nullifiers: spentNullifiers,
        events,
        event,
      });
      return true;
    }
    if (accepted && payload.type === "DIGEST") {
      event.stateRoot = String(payload.state_root).toLowerCase();
      event.apiUrl = String(payload.apiUrl ?? "");
    }
    if (accepted && payload.type === "UNSTAKE") {
      const stake = nodeLedger.stakes.get(String(payload.stakeTxid).toLowerCase());
      event.stakeTxid = String(payload.stakeTxid).toLowerCase();
      event.stakeAtomic = String(stake?.stakeAtomic ?? 0);
      event.nodePayoutScriptHex = stake?.nodePayoutScriptHex ?? null;
    }
    events.push({ ...event, nullifiers: [] });
    return true;
  }
  return false;
}
