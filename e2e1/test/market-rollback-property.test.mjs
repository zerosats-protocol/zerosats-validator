import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createMintPayloadV4 } from "../src/mint-builder.mjs";
import { createMarketChainState } from "../../packages/zsat-core/src/state/market-chain-state.mjs";
import { ATOMIC_PER_SHARE } from "../../packages/zsat-core/src/params/consensus.mjs";

const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
const mintOutputs = [
  { sats: config.mint.p2a_marker_sats, scriptHex: config.mint.p2a_marker_script },
  { sats: 125000, scriptHex: config.mint.treasury_script },
  { sats: 25000, scriptHex: config.mint.voucher_pool_script },
];
const mint = await createMintPayloadV4({ requestedShares: 1, outputs: mintOutputs, config, buyerSpendSecret: "7" });

// Deterministic generator (mulberry32) so every run checks the same chains.
function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

// Without claim-aware replay each MINT appends its note at once, so every MINT changes the note tree and the root.
const verifyMint = async ({ tx }) => ({
  ok: true,
  shares: 1,
  allocatedAtomic: ATOMIC_PER_SHARE.toString(),
  notes: {
    buyer: {
      commitment: BigInt(`0x${tx.txid.slice(0, 12)}`).toString(),
      ownerPk: mint.buyerPk,
      value: ATOMIC_PER_SHARE.toString(),
      credits: 5,
    },
    referral: null,
  },
});

function mintTx(branch, height, index) {
  return {
    txid: `${branch}${String(height).padStart(4, "0")}${String(index).padStart(2, "0")}`.padEnd(64, "0"),
    inputs: [
      {
        txid: "31".repeat(32),
        vout: height * 8 + index,
        prevout: { sats: 200000, scriptHex: "0014" + "a1".repeat(20) },
      },
    ],
    outputs: mintOutputs,
    zsat_payload_hex: mint.payloadHex,
  };
}

function randomBlocks(random, branch, fromHeight, toHeight) {
  const blocks = [];
  for (let height = fromHeight; height <= toHeight; height++) {
    const mintCount = Math.floor(random() * 3);
    blocks.push({
      height,
      transactions: Array.from({ length: mintCount }, (unused, index) => mintTx(branch, height, index)),
    });
  }
  return blocks;
}

async function stateAfter(blocks) {
  const chainState = await createMarketChainState({ config, claimAware: false, verifyMint });
  for (const block of blocks) await chainState.apply(block);
  return chainState;
}

test("rolling back any fork depth and applying another branch equals replaying that branch from scratch", async () => {
  const tipHeight = 11;
  for (const seed of [1, 2, 3, 4, 5]) {
    const random = seededRandom(seed);
    const mainChain = randomBlocks(random, "a", 0, tipHeight);
    const forkDepth = 1 + Math.floor(random() * 6);
    const forkHeight = tipHeight - forkDepth;
    const branch = [...mainChain.slice(0, forkHeight + 1), ...randomBlocks(random, "b", forkHeight + 1, tipHeight + 1)];

    const reorged = await stateAfter(mainChain);
    const rootAtFork = (await stateAfter(mainChain.slice(0, forkHeight + 1))).stateRoot;
    await reorged.rollbackTo(forkHeight);
    assert.equal(reorged.height, forkHeight, `seed ${seed}`);
    assert.equal(reorged.stateRoot, rootAtFork, `seed ${seed}: rollback restores the fork-point root`);
    for (const block of branch.slice(forkHeight + 1)) await reorged.apply(block);

    const fresh = await stateAfter(branch);
    assert.equal(reorged.height, tipHeight + 1, `seed ${seed}`);
    assert.equal(reorged.stateRoot, fresh.stateRoot, `seed ${seed}: depth ${forkDepth}`);
    assert.deepEqual(reorged.ledger.noteCommitments, fresh.ledger.noteCommitments, `seed ${seed}`);
    assert.equal(reorged.ledger.mintSoldAtomic, fresh.ledger.mintSoldAtomic, `seed ${seed}`);
  }
});
