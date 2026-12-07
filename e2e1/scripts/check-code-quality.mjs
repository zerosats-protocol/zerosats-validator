import { readFile, readdir } from "node:fs/promises";
import { resolve, relative } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const coreRoot = resolve(root, "packages/zsat-core/src");
const lintRoots = [
  resolve(root, "e2e1/src"),
  resolve(root, "e2e1/wallet-api"),
  resolve(root, "e2e1/scripts"),
  resolve(root, "e2e1/test"),
  resolve(root, "e2e1/ceremony"),
  coreRoot,
  resolve(root, "scripts"),
];
const localeCompareRoots = [
  resolve(root, "packages/zsat-core/src"),
  resolve(root, "e2e1/src"),
  resolve(root, "e2e1/wallet-api"),
];
const consensusCalculationRoots = [
  resolve(root, "packages/zsat-core/src"),
  resolve(root, "e2e1/src"),
  resolve(root, "e2e1/wallet-api"),
];
const historicalOverlongLines = new Map([
  ["e2e1/scripts/create-mint-payload.mjs", [8]],
  ["e2e1/scripts/scan-stage-e7-market-note.mjs", [16]],
]);
const violations = [];

async function visit(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      if (["node_modules", "fixtures", "build", "generated", "archive"].includes(entry.name)) continue;
      await visit(path);
      continue;
    }
    if (!/\.(mjs|js)$/.test(entry.name)) continue;
    const source = await readFile(path, "utf8");
    const name = relative(root, path);
    if (localeCompareRoots.some((localeRoot) => path.startsWith(localeRoot)) && source.includes("localeCompare")) {
      violations.push(`${name} uses localeCompare instead of code-point ordering`);
    }
    const masked = maskStringsAndComments(source);
    const expectedLegacyLines = historicalOverlongLines.get(name) ?? [];
    const actualLegacyLines = [];
    for (const [index, line] of source.split(/\r?\n/).entries()) {
      if (line.length <= 120) continue;
      const lineNumber = index + 1;
      if (expectedLegacyLines.includes(lineNumber)) actualLegacyLines.push(lineNumber);
      else violations.push(`${name}:${lineNumber} exceeds 120 columns`);
    }
    if (actualLegacyLines.join(",") !== expectedLegacyLines.join(",")) {
      violations.push(
        `${name} historical overlong-line allowlist changed (expected ${expectedLegacyLines.length} entries)`,
      );
    }
    let parenDepth = 0;
    for (const [index, line] of masked.split(/\r?\n/).entries()) {
      let statementEnds = 0;
      for (const char of line) {
        if (char === "(") parenDepth += 1;
        else if (char === ")") parenDepth = Math.max(0, parenDepth - 1);
        else if (char === ";" && parenDepth === 0) statementEnds += 1;
      }
      if (statementEnds > 1) violations.push(`${name}:${index + 1} contains multiple statements`);
    }
    if (path.startsWith(coreRoot)) {
      if (/\b(?:Math\.(?:log10|round)|parseFloat)\s*\(|\.toFixed\s*\(/.test(source)) {
        violations.push(`${name} uses floating-point formatting or math in core`);
      }
      if (/catch\s*(?:\([^)]*\))?\s*\{\s*\}/.test(source)) {
        violations.push(`${name} contains an empty catch block`);
      }
      if (/from\s*["']node:|import\s*["']node:|\bBuffer\b/.test(source)) {
        violations.push(`${name} imports or uses a Node.js built-in`);
      }
    }
    if (consensusCalculationRoots.some((lintRoot) => path.startsWith(lintRoot))) {
      if (/\bparseFloat\s*\(/.test(masked)) {
        violations.push(`${name} uses parseFloat in a consensus calculation path`);
      }
      const sourceLines = source.split(/\r?\n/);
      for (const [index, line] of masked.split(/\r?\n/).entries()) {
        const originalLine = sourceLines[index] ?? "";
        const previousLine = sourceLines[index - 1] ?? "";
        const usesMath = /\bMath\.[A-Za-z_$][\w$]*\s*\(/.test(line);
        // Monetary words are matched inside camelCase identifiers too (revealFeeSats, unitPriceSats), and a
        // division counts when its left operand is such an identifier, optionally wrapped as Number(...).
        const monetaryWord = /(?:price|sats|atomic|amount|fee|gross|burn|cost)/i;
        const monetaryDivision = /[\w$.]*(?:price|sats|atomic|amount|fee|gross|burn|cost)[\w$]*\)?\s*\/(?![/*])/i;
        const monetaryMath =
          monetaryWord.test(line) && ((usesMath && !/\.length/.test(line)) || monetaryDivision.test(line));
        const hasNonMonetaryReason =
          originalLine.includes("consensus-math-allow:") || previousLine.includes("consensus-math-allow:");
        if (usesMath && !hasNonMonetaryReason) {
          violations.push(`${name}:${index + 1} uses Math without a line-specific non-monetary reason`);
        }
        // BigInt operands cannot be told apart by text; a BigInt division states so on the line or the line above.
        const declaredBigIntDivision =
          originalLine.includes("bigint-division:") || previousLine.includes("bigint-division:");
        if (monetaryMath && !(declaredBigIntDivision && !usesMath)) {
          violations.push(`${name}:${index + 1} uses floating-point arithmetic on a monetary or price value`);
        }
      }
    }
  }
}

function maskStringsAndComments(source) {
  let result = "";
  let quote = null;
  let lineComment = false;
  let blockComment = false;
  let escaped = false;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    const next = source[index + 1];
    if (lineComment) {
      result += char === "\n" ? "\n" : " ";
      if (char === "\n") lineComment = false;
      continue;
    }
    if (blockComment) {
      result += char === "\n" ? "\n" : " ";
      if (char === "*" && next === "/") {
        result += " ";
        index += 1;
        blockComment = false;
      }
      continue;
    }
    if (quote) {
      result += char === "\n" ? "\n" : " ";
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === "/" && next === "/") {
      result += "  ";
      index += 1;
      lineComment = true;
    } else if (char === "/" && next === "*") {
      result += "  ";
      index += 1;
      blockComment = true;
    } else if (char === '"' || char === "'" || char === "`") {
      quote = char;
      result += " ";
    } else result += char;
  }
  return result;
}

for (const rootPath of lintRoots) await visit(rootPath);
if (violations.length) {
  process.stderr.write(`${violations.join("\n")}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write("source quality checks passed\n");
}
