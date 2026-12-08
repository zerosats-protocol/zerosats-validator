import {
  getMintStartHeight,
  mintEconomicsFor,
  NETWORK_MARKET_PARAMETERS,
  NETWORK_MINT_PARAMETERS,
  assertSupportedNetwork,
} from "./params/consensus.mjs";
import { computeMintCloseHeight } from "./rules/mint-claim.mjs";
import { getMintStageView } from "./rules/mint-pricing.mjs";
import { getNoReferrerPayoutAddress } from "./params/network-address.mjs";
import { allowedListRefHeights, predictListingHeight } from "./rules/list-ref-heights.mjs";

// Addresses come only from production consensus parameters, never a test config.
export function getStatusViewCoreAddresses(network) {
  assertSupportedNetwork(network);
  const parameters = NETWORK_MINT_PARAMETERS[network];
  const privacyAddress = getNoReferrerPayoutAddress(network);
  if (!privacyAddress || !parameters.voucherPoolAddress) {
    throw new Error(`status-view addresses are not configured for ${network}`);
  }
  return Object.freeze({
    privacyAddress,
    voucherWalletAddress: parameters.voucherPoolAddress,
  });
}

// referralMode: a regtest node's selected MINT referral mode (mint.referral_mode); other networks use their own.
export function createMintStatusView({ state, height, network, referralMode = undefined }) {
  if (!state || !Number.isSafeInteger(height) || height < -1) {
    throw new TypeError("state and a height of at least -1 are required");
  }
  assertSupportedNetwork(network);
  const { atomicPerShare, mode } = mintEconomicsFor({
    protocol: { network },
    mint: referralMode === undefined ? {} : { referral_mode: referralMode },
  });
  const mintSoldAtomic = BigInt(state.mintSoldAtomic ?? BigInt(state.mintedShares ?? 0) * atomicPerShare);
  const mintParameters = NETWORK_MINT_PARAMETERS[network];
  const configuredMintStartHeight = getMintStartHeight(network);
  const mintStartHeight =
    height >= configuredMintStartHeight
      ? (state.mintStartHeight ?? configuredMintStartHeight)
      : configuredMintStartHeight;
  const closeHeight =
    state.mintCloseHeight ??
    (height >= configuredMintStartHeight
      ? computeMintCloseHeight({
          startHeight: configuredMintStartHeight,
          durationBlocks: mintParameters.durationBlocks,
        })
      : null);
  // bigint-division: displayed whole shares are floored from the atomic counter.
  const mintedShares = Number(mintSoldAtomic / atomicPerShare);
  return Object.freeze({
    height,
    // The MINT referral mode this view's numbers follow; a wallet refuses a view in another mode (review 23 M-2).
    referralMode: mode,
    mintStartHeight,
    mintedShares,
    mintSoldAtomic: mintSoldAtomic.toString(),
    closeHeight,
    ...getMintStageView(mintedShares, {
      stage_shares: mintParameters.stageShares,
      max_shares: mintParameters.totalShares,
      zsat_atomic_per_share: atomicPerShare,
    }),
  });
}

export function createStatusViewFromConsensusState({ state, config, height }) {
  if (!state || !config || !Number.isSafeInteger(height) || height < 0) {
    throw new TypeError("state, config, and a nonnegative height are required");
  }
  const network = config.protocol?.network;
  assertSupportedNetwork(network);
  const mint = createMintStatusView({ state, height, network, referralMode: config.mint?.referral_mode ?? undefined });
  const marketParameters = NETWORK_MARKET_PARAMETERS[network];
  const predictedListingHeight = predictListingHeight(height);
  const allowedRefHeights = allowedListRefHeights(state.priceHistory ?? [], predictedListingHeight);
  return Object.freeze({
    height,
    mint,
    marketParameters: Object.freeze({ ...marketParameters }),
    market: Object.freeze({
      currentPrice: state.currentPrice ?? null,
      priceHistory: state.priceHistory ?? [],
      predictedListingHeight,
      currentRefHeight: allowedRefHeights.at(-1) ?? null,
      previousRefHeight: allowedRefHeights.at(-2) ?? null,
      allowedRefHeights,
    }),
    referrers: Object.freeze(
      Object.fromEntries(
        (state.referrers ?? [])
          .map(([ownerPk, referrer]) => [
            String(ownerPk),
            Object.freeze({ ...referrer, payoutSeq: String(referrer.payoutSeq ?? 0) }),
          ])
          .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
      ),
    ),
    ...getStatusViewCoreAddresses(network),
  });
}
