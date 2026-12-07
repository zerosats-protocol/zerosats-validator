import { scriptHexToBitcoinAddress } from "../encoding/bitcoin-address.mjs";
import { NETWORK_MARKET_PARAMETERS, assertSupportedNetwork } from "./consensus.mjs";

/** Derive the no-referrer payout address from the same script used by BUY consensus. */
export function getNoReferrerPayoutAddress(network) {
  assertSupportedNetwork(network);
  const scriptHex = NETWORK_MARKET_PARAMETERS[network].noReferrerPayoutScriptHex;
  if (!scriptHex) return "";
  return scriptHexToBitcoinAddress(scriptHex, network);
}
