// Shared values for the "btc-10pct" MINT referral tests (DESIGN-MINT-REFERRAL-BTC-20261207.md).
import { readFile } from "node:fs/promises";

export const BTC = "btc-10pct";
export const ATOMIC_PER_BTC_SHARE = 1_000_000_000_000n;
export const REFERRER_NOW = `0014${"a1".repeat(20)}`;
export const REFERRER_OLD = `0014${"a0".repeat(20)}`;

// The regtest configuration with the btc-10pct values the strict config check requires.
export async function btcConfig() {
  const config = JSON.parse(await readFile(new URL("../../config.json", import.meta.url), "utf8"));
  config.mint.referral_mode = BTC;
  config.mint.zsat_atomic_per_share = Number(ATOMIC_PER_BTC_SHARE);
  config.mint.sats_per_share = 100_000;
  config.referral.reward_atomic_zsat_per_share = 0;
  return config;
}
