/** Sets the network every builder and preview uses; call once at startup. Status views are compared against it. */
export function setWalletNetwork(network: "mainnet" | "signet" | "regtest" | "rehearsal"): void;
/** The network set by setWalletNetwork; throws until it has been called. */
export function walletNetworkSetting(): "mainnet" | "signet" | "regtest" | "rehearsal";
