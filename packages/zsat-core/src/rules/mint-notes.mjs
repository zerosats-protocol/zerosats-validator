import {
  NETWORK_MINT_PARAMETERS,
  assertSupportedNetwork,
  mintEconomicsFor,
  VOUCHERS_PER_MINT,
} from "../params/consensus.mjs";
import { poseidonHash, txidHalves } from "./note-primitives.mjs";
import { computeNoteCommitment } from "./note-commitment.mjs";

export async function deriveMintRho(txid, outputIndex, rhoDomain) {
  const [high, low] = txidHalves(txid);
  if (!Number.isSafeInteger(outputIndex) || outputIndex < 0 || outputIndex > 0xffffffff)
    throw new RangeError("output index must fit u32");
  return poseidonHash([rhoDomain, high, low, outputIndex]);
}

// Owner of the referral reward note of a MINT without a referrer: always the network's formal value, so nodes cannot
// disagree on it.
export function noReferrerRewardOwnerId(config) {
  const network = assertSupportedNetwork(config?.protocol?.network);
  const ownerId = NETWORK_MINT_PARAMETERS[network].noReferrerRewardOwnerId;
  if (!ownerId) throw new TypeError(`no formal no-referrer reward owner is configured for ${network}`);
  return ownerId;
}

export async function deriveMintNotes({ record, txid, allocatedShares, allocatedAtomic, mintSoldAtomic, config }) {
  if (mintSoldAtomic === undefined || mintSoldAtomic === null) {
    throw new TypeError("mintSoldAtomic before this MINT is required");
  }
  const { atomicPerShare, referralRewardAtomicPerShare } = mintEconomicsFor(config);
  const buyerAtomic =
    allocatedAtomic === undefined ? BigInt(allocatedShares) * atomicPerShare : BigInt(allocatedAtomic);
  const soldBeforeAtomic = BigInt(mintSoldAtomic);
  const requestedAtomic = BigInt(record.requestedShares) * atomicPerShare;
  if (soldBeforeAtomic < 0n || buyerAtomic < 0n || buyerAtomic > requestedAtomic)
    throw new RangeError("allocated shares are outside the request");
  if (buyerAtomic === 0n) return { buyer: null, referral: null, publicBurnAtomic: "0" };
  const buyerRho = await deriveMintRho(txid, 0, config.mint.rho_domain);
  const buyer = {
    assetId: config.protocol.asset_id,
    value: buyerAtomic.toString(),
    credits: Number(VOUCHERS_PER_MINT),
    ownerPk: record.buyerPk,
    rho: buyerRho,
  };
  buyer.commitment = await computeNoteCommitment(buyer, buyer.ownerPk, poseidonHash);
  // "btc-10pct": the referrer is paid in BTC by the MINT itself, so the MINT makes no referral note.
  if (referralRewardAtomicPerShare === 0n) return { buyer, referral: null, publicBurnAtomic: "0", rewardRole: null };
  const hasReferrer = BigInt(record.referral.referrerPk) !== 0n;
  const rewardOwnerPk = hasReferrer ? record.referral.referrerPk : noReferrerRewardOwnerId(config);
  const rewardRho = await deriveMintRho(txid, 1, config.mint.rho_domain);
  // bigint-division: Brief 09 step 1 floors cumulative rewards to atomic units; the difference preserves sellout.
  const rewardAfterAtomic =
    // bigint-division: floor the post-transaction cumulative reward in atomic units.
    ((soldBeforeAtomic + buyerAtomic) * referralRewardAtomicPerShare) / atomicPerShare;
  // bigint-division: floor the pre-transaction cumulative reward in atomic units.
  const rewardBeforeAtomic = (soldBeforeAtomic * referralRewardAtomicPerShare) / atomicPerShare;
  const referral = {
    assetId: config.protocol.asset_id,
    value: (rewardAfterAtomic - rewardBeforeAtomic).toString(),
    credits: 0,
    ownerPk: rewardOwnerPk,
    rho: rewardRho,
  };
  referral.commitment = await computeNoteCommitment(referral, referral.ownerPk, poseidonHash);
  return {
    buyer,
    referral,
    publicBurnAtomic: "0",
    rewardRole: hasReferrer ? "referral" : "no_referrer",
  };
}
