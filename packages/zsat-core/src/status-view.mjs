import {
  ATOMIC_PER_SHARE,
  getMintStartHeight,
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

export function createMintStatusView({ state, height, network }) {
  if (!state || !Number.isSafeInteger(height) || height < -1) {
    throw new TypeError("state and a height of at least -1 are required");
  }
  const mintSoldAtomic = BigInt(state.mintSoldAtomic ?? BigInt(state.mintedShares ?? 0) * ATOMIC_PER_SHARE);
  assertSupportedNetwork(network);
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
  const mintedShares = Number(mintSoldAtomic / ATOMIC_PER_SHARE);
  return Object.freeze({
    height,
    mintStartHeight,
    mintedShares,
    mintSoldAtomic: mintSoldAtomic.toString(),
    closeHeight,
    ...getMintStageView(mintedShares, {
      stage_shares: mintParameters.stageShares,
      max_shares: mintParameters.totalShares,
    }),
  });
}

export function createStatusViewFromConsensusState({ state, config, height }) {
  if (!state || !config || !Number.isSafeInteger(height) || height < 0) {
    throw new TypeError("state, config, and a nonnegative height are required");
  }
  const network = config.protocol?.network;
  assertSupportedNetwork(network);
  const mint = createMintStatusView({ state, height, network });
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
