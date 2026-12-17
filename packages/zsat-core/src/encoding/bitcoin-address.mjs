import { decodeSegwitAddress, encodeSegwitAddress } from "./bech32.mjs";
import { ALLOWED_PAYOUT_SCRIPT_TYPES, isAllowedPayoutScriptHex } from "./script-validation.mjs";
import { BITCOIN_ADDRESS_HRP } from "../params/address.mjs";

export { ALLOWED_PAYOUT_SCRIPT_TYPES };

function addressError(code, message) {
  const error = new TypeError(message);
  error.code = code;
  return error;
}

function networkHrp(network) {
  if (!Object.hasOwn(BITCOIN_ADDRESS_HRP, network)) {
    throw addressError("ADDRESS_INVALID", "Bitcoin address network is unsupported");
  }
  return BITCOIN_ADDRESS_HRP[network];
}

function validAddressForNetwork(address, network) {
  try {
    return decodeSegwitAddress(BITCOIN_ADDRESS_HRP[network], address);
  } catch {
    return null;
  }
}

export function bitcoinAddressToScriptHex(address, network) {
  const expectedHrp = networkHrp(network);
  if (typeof address !== "string" || address.length === 0 || address.length > 90) {
    throw addressError("ADDRESS_INVALID", "Bitcoin address format is invalid");
  }

  const decoded = validAddressForNetwork(address, network);
  if (decoded !== null) {
    if (!isAllowedPayoutScriptHex(decoded)) {
      throw addressError("ADDRESS_TYPE_NOT_ALLOWED", "Bitcoin address type is not allowed for payouts");
    }
    return decoded;
  }

  for (const [otherNetwork, otherHrp] of Object.entries(BITCOIN_ADDRESS_HRP)) {
    // Signet and the rehearsal share a prefix, so an address that is invalid on one is not the other's.
    if (otherNetwork === network || otherHrp === expectedHrp) continue;
    if (validAddressForNetwork(address, otherNetwork) !== null) {
      throw addressError("ADDRESS_WRONG_NETWORK", `Bitcoin address belongs to ${otherNetwork}`);
    }
    const normalized = address.toLowerCase();
    if (normalized.startsWith(`${otherHrp}1`)) {
      throw addressError("ADDRESS_WRONG_NETWORK", `Bitcoin address belongs to ${otherNetwork}`);
    }
  }

  if (/^[13]/.test(address)) {
    throw addressError("ADDRESS_TYPE_NOT_ALLOWED", "Base58 payout addresses are not allowed");
  }
  throw addressError("ADDRESS_INVALID", `Bitcoin address for ${expectedHrp} is invalid`);
}

export function scriptHexToBitcoinAddress(scriptHex, network) {
  const hrp = networkHrp(network);
  if (!isAllowedPayoutScriptHex(scriptHex)) {
    throw addressError("ADDRESS_TYPE_NOT_ALLOWED", "Bitcoin payout script type is not allowed");
  }
  const normalized = scriptHex.toLowerCase();
  try {
    return encodeSegwitAddress(hrp, normalized);
  } catch {
    throw addressError("ADDRESS_INVALID", "Bitcoin payout script cannot be encoded");
  }
}
