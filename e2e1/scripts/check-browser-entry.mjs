// Fails when a module the browser bundle can reach uses a Node-only global or module: Buffer, process, require,
// __dirname/__filename, global, setImmediate or a node:* import. Every export below ships to the web front end, so the
// relative import graph of each is checked. Unit tests run in Node, where these exist, so they cannot catch it (a
// Buffer call in wallet-api/payload-rule-guard.mjs broke every browser wallet build, found by the web M9 E2E).
// Also run by `npm run lint`.
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule } from "../node-api/is-main-module.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = resolve(root, "..");
const expectedEntries = {
  "./consensus/browser": {
    types: "./src/consensus-browser.d.mts",
    import: "./src/consensus-browser.mjs",
  },
  "./wallet-browser": {
    types: "./src/wallet-browser.d.mts",
    import: "./src/wallet-browser.mjs",
  },
};
// Package exports the web front end bundles for the browser. `./wallet-api` and `./consensus` are Node entries.
export const BROWSER_EXPORTS = Object.freeze([
  "./wallet-browser",
  "./consensus/browser",
  "./consensus/params",
  "./claim-owner-browser",
  "./market-key-derivation-browser",
  "./market-settlement-browser",
  "./mint-pricing",
  "./price-ticks",
  "./scan-digests",
]);
const NODE_ONLY = [
  ["Buffer", /\bBuffer\b/],
  ["process", /(?<![\w$.])process\s*\./],
  ["require", /(?<![\w$.])require\s*\(/],
  ["__dirname/__filename", /\b__(?:dirname|filename)\b/],
  ["global", /(?<![\w$.])global\s*\./],
  ["setImmediate", /(?<![\w$.])setImmediate\b/],
  ["a node:* import", /(?:\bfrom\s*|\bimport\s*(?:\(\s*)?)["']node:/],
];

/** Node-only uses in module `source` as { line, name }; comments are ignored. */
export function findNodeOnlyUses(source) {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
  const uses = [];
  code.split("\n").forEach((rawLine, index) => {
    const line = rawLine.replace(/(^|[^:"'`])\/\/.*$/, "$1");
    for (const [name, pattern] of NODE_ONLY) if (pattern.test(line)) uses.push({ line: index + 1, name });
  });
  return uses;
}

async function visitGraph(entryPath, problems, seen) {
  const absolutePath = resolve(workspaceRoot, entryPath);
  if (seen.has(absolutePath)) return;
  seen.add(absolutePath);
  const source = await readFile(absolutePath, "utf8");
  for (const { line, name } of findNodeOnlyUses(source)) problems.push(`${entryPath}:${line} uses ${name}`);
  const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
  const specifierPattern = /(?:\bfrom\s*|\bimport\s*(?:\(\s*)?)["'](\.{1,2}\/[^"']+)["']/g;
  for (const match of code.matchAll(specifierPattern)) {
    const childPath = resolve(dirname(absolutePath), match[1]);
    await visitGraph(childPath.slice(workspaceRoot.length + 1), problems, seen);
  }
}

if (isMainModule(import.meta.url)) {
  const packageJson = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"));
  for (const [name, expected] of Object.entries(expectedEntries)) {
    const entry = packageJson.exports?.[name];
    if (
      !entry ||
      entry.types !== expected.types ||
      entry.import !== expected.import ||
      Object.keys(entry).length !== 2
    ) {
      throw new Error(`package.json ${JSON.stringify(name)} must be ${JSON.stringify(expected)}`);
    }
  }
  const problems = [];
  const seen = new Set();
  for (const name of BROWSER_EXPORTS) {
    const entry = packageJson.exports?.[name];
    const importPath = typeof entry === "string" ? entry : entry?.import;
    if (!importPath) throw new Error(`package.json has no browser export ${JSON.stringify(name)}`);
    await visitGraph(`e2e1/${importPath.replace(/^\.\//, "")}`, problems, seen);
  }
  if (problems.length > 0) {
    process.stderr.write(
      `browser-bundled modules must not use Node-only globals or modules:\n${problems.join("\n")}\n`,
    );
    process.exit(1);
  }
  process.stdout.write(
    `browser entries have valid exports; ${seen.size} browser-bundled modules use no Node-only globals or modules\n`,
  );
}
