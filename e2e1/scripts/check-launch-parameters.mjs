// Deploy check: the configuration on stdin passes the checks the node makes before it starts. A network with mainnet's
// rules is refused while an address, the start height or the anchor key is open, so deploy.sh stops before it contacts
// a server instead of leaving an installed node that cannot start. The node counts payments by the addresses in its
// code; the configuration's copies, which the installer and the tools read, must be the same ones.
//   node scripts/check-launch-parameters.mjs --network <rehearsal|mainnet> < config.<network>.json
import { readFileSync } from "node:fs";
import {
  bitcoinAddressToScriptHex,
  NETWORK_MARKET_PARAMETERS,
  NETWORK_MINT_PARAMETERS,
  scriptHexToBitcoinAddress,
} from "../../packages/zsat-core/src/index.mjs";
import { validateNodeStartupConfiguration } from "../node-api/network-safety.mjs";

function assertConfigHasCodeAddresses({ mint, market }, network) {
  const { treasuryAddress, voucherPoolAddress, voucherHotPayoutAddress } = NETWORK_MINT_PARAMETERS[network];
  const { noReferrerPayoutScriptHex } = NETWORK_MARKET_PARAMETERS[network];
  const scriptOf = (address) => (address ? bitcoinAddressToScriptHex(address, network) : "");
  const noReferrerAddress = noReferrerPayoutScriptHex && scriptHexToBitcoinAddress(noReferrerPayoutScriptHex, network);
  for (const [name, actual, expected] of [
    ["mint.treasury_address", mint.treasury_address, treasuryAddress],
    ["mint.treasury_script", mint.treasury_script, scriptOf(treasuryAddress)],
    ["mint.voucher_pool_address", mint.voucher_pool_address, voucherPoolAddress],
    ["mint.voucher_pool_script", mint.voucher_pool_script, scriptOf(voucherPoolAddress)],
    ["mint.voucher_payout_script", mint.voucher_payout_script, scriptOf(voucherPoolAddress)],
    ["mint.voucher_hot_payout_address", mint.voucher_hot_payout_address, voucherHotPayoutAddress],
    ["mint.voucher_hot_payout_script", mint.voucher_hot_payout_script, scriptOf(voucherHotPayoutAddress)],
    ["market.no_referrer_payout_script", market.no_referrer_payout_script, noReferrerPayoutScriptHex],
    ["market.no_referrer_payout_address", market.no_referrer_payout_address, noReferrerAddress],
  ]) {
    if (actual !== expected) {
      throw new Error(`CONFIG_ADDRESS_MISMATCH: ${name} is ${actual || "empty"}, the code has ${expected || "none"}`);
    }
  }
}

const [networkFlag, network] = process.argv.slice(2);
if (networkFlag !== "--network" || !network || process.argv.length !== 4) {
  throw new TypeError("usage: check-launch-parameters.mjs --network <rehearsal|mainnet> < config.json");
}
try {
  const config = JSON.parse(readFileSync(0, "utf8"));
  if (config.protocol?.network !== network) {
    throw new TypeError(`config is for ${config.protocol?.network}, not ${network}`);
  }
  assertConfigHasCodeAddresses(config, network);
  validateNodeStartupConfiguration(config);
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
