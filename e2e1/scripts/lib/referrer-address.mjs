import { getPoseidon } from "../../../packages/zsat-core/src/rules/note-primitives.mjs";
import { deriveViewPublicKey } from "../../src/exp2/note-encryption.mjs";
import { encodeReferralCode } from "../../src/consensus.mjs";

// Regtest scripts hold the referrer's test secrets; a MINT payer only ever receives the zref referral code.
export async function referralCodeFromTestSecrets(network, spendSecret, viewSecretHex) {
  const poseidon = await getPoseidon();
  return encodeReferralCode({
    network,
    ownerPk: poseidon.F.toObject(poseidon([BigInt(spendSecret)])),
    viewPk: deriveViewPublicKey(Buffer.from(viewSecretHex, "hex")),
  });
}
