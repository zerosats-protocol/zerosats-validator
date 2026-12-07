import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildPsbt } from "../wallet-api/psbt.mjs";
import { Transaction } from "@scure/btc-signer";
import { p2tr } from "@scure/btc-signer";
import { describePsbt } from "../src/consensus-browser.mjs";
import { isCarrierLeafForPubkey, isNumsCarrierSpend, TAPROOT_NUMS_KEY } from "../src/taproot-carrier.mjs";
import { protocolDestinations } from "../../packages/zsat-core/src/rules/protocol-destinations.mjs";
import { computeNoteTreeRoot } from "../../packages/zsat-core/src/rules/note-tree.mjs";

const ENTRY = resolve(import.meta.dirname, "../src/consensus-browser.mjs");
const WALLET_ENTRY = resolve(import.meta.dirname, "../src/wallet-browser.mjs");
const FORBIDDEN_PACKAGES = ["circomlibjs", "snarkjs", "blake-hash", "ffjavascript"];
// Bare packages the browser graph may reach; all are pure JavaScript and Buffer-free.
const ALLOWED_PACKAGES = ["@noble/hashes", "@noble/curves", "@noble/ciphers", "@scure/base", "@scure/btc-signer"];

// Runs in a child process with no Buffer and no process global, as in a browser.
// Note tree root over the leaves 1, 2, 3 at NOTE_TREE_DEPTH.
const CORE_NOTE_TREE_ROOT = "15904326129171114660473644164598098253241816183500168966188893776531174085302";

const CHILD_SCRIPT = `
delete globalThis.Buffer;
delete globalThis.process;
if (typeof Buffer !== "undefined" || typeof process !== "undefined") throw new Error("globals still present");
const c = await import(${JSON.stringify(new URL("../src/consensus-browser.mjs", import.meta.url).href)});
const viewPk = "e15a069ba7da814ea39d2372312dde31459f0d974a32123864bb96a1b3e20b6d";
const address = c.encodeZsatAddress({ network: "regtest", ownerPk: "12345", viewPk });
let addressError = null;
try { c.decodeZsatAddress("bcrt1qpkjxjtcx3tuufzu38d8sffnldmx55pav74u2jd", "regtest"); } catch (error) {
  addressError = { isZsatAddressError: error instanceof c.ZsatAddressError, code: error.code };
}
const buy = c.quoteMarketBuy({ grossSats: 100000n, k: 1, hasReferrer: false, rules: { version: 1, sellerPayoutBps: 9200,
  referrerFeeBps: 500, nodeFeeBps: 300, anchorRefundSats: 330, fixedNodeFeeSats: 2500, dustThresholdSats: 546 } });
// A lot at 110 against current price 120 burns 833 bps after flooring the discount ratio.
const lowLot = { valueAtomic: "100000000000", unitPriceSats: 110 };
const burn = c.quoteCurrentPriceListingBurn({ currentPrice: 120, lots: [lowLot] });
const priceView = c.getMarketPriceView({ ledger: { currentPrice: 120, resetHeight: 7, priceHistory: [], priceEvents: [],
  listings: new Map() }, height: 10, prices: [120] });
const noteTreeRoot = await c.computeNoteTreeRoot(["1", "2", "3"]);
const result = {
  noteTreeRoot,
  address,
  roundTripOwner: c.decodeZsatAddress(address, "regtest").ownerPk,
  addressError,
  invalidViewPkCode: c.ADDRESS_ERROR_CODES.INVALID_VIEW_PK,
  genesis: c.GENESIS_RULE_VERSION,
  recipientOutputIndex: c.RECIPIENT_OUTPUT_INDEX,
  listingBurnCap: c.MAX_LISTING_BURN_BPS,
  downshiftLimit: c.MAX_PRICE_DOWN_TICKS_PER_WINDOW,
  downshiftWindow: c.PRICE_DOWN_WINDOW_BLOCKS,
  digestWarnings: c.getDigestWarnings({ computedStateRoot: "aa", digests: [] }, 100),
  open: c.getMarketOpenStatus({ marketOpenedAtHeight: 900, validNodeCount: 1 }, 1000,
    c.NETWORK_MARKET_PARAMETERS.regtest),
  fee: String(c.estimateTxFeeSats("TRANSFER", {}, 2).totalFeeSats),
  buy: { seller: buy.sellerSats, noReferrer: buy.noReferrerSats, node: buy.nodeSats },
  burn,
  priceView: { currentPrice: priceView.currentPrice, nextEvaluationHeight: priceView.nextEvaluationHeight },
};
console.log(JSON.stringify(result));
`;

