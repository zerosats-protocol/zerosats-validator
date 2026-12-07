import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dirname, "..");
const packageJson = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"));
const failures = [];

// Reads a declaration file and, recursively, the declaration files it re-exports with `export * from "./x.mjs"`.
async function readDeclarations(typesFile, seen = new Set()) {
  if (seen.has(typesFile)) return "";
  seen.add(typesFile);
  const text = await readFile(typesFile, "utf8");
  const reexports = [...text.matchAll(/^export \* from "(\.[^"]+)\.mjs";$/gm)].map((match) =>
    resolve(dirname(typesFile), `${match[1]}.d.mts`),
  );
  const nested = await Promise.all(reexports.map((file) => readDeclarations(file, seen)));
  return [text, ...nested].join("\n");
}

for (const [specifier, entry] of Object.entries(packageJson.exports)) {
  const exportEntry = typeof entry === "string" ? { import: entry } : entry;
  const modulePath = exportEntry.import;
  const typesPath = exportEntry.types;
  if (!modulePath || !typesPath) {
    failures.push(`${specifier} must declare both import and types targets`);
    continue;
  }

  let moduleExports;
  try {
    moduleExports = await import(pathToFileURL(resolve(root, modulePath)).href);
  } catch (error) {
    failures.push(`${specifier} runtime target cannot be imported: ${error.message}`);
    continue;
  }

  let declarations;
  try {
    declarations = await readDeclarations(resolve(root, typesPath));
  } catch (error) {
    failures.push(`${specifier} declaration file is unavailable: ${error.message}`);
    continue;
  }

  for (const symbol of Object.keys(moduleExports)) {
    const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (!new RegExp(`\\b${escaped}\\b`).test(declarations)) {
      failures.push(`${specifier} exports ${symbol}, missing from ${typesPath}`);
    }
  }
}

if (failures.length) {
  process.stderr.write(`${failures.join("\n")}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write("public package exports have matching declaration symbols\n");
}
