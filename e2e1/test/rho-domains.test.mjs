import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { TRANSFER_RHO_OUT_DOMAIN } from "../../packages/zsat-core/src/params/consensus.mjs";

test("all note rho domains are distinct and match the documented consensus assignments", async () => {
  const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
  const domains = {
    MINT: config.mint.rho_domain,
    REFUND: config.market.refund_rho_domain,
    BUY: config.market.buy_rho_domain,
    UNSTAKE: config.nodes.unstake_rho_domain,
    CLAIM: config.mint.claim_rho_domain,
    TRANSFER_OUT: String(TRANSFER_RHO_OUT_DOMAIN),
  };

  assert.deepEqual(domains, {
    MINT: "6508617716810206804",
    REFUND: "6508617716810206805",
    BUY: "6508617716810206806",
    UNSTAKE: "6508617716810206807",
    CLAIM: "6508617716810206808",
    TRANSFER_OUT: "6508617716810206809",
  });
  assert.equal(new Set(Object.values(domains)).size, Object.keys(domains).length);
});
