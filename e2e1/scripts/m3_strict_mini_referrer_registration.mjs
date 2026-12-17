import { readFile, writeFile } from "node:fs/promises";
import { regtestRuleState } from "./lib/regtest-rule-state.mjs";
import { join } from "node:path";
import { pubSchnorr } from "@scure/btc-signer/utils.js";
import { buildReferrerRegistration, prepareClaim } from "../wallet-api/index.mjs";
import { createClaimOwnerProof } from "../src/claim-owner-proof.mjs";
import { loadVerificationKey } from "../src/verification-keys.mjs";
import { deriveMintOneTimeKeyFromSeed } from "../src/market-settlement-browser.mjs";
import {
  fixtureDir,
  root,
  secret,
  rpc,
  walletScript,
  fundingCoins,
  broadcast,
  snapshot,
  replay,
} from "./m3_strict_mini_claim_stake_support.mjs";

export async function registerReferrerPayoutForTesting({ config, testConfiguration }) {
  const evidencePath = join(fixtureDir, "referrer-registration.json");
  const existingEvidence = await readFile(evidencePath, "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (existingEvidence) {
    const evidence = JSON.parse(existingEvidence);
    const chain = await snapshot();
    const replayed = await replay(chain.files, config, testConfiguration);
    const event = replayed.events.find((row) => row.type === "CLAIM" && row.txid === evidence.txid);
    if (event?.accepted) return evidence;
  }

  const referralRows = JSON.parse(await readFile(join(fixtureDir, "referral-phase-transactions.json"), "utf8"));
  const qualification = referralRows.find((row) => row.label === "qualify-p2tr-referrer-58");
  if (!qualification) throw new Error("referrer 58 qualification MINT is missing from step-1 evidence");
  const qualificationKey = await deriveMintOneTimeKeyFromSeed({
    seedHex: Buffer.from(secret(qualification.buyerKeyId)).toString("hex"),
    keyIndex: qualification.mintKeyIndex,
  });
  const ownerId = String(qualification.buyerOwnerPk);
  const payoutScriptHex = `5120${Buffer.from(pubSchnorr(secret(58))).toString("hex")}`;
  const wallet = await walletScript(19);
  const [carrierFundingUtxo] = await fundingCoins(wallet.scriptHex, 1);
  const chain = await snapshot();
  const replayed = await replay(chain.files, config, testConfiguration);
  const existing = replayed.ledger.referrers.get(ownerId);
  if (existing?.payoutScriptHex) {
    throw new Error("referrer 58 already has a payout script without matching v10 registration evidence");
  }
  const claimVk = await loadVerificationKey(
    "claim-owner",
    join(root, "build/claim-owner/verification_key.json"),
    "regtest",
  );
  const claimIntent = {
    registrationOwnerId: ownerId,
    referrerPayoutScriptHex: payoutScriptHex,
    // One regtest node: no registration exists yet (checked above), so the confirmed payoutSeq is 0.
    confirmedPayoutSeq: "0",
    carrierFundingUtxo,
    carrierSigningPubKeyHex: Buffer.from(pubSchnorr(secret(37))).toString("hex"),
    feeRateSatVb: 1,
    statusView: {
      ...regtestRuleState(replayed.nodeLedger, chain.height),
      config,
      height: chain.height,
      mint: { closeHeight: replayed.ledger.mintCloseHeight, entitlements: [] },
      proofKeys: { claimOwner: claimVk },
    },
  };
  const prepared = await prepareClaim({ ...claimIntent, recordIds: [] });
  const proof = await createClaimOwnerProof({
    network: "regtest",
    ownerId,
    claimPayloadHash: prepared.claimPayloadHash,
    spendSecret: qualificationKey.buyerSpendSecret.toString(),
  });
  const draft = await buildReferrerRegistration({
    ...claimIntent,
    proofResults: [{ ownerId, proof }],
  });
  const mined = await broadcast(draft, "CLAIM referrer payout registration");
  const finalChain = await snapshot();
  const finalReplay = await replay(finalChain.files, config, testConfiguration);
  const event = finalReplay.events.find((row) => row.type === "CLAIM" && row.txid === mined.txid);
  if (!event?.accepted || finalReplay.ledger.referrers.get(ownerId)?.payoutScriptHex !== payoutScriptHex) {
    throw new Error("registration-only CLAIM did not register the qualified referrer's payout script");
  }
  const evidence = {
    txid: mined.txid,
    commitTxid: mined.commitTxid,
    height: mined.height,
    accepted: event.accepted,
    isRegistrationOnlyClaim: event.records.length === 0,
    ownerId,
  };
  await writeFile(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`);
  return evidence;
}
