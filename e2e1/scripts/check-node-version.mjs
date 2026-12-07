// npm run check:node-version: fails unless the running Node.js is the pinned release, and unless both package.json
// engines fields name that same release.
import { readFile } from "node:fs/promises";
import { REQUIRED_NODE_VERSION, assertRequiredNodeVersion } from "../node-api/node-version.mjs";

assertRequiredNodeVersion();
for (const path of ["../package.json", "../../package.json"]) {
  const manifest = JSON.parse(await readFile(new URL(path, import.meta.url), "utf8"));
  if (manifest.engines?.node !== REQUIRED_NODE_VERSION.slice(1)) {
    throw new Error(`${manifest.name} engines.node must be ${REQUIRED_NODE_VERSION.slice(1)}`);
  }
}
process.stdout.write(`node version check passed: ${process.version}\n`);
