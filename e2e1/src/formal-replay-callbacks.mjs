// The verifier callbacks a validator runs with: listing terms and proof, multi-lot BUY payment, TRANSFER and STAKE
// proofs, MINT terms, and the claim_owner proof. The chain replay command and the node service both use this set,
// so there is one definition of what a formal node verifies. Proof keys come from the network's build directory.
import {
  validateListingTerms,
  verifyListingProof,
  verifyStakeProof,
  verifyTransferProof,
  validateMultiListingBuyPayment,
} from "./market-listing-verifier.mjs";
import { verifyMintTransaction } from "./mint-verifier.mjs";
import { claimOwnerProofVerifierFor } from "./claim-owner-proof.mjs";
import { verificationKeyPathFor } from "./proof-key-files.mjs";
import { isVerificationKeyPinned, loadVerificationKey } from "./verification-keys.mjs";
import { canonicalVerificationKeySha256 } from "../../packages/zsat-core/src/rules/protocol-destinations.mjs";

// Startup checks the same pinned files used by the proof verifiers before following any blocks.
export async function preloadVerificationKeys(network, keyPaths = {}) {
  // hold is not a consensus key and mainnet launches without one; the two consensus keys are always required.
  const circuits = ["claim-owner", "transfer2x2-referral", "hold"].filter(
    (circuit) => circuit !== "hold" || isVerificationKeyPinned(circuit, network),
  );
  const keys = await Promise.all(
    circuits.map((circuit) =>
      loadVerificationKey(circuit, keyPaths[circuit] ?? verificationKeyPathFor(circuit, network), network),
    ),
  );
  return Object.fromEntries(circuits.map((circuit, index) => [circuit, keys[index]]));
}

export async function loadFormalReplayProofKeySha256(network) {
  const [claimOwnerKey, transferKey] = await Promise.all([
    loadVerificationKey("claim-owner", verificationKeyPathFor("claim-owner", network), network),
    loadVerificationKey("transfer2x2-referral", verificationKeyPathFor("transfer2x2-referral", network), network),
  ]);
  return {
    claimOwner: canonicalVerificationKeySha256(claimOwnerKey),
    transfer2x2Referral: canonicalVerificationKeySha256(transferKey),
  };
}

export function createFormalReplayCallbacks(config) {
  if (!config?.protocol) throw new TypeError("formal replay callbacks need the validator config");
  const transferKeyPath = verificationKeyPathFor("transfer2x2-referral", config.protocol.network);
  return {
    verifyClaimOwnerProof: claimOwnerProofVerifierFor(config.protocol.network),
    verifyListing: async (context) => {
      const terms = validateListingTerms({
        payload: context.payload,
        outputs: context.tx.outputs,
        config,
        listingHeight: context.block.height,
        allowedRefHeights: context.allowedRefHeights,
        priceAtRefHeight: context.priceAtRefHeight,
        ruleVersion: context.ruleVersion,
      });
      if (!terms.valid) return terms;
      return verifyListingProof({
        payload: context.payload,
        config,
        verificationKeyPath: transferKeyPath,
      });
    },
    verifyMultiBuy: async (context) =>
      validateMultiListingBuyPayment({
        payload: context.payload,
        tx: context.tx,
        listings: context.listings,
        config,
        referralContext: context.referralContext,
        grossSats: context.grossSats,
      }),
    verifyTransfer: async (context) =>
      verifyTransferProof({
        payload: context.payload,
        config,
        verificationKeyPath: transferKeyPath,
      }),
    verifyStake: async (context) =>
      verifyStakeProof({
        payload: context.payload,
        config,
        verificationKeyPath: transferKeyPath,
      }),
    verifyMint: async (context) =>
      verifyMintTransaction({
        payload: Buffer.from(context.tx.zsat_payload_hex ?? context.tx.marketPayloadHex, "hex"),
        decodedPayload: context.payload,
        outputs: context.tx.outputs,
        config,
        mintedShares: context.mintedShares,
        mintSoldAtomic: context.mintSoldAtomic,
        txid: context.tx.txid,
        referralRewardOwnerPk: context.referralRewardOwnerPk,
        mintReferral: context.mintReferral,
      }),
  };
}
