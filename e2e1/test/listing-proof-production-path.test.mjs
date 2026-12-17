import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { verifyListingProof } from "../src/market-listing-verifier.mjs";

test("production LIST proof verifier rejects a forged proof package", async () => {
  const root = resolve(new URL("..", import.meta.url).pathname);
  const result = await verifyListingProof({
    network: "regtest",
    payload: {
      listingProof: {
        proof: {
          pi_a: ["1", "2", "1"],
          pi_b: [
            ["1", "2"],
            ["3", "4"],
            ["1", "0"],
          ],
          pi_c: ["5", "6", "1"],
          protocol: "groth16",
          curve: "bn128",
        },
        publicSignals: Array(12).fill("1"),
      },
    },
    config: JSON.parse(await (await import("node:fs/promises")).readFile(resolve(root, "config.json"), "utf8")),
    verificationKeyPath: resolve(root, "build/transfer2x2-referral/verification_key.json"),
  });

  assert.equal(result.valid, false);
  assert.match(result.reason, /invalid|proof|verification/i);
});
