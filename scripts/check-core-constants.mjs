import { readFile, readdir } from "node:fs/promises";
import { resolve, relative } from "node:path";

const root = resolve(import.meta.dirname, "..");
const scanRoots = [
  resolve(root, "e2e1/src"),
  resolve(root, "e2e1/wallet-api"),
  resolve(root, "e2e1/scripts"),
  resolve(root, "e2e1/test"),
  resolve(root, "packages"),
];
const productionRoots = [
  resolve(root, "e2e1/src"),
  resolve(root, "e2e1/wallet-api"),
  resolve(root, "e2e1/scripts"),
  resolve(root, "packages/zsat-core/src"),
];
const forbiddenDefinitions = [
  /21888242871839275222246405745257275088548364400416034343698204186575808495617n/,
  /21888242871839275222246405745257275088696311157297823662689037894645226208583n/,
];
const uniquelyDefinedParameters = [
  "MAX_MINT_SHARES_PER_TX",
  "MAX_SUPPORTED_RULE_VERSION",
  "GENESIS_RULE_VERSION",
  "VOUCHERS_PER_MINT",
  "VOUCHER_PRICE_SATS",
  "MIN_BUY_TOTAL_SATS",
  "MIN_LOT_PRICE_SATS",
  "ANCHOR_REFUND_SATS_PER_SHARE",
  "BUYER_FIXED_FEE_SATS",
  "MAX_BUY_LOTS",
  "ZSAT_PER_SHARE",
  "REFERRAL_REWARD_ATOMIC_PER_SHARE",
  "MAX_LIST_LOTS",
  "MIN_VALID_NODES_TO_OPEN",
  "MARKET_OPEN_FALLBACK_DELAY_BLOCKS",
  "MIN_VALID_NODES_TO_OPEN_AFTER_FALLBACK",
  "MIN_ACTIVE_STAKES_FOR_DIVERGENCE_PAUSE",
  "OPEN_WARMUP_BLOCKS",
  "OPENING_PRICE_FALLBACK_SATS_PER_ZSAT",
  "PRICE_TICK_SCALE_BASE",
  "PRICE_TICK_HIGH_SEGMENT_MULTIPLIER",
  "PRICE_TICK_ENTRY_INTERVAL_DIVISOR",
  "MAX_LISTING_BURN_BPS",
  "MAX_PRICE_DOWN_TICKS_PER_WINDOW",
  "PRICE_DOWN_WINDOW_BLOCKS",
  "MIN_REFERRAL_QUALIFYING_BUY_SATS",
  "STATUS_DIGEST_INTERVAL_BLOCKS",
  "PRICE_EVAL_INTERVAL_BLOCKS",
  "PRICE_NO_BUYER_TIMEOUT_BLOCKS",
  "MAX_WALLET_CONSTRUCTION_FEE_SATS",
];
const parameterLiteralValues = new Set([
  "5",
  "20",
  "144",
  "330",
  "1000",
  "2500",
  "5000",
  "12500",
  "100000",
  "100000000",
  "100000000000",
  "12096",
  "11111111111",
]);
// These literals are serialization tags, byte offsets, proof-signal positions, or tick-grid structure.
// Exact source-line matching keeps the exceptions narrow and reviewable.
const numericLiteralAllowlist = new Map([
  ["packages/zsat-core/src/encoding/bech32.mjs|const BITS_PER_WORD = 5;", "bech32 5-bit word size (BIP-173)"],
  [
    "packages/zsat-core/src/encoding/mint-payload-v3.mjs|BTC_REFERRAL: 5,",
    "MINT wire body version bytes (ENCODING.md); not a consensus parameter value",
  ],
  [
    "packages/zsat-core/src/state/state-root.mjs|STRING: 5,",
    "canonical state encoding type tag (frozen v1 serializeState format)",
  ],
  [
    "packages/zsat-core/src/params/wallet.mjs|export const MAX_WALLET_CONSTRUCTION_FEE_SATS = 100_000n;",
    "wallet-only absolute transaction construction fee guard; not a consensus parameter",
  ],
  [
    "packages/zsat-core/src/params/wallet.mjs|export const MAX_FEE_RATE_SAT_VB = 1_000;",
    "wallet-only fee-rate ceiling for /fees and builders; not a consensus parameter",
  ],
  [
    "packages/zsat-core/src/params/wallet.mjs|export const DEFAULT_DIGEST_SAFETY_MARGIN_BLOCKS = 24;",
    "wallet-only automatic DIGEST scheduling default; not a consensus parameter",
  ],
  [
    "packages/zsat-core/src/params/wallet.mjs|export const DEFAULT_DIGEST_MAX_FEE_RATE_SAT_VB = 50;",
    "wallet-only automatic DIGEST fee-rate default; not a consensus parameter",
  ],
  [
    "packages/zsat-core/src/encoding/bech32.mjs|if (version === 0 && program.length !== 20 && program.length !== 32) {",
    "segwit v0 witness program sizes (BIP-141)",
  ],
  [
    "packages/zsat-core/src/encoding/market-payload-values.mjs|const chunks = [Bytes.from([5]), u16(entries.length)];",
    "canonical binary map type tag",
  ],
  ["packages/zsat-core/src/encoding/market-payload-values.mjs|if (tag === 5) {", "canonical binary map type tag"],
  [
    "packages/zsat-core/src/params/launch-phase.mjs|const PHASE_TWO_RULE_VERSION = 5;",
    "rule version number of phase two, defined here only",
  ],
  ["packages/zsat-core/src/encoding/payload-envelope.mjs|CANCEL: 5,", "frozen payload type identifier"],
  [
    "packages/zsat-core/src/encoding/payload-envelope.mjs|header.writeUInt16LE(ruleVersion, 5);",
    "fixed header byte offset for rule version",
  ],
  [
    "packages/zsat-core/src/encoding/payload-envelope.mjs|const ruleVersion = bytes.readUInt16LE(5);",
    "fixed header byte offset for rule version",
  ],
  [
    "packages/zsat-core/src/rules/proof-statements.mjs|if (values[5] !== BigInt(payload.noteRoot)) {",
    "fixed proof public-signal position for note root",
  ],
  [
    "packages/zsat-core/src/rules/proof-statements.mjs|noteRoot: String(values[5]),",
    "fixed proof public-signal position for note root",
  ],
  [
    "packages/zsat-core/src/rules/proof-statements.mjs|if (values[5] !== BigInt(payload.root)) {",
    "fixed proof public-signal position for root",
  ],
  [
    "packages/zsat-core/src/rules/proof-statements.mjs|root: String(values[5]),",
    "fixed proof public-signal position for root",
  ],
  ["packages/zsat-core/src/state/market-state.mjs|bytes.readUInt16LE(5) === 1 &&", "fixed binary record byte offset"],
  [
    "packages/zsat-core/src/state/market-state.mjs|return { ...payload, protocolRuleVersion: bytes.readUInt16LE(5) };",
    "fixed payload header rule_version byte offset",
  ],
  [
    "packages/zsat-core/src/state/market-state.mjs|bytes[5] === 6",
    "historical envelope type byte position and CLAIM identifier",
  ],
  [
    "packages/zsat-core/src/state/market-state.mjs|if (bytes.length >= 7 && " +
      'bytes.subarray(0, 4).toString("ascii") === "ZSAT" && bytes[4] === 1 && bytes[5] === 6) {',
    "fixed historical envelope type byte position and CLAIM identifier",
  ],
  [
    "packages/zsat-core/src/state/mint-replay.mjs|payload[5] === 3;",
    "fixed historical payload encoding-version byte position",
  ],
  ["packages/zsat-core/src/state/mint-replay.mjs|payload.readUInt16LE(5) === 1 &&", "fixed legacy header byte offset"],
  [
    'packages/zsat-core/src/state/state-root.mjs|if (typeof value === "string") return encodeText(5, value);',
    "canonical state-root string type tag",
  ],
  [
    "packages/zsat-core/src/state/state-root.mjs|entries.push(encodeText(5, key), " +
      "encodeValue(value[key], ancestors, depth + 1, `${path}.${key}`));",
    "canonical state-root string type tag",
  ],
]);
const approvedFile = resolve(root, "packages/zsat-core/src/params/consensus.mjs");
// Wallet-only parameters live in params/wallet.mjs; each is still defined in exactly one file.
const parameterHomeFiles = new Map([
  ["MAX_WALLET_CONSTRUCTION_FEE_SATS", resolve(root, "packages/zsat-core/src/params/wallet.mjs")],
  ["DEFAULT_DIGEST_SAFETY_MARGIN_BLOCKS", resolve(root, "packages/zsat-core/src/params/wallet.mjs")],
  ["DEFAULT_DIGEST_MAX_FEE_RATE_SAT_VB", resolve(root, "packages/zsat-core/src/params/wallet.mjs")],
]);
const testScaleFile = resolve(root, "packages/zsat-core/src/params/test-scale.mjs");
const violations = [];

