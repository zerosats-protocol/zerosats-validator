// Fails when production code falls back to regtest or decides strictness by whether a network was given (coordinator
// 2026-11-02: a signet or mainnet node must never run regtest rules silently). Testing entry points, the archive and
// fixtures are not scanned.
import { readFile, readdir } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sourceRoots = ["packages/zsat-core/src", "e2e1/src", "e2e1/wallet-api", "e2e1/node-api"];
// Every replay, extract and check script in e2e1/scripts is a formal entry point, also ones added later. The
// regtest chain generators (h2_*, m3_*, fresh-chain-*) build regtest test chains on purpose and are not scanned.
const scriptsDirectory = "e2e1/scripts";
const formalScriptName = /^(replay|extract|check)[-_].*\.(mjs|js|py)$/;
// Directories directly under a source root that hold testing entry points or test data.
const skippedDirectories = new Set(["testing", "archive", "fixtures"]);
const fallbackPatterns = [
  /\?\?\s*["']regtest["']/,
  /\|\|\s*["']regtest["']/,
  /\bor\s+["']regtest["']/,
  /\.get\(\s*["']network["']\s*,\s*["']regtest["']\s*\)/,
  /\bnetwork\s*=\s*["']regtest["']/,
  /NETWORK_[A-Z_]+_PARAMETERS\s*(?:\.\s*regtest|\[\s*["']regtest["']\s*\])/,
  /(?:\{|,)\s*network\s*:\s*["']regtest["']/,
  /\bnetwork\s*[!=]==?\s*undefined/,
  /typeof\s+network\s*[!=]==?\s*["']undefined["']/,
  /!\s*network\s*&&/,
  /mintStartHeight\s*\?\?\s*\d/,
  /mint_start_height\s*\?\?/,
];

// Bare mintStartHeight reads can be legitimate ledger/status fields; flag parameter table reads only.
const networkMintStartParameterPatterns = [
  /NETWORK_[A-Z_]+_PARAMETERS\s*(?:\[[^\]]+\]|\.\s*[A-Za-z_$][\w$]*)\s*(?:\?\.|\.)\s*mintStartHeight\b/,
  /(?:networkMintParameters|mintParameters)\s*(?:\?\.|\.)\s*mintStartHeight\b/,
];

function blankComment(match) {
  return match.replace(/[^\n]/g, " ");
}

// Comments are blanked (keeping line numbers) so prose about the rule does not count; `#` is a comment only in Python.
function withoutComments(source, { python = false } = {}) {
  if (python)
    return source.replace(/(^|\s)#[^\n]*/gm, (comment, prefix) => prefix + blankComment(comment.slice(prefix.length)));
  return source
    .replace(/\/\*[\s\S]*?\*\//g, blankComment)
    .replace(/(^|\s)\/\/[^\n]*/g, (comment, prefix) => prefix + blankComment(comment.slice(prefix.length)));
}

/** 1-based line numbers of `source` that contain a regtest fallback or a network-presence strictness test. */
export function findNetworkDefaultViolations(source, { python = false, allowMintStartParameterReads = false } = {}) {
  const uncommented = withoutComments(source, { python });
  const violations = new Set();
  for (const pattern of fallbackPatterns) {
    for (const match of uncommented.matchAll(new RegExp(pattern.source, "gm"))) {
      violations.add(uncommented.slice(0, match.index).split("\n").length);
    }
  }
  if (!allowMintStartParameterReads) {
    for (const pattern of networkMintStartParameterPatterns) {
      for (const match of uncommented.matchAll(new RegExp(pattern.source, "gm"))) {
        violations.add(uncommented.slice(0, match.index).split("\n").length);
      }
    }
  }
  return [...violations].sort((left, right) => left - right);
}

async function sourceFilesUnder(directory, { topLevel = true } = {}) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (topLevel && skippedDirectories.has(entry.name)) continue;
      files.push(...(await sourceFilesUnder(path, { topLevel: false })));
    } else if (/\.(mjs|js|cjs|py)$/.test(entry.name)) {
      files.push(path);
    }
  }
  return files;
}

/** Files the check scans under `root` (a repository checkout). */
export async function networkDefaultScanFiles(root = repositoryRoot) {
  const files = [];
  for (const sourceRoot of sourceRoots) files.push(...(await sourceFilesUnder(join(root, sourceRoot))));
  for (const entry of await readdir(join(root, scriptsDirectory), { withFileTypes: true })) {
    if (entry.isFile() && formalScriptName.test(entry.name)) files.push(join(root, scriptsDirectory, entry.name));
  }
  return files;
}

export async function scanNetworkDefaultViolations(root = repositoryRoot) {
  const violations = [];
  for (const file of await networkDefaultScanFiles(root)) {
    const source = await readFile(file, "utf8");
    const relativePath = relative(root, file);
    const allowMintStartParameterReads = relativePath === "packages/zsat-core/src/params/consensus.mjs";
    for (const line of findNetworkDefaultViolations(source, {
      python: file.endsWith(".py"),
      allowMintStartParameterReads,
    })) {
      violations.push(`${relative(root, file)}:${line}`);
    }
  }
  return violations;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const violations = await scanNetworkDefaultViolations();
  if (violations.length) {
    console.error(`network defaults found:\n${violations.join("\n")}`);
    process.exit(1);
  }
  console.log("no implicit network defaults found");
}
