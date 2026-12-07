import { readdir, readFile } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule } from "../node-api/is-main-module.mjs";
import { frontendSkipReason, frontendSourceRoot } from "./helpers/optional-checkouts.mjs";

const sourceExtensions = new Set([".js", ".mjs", ".ts", ".tsx"]);
const repeatedByteSecret = /(?:^|[^0-9a-f])([0-9a-f]{2})\1{31,}(?:$|[^0-9a-f])/gi;

export async function findRepeatedByteSecretLiterals(files) {
  const findings = [];
  for (const file of files) {
    const source = await readFile(file, "utf8");
    repeatedByteSecret.lastIndex = 0;
    for (let match; (match = repeatedByteSecret.exec(source)); ) findings.push({ file, byte: match[1].toLowerCase() });
  }
  return findings;
}

async function sourceFiles(root) {
  const files = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) files.push(...(await sourceFiles(path)));
    else if (entry.isFile() && sourceExtensions.has(extname(entry.name))) files.push(path);
  }
  return files;
}

export async function scanSourceRoots(roots) {
  const files = [];
  for (const root of roots) files.push(...(await sourceFiles(root)));
  return findRepeatedByteSecretLiterals(files);
}

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const frontendSkipped = frontendSkipReason();
const roots = [join(projectRoot, "src"), join(projectRoot, "wallet-api")];
if (!frontendSkipped) roots.push(frontendSourceRoot());
if (isMainModule(import.meta.url)) {
  if (frontendSkipped) console.log(`Production secret scan: web front end skipped: ${frontendSkipped}`);
  const findings = await scanSourceRoots(roots);
  if (findings.length) {
    console.error(
      `Repeated-byte test secret literals found in production sources:\n${JSON.stringify(findings, null, 2)}`,
    );
    process.exitCode = 1;
  } else console.log(`Production secret scan passed (${roots.length} source roots).`);
}
