// Release check: does each website accept this validator's signet /params, and those of the nodes that run now? A
// website leaves out a node whose /params differ from the constants it was built with, so a field added, removed or
// changed here can take every node away from a website that is already deployed. Runs the website's own comparison.
//
//   npm run check:website-params -- <checkout of the live website> <checkout of the next website>
//
// In each checkout node_modules/zerosats-validator must be the validator that website is built with.
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { paramsView } from "../node-api/views.mjs";

const NETWORK = "signet";
const RUNNING_NODES = new URL("../test/fixtures/params-published-signet.json", import.meta.url);

// The websites import their TypeScript files without the extension.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && context.parentURL?.endsWith(".ts")) {
      const url = new URL(`${specifier}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(url))) return nextResolve(url.href, context);
    }
    return nextResolve(specifier, context);
  },
});

async function websiteCheck(checkout) {
  // Up to the release ddf0449 the comparison is in protocol-check.ts, later in a module of its own.
  const file = ["params-check.ts", "protocol-check.ts"]
    .map((name) => resolve(checkout, "src/node", name))
    .find((path) => existsSync(path));
  if (!file) throw new Error(`${checkout}: no website checkout with a /params comparison`);
  const { checkNodeParams } = await import(pathToFileURL(file).href);
  if (typeof checkNodeParams !== "function") throw new Error(`${file}: checkNodeParams is missing`);
  return checkNodeParams;
}

const checkouts = process.argv.slice(2);
if (checkouts.length === 0) throw new Error("usage: check-website-params.mjs <website checkout>...");
const asSent = (view) =>
  JSON.parse(JSON.stringify(view, (key, value) => (typeof value === "bigint" ? value.toString() : value)));
const answers = [
  ["this validator", asSent(paramsView({ network: NETWORK }))],
  ["the nodes that run now", JSON.parse(await readFile(RUNNING_NODES, "utf8"))],
];
for (const checkout of checkouts) {
  const checkNodeParams = await websiteCheck(checkout);
  for (const [label, params] of answers) {
    const { ok, field } = checkNodeParams(params, NETWORK);
    process.stdout.write(`${ok === true ? "accepted" : `REFUSED at ${field}`}: ${label}, by ${checkout}\n`);
    if (ok !== true) process.exitCode = 1;
  }
}
