import { getValidMarketNodes } from "../state/node-ledger.mjs";
export { validateNodeApiUrl } from "./node-api-url.mjs";

export function listNodeEndpoints(statusOrState) {
  const nodeLedger = statusOrState?.nodeLedger ?? statusOrState?.nodes ?? statusOrState;
  const height = statusOrState?.height ?? statusOrState?.chain?.height;
  if (!Number.isSafeInteger(height) || height < 0 || !(nodeLedger?.stakes instanceof Map)) {
    throw new TypeError("listNodeEndpoints requires node ledger state and a nonnegative height");
  }
  return getValidMarketNodes(nodeLedger, height)
    .filter((stake) => typeof stake.apiUrl === "string" && stake.apiUrl.length > 0)
    .map((stake) => ({
      stakeId: stake.stakeTxid,
      apiUrl: stake.apiUrl,
      lastDigestHeight: stake.apiUrlHeight,
    }))
    .sort((left, right) => (left.stakeId < right.stakeId ? -1 : left.stakeId > right.stakeId ? 1 : 0));
}
