import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, extname, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const validatorRoot = resolve(import.meta.dirname, "..");
// ZSAT_FRONTEND_DIR checks another checkout of the web front end (default: the sibling zerosats_web).
const frontendRoot = resolve(validatorRoot, process.env.ZSAT_FRONTEND_DIR ?? "../zerosats_web");
const frontendSrc = resolve(frontendRoot, "src");
// The front end's unit and E2E tests: checked like src, and the only place besides src/server (the Vite dev server,
// Node) that may import the Node-only exports below.
const frontendTests = resolve(frontendRoot, "tests");
const NODE_ONLY_EXPORTS = new Set(["./consensus", "./wallet-api", "./fixtures/scan-pages"]);
const NODE_ONLY_ALLOWED_DIRECTORIES = [frontendTests, resolve(frontendSrc, "server")];
const canonicalValidatorRoot = resolve(validatorRoot, "../zerosats_validator");
const e2ePackageRoot = resolve(validatorRoot, "e2e1");
const sourceExtensions = new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"]);
const namedImports = /\bimport\s+(?:type\s+)?(?:[\w$]+\s*,\s*)?\{([^}]+)\}\s*from\s*(["'])([^"']+)\2/g;
const failures = [];
const references = [];

async function collectFiles(directory) {
  const files = [];
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  for (const entry of entries) {
    const entryPath = resolve(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await collectFiles(entryPath)));
    else if (entry.isFile() && sourceExtensions.has(extname(entry.name))) files.push(entryPath);
  }
  return files;
}

function parseNamedBindings(specifierText, importIsTypeOnly) {
  return specifierText
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const typeOnly = /^type\s+/.test(part);
      const binding = part.replace(/^type\s+/, "");
      return { name: binding.split(/\s+as\s+/)[0].trim(), typeOnly: importIsTypeOnly || typeOnly };
    })
    .filter(({ name }) => name && name !== "type");
}

function isWithin(directory, filePath) {
  const pathFromDirectory = relative(directory, filePath);
  return pathFromDirectory === "" || (!pathFromDirectory.startsWith(`..${sep}`) && pathFromDirectory !== "..");
}

function packageTarget(specifier, packageName, packageRoot, exportsMap) {
  if (specifier !== packageName && !specifier.startsWith(`${packageName}/`)) return null;
  const subpath = specifier === packageName ? "." : `./${specifier.slice(packageName.length + 1)}`;
  const entry = exportsMap[subpath];
  const target = typeof entry === "string" ? entry : entry?.import;
  return target ? resolve(packageRoot, target) : null;
}

async function resolveRelativeTarget(sourceFile, specifier) {
  const candidate = resolve(dirname(sourceFile), specifier);
  const candidates = [candidate, ...[...sourceExtensions].map((extension) => `${candidate}${extension}`)];
  for (const candidatePath of candidates) {
    try {
      if ((await stat(candidatePath)).isFile()) return candidatePath;
    } catch {
      // Try the next supported source extension.
    }
  }
  return candidate;
}

async function resolveTarget(sourceFile, specifier, e2eExports, coreExports) {
  const packageTargets = [
    packageTarget(specifier, "zerosats-validator", e2ePackageRoot, e2eExports),
    packageTarget(specifier, "zerosats-e2e1", e2ePackageRoot, e2eExports),
    packageTarget(specifier, "@zerosats/zsat-core", resolve(validatorRoot, "packages/zsat-core"), coreExports),
  ].filter(Boolean);
  if (packageTargets.length) return packageTargets[0];
  if (specifier.startsWith(".")) return resolveRelativeTarget(sourceFile, specifier);
  return null;
}

// Every module specifier (static import/export, dynamic import) in a frontend source file.
const anySpecifier = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'])([^"']+)\1/g;

