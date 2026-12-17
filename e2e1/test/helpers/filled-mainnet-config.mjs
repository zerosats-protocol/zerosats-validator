// The configuration that matches the launch parameters filled in by filled-mainnet-loader.mjs; usable only under it.
// Run as a script, it writes the configuration of ZSAT_NETWORK to ZSAT_TEST_CONFIG_OUT.
import { readFile, writeFile } from "node:fs/promises";
import { encodeSegwitAddress } from "../../../packages/zsat-core/src/encoding/bech32.mjs";
import { btcConfig } from "./mint-referral-btc-fixture.mjs";

const script = (byte) => `5120${byte.repeat(32)}`;

function withScripts(config, hrp, { treasury, pool, hot, noReferrer }) {
  const address = (byte) => encodeSegwitAddress(hrp, script(byte));
  Object.assign(config.mint, {
    mint_start_height: 1,
    treasury_script: script(treasury),
    treasury_address: address(treasury),
    voucher_pool_script: script(pool),
    voucher_pool_address: address(pool),
    voucher_payout_script: script(pool),
    voucher_hot_payout_script: script(hot),
    voucher_hot_payout_address: address(hot),
  });
  config.market.no_referrer_payout_script = script(noReferrer);
  delete config.market.no_referrer_payout_address;
  delete config.referral.no_referrer_reward_owner_id;
  delete config.referral.no_referrer_reward_view_pk_hex;
  return config;
}

export async function filledMainnetConfig() {
  const config = await btcConfig();
  config.protocol.network = "mainnet";
  return withScripts(config, "bc", { treasury: "01", pool: "02", hot: "04", noReferrer: "03" });
}

export async function filledRehearsalConfig({ noReferrer = "a3" } = {}) {
  const config = JSON.parse(await readFile(new URL("../../config.rehearsal.json", import.meta.url), "utf8"));
  return withScripts(config, "tb", { treasury: "a1", pool: "a2", hot: "a4", noReferrer });
}

if (process.env.ZSAT_TEST_CONFIG_OUT) {
  const config = process.env.ZSAT_NETWORK === "rehearsal" ? await filledRehearsalConfig() : await filledMainnetConfig();
  await writeFile(process.env.ZSAT_TEST_CONFIG_OUT, JSON.stringify(config));
}
