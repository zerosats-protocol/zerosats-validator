import test from "node:test";
import assert from "node:assert/strict";
import {
  computeMintCloseHeight,
  assertMintStarted,
  validateClaimSelection,
  validateMintStartHeight,
} from "../src/mint-claim-rules.mjs";
import { isMintClosedAfterHeight } from "../../packages/zsat-core/src/rules/mint-height.mjs";
import {
  getMintStartHeight,
  mintReplayStartHeight,
  resolveMintReplayStartHeight,
  NETWORK_MINT_PARAMETERS,
} from "../../packages/zsat-core/src/params/consensus.mjs";

test("fixed MINT start rejects the previous height and accepts the start height", () => {
  assert.equal(validateMintStartHeight(99, 100), "mint has not started");
  assert.equal(validateMintStartHeight(100, 100), null);
  assert.equal(validateMintStartHeight(101, 100), null);
  assert.throws(() => assertMintStarted(99, 100), {
    name: "RangeError",
    code: "MINT_NOT_STARTED",
    message: "mint has not started",
  });
  assert.doesNotThrow(() => assertMintStarted(100, 100));
  assert.equal(mintReplayStartHeight(100), 100);
  assert.equal(mintReplayStartHeight(0), 0);
  assert.equal(resolveMintReplayStartHeight("regtest"), NETWORK_MINT_PARAMETERS.regtest.mintStartHeight);
  assert.throws(() => mintReplayStartHeight(100, 99), {
    name: "RangeError",
    message: "ZSAT_START_HEIGHT must match the consensus replay height 100",
  });
  assert.equal(NETWORK_MINT_PARAMETERS.signet.mintStartHeight, 330_980);
  assert.equal(getMintStartHeight("signet"), 330_980);
  assert.equal(NETWORK_MINT_PARAMETERS.mainnet.mintStartHeight, null);
  for (const network of ["mainnet"]) {
    assert.equal(NETWORK_MINT_PARAMETERS[network].mintStartHeight, null);
    assert.throws(() => getMintStartHeight(network), {
      name: "TypeError",
      message: `mint start height is not frozen for ${network}`,
    });
    assert.throws(() => resolveMintReplayStartHeight(network), {
      name: "TypeError",
      message: `mint start height is not frozen for ${network}`,
    });
  }
});

test("mint close is sellout height or start plus 12,096, whichever comes first", () => {
  assert.equal(
    computeMintCloseHeight({ startHeight: 100, durationBlocks: NETWORK_MINT_PARAMETERS.regtest.durationBlocks }),
    12_196,
  );
  assert.equal(
    computeMintCloseHeight({
      startHeight: 100,
      soldOutHeight: 900,
      durationBlocks: NETWORK_MINT_PARAMETERS.regtest.durationBlocks,
    }),
    900,
  );
  assert.equal(
    computeMintCloseHeight({
      startHeight: 100,
      soldOutHeight: 20_000,
      durationBlocks: NETWORK_MINT_PARAMETERS.regtest.durationBlocks,
    }),
    12_196,
  );
});

test("MINT remains valid at close height and closes on the following height", () => {
  assert.equal(isMintClosedAfterHeight(199, 200), false);
  assert.equal(isMintClosedAfterHeight(200, 200), false);
  assert.equal(isMintClosedAfterHeight(201, 200), true);
  assert.equal(isMintClosedAfterHeight(201, null), false);
});

test("claims are gated at E, contain at most 50 references and four owners, and reject duplicates", () => {
  const rows = Array.from({ length: 50 }, (_, i) => ({ recordId: `r${i}`, ownerId: String(i % 4) }));
  assert.equal(validateClaimSelection({ rows, height: 200, closeHeight: 200 }).ok, true);
  assert.match(validateClaimSelection({ rows, height: 199, closeHeight: 200 }).reason, /before mint close/);
  assert.match(
    validateClaimSelection({ rows: [...rows, { recordId: "overflow", ownerId: "0" }], height: 200, closeHeight: 200 })
      .reason,
    /50/,
  );
  assert.match(
    validateClaimSelection({
      rows: rows.slice(0, 29).concat({ id: "other", ownerId: "5" }),
      height: 200,
      closeHeight: 200,
    }).reason,
    /4 distinct owners/,
  );
  assert.match(validateClaimSelection({ rows: [rows[0], rows[0]], height: 200, closeHeight: 200 }).reason, /duplicate/);
});

test("claims allow four shared owner proofs across the maximum reference set", () => {
  const rows = Array.from({ length: 50 }, (_, i) => ({ recordId: `r${i}`, ownerId: String(i % 4) }));
  const selection = validateClaimSelection({ rows, height: 200, closeHeight: 200 });
  assert.deepEqual(selection.owners, ["0", "1", "2", "3"]);
});