test("./consensus/browser loads and runs without Buffer or process", async () => {
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", CHILD_SCRIPT], { encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout.trim());
  assert.equal(result.noteTreeRoot, CORE_NOTE_TREE_ROOT);
  assert.equal(await computeNoteTreeRoot(["1", "2", "3"]), CORE_NOTE_TREE_ROOT);
  await assert.rejects(computeNoteTreeRoot(["1", "-1"]), {
    name: "RangeError",
    message: "note tree leaf 1 is not a canonical field",
  });
  await assert.rejects(computeNoteTreeRoot(["x"]), {
    name: "TypeError",
    message: "note tree leaf 0 is not a canonical field",
  });
  assert.match(result.address, /^rzsat1/);
  assert.equal(result.roundTripOwner, "12345");
  assert.deepEqual(result.addressError, { isZsatAddressError: true, code: "ADDRESS_IS_BITCOIN_ADDRESS" });
  assert.equal(result.invalidViewPkCode, "ADDRESS_INVALID_VIEW_PK");
  assert.equal(result.genesis, 1);
  assert.equal(result.recipientOutputIndex, 0);
  assert.equal(result.listingBurnCap, 5000);
  assert.equal(result.downshiftLimit, 6);
  assert.equal(result.downshiftWindow, 144);
  assert.deepEqual(result.digestWarnings, []);
  assert.equal(result.open.open, true);
  assert.equal(result.open.openedAtHeight, 900);
  assert.equal(result.fee, "1116");
  assert.deepEqual(result.buy, { seller: 92000, noReferrer: 5000, node: 3000 });
  assert.deepEqual(result.burn, {
    currentPrice: 120,
    burnsAtomic: ["8330000000"],
    sellerBurnAtomic: "8330000000",
    totalBurnAtomic: "8330000000",
    buyerLotValuesAtomic: ["100000000000"],
    vPubOutAtomic: "108330000000",
    circulatingValueAtomic: "100000000000",
  });
  assert.deepEqual(result.priceView, { currentPrice: 120, nextEvaluationHeight: 12 });
});

test("every browser entry loads without Buffer at module evaluation", () => {
  const entries = [
    "consensus-browser.mjs",
    "market-key-derivation-browser.mjs",
    "market-settlement-browser.mjs",
    "claim-owner-browser.mjs",
  ];
  const urls = entries.map((entry) => new URL(`../src/${entry}`, import.meta.url).href);
  const script = `delete globalThis.Buffer; for (const url of ${JSON.stringify(urls)}) await import(url);`;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);
});

test("browser entry tree-shakes unrelated consensus exports", async (context) => {
  const esbuildPath = resolve(import.meta.dirname, "../../../zerosats_web/node_modules/esbuild/lib/main.js");
  let esbuild;
  try {
    esbuild = await import(pathToFileURL(esbuildPath));
  } catch {
    context.skip(`esbuild unavailable at ${esbuildPath}`);
    return;
  }
  const result = await esbuild.build({
    stdin: {
      contents: `import { encodeZsatAddress } from ${JSON.stringify(ENTRY)}; console.log(encodeZsatAddress);`,
      resolveDir: dirname(ENTRY),
      sourcefile: "tree-shake-check.mjs",
    },
    bundle: true,
    format: "esm",
    write: false,
    minify: true,
  });
  const output = result.outputFiles[0].text;
  assert.equal(output.includes("seedHexFromSignature"), false);
});

