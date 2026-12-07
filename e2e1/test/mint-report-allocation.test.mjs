import test from "node:test";
import assert from "node:assert/strict";
import { mintReportAllocation } from "../src/mint-report-allocation.mjs";

test("MINT report allocation requires canonical exact atomic strings", () => {
  assert.deepEqual(mintReportAllocation({ allocatedAtomic: "7", mintSoldBeforeAtomic: "5" }), {
    allocatedAtomic: "7",
    mintSoldAtomic: "5",
  });
  for (const row of [
    { allocatedAtomic: "7" },
    { allocatedAtomic: "7", mintSoldBeforeAtomic: null },
    { allocatedAtomic: "07", mintSoldBeforeAtomic: "5" },
    { allocatedAtomic: "0", mintSoldBeforeAtomic: "5" },
    { allocatedAtomic: "7", mintSoldBeforeAtomic: "-1" },
  ]) {
    assert.throws(() => mintReportAllocation(row), {
      name: "TypeError",
      message: "MINT chain report lacks canonical exact allocation and prior sold amount",
    });
  }
});
