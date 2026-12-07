// W4: the network a wallet builds for is the wallet's own setting, made once at startup. Status views from nodes
// are compared against this network's protocol table and can never choose the table.
import { BITCOIN_ADDRESS_HRP } from "../../packages/zsat-core/src/params/address.mjs";

let walletNetwork = null;

export function setWalletNetwork(network) {
  if (!Object.hasOwn(BITCOIN_ADDRESS_HRP, network)) throw new TypeError(`unsupported wallet network ${network}`);
  walletNetwork = network;
}

export function walletNetworkSetting() {
  if (walletNetwork === null) {
    throw new TypeError("call setWalletNetwork(network) once at startup before building transactions");
  }
  return walletNetwork;
}