function importGraph(entry) {
  const modules = new Map();
  const visit = (file) => {
    if (modules.has(file)) return;
    const source = readFileSync(file, "utf8");
    const specifiers = [
      ...source.matchAll(/(?:^|[;\s])(?:import|export)\s[^'";]*?from\s*["']([^"']+)["']/g),
      ...source.matchAll(/(?:^|[;\s])import\s*["']([^"']+)["']/g),
      ...source.matchAll(/import\(\s*["']([^"']+)["']\s*\)/g),
    ].map((match) => match[1]);
    modules.set(file, { source, specifiers });
    for (const specifier of specifiers) if (specifier.startsWith(".")) visit(resolve(dirname(file), specifier));
  };
  visit(entry);
  return modules;
}

test("./consensus/browser import graph has no proving, hashing-WASM or Node-only dependencies", () => {
  const entries = [
    ENTRY,
    resolve(import.meta.dirname, "../src/market-key-derivation-browser.mjs"),
    resolve(import.meta.dirname, "../src/market-settlement-browser.mjs"),
    resolve(import.meta.dirname, "../src/claim-owner-browser.mjs"),
  ];
  const modules = importGraph(ENTRY);
  const allBrowserModules = new Map(modules);
  for (const entry of entries.slice(1)) {
    for (const [file, module] of importGraph(entry)) allBrowserModules.set(file, module);
  }
  const problems = [];
  for (const [file, { source, specifiers }] of modules) {
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    for (const specifier of specifiers) {
      if (specifier.startsWith(".")) continue;
      if (FORBIDDEN_PACKAGES.some((name) => specifier === name || specifier.startsWith(`${name}/`))) {
        problems.push(`${file} imports ${specifier}`);
      }
      if (specifier.startsWith("node:")) problems.push(`${file} imports ${specifier}`);
      else if (!ALLOWED_PACKAGES.some((name) => specifier === name || specifier.startsWith(`${name}/`))) {
        problems.push(`${file} imports unreviewed package ${specifier}`);
      }
    }
    if (/\bBuffer\b/.test(code)) problems.push(`${file} uses Buffer`);
    if (/\bprocess\./.test(code)) problems.push(`${file} uses process`);
  }
  for (const [file, { source }] of allBrowserModules) {
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    if (/\bBuffer\b/.test(code)) problems.push(`${file} uses Buffer`);
  }
  assert.deepEqual(problems, []);
  // The entry, the params it re-exports, address encoding, the market rules and their helpers.
  assert.ok(modules.size >= 20, `expected the full graph, got ${modules.size} modules`);
});

test("./wallet-browser import graph has no Buffer or node:* dependencies", () => {
  const modules = importGraph(WALLET_ENTRY);
  const problems = [];
  for (const [file, { source, specifiers }] of modules) {
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    for (const specifier of specifiers) {
      if (specifier.startsWith("node:")) problems.push(`${file} imports ${specifier}`);
    }
    if (/\bBuffer\b/.test(code)) problems.push(`${file} uses Buffer`);
    if (/\bprocess\./.test(code)) problems.push(`${file} uses process`);
  }
  assert.deepEqual(problems, []);
  assert.ok(modules.size > 20, `expected wallet dependency graph, got ${modules.size} modules`);
});

test("./scan-digests reaches only the digest modules and SHA-256, same functions as ./wallet-browser", async () => {
  const entry = resolve(import.meta.dirname, "../src/scan-digests-browser.mjs");
  const modules = importGraph(entry);
  const names = [...modules.keys()].map((file) => file.slice(resolve(import.meta.dirname, "../src").length + 1)).sort();
  assert.deepEqual(names, [
    "lots-digest.mjs",
    "note-scan-agreement.mjs",
    "scan-accumulator.mjs",
    "scan-digests-browser.mjs",
  ]);
  const bare = new Set();
  for (const { specifiers } of modules.values()) for (const s of specifiers) if (!s.startsWith(".")) bare.add(s);
  assert.deepEqual([...bare], ["@noble/hashes/sha2.js"]);
  const scanDigests = await import(pathToFileURL(entry).href);
  const walletBrowser = await import(pathToFileURL(WALLET_ENTRY).href);
  for (const [name, value] of Object.entries(scanDigests)) assert.equal(value, walletBrowser[name], name);
  assert.deepEqual(Object.keys(scanDigests).sort(), [
    "LOTS_DIGEST_VERSION",
    "SCAN_ACC_VERSION",
    "lotsDigest",
    "nextScanAcc",
    "scanAccBlockText",
    "scanAccOverBlocks",
    "scanAccSeed",
  ]);
});

test("RECIPIENT_OUTPUT_INDEX is the single definition re-exported by ./consensus/params", async () => {
  const params = await import("../src/consensus-params.mjs");
  const policy = await import("../src/transfer-recipient-policy.mjs");
  assert.equal(params.RECIPIENT_OUTPUT_INDEX, 0);
  assert.equal(params.RECIPIENT_OUTPUT_INDEX, policy.RECIPIENT_OUTPUT_INDEX);
});

test("./consensus/browser type declarations name exactly its runtime exports", async () => {
  const runtime = Object.keys(await import("../src/consensus-browser.mjs")).sort();
  const declared = new Set();
  const collect = (file) => {
    const source = readFileSync(resolve(import.meta.dirname, "../src", file), "utf8");
    for (const match of source.matchAll(/export (?:declare )?(?:const|function|class) (\w+)/g)) declared.add(match[1]);
    for (const match of source.matchAll(/export \{([^}]*)\} from "\.\.?\/[\w/-]+\.mjs"/g)) {
      for (const name of match[1]
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean))
        declared.add(name);
    }
    for (const match of source.matchAll(/export \* from "\.\/([\w-]+)\.mjs"/g)) collect(`${match[1]}.d.mts`);
  };
  collect("consensus-browser.d.mts");
  assert.deepEqual(
    runtime.filter((name) => !declared.has(name)),
    [],
  );
  assert.equal(runtime.length, 140);
});

test("browser quote and view functions return the value types their declarations promise", async () => {
  const c = await import("../src/consensus-browser.mjs");
  const rules = {
    version: c.GENESIS_RULE_VERSION,
    sellerPayoutBps: c.SELLER_PAYOUT_BPS,
    referrerFeeBps: c.REFERRER_FEE_BPS,
    nodeFeeBps: c.NODE_FEE_BPS,
    anchorRefundSats: c.ANCHOR_REFUND_SATS_PER_SHARE,
    dustThresholdSats: c.MARKET_DUST_THRESHOLD_SATS,
  };
  // MarketRuleSnapshot.fixedNodeFeeSats accepts the bigint constant or a config number; both quote identically.
  const fromBigint = c.quoteMarketBuy({
    grossSats: 100_000n,
    k: 1,
    hasReferrer: false,
    rules: { ...rules, fixedNodeFeeSats: c.BUYER_FIXED_FEE_SATS },
  });
  const fromNumber = c.quoteMarketBuy({
    grossSats: 100_000n,
    k: 1,
    hasReferrer: false,
    rules: { ...rules, fixedNodeFeeSats: Number(c.BUYER_FIXED_FEE_SATS) },
  });
  assert.deepEqual(fromBigint, fromNumber);
  assert.equal(fromBigint.fixedNodeFeeSats, 2_500);
  for (const key of ["sellerSats", "referrerSats", "noReferrerSats", "nodeSats", "fixedNodeFeeSats"]) {
    assert.equal(typeof fromBigint[key], "number", key);
  }
  assert.ok(fromBigint.outputs.every((row) => typeof row.sats === "number"));
  assert.deepEqual(
    fromBigint.outputs.find((row) => row.role === "node_fixed_fee"),
    { role: "node_fixed_fee", sats: 2_500 },
  );
  assert.throws(
    () =>
      c.quoteMarketBuy({ grossSats: 100_000n, k: 1, hasReferrer: false, rules: { ...rules, fixedNodeFeeSats: -1n } }),
    { name: "RangeError", message: "fixedNodeFeeSats must be a non-negative integer" },
  );
  const status = c.getMarketOpenStatus(
    { marketCandidateSinceHeight: 10, validNodeCount: 12 },
    20,
    c.NETWORK_MARKET_PARAMETERS.regtest,
  );
  assert.deepEqual(
    Object.fromEntries(Object.entries(status).map(([key, value]) => [key, value === null ? "null" : typeof value])),
    {
      open: "boolean",
      openedAtHeight: "null",
      validNodeCount: "number",
      requiredNodes: "number",
      fallbackActive: "boolean",
      fallbackHeight: "null",
      candidateSinceHeight: "number",
      opensAtHeight: "number",
    },
  );
  const view = c.getMarketPriceView({
    ledger: { currentPrice: 120, resetHeight: 7, priceHistory: [], priceEvents: [], listings: new Map() },
    height: 10,
  });
  assert.equal(typeof view.currentPrice, "number");
  assert.equal(typeof view.nextEvaluationHeight, "number");
});

test("describePsbt reports each final PSBT output and recognizes the protocol P2A script", () => {
  const draft = buildPsbt({
    inputs: [
      {
        txid: "11".repeat(32),
        index: 0,
        witnessUtxo: { scriptHex: `0014${"22".repeat(20)}`, amountSats: "10000" },
      },
    ],
    outputs: [{ scriptHex: "51024e73", amountSats: "240" }],
  });
  assert.deepEqual(describePsbt(draft.psbt, { network: "regtest" }), [
    {
      index: 0,
      address: "bcrt1pfeesnyr2tx",
      amountSats: "240",
      scriptHex: "51024e73",
      role: "P2A",
    },
  ]);
  assert.equal(describePsbt(draft.psbt, { network: "regtest" }).feeSats, "9760");
});

test("describePsbt reports a null fee when an input lacks witnessUtxo", () => {
  const tx = new Transaction({ PSBTVersion: 0, allowUnknownInputs: true });
  tx.addInput({ txid: "14".repeat(32), index: 0 });
  tx.addOutput({ script: Uint8Array.from([0, 20, ...Array(20).fill(1)]), amount: 546n });
  const bytes = tx.toPSBT();
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  assert.equal(describePsbt(btoa(binary), { network: "regtest" }).feeSats, null);
});

test("describePsbt reads carrier signing fields from each PSBT input, including tampered values", () => {
  const pubkeyHex = "11".repeat(32);
  const script = Uint8Array.from([
    32,
    ...Uint8Array.from(pubkeyHex.match(/.{2}/g), (byte) => Number.parseInt(byte, 16)),
    0xac,
    0x00,
    0x63,
    0x04,
    0x5a,
    0x53,
    0x41,
    0x54,
    0x68,
  ]);
  const carrierOutput = p2tr(
    Uint8Array.from(TAPROOT_NUMS_KEY.match(/.{2}/g), (byte) => Number.parseInt(byte, 16)),
    { script, leafVersion: 0xc0 },
    undefined,
    true,
  );
  const tx = new Transaction({ PSBTVersion: 0 });
  tx.addInput({
    txid: "15".repeat(32),
    index: 0,
    witnessUtxo: { script: carrierOutput.script, amount: 10_000n },
    tapLeafScript: carrierOutput.tapLeafScript,
    tapInternalKey: Uint8Array.from(TAPROOT_NUMS_KEY.match(/.{2}/g), (byte) => Number.parseInt(byte, 16)),
  });
  tx.addOutput({ script: Uint8Array.from([0x00, 0x14, ...Array(20).fill(0x22)]), amount: 9_000n });
  const basePsbt = tx.toPSBT();
  const encodePsbt = (bytes) => {
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
  };
  const original = describePsbt(encodePsbt(basePsbt), { network: "regtest" }).signingPlan[0];
  assert.equal(original.tapLeafScriptHex, Buffer.from(carrierOutput.leaves[0].script).toString("hex"));
  assert.equal(original.controlBlockHex, Buffer.from(carrierOutput.leaves[0].controlBlock).toString("hex"));
  assert.equal(original.outputKeyHex, Buffer.from(carrierOutput.script.subarray(2)).toString("hex"));
  assert.equal(isCarrierLeafForPubkey(original.tapLeafScriptHex, pubkeyHex), true);
  assert.equal(isNumsCarrierSpend(original.controlBlockHex, original.tapLeafScriptHex, original.outputKeyHex), true);

  const replaceBytes = (source, target, replacement) => {
    const result = Uint8Array.from(source);
    let start = -1;
    for (let offset = 0; offset <= result.length - target.length; offset += 1) {
      if (target.every((byte, index) => result[offset + index] === byte)) {
        start = offset;
        break;
      }
    }
    assert.notEqual(start, -1, "PSBT field bytes are present");
    result.set(replacement, start);
    return result;
  };
  const scriptWithVersion = Uint8Array.from([...carrierOutput.leaves[0].script, 0xc0]);
  const mutations = [
    {
      field: "tapLeafScriptHex",
      target: scriptWithVersion,
      replacement: Uint8Array.from(scriptWithVersion).map((byte, index) => (index === 1 ? byte ^ 1 : byte)),
    },
    {
      field: "controlBlockHex",
      target: carrierOutput.leaves[0].controlBlock,
      replacement: Uint8Array.from(carrierOutput.leaves[0].controlBlock).map((byte, index) =>
        index === 1 ? byte ^ 1 : byte,
      ),
    },
    {
      field: "outputKeyHex",
      target: carrierOutput.script,
      replacement: Uint8Array.from(carrierOutput.script).map((byte, index) => (index === 2 ? byte ^ 1 : byte)),
    },
  ];
  for (const mutation of mutations) {
    const mutatedPsbt = replaceBytes(basePsbt, mutation.target, mutation.replacement);
    const result = describePsbt(encodePsbt(mutatedPsbt), { network: "regtest" }).signingPlan[0];
    const changedField = mutation.field;
    assert.notEqual(result[changedField], original[changedField], changedField);
    assert.equal(result[changedField].length, original[changedField].length, changedField);
    if (changedField === "tapLeafScriptHex") {
      assert.equal(isCarrierLeafForPubkey(result.tapLeafScriptHex, pubkeyHex), false, changedField);
    }
    assert.equal(
      isNumsCarrierSpend(result.controlBlockHex, result.tapLeafScriptHex, result.outputKeyHex),
      false,
      changedField,
    );
  }
});

test("describePsbt maps MINT protocol destinations to stable role codes", () => {
  const destinations = protocolDestinations("regtest");
  const draft = buildPsbt({
    inputs: [
      {
        txid: "12".repeat(32),
        index: 0,
        witnessUtxo: { scriptHex: `0014${"33".repeat(20)}`, amountSats: "5000" },
      },
    ],
    outputs: [
      { scriptHex: destinations.treasuryScriptHex, amountSats: "1000" },
      { scriptHex: destinations.voucherPayoutScriptHex, amountSats: "1000" },
    ],
  });
  assert.deepEqual(
    describePsbt(draft.psbt, { network: "regtest" }).map((output) => output.role),
    ["TREASURY", "VOUCHER_POOL"],
  );
});

test("describePsbt does not call a seller payment CHANGE without the signer's own scripts", () => {
  const sellerScriptHex = `0014${"44".repeat(20)}`;
  const draft = buildPsbt({
    inputs: [
      {
        txid: "13".repeat(32),
        index: 0,
        witnessUtxo: { scriptHex: sellerScriptHex, amountSats: "5000" },
      },
    ],
    outputs: [{ scriptHex: sellerScriptHex, amountSats: "1000" }],
  });
  assert.equal(describePsbt(draft.psbt, { network: "regtest" })[0].role, "PAYMENT");
  assert.equal(describePsbt(draft.psbt, { network: "regtest", ownScriptHexes: [sellerScriptHex] })[0].role, "CHANGE");
});
