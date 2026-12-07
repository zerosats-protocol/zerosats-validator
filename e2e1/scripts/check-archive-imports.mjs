// Fails when current code reads anything under e2e1/archive, or still names a file that was moved there by its old
// path. The archive keeps the scripts, modules and fixtures of the rules before 08d for reference only; current code
// must not import or load them (archive/README.md).
import { readFile, readdir } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule } from "../node-api/is-main-module.mjs";

const repositoryRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const scanRoots = [
  resolve(repositoryRoot, "e2e1"),
  resolve(repositoryRoot, "packages"),
  resolve(repositoryRoot, "scripts"),
];
const skippedDirectories = new Set(["archive", "node_modules", "fixtures", "build", "generated", "__pycache__"]);
const archiveRoot = resolve(repositoryRoot, "e2e1/archive");
const sourceExtensions = /\.(mjs|cjs|js|mts|ts|py|sh)$|^package\.json$/;
// A quoted path through archive/ ("../archive/scripts/x.mjs"), or `archive` as one quoted segment of a path built with
// resolve, join or Python's `/` ("archive").
const ARCHIVE_PATH = /["'`](?:[^"'`\n]*\/)?archive(?:\/[^"'`\n]*)?["'`]/g;

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Lines of `source` that reach into the archive. `movedPaths` are the archived files' former paths relative to e2e1
 * (for example "scripts/scan-mint-v3.mjs"); a line naming one of them still expects the moved file in place.
 */
export function findArchiveReferences(source, movedPaths = []) {
  const movedPatterns = movedPaths.map((path) => ({
    path,
    pattern: new RegExp(`(^|[^\\w.-])${escapeRegExp(path)}\\b`),
  }));
  const references = [];
  const lines = source.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    for (const match of lines[index].matchAll(ARCHIVE_PATH)) references.push({ line: index + 1, text: match[0] });
    for (const { path, pattern } of movedPatterns) {
      if (pattern.test(lines[index])) references.push({ line: index + 1, text: `moved file ${path}` });
    }
  }
  return references;
}

// Former paths of the archived scripts, modules and tests (fixtures are matched by the quoted-path rule).
async function movedSourcePaths() {
  const paths = [];
  for (const top of ["scripts", "src", "test"]) {
    for (const path of await sourceFiles(resolve(archiveRoot, top)).catch(() => []))
      paths.push(relative(archiveRoot, path));
  }
  return paths;
}

async function sourceFiles(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      if (!skippedDirectories.has(entry.name)) files.push(...(await sourceFiles(path)));
    } else if (sourceExtensions.test(entry.name)) {
      files.push(path);
    }
  }
  return files;
}

if (isMainModule(import.meta.url)) {
  // This check and its test carry example archive paths on purpose; check-code-quality, check-declaration-syntax and
  // check-no-network-default name "archive" only to skip it.
  const exempt = new Set([
    fileURLToPath(import.meta.url),
    resolve(repositoryRoot, "e2e1/test/check-archive-imports.test.mjs"),
    resolve(repositoryRoot, "e2e1/scripts/check-code-quality.mjs"),
    resolve(repositoryRoot, "e2e1/scripts/check-declaration-syntax.mjs"),
    resolve(repositoryRoot, "scripts/check-no-network-default.mjs"),
  ]);
  const movedPaths = await movedSourcePaths();
  const violations = [];
  for (const root of scanRoots) {
    for (const path of await sourceFiles(root)) {
      if (exempt.has(path)) continue;
      for (const reference of findArchiveReferences(await readFile(path, "utf8"), movedPaths)) {
        violations.push(`${relative(repositoryRoot, path)}:${reference.line} references ${reference.text}`);
      }
    }
  }
  if (violations.length > 0) {
    console.error(`current code must not use e2e1/archive:\n${violations.join("\n")}`);
    process.exit(1);
  }
  console.log("no current code references e2e1/archive");
}
