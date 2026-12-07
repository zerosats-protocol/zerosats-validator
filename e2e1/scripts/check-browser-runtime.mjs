// Calls every export of the Poseidon and proof browser entries once in Chromium, on a page with no Buffer and no
// process, and requires the results to equal the same calls in Node. Uses the Playwright, Chromium and esbuild the
// frontend repository already has (../zerosats_web); without it the check is skipped and says so.
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { runCases } from "./browser-runtime-cases.mjs";

const e2eRoot = resolve(import.meta.dirname, "..");
const frontendRoot = resolve(e2eRoot, "../../zerosats_web");
const claimBuild = resolve(e2eRoot, "build/claim-owner");
const claimPaths = {
  wasm: resolve(claimBuild, "claim_owner_js/claim_owner.wasm"),
  zkey: resolve(claimBuild, "claim_owner-local-test.zkey"),
  verificationKey: resolve(claimBuild, "verification_key.json"),
};
const ORIGIN = "http://zsat-runtime.test";

if (!existsSync(resolve(frontendRoot, "package.json"))) {
  process.stdout.write(`browser runtime check SKIPPED: no frontend repository at ${frontendRoot}\n`);
  process.exit(0);
}
const missingBuild = Object.values(claimPaths).filter((path) => !existsSync(path));
if (missingBuild.length) {
  process.stdout.write(`browser runtime check SKIPPED: circuit build files missing (${missingBuild.join(", ")})\n`);
  process.exit(0);
}
const frontendRequire = createRequire(resolve(frontendRoot, "package.json"));
// Both packages are CommonJS: under import() their API is the default export.
const playwright = await import(pathToFileURL(frontendRequire.resolve("@playwright/test")));
const { chromium } = playwright.default ?? playwright;
const esbuildModule = await import(pathToFileURL(frontendRequire.resolve("esbuild")));
const esbuild = esbuildModule.default ?? esbuildModule;
const verificationKey = JSON.parse(await readFile(claimPaths.verificationKey, "utf8"));

// Node has no URL to fetch a local file from, so the Node run passes the same files as bytes.
const nodeResults = await runCases({
  claimFiles: {
    wasm: new Uint8Array(await readFile(claimPaths.wasm)),
    zkey: new Uint8Array(await readFile(claimPaths.zkey)),
    verificationKey,
  },
});

const bundle = await esbuild.build({
  stdin: {
    contents: 'import { runCases } from "./browser-runtime-cases.mjs"; globalThis.runZsatCases = runCases;',
    resolveDir: import.meta.dirname,
    sourcefile: "browser-runtime-harness.mjs",
  },
  bundle: true,
  format: "esm",
  platform: "browser",
  conditions: ["browser"],
  write: false,
  logLevel: "silent",
});
const files = new Map([
  ["/", { body: '<!doctype html><script type="module" src="/harness.js"></script>', type: "text/html" }],
  ["/harness.js", { body: bundle.outputFiles[0].text, type: "text/javascript" }],
  ["/claim.wasm", { body: await readFile(claimPaths.wasm), type: "application/wasm" }],
  ["/claim.zkey", { body: await readFile(claimPaths.zkey), type: "application/octet-stream" }],
]);

const browser = await chromium.launch();
let browserResults;
let environment;
try {
  const page = await browser.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  // Every request is answered here; the page never reaches the network.
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    const file = url.origin === ORIGIN ? files.get(url.pathname) : undefined;
    return file ? route.fulfill({ body: file.body, contentType: file.type }) : route.fulfill({ status: 404 });
  });
  await page.goto(`${ORIGIN}/`, { waitUntil: "domcontentloaded" });
  try {
    await page.waitForFunction(() => typeof globalThis.runZsatCases === "function", null, { timeout: 120_000 });
  } catch (error) {
    throw new Error(`harness did not load: ${pageErrors.join("; ") || error.message}`);
  }
  environment = await page.evaluate(() => ({ buffer: typeof globalThis.Buffer, process: typeof globalThis.process }));
  // Proving runs inside the page; a stuck worker must fail the check, not hang it.
  const RUN_LIMIT_MS = 180_000;
  browserResults = await Promise.race([
    page.evaluate((claimFiles) => globalThis.runZsatCases({ claimFiles }), {
      wasm: `${ORIGIN}/claim.wasm`,
      zkey: `${ORIGIN}/claim.zkey`,
      verificationKey,
    }),
    new Promise((resolve, reject) =>
      setTimeout(() => reject(new Error(`browser cases did not finish within ${RUN_LIMIT_MS} ms`)), RUN_LIMIT_MS),
    ),
  ]);
  if (pageErrors.length) throw new Error(`page errors: ${pageErrors.join("; ")}`);
} finally {
  await browser.close();
}

const failures = [];
if (environment.buffer !== "undefined" || environment.process !== "undefined") {
  failures.push(`the page defines Buffer (${environment.buffer}) or process (${environment.process})`);
}
let calls = 0;
for (const [entry, results] of Object.entries(nodeResults)) {
  for (const [name, nodeResult] of Object.entries(results)) {
    calls += 1;
    const browserResult = browserResults[entry]?.[name];
    if (!nodeResult.ok) failures.push(`${entry}.${name} failed in Node: ${nodeResult.error}`);
    if (!browserResult?.ok) failures.push(`${entry}.${name} failed in Chromium: ${browserResult?.error}`);
    else if (!isDeepStrictEqual(browserResult, nodeResult))
      failures.push(`${entry}.${name} differs between Chromium and Node`);
  }
}
if (failures.length) {
  process.stderr.write(`${failures.join("\n")}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(
    `browser runtime check passed: ${calls} exports called in Chromium without Buffer or process, equal to Node\n`,
  );
}
// snarkjs keeps its curve worker threads alive after proving in Node, so the process is ended explicitly.
process.exit(process.exitCode ?? 0);
