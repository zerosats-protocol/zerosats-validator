// The MINT and CLAIM payloads of the fixed mainnet chains (mainnet-phase-one-chain.mjs, mainnet-payer-chain.mjs).
import { createHash } from "node:crypto";
import { mintReferralSats } from "../../../packages/zsat-core/src/params/consensus.mjs";
import { quoteMintPayment } from "../../../packages/zsat-core/src/rules/mint-pricing.mjs";
import { poseidonHash } from "../../../packages/zsat-core/src/rules/note-primitives.mjs";
import { createClaimOwnerProof } from "../../src/claim-owner-proof.mjs";
import { computeClaimPayloadHash, encodeClaimPayload } from "../../src/claim-payload.mjs";
import { encodeEnvelope, ENVELOPE_TYPES } from "../../src/exp2/envelope.mjs";
import { computeMintV4Hbody, encodeMintPayloadV5 } from "../../src/mint-payload-v3.mjs";

const VOUCHER_SATS = 25_000;
export const sha = (value) => createHash("sha256").update(value).digest("hex");
export const keyHash = (byte) => `0014${byte.repeat(20)}`;

/**
 * A MINT of `shares` at `sharesSold`: its payload and outputs. `referral` is { ownerPk, script }: the referrer the
 * payload names and the script that is paid. `paymentSats` replaces the price of the shares, and `change` may replace
 * outputs and record members before the payload commits to them.
 */
export function mintPayload({
  config,
  ownerPk,
  shares = 1,
  sharesSold = 0,
  referral = null,
  paymentSats = quoteMintPayment(shares, sharesSold, config.mint),
  change = () => {},
}) {
  const referralSats = referral ? mintReferralSats(paymentSats).referralSats : 0n;
  const outputs = [
    { sats: config.mint.p2a_marker_sats, scriptHex: config.mint.p2a_marker_script },
    { sats: Number(paymentSats - referralSats), scriptHex: config.mint.treasury_script },
    { sats: VOUCHER_SATS, scriptHex: config.mint.voucher_pool_script },
    ...(referral ? [{ sats: Number(referralSats), scriptHex: referral.script }] : []),
  ];
  const record = {
    requestedShares: shares,
    paymentSats: String(paymentSats),
    voucherSats: String(VOUCHER_SATS),
    buyerPk: ownerPk,
    buyerViewPk: Buffer.alloc(32, 1),
    buyerCiphertext: Buffer.alloc(176, 2),
    referral: { referrerPk: referral?.ownerPk ?? "0" },
    encodingVersion: 5,
    hbody: "0",
    envelope: encodeEnvelope({ type: ENVELOPE_TYPES.MINT, assetId: 0 }),
  };
  change({ outputs, record });
  record.hbody = computeMintV4Hbody({ record, outputs }).toString();
  return { payloadHex: encodeMintPayloadV5(record).toString("hex"), outputs };
}

/** A CLAIM of the owner of `secret` with one proof; its transaction pays a fee of 1,000 sats. */
export async function claimPayloadHex({ secret, ...fields }) {
  const payload = {
    type: "CLAIM",
    version: 3,
    records: [],
    ticket: { ownerPk: "42", buyerKeyIndex: "7" },
    fees: { feeSats: 1000, feeOutputIndex: 0 },
    proofs: [],
    ...fields,
  };
  const ownerId = await poseidonHash([secret]);
  // The statement names mainnet; the development key that proves it is the one the loader pins there.
  const claimPayloadHash = computeClaimPayloadHash(payload, { network: "mainnet" });
  const proof = await createClaimOwnerProof({ network: "regtest", ownerId, claimPayloadHash, spendSecret: secret });
  payload.proofs.push({ ownerId, proof });
  return encodeClaimPayload(payload).toString("hex");
}
