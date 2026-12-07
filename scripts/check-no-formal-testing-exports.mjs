import { readFile, readdir } from "node:fs/promises";
import { resolve, relative } from "node:path";

const root = resolve(import.meta.dirname, "..");
const formalRoots = [
  resolve(root, "packages/zsat-core/src/rules"),
  resolve(root, "packages/zsat-core/src/state"),
  resolve(root, "packages/zsat-core/src/encoding"),
  resolve(root, "packages/zsat-core/src/params"),
  resolve(root, "packages/zsat-core/src"),
  resolve(root, "e2e1/src"),
  resolve(root, "e2e1/wallet-api"),
];
const packageJson = JSON.parse(await readFile(resolve(root, "packages/zsat-core/package.json"), "utf8"));
const failures = [];

async function visit(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      if (["testing", "history", "node_modules", "fixtures", "build"].includes(entry.name)) continue;
      await visit(path);
      continue;
    }
    if (!/\.(mjs|js)$/.test(entry.name)) continue;
    const source = await readFile(path, "utf8");
    const file = relative(root, path);
    for (const match of source.matchAll(/\bexport\s+(?:async\s+)?(?:function|const|let|class)\s+([\w$]+)/g)) {
      if (/(?:ForTesting|WithTestConfiguration)$/.test(match[1])) {
        failures.push(`${file} exports ${match[1]}`);
      }
    }
    for (const match of source.matchAll(/\bexport\s*\{([^}]+)\}/gs)) {
      for (const item of match[1].split(",")) {
        const names = item.trim().split(/\s+as\s+/);
        const exportedName = names
          .at(-1)
          ?.trim()
          .replace(/^type\s+/, "");
        if (/(?:ForTesting|WithTestConfiguration)$/.test(exportedName ?? "")) {
          failures.push(`${file} re-exports ${exportedName}`);
        }
      }
    }
    if (/\bexport\s+\*\s+from\s+["'][^"']*(?:\/testing\/|testing\/)/.test(source)) {
      failures.push(`${file} re-exports a testing module`);
    }
  }
}

for (const directory of [...new Set(formalRoots)]) await visit(directory);
const exportTargets = Object.entries(packageJson.exports).flatMap(([specifier, target]) => [
  specifier,
  ...(typeof target === "string" ? [target] : Object.values(target)),
]);
if (exportTargets.some((target) => String(target).includes("testing"))) {
  failures.push("zsat-core package exports expose a testing path");
}
const coreIndex = await readFile(resolve(root, "packages/zsat-core/src/index.mjs"), "utf8");
if (/from\s+["'][^"']*\/testing\//.test(coreIndex)) failures.push("zsat-core index re-exports testing modules");

if (failures.length) {
  process.stderr.write(`${failures.join("\n")}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write("formal modules expose no ForTesting symbols or testing subpaths\n");
}
