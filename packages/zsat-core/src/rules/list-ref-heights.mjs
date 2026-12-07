import { LISTING_HEIGHT_PREDICTION_OFFSET_BLOCKS } from "../params/consensus.mjs";

/** The two latest price checkpoints strictly before a LIST inclusion height, oldest first. */
export function allowedListRefHeights(priceHistory, listingHeight) {
  if (!Array.isArray(priceHistory) || !Number.isSafeInteger(listingHeight) || listingHeight < 0) {
    throw new TypeError("LIST price history and a nonnegative listing height are required");
  }
  const checkpointHeights = priceHistory
    .filter((checkpoint) => Number.isSafeInteger(checkpoint?.height) && checkpoint.height < listingHeight)
    .map((checkpoint) => checkpoint.height)
    .slice(-2);
  return [...new Set(checkpointHeights)];
}

/** Predict the LIST inclusion height used when selecting reference checkpoints from a status snapshot. */
export function predictListingHeight(snapshotHeight) {
  if (!Number.isSafeInteger(snapshotHeight) || snapshotHeight < 0) {
    throw new TypeError("a nonnegative snapshot height is required to predict LIST inclusion");
  }
  const predictedListingHeight = snapshotHeight + LISTING_HEIGHT_PREDICTION_OFFSET_BLOCKS;
  if (!Number.isSafeInteger(predictedListingHeight)) {
    throw new RangeError("predicted LIST inclusion height exceeds the safe integer range");
  }
  return predictedListingHeight;
}
