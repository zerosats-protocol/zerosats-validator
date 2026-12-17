import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createMintPayloadV4 } from "../../src/mint-builder.mjs";
import { ATOMIC_PER_SHARE } from "../../../packages/zsat-core/src/params/consensus.mjs";
import { createMarketChainState } from "../../../packages/zsat-core/src/state/market-chain-state.mjs";
import { createChainFollower } from "../../node-api/chain-follower.mjs";
import { createNodeApiServer } from "../../node-api/server.mjs";
import { loadFormalReplayProofKeySha256 } from "../../src/formal-replay-callbacks.mjs";
import { withSyntheticPayloadCarriers } from "../helpers/payload-carrier-fixture.mjs";

export const config = JSON.parse(await readFile(new URL("../../config.json", import.meta.url), "utf8"));
export const mintOutputs = [
  {
    sats: config.mint.p2a_marker_sats,
    scriptHex: config.mint.p2a_marker_script,
  },
  { sats: 125000, scriptHex: config.mint.treasury_script },
  { sats: 25000, scriptHex: config.mint.voucher_pool_script },
];
export const mintBuyerCiphertextHex = [
  "da2c57f8cbfb3b97ecb02bb2ffba18cd7b0078772c00072df80a06112fdead588d8e8f909192939495969798fa6fe565",
  "22c69c64a7063fc5f6eb8e5ffa531388a6974b2aedbaf09719f17ffdca73cb3bc287975bf3ab96e3a938ff94df084540",
  "7d92e33e42b799456ad50f788240054321a39b30bab72433c5420306faed6bd26b4e0afd40bd511ee49783cedbd48c4e",
  "b86cef3686fdb0d0d8b5953b80b134c0191161b86a63e4a3a3609516a803d281",
].join("");
const cryptoProvider = globalThis.crypto;
let nextEntropyByte = 1;
cryptoProvider.getRandomValues = (bytes) => {
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = nextEntropyByte & 0xff;
    nextEntropyByte += 1;
  }
  return bytes;
};
export let mint;
try {
  mint = await createMintPayloadV4({
    requestedShares: 1,
    outputs: mintOutputs,
    config,
    buyerSpendSecret: "123456789",
  });
} finally {
  delete cryptoProvider.getRandomValues;
}
assert.equal(mint.buyerCiphertextHex, mintBuyerCiphertextHex);
export const payerScriptHex = `0014${"a1".repeat(20)}`;

// Without claim-aware replay a MINT appends its note commitment at once, which gives every test block a note-tree
// leaf; the API layer under test treats notes the same whichever transaction added them.
// Test chain: block h holds one MINT whose txid encodes h and a branch tag, so two branches differ from the fork on.
export function mintTxid(height, branch) {
  return `${branch}${String(height).padStart(4, "0")}`.padEnd(64, "0");
}

// The stub stands in for MINT proof checks: the note commitment is the txid's first eight hex digits as a number.
export function commitmentFor(txid) {
  return BigInt(`0x${txid.slice(0, 8)}`).toString();
}

export const verifyMint = async ({ tx }) => ({
  ok: true,
  shares: 1,
  allocatedAtomic: ATOMIC_PER_SHARE.toString(),
  notes: {
    buyer: {
      commitment: commitmentFor(tx.txid),
      ownerPk: mint.buyerPk,
      value: ATOMIC_PER_SHARE.toString(),
      credits: 5,
    },
    referral: null,
  },
});

export function blockHashFor(height, branch) {
  return `${branch}${String(height).padStart(4, "0")}`.padStart(64, "e");
}

export function marketBlock(height, branch) {
  const txid = mintTxid(height, branch);
  return {
    height,
    hash: blockHashFor(height, branch),
    transactions: withSyntheticPayloadCarriers([
      {
        height,
        transactions: [
          {
            txid,
            inputs: [
              {
                txid: "31".repeat(32),
                vout: height,
                prevout: { sats: 200000, scriptHex: payerScriptHex },
              },
            ],
            outputs: mintOutputs,
            zsat_payload_hex: mint.payloadHex,
          },
        ],
      },
    ])[0].transactions,
  };
}

// Each block names its parent's hash, as extracted blocks do; the follower checks that link before applying.
export function chainOf(length, branchAt = () => "a") {
  const blocks = Array.from({ length }, (unused, height) => marketBlock(height, branchAt(height)));
  blocks.forEach((block, height) => {
    block.previous_hash = height === 0 ? "00".repeat(32) : blocks[height - 1].hash;
  });
  return blocks;
}

export function blockSourceFor(chain) {
  const source = {
    chain,
    getTipHeight: async () => source.chain.length - 1,
    getBlockHash: async (height) => source.chain[height].hash,
    getMarketBlock: async (height) => source.chain[height],
  };
  return source;
}

export async function startNode(
  chain,
  {
    relayTransaction = async () => "00".repeat(32),
    relayQuoteService = null,
    feeEstimates = null,
    clientAddress = undefined,
    followerOptions = {},
    serverOptions = {},
  } = {},
) {
  const chainState = await createMarketChainState({
    config,
    claimAware: false,
    verifyMint,
  });
  const blockSource = blockSourceFor(chain);
  const follower = createChainFollower({ chainState, blockSource, network: "regtest", ...followerOptions });
  await follower.sync();
  // Internal errors are collected here so tests can assert on what the operator log would receive.
  const internalErrors = [];
  const server = createNodeApiServer({
    follower,
    network: "regtest",
    relayTransaction,
    relayQuoteService,
    feeEstimates,
    ...(clientAddress ? { clientAddress } : {}),
    proofKeySha256: await loadFormalReplayProofKeySha256("regtest"),
    logInternalError: (message) => internalErrors.push(message),
    ...serverOptions,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    chainState,
    blockSource,
    follower,
    base,
    internalErrors,
    get: async (path) => {
      const response = await fetch(`${base}${path}`);
      return { status: response.status, body: await response.json() };
    },
    post: async (path, body, headers = {}) => {
      const response = await fetch(`${base}${path}`, { method: "POST", body, headers });
      return { status: response.status, body: await response.json() };
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

export function addMarketLotAndDigest(node) {
  const listingTxid = "ab".repeat(32);
  node.chainState.ledger.listings.set(listingTxid, {
    id: listingTxid,
    nodePayoutScriptHex: `5120${"77".repeat(32)}`,
    sellerRefundPk: "123",
    sellerRefundViewPkHex: "22".repeat(32),
    rulesVersion: 1,
    lots: [
      {
        lotIndex: 0,
        unitPriceSats: 80,
        priceSats: 80_000n,
        valueAtomic: "1000",
        status: "open",
        anchorOutpoint: `${listingTxid}:0`,
        anchorScriptHex: `5120${"88".repeat(32)}`,
      },
    ],
  });
  node.chainState.nodeLedger.digests.push({
    stakeTxid: "cd".repeat(32),
    height: node.chainState.height - 1,
    stateRoot: node.chainState.stateRoot,
    runningVersion: 1,
  });
}