function stripCommentsAndStrings(source) {
  let output = "";
  let index = 0;
  while (index < source.length) {
    const current = source[index];
    const next = source[index + 1];
    if (current === "/" && next === "/") {
      while (index < source.length && source[index] !== "\n") {
        output += " ";
        index += 1;
      }
      continue;
    }
    if (current === "/" && next === "*") {
      output += "  ";
      index += 2;
      while (index < source.length && !(source[index] === "*" && source[index + 1] === "/")) {
        output += source[index] === "\n" ? "\n" : " ";
        index += 1;
      }
      output += "  ";
      index += 2;
      continue;
    }
    if (current === "'" || current === '"' || current === "`") {
      const quote = current;
      output += " ";
      index += 1;
      while (index < source.length) {
        if (source[index] === "\\") {
          output += source[index + 1] === "\n" ? "\n  " : "  ";
          index += 2;
          continue;
        }
        if (source[index] === quote) {
          output += " ";
          index += 1;
          break;
        }
        output += source[index] === "\n" ? "\n" : " ";
        index += 1;
      }
      continue;
    }
    output += current;
    index += 1;
  }
  return output;
}

async function visit(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules") continue;
      await visit(path);
      continue;
    }
    if (!/\.(mjs|js)$/.test(entry.name)) continue;
    const source = await readFile(path, "utf8");
    if (
      path.startsWith(`${resolve(root, "packages/zsat-core/src")}/`) &&
      path !== testScaleFile &&
      path !== approvedFile
    ) {
      const relativePath = relative(root, path);
      const sourceLines = source.split("\n");
      const code = stripCommentsAndStrings(source);
      const parameterTokens = /(?<![\w$.])(\d[\d_]*)(?:n)?(?![\w$])/g;
      for (const match of code.matchAll(parameterTokens)) {
        const value = match[1].replaceAll("_", "");
        if (!parameterLiteralValues.has(value)) continue;
        const lineNumber = code.slice(0, match.index).split("\n").length;
        const lineKey = `${relativePath}|${sourceLines[lineNumber - 1].trim()}`;
        if (!numericLiteralAllowlist.has(lineKey)) {
          violations.push(`${relativePath}:${lineNumber} repeats consensus parameter value ${value}`);
        }
      }
    }
    if (
      productionRoots.some((productionRoot) => path.startsWith(`${productionRoot}/`)) &&
      /(?:from\s*|import\s*\()(['"][^'"]*test-scale\.mjs['"])/.test(source)
    ) {
      violations.push(`${relative(root, path)} imports test-scale parameters from production code`);
    }
    if (
      path.startsWith(`${resolve(root, "packages/zsat-core")}/`) &&
      /(?:e2e1\/|(?:\.\.?\/)+test\/|fixtures\/|test-scale\.mjs)/.test(source)
    ) {
      violations.push(`${relative(root, path)} references a test or external runtime path`);
    }
    if (path !== approvedFile && forbiddenDefinitions.some((pattern) => pattern.test(source))) {
      violations.push(relative(root, path));
    }
    for (const name of uniquelyDefinedParameters) {
      const declaration = new RegExp(`\\b(?:export\\s+)?const\\s+${name}\\b`, "g");
      if (declaration.test(source) && path !== (parameterHomeFiles.get(name) ?? approvedFile)) {
        violations.push(`${relative(root, path)} redeclares ${name}`);
      }
    }
    if (path.startsWith(resolve(root, "packages/zsat-core/src")) && path !== testScaleFile) {
      if (/node:(fs|http|https|net|child_process)|process\.env|Date\.now\s*\(|new Date\s*\(/.test(source)) {
        violations.push(`${relative(root, path)} uses forbidden core runtime APIs`);
      }
    }
  }
}

for (const directory of scanRoots) await visit(directory);
if (violations.length) {
  process.stderr.write(`duplicate consensus parameter definition: ${violations.join(", ")}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write("consensus constant definitions are centralized\n");
}
