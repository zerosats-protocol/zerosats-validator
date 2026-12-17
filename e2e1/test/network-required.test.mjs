import test from "node:test";
import assert from "node:assert/strict";
import { replayMarketBlocks as formalReplayMarketBlocks } from "../../packages/zsat-core/src/state/market-replay.mjs";
import { replayMintBlocks } from "../../packages/zsat-core/src/state/mint-replay.mjs";
import { createMarketChainState } from "../../packages/zsat-core/src/state/market-chain-state.mjs";
import { createNodeLedger } from "../../packages/zsat-core/src/state/node-ledger.mjs";
import { verifyMintTransaction } from "../../packages/zsat-core/src/rules/mint-verifier.mjs";
import { createMintPayloadV4 } from "../src/mint-builder.mjs";
import { buildMint } from "../wallet-api/index.mjs";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replayMintBlocks as replayRawMintBlocks } from "../src/mint-replay.mjs";
import { setWalletNetwork } from "../wallet-api/wallet-network.mjs";

setWalletNetwork("regtest");
// Rule state a node reports for the next block (statusView.ruleVersion / upgrade), required by every wallet builder.
const RULE_STATE = { ruleVersion: 1, upgrade: { status: "CURRENT", quietPeriod: false } };

const message = "config.protocol.network must name a supported network";
const config = { protocol: {}, mint: {}, market: {}, nodes: {} };

test("formal replay, chain state, ledger, MINT validation, and wallet MINT require a supported network", async () => {
  await assert.rejects(formalReplayMarketBlocks({ blocks: [], config }), { name: "TypeError", message });
  await assert.rejects(createMarketChainState({ config }), { name: "TypeError", message });
  assert.throws(() => createNodeLedger(config), { name: "TypeError", message });
  await assert.rejects(replayMintBlocks({ blocks: [], config }), { name: "TypeError", message });
  await assert.rejects(
    verifyMintTransaction({
      payload: new Uint8Array(),
      outputs: [],
      config,
      mintedShares: 0,
      mintSoldAtomic: 0n,
      txid: "aa".repeat(32),
    }),
    { name: "TypeError", message },
  );
  await assert.rejects(createMintPayloadV4({ requestedShares: 1, outputs: [], config }), {
    name: "TypeError",
    message,
  });
  await assert.rejects(buildMint({ statusView: { ...RULE_STATE, height: 0, config } }), {
    name: "TypeError",
    message,
  });
  const temporaryDirectory = mkdtempSync(join(tmpdir(), "missing-network-test-"));
  const configPath = join(temporaryDirectory, "config.json");
  writeFileSync(configPath, JSON.stringify(config));
  try {
    await assert.rejects(replayRawMintBlocks({ blockFiles: [], configPath }), {
      name: "TypeError",
      message,
    });
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});