// Deep relative imports into validator files that existed when this rule was added (2026-10-30). They are reported
// as warnings with the package export to use instead; the frontend thread removes them, and this list may only
// shrink. Any other relative import into the validator fails, and so does a listed one that no longer exists.
// Empty since 2026-10-31: the frontend has removed every legacy deep import. New deep imports are errors.
const LEGACY_DEEP_IMPORTS = new Map();
// Deprecated exports kept only while the frontend still imports them: each use is a warning, and once no frontend
// file imports one any more the check fails so the export and its entry here are deleted.
const DEPRECATED_EXPORTS = new Map();

async function checkDeepImports(frontendFiles, frontendRoot, warnings) {
  const seenLegacy = new Set();
  for (const sourceFile of frontendFiles) {
    // Comments are blanked (keeping line breaks) so a commented-out import is neither reported nor counted as live.
    const source = (await readFile(sourceFile, "utf8"))
      .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "))
      .replace(/(^|[^:"'`])\/\/[^\n]*/g, (comment, prefix) => prefix + " ".repeat(comment.length - prefix.length));
    for (const match of source.matchAll(anySpecifier)) {
      const specifier = match[2];
      if (!specifier.startsWith(".")) continue;
      const targetPath = await resolveRelativeTarget(sourceFile, specifier);
      // The frontend's relative paths name the main ../zerosats_validator checkout, also when this check runs in a
      // separate worktree of the validator.
      const targetRoot = [validatorRoot, canonicalValidatorRoot].find((rootPath) => isWithin(rootPath, targetPath));
      if (!targetRoot) continue;
      const line = source.slice(0, match.index).split("\n").length;
      const key = `${relative(frontendRoot, sourceFile)}|${relative(targetRoot, targetPath)}`;
      const replacement = LEGACY_DEEP_IMPORTS.get(key);
      const position = `${relative(frontendRoot, sourceFile)}:${line}`;
      if (replacement) {
        seenLegacy.add(key);
        warnings.push(`${position} imports validator internals ${specifier}; use ${replacement}`);
      } else {
        failures.push(`${position} imports validator internals ${specifier}; import through a package export`);
      }
    }
  }
  for (const key of LEGACY_DEEP_IMPORTS.keys()) {
    if (!seenLegacy.has(key)) failures.push(`legacy deep import ${key} is gone; remove it from LEGACY_DEEP_IMPORTS`);
  }
}

const VALIDATOR_PACKAGES = ["zerosats-validator", "zerosats-e2e1", "@zerosats/zsat-core"];

// Every validator package specifier (named, default, side-effect or dynamic import, or re-export) must name a package
// export, and the Node-only exports may only be imported from tests or src/server: they are not browser code.
async function checkPackageSpecifiers(frontendFiles, e2eExports, coreExports) {
  for (const sourceFile of frontendFiles) {
    const source = (await readFile(sourceFile, "utf8"))
      .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "))
      .replace(/(^|[^:"'`])\/\/[^\n]*/g, (comment, prefix) => prefix + " ".repeat(comment.length - prefix.length));
    for (const match of source.matchAll(anySpecifier)) {
      const specifier = match[2];
      const packageName = VALIDATOR_PACKAGES.find((name) => specifier === name || specifier.startsWith(`${name}/`));
      if (!packageName) continue;
      const position = `${relative(frontendRoot, sourceFile)}:${source.slice(0, match.index).split("\n").length}`;
      const subpath = specifier === packageName ? "." : `./${specifier.slice(packageName.length + 1)}`;
      const exportsMap = packageName === "@zerosats/zsat-core" ? coreExports : e2eExports;
      if (!exportsMap[subpath]) {
        failures.push(`${position} imports ${specifier}, which is not a package export`);
        continue;
      }
      if (
        packageName !== "@zerosats/zsat-core" &&
        NODE_ONLY_EXPORTS.has(subpath) &&
        !NODE_ONLY_ALLOWED_DIRECTORIES.some((directory) => isWithin(directory, sourceFile))
      ) {
        failures.push(`${position} imports ${specifier}, which is Node or test only; use a browser export`);
      }
    }
  }
}

async function main() {
  const sourceFiles = await collectFiles(frontendSrc);
  if (sourceFiles === null) {
    process.stdout.write(`frontend import check skipped: ${frontendSrc} does not exist\n`);
    return;
  }
  const frontendFiles = [...sourceFiles, ...((await collectFiles(frontendTests)) ?? [])];

  const warnings = [];
  await checkDeepImports(frontendFiles, frontendRoot, warnings);
  const e2ePackage = JSON.parse(await readFile(resolve(e2ePackageRoot, "package.json"), "utf8"));
  const corePackage = JSON.parse(await readFile(resolve(validatorRoot, "packages/zsat-core/package.json"), "utf8"));
  await checkPackageSpecifiers(frontendFiles, e2ePackage.exports, corePackage.exports);
  const moduleCache = new Map();
  for (const sourceFile of frontendFiles) {
    const source = await readFile(sourceFile, "utf8");
    namedImports.lastIndex = 0;
    for (const match of source.matchAll(namedImports)) {
      const targetPath = await resolveTarget(sourceFile, match[3], e2ePackage.exports, corePackage.exports);
      const validatorPackageSpecifier = ["zerosats-validator", "zerosats-e2e1", "@zerosats/zsat-core"].some(
        (packageName) => match[3] === packageName || match[3].startsWith(`${packageName}/`),
      );
      if (!targetPath && !validatorPackageSpecifier) continue;
      if (targetPath && !isWithin(validatorRoot, targetPath)) continue;
      const line = source.slice(0, match.index).split("\n").length;
      const importIsTypeOnly = /^import\s+type\b/.test(match[0]);
      for (const { name: symbol, typeOnly } of parseNamedBindings(match[1], importIsTypeOnly)) {
        if (typeOnly) continue;
        references.push({ sourceFile, targetPath, symbol, line, specifier: match[3] });
      }
    }
  }

  const seenDeprecated = new Set();
  for (const reference of references) {
    const sourcePosition = `${relative(frontendRoot, reference.sourceFile)}:${reference.line}`;
    if (!reference.targetPath) {
      failures.push(
        [
          `${reference.symbol}: ${sourcePosition} imports from ${reference.specifier},`,
          "but that validator package export does not exist",
        ].join(" "),
      );
      continue;
    }
    let exportedSymbols = moduleCache.get(reference.targetPath);
    if (!exportedSymbols) {
      try {
        const moduleUrl = pathToFileURL(reference.targetPath).href;
        exportedSymbols = new Set(Object.keys(await import(moduleUrl)));
        moduleCache.set(reference.targetPath, exportedSymbols);
      } catch (error) {
        failures.push(
          [
            `${reference.symbol}: ${sourcePosition} imports from ${reference.specifier},`,
            `but ${relative(validatorRoot, reference.targetPath)} cannot be loaded (${error.message})`,
          ].join(" "),
        );
        moduleCache.set(reference.targetPath, new Set());
        continue;
      }
    }
    if (DEPRECATED_EXPORTS.has(reference.symbol)) {
      seenDeprecated.add(reference.symbol);
      warnings.push(
        `${sourcePosition} imports deprecated ${reference.symbol}; use ${DEPRECATED_EXPORTS.get(reference.symbol)}`,
      );
    }
    if (!exportedSymbols.has(reference.symbol)) {
      failures.push(
        [
          `${reference.symbol}: ${sourcePosition} imports from ${reference.specifier},`,
          `but ${relative(validatorRoot, reference.targetPath)} does not export it`,
        ].join(" "),
      );
    }
  }

  for (const symbol of DEPRECATED_EXPORTS.keys()) {
    if (!seenDeprecated.has(symbol)) {
      failures.push(`deprecated export ${symbol} is no longer imported; delete it and its DEPRECATED_EXPORTS entry`);
    }
  }
  if (warnings.length) process.stdout.write(`WARNING ${warnings.join("\nWARNING ")}\n`);
  const uniqueSymbols = new Set(references.map((reference) => reference.symbol));
  if (failures.length) {
    process.stderr.write(`${failures.join("\n")}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(
    [
      `frontend imports passed: ${references.length} named references,`,
      `${uniqueSymbols.size} unique symbols across ${moduleCache.size} validator modules\n`,
    ].join(" "),
  );
}

await main();
