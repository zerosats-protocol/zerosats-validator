import test from "node:test";
import assert from "node:assert/strict";
import { relative, resolve } from "node:path";
import { findNetworkDefaultViolations, networkDefaultScanFiles } from "../../scripts/check-no-network-default.mjs";
import { getMintStartHeight } from "../../packages/zsat-core/src/params/consensus.mjs";
import { requirePostMintStartCommit } from "../wallet-api/shared.mjs";
import { requireCommitAfterMintStartForTesting } from "../wallet-api/testing/mint-start-guard.mjs";
import { buildBuy, buildMint } from "../wallet-api/index.mjs";
import { setWalletNetwork } from "../wallet-api/wallet-network.mjs";

setWalletNetwork("regtest");
// Rule state a node reports for the next block (statusView.ruleVersion / upgrade), required by every wallet builder.
const RULE_STATE = { ruleVersion: 1, upgrade: { status: "CURRENT", quietPeriod: false } };

test("network-default checker catches each JavaScript fallback spelling", () => {
  const invalid = [
    'const network = config.network ?? "regtest";',
    'const network = config.network || "regtest";',
    'function replay(network = "regtest") {}',
    "const params = NETWORK_MINT_PARAMETERS.regtest;",
    'const parameters = NETWORK_MINT_PARAMETERS["regtest"];',
    'const options = { network: "regtest" };',
    "const strict = network !== undefined;",
    "const strict = network === undefined ? false : true;",
    'const strict = typeof network === "undefined";',
    "const parameters = !network && config.nodes.stake_atomic_zsat;",
    'const network = config.network ??\n  "regtest";',
  ].join("\n");
  assert.deepEqual(findNetworkDefaultViolations(invalid), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
});

test("MINT commit guard uses the network start and the tip height, whatever the carrier UTXO reports", () => {
  assert.equal(getMintStartHeight("regtest"), 0);
  const statusView = { ...RULE_STATE, config: { protocol: { network: "regtest" } }, height: -1, mint: {} };
  assert.equal(requirePostMintStartCommit(statusView, "BUY_carrier"), undefined);
  assert.throws(() => requirePostMintStartCommit({ config: statusView.config, mint: {} }, "BUY_carrier"), {
    name: "TypeError",
    message: "statusView.height is required to check the MINT start height",
  });
  assert.throws(
    () => requirePostMintStartCommit({ config: { protocol: { network: "mainnet" } }, height: 200 }, "BUY_carrier"),
    { name: "TypeError", message: "mint start height is not frozen for mainnet" },
  );
});

test("testing wallet entry injects a positive MINT start height without changing network parameters", () => {
  // The commit enters the block after the tip, so a tip one below the start height is already allowed.
  assert.throws(() => requireCommitAfterMintStartForTesting(8, "BUY_carrier", 10), {
    name: "RangeError",
    message: "BUY_carrier_before_mint_start",
  });
  assert.equal(requireCommitAfterMintStartForTesting(9, "BUY_carrier", 10), undefined);
  assert.equal(requireCommitAfterMintStartForTesting(10, "BUY_carrier", 10), undefined);
});

test("MINT and BUY builders refuse an unfrozen mainnet MINT start even without a status start field", async () => {
  const mintStatusView = {
    ...RULE_STATE,
    config: { mint: {}, protocol: { network: "mainnet" } },
    height: 100,
    mint: {},
  };
  await assert.rejects(
    buildMint({
      statusView: mintStatusView,
      fundingUtxos: [{}],
      carrierFundingUtxo: { confirmedHeight: 99 },
    }),
    { name: "TypeError", message: "mint start height is not frozen for mainnet" },
  );
  await assert.rejects(
    () =>
      buildBuy({
        statusView: { ...RULE_STATE, config: { market: {}, protocol: { network: "mainnet" } }, mint: {} },
        selectedLots: [{}],
        buyerUtxos: [{}],
        carrierFundingUtxo: { confirmedHeight: 99 },
      }),
    { name: "TypeError", message: "mint start height is not frozen for mainnet" },
  );
});

test("network-default checker catches Python fallbacks and reads # as a comment only in Python", () => {
  const python = [
    "network = args.network or 'regtest'",
    "network = config.get('network', 'regtest')",
    "# network = 'regtest' is only documentation",
  ].join("\n");
  assert.deepEqual(findNetworkDefaultViolations(python, { python: true }), [1, 2]);
  assert.deepEqual(findNetworkDefaultViolations('const label = "a #"; const n = network ?? "regtest";'), [1]);
});

test("network-default checker allows explicit network handling and comments", () => {
  const valid = [
    "const network = assertSupportedNetwork(config.protocol.network);",
    "if (network !== null) use(network);",
    "if (!network) throw new TypeError('network is required');",
    'const label = "regtest";',
    '// network = "regtest"; documentation only',
    "/* NETWORK_MINT_PARAMETERS.regtest in a block comment */",
  ].join("\n");
  assert.deepEqual(findNetworkDefaultViolations(valid), []);
});

test("network-default checker catches MINT start fallbacks and parameter reads without flagging state", () => {
  const invalid = [
    "const start = mintStartHeight ?? 12;",
    "const start = mint_start_height ?? config.start;",
    "const start = NETWORK_MINT_PARAMETERS[network].mintStartHeight;",
    "const start = mintParameters?.mintStartHeight;",
  ].join("\n");
  assert.deepEqual(findNetworkDefaultViolations(invalid), [1, 2, 3, 4]);
  assert.deepEqual(findNetworkDefaultViolations(invalid, { allowMintStartParameterReads: true }), [1, 2]);
  const valid = [
    "const start = ledger.mintStartHeight;",
    "const start = statusView.mintStartHeight;",
    "const start = state.mint_start_height;",
    "const start = NETWORK_MINT_PARAMETERS[network].durationBlocks;",
  ].join("\n");
  assert.deepEqual(findNetworkDefaultViolations(valid), []);
});

test("network-default checker scans formal scripts and skips testing, archive and fixture directories", async () => {
  const root = resolve(import.meta.dirname, "../..");
  const files = (await networkDefaultScanFiles(root)).map((path) => relative(root, path));
  for (const expected of [
    "e2e1/scripts/replay_mini_market.mjs",
    "e2e1/scripts/extract_mint_blocks.py",
    "e2e1/scripts/check-replay-roots.mjs",
    "packages/zsat-core/src/state/node-ledger.mjs",
  ]) {
    assert.equal(files.includes(expected), true, expected);
  }
  assert.equal(
    files.some((path) => path.startsWith("packages/zsat-core/src/testing/")),
    false,
  );
  assert.equal(files.includes("e2e1/scripts/h2_one_fifth_regtest.mjs"), false);
});
