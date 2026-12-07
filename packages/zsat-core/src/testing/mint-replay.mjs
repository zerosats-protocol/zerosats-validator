import { replayMarketBlocksWithTestConfiguration } from "./market-replay.mjs";

// Test-only compatibility entry point; formal mint replay delegates to the same market state machine.
export async function replayMintBlocksWithTestConfiguration(options, testConfiguration) {
  const replay = await replayMarketBlocksWithTestConfiguration({ ...options, claimAware: true }, testConfiguration);
  const transactions = replay.events
    .filter((event) => event.type === "MINT")
    .map((event) => ({
      txid: event.txid,
      height: event.height,
      txIndex: event.txIndex,
      accepted: event.accepted,
      reason: event.reason ?? null,
      shares: event.mintedShares ?? 0,
      allocated_atomic: event.allocatedAtomic ?? "0",
    }));
  return { ...replay, transactions };
}
