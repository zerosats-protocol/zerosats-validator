// The Bitcoin chain each network runs on. A node asks its bitcoind which chain it is on before it follows a block, so a
// wrong RPC address stops the node instead of replaying, or signing DIGESTs for, another chain.
export const BITCOIN_MAINNET_GENESIS_HASH = "000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f";

const BITCOIN_SIGNET = Object.freeze({
  chain: "signet",
  genesisHash: "00000008819873e925422c1ff0f99f7cc9bbb232af63a077a480a3633bee1ef6",
});

// `chain` is the name getblockchaininfo reports. Every signet has the same genesis block, the public one or not.
export const BITCOIN_CHAINS = Object.freeze({
  mainnet: Object.freeze({ chain: "main", genesisHash: BITCOIN_MAINNET_GENESIS_HASH }),
  signet: BITCOIN_SIGNET,
  rehearsal: BITCOIN_SIGNET,
  regtest: Object.freeze({
    chain: "regtest",
    genesisHash: "0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206",
  }),
});

/** Throws unless bitcoind's chain name and genesis block are both those of `network`. */
export function assertBitcoinChainMatchesNetwork(network, { chain, genesisHash }) {
  if (!Object.hasOwn(BITCOIN_CHAINS, network ?? "")) throw new TypeError(`no Bitcoin chain is known for ${network}`);
  const expected = BITCOIN_CHAINS[network];
  if (chain !== expected.chain || genesisHash !== expected.genesisHash) {
    throw new Error(
      `BITCOIN_CHAIN_MISMATCH: ZSAT_NETWORK=${network} needs a bitcoind on ${expected.chain} with genesis block ` +
        `${expected.genesisHash}; this one is on ${chain} with ${genesisHash}`,
    );
  }
}
