import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { replayMintChain } from "../src/mint-chain-replay.mjs";

test("formal MINT replay does not import pre-v1 stage-B history", { timeout: 120_000 }, async (t) => {
  const dir = resolve("fixtures/stage-b-mint/raw-chain");
  if (!existsSync(resolve(dir, "chain-000115.bin"))) return t.skip("stage-B raw regtest fixtures are not present");
  const blockFiles = Array.from({ length: 116 }, (_, height) => ({
    height,
    path: resolve(dir, `chain-${String(height).padStart(6, "0")}.bin`),
  }));
  const replay = await replayMintChain({ blockFiles });
  assert.deepEqual(replay.transactions, []);
  assert.equal(replay.state.mintedShares, 0);
  assert.equal(replay.state.mintedAtomic, "0");
  assert.equal(replay.state.pendingClaimAtomic, "0");
});
