import { payloadHbodyMatches } from "../../packages/zsat-core/src/state/market-payload-validation.mjs";
import { decodeZsatPayload } from "../src/market-payload.mjs";
import { verifyListingProof, verifyStakeProof, verifyTransferProof } from "../src/market-proof-verifier.mjs";
import { verificationKeyPathFor } from "../src/proof-key-files.mjs";
import { relayPayoutScriptFor } from "../wallet-api/relay-rules.mjs";

const SPEND_CIRCUIT = "transfer2x2-referral";

/** The proof check of each payload type that spends notes, for relay-spend-guard.mjs. */
export function createRelaySpendVerifiers({
  config,
  verificationKeyPath = verificationKeyPathFor(SPEND_CIRCUIT, config.protocol.network),
} = {}) {
  return Object.freeze({
    TRANSFER: (payload) => verifyTransferProof({ payload, config, verificationKeyPath }),
    LIST: (payload) => verifyListingProof({ payload, config, verificationKeyPath }),
    STAKE: (payload) => verifyStakeProof({ payload, config, verificationKeyPath }),
  });
}

export function createRelayDraftValidator({ config } = {}) {
  if (!config?.protocol) throw new TypeError("relay validation requires the node protocol config");
  const verificationKeyPath = verificationKeyPathFor(SPEND_CIRCUIT, config.protocol.network);

  return async ({ draft, quote }) => {
    let payload;
    try {
      const payloadBytes = Buffer.from(draft.payloadHex, "hex");
      payload = decodeZsatPayload(payloadBytes);
    } catch {
      return { valid: false, reason: "relay payload encoding is invalid" };
    }
    if (payload.type !== quote.operation || payload.creditsSpent === undefined) {
      return { valid: false, reason: "relay payload operation or voucher count is invalid" };
    }
    if (String(payload.creditsSpent) !== quote.requiredVouchers) {
      return { valid: false, reason: "relay payload voucher count differs from the quote" };
    }
    const payoutScriptHex = relayPayoutScriptFor(quote.operation, payload);
    if (payoutScriptHex !== quote.nodePayoutScriptHex) {
      return { valid: false, reason: "relay payload payout script differs from the node" };
    }
    const outputs = draft.outputs.map((output) => ({
      scriptHex: output.scriptHex,
      sats: BigInt(output.amountSats),
    }));
    if (!payloadHbodyMatches(payload, outputs)) {
      return { valid: false, reason: "relay payload hbody does not bind the submitted outputs" };
    }
    const verifier = quote.operation === "TRANSFER" ? verifyTransferProof : verifyListingProof;
    const proofResult = await verifier({ payload, config, verificationKeyPath });
    if (proofResult?.valid !== true) {
      return { valid: false, reason: proofResult?.reason ?? "relay proof is invalid" };
    }
    return {
      valid: true,
      payload: {
        ...payload,
        nullifiers: proofResult.nullifiers.map(String),
      },
    };
  };
}
