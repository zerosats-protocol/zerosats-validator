import { Bytes } from "../encoding/bytes.mjs";
import { verifyMintTransaction } from "../rules/mint-verifier.mjs";
import { assertFormalReplayOptions, replayMarketBlocks } from "./market-replay.mjs";

const POLICY = "partial_fill_no_refund_record_overpayment";

// Compatibility entry point: mint-only replay uses the same state machine as full consensus replay.
export async function replayMintBlocks(options) {
  assertFormalReplayOptions(options);
  const {
    blocks,
    config,
    cutoffHeight = null,
    rollbackToHeight = null,
    oversellPolicy = POLICY,
    verifyMint: customVerifyMint = null,
    verifyClaimOwnerProof = null,
  } = options;
  const configuredPolicy = config.mint.oversell_policy ?? POLICY;
  if (oversellPolicy !== configuredPolicy)
    throw new TypeError(`oversell policy ${oversellPolicy} is unsupported for v1; use ${configuredPolicy}`);
  const replayOptions = {
    blocks,
    config,
    claimAware: true,
    verifyClaimOwnerProof,
    verifyMint: async ({ tx, payload, block, mintedShares, mintSoldAtomic, referralRewardOwnerPk, mintReferral }) => {
      if (cutoffHeight !== null && block.height > cutoffHeight)
        return { ok: false, reason: "mint cutoff reached", overpaymentSats: 0 };
      if (customVerifyMint)
        return customVerifyMint({
          tx,
          payload,
          block,
          mintedShares,
          mintSoldAtomic,
          referralRewardOwnerPk,
          mintReferral,
        });
      const rawPayload = tx.marketPayloadHex ?? tx.zsat_payload_hex;
      if (!rawPayload) return { ok: false, reason: "MINT payload is missing" };
      return verifyMintTransaction({
        payload: Bytes.from(rawPayload, "hex"),
        outputs: tx.outputs,
        config,
        mintedShares,
        mintSoldAtomic,
        txid: tx.txid,
        decodedPayload: payload,
        referralRewardOwnerPk,
        mintReferral,
      });
    },
  };
  const replay = await replayMarketBlocks(replayOptions);

  const mintEvents = replay.events.filter((event) => event.type === "MINT");
  const transactions = mintEvents.map((event) => ({
    txid: event.txid,
    height: event.height,
    txIndex: event.txIndex,
    accepted: event.accepted,
    reason: event.reason ?? null,
    shares: event.mintedShares ?? 0,
    allocated_atomic: event.allocatedAtomic ?? "0",
    allocatedAtomic: event.allocatedAtomic ?? "0",
    mintSoldBeforeAtomic: event.mintSoldBeforeAtomic ?? null,
    requested_shares: event.requestedShares ?? event.mintedShares ?? 0,
    has_referrer: event.hasReferrer ?? false,
    referrer_pk: event.referrerPk ?? null,
    payer_script_pubkey: event.payerScriptHex ?? null,
    payer_script_hash: event.payerScriptHash ?? null,
    reward_commitment: event.rewardCommitment ?? null,
    reward_value_atomic: event.rewardValueAtomic ?? null,
    public_burn_atomic: event.publicBurnAtomic ?? null,
    overpayment_sats: event.overpaymentSats ?? 0,
    carrierInputIndex: event.carrierInputIndex ?? null,
  }));
  const targetRoot =
    rollbackToHeight === null ? null : (replay.stateRoots.find((row) => row.height === rollbackToHeight) ?? null);
  const ledger = replay.ledger;
  return {
    transactions,
    stateRoots: replay.stateRoots,
    undoBlockCount: blocks.length,
    rollbackState: targetRoot ? { state: targetRoot.state, stateRoot: targetRoot.stateRoot } : null,
    oversellPolicy,
    cutoffHeight,
    state: {
      ...replay.state,
      bindings: [...ledger.referralBindings],
      overpaymentSats: transactions.reduce((sum, row) => sum + Number(row.overpayment_sats ?? 0), 0),
      pendingEntitlements: [...ledger.pendingEntitlements.values()],
      pendingClaimAtomic: ledger.pendingClaimAtomic.toString(),
      startHeight: ledger.mintStartHeight,
      closeHeight: ledger.mintCloseHeight,
      soldOutHeight: ledger.soldOutHeight,
    },
    stateRoot: replay.stateRoot,
  };
}
