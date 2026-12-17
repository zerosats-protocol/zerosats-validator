import { Bytes } from "../../../packages/zsat-core/src/encoding/bytes.mjs";
import { verifyMintTransactionForTesting } from "../../../packages/zsat-core/src/testing/mint-verifier.mjs";
import { replayMarketBlocksWithTestConfiguration } from "../../../packages/zsat-core/src/testing/market-replay.mjs";
import { claimOwnerProofVerifierFor } from "../../src/claim-owner-proof.mjs";
import { extractMarketBlocks } from "../../src/market-chain-replay.mjs";

export async function replayMintChainWithTestConfiguration({ blockFiles, config, testConfiguration }) {
  const blocks = extractMarketBlocks(blockFiles, config.protocol.bitcoin_regtest_genesis_hash);
  const replay = await replayMarketBlocksWithTestConfiguration(
    {
      blocks,
      config,
      claimAware: true,
      verifyClaimOwnerProof: claimOwnerProofVerifierFor(config.protocol.network),
      verifyMint: async ({ tx, payload, mintedShares, mintSoldAtomic, referralRewardOwnerPk }) => {
        const rawPayload = tx.marketPayloadHex ?? tx.zsat_payload_hex;
        if (!rawPayload) return { ok: false, reason: "MINT payload is missing" };
        return verifyMintTransactionForTesting(
          {
            payload: Bytes.from(rawPayload, "hex"),
            outputs: tx.outputs,
            config,
            mintedShares,
            mintSoldAtomic,
            txid: tx.txid,
            decodedPayload: payload,
            referralRewardOwnerPk,
          },
          testConfiguration,
        );
      },
    },
    testConfiguration,
  );
  const transactions = replay.events
    .filter((event) => event.type === "MINT")
    .map((event) => ({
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
    }));
  const ledger = replay.ledger;
  return {
    ...replay,
    transactions,
    undoBlockCount: blocks.length,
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
  };
}
