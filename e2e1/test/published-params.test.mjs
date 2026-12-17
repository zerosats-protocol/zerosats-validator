// /params is a compatibility surface: a deployed website leaves out every node whose answer differs from the constants
// it was built with. When the first test fails, run scripts/check-website-params.mjs against the live and the next
// website (docs/FRONTEND-NOTES.md, the /params release checklist) before changing the recorded answer.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { paramsView } from "../node-api/views.mjs";

const published = JSON.parse(await readFile(new URL("./fixtures/params-published-signet.json", import.meta.url)));
// As the website compares it since its launch phases: a table with one entry per network at this network's entry.
const forSignet = (view) =>
  Object.fromEntries(
    Object.entries(view).map(([name, value]) => {
      const isNetworkTable = ["mainnet", "signet", "regtest"].every((network) => value?.[network] !== undefined);
      return [name, isNetworkTable ? value.signet : value];
    }),
  );

test("signet's /params has the fields and values the running nodes publish", () => {
  const view = paramsView({ network: "signet" });
  const sent = JSON.parse(JSON.stringify(view, (key, value) => (typeof value === "bigint" ? String(value) : value)));
  assert.ok(Object.keys(published).length > 80);
  assert.equal(forSignet(published).NETWORK_MINT_PARAMETERS.mintStartHeight, 330_980);
  assert.deepEqual(forSignet(sent), forSignet(published));
});

test("the website check runs a website's own comparison and fails when it refuses a node", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "zsat-website-params-"));
  const run = (...checkouts) =>
    spawnSync(
      process.execPath,
      [new URL("../scripts/check-website-params.mjs", import.meta.url).pathname, ...checkouts],
      {
        encoding: "utf8",
      },
    );
  try {
    const site = async (name, file, expected) => {
      const directory = join(workspace, name, "src/node");
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "rule.ts"), `export const field: string = "${expected}";\n`);
      const source = `import { field } from "./rule";
export function checkNodeParams(params: Record<string, unknown>, network: string) {
  return network === "signet" && field in params ? { ok: true } : { ok: false, field: "params." + field };
}\n`;
      await writeFile(join(directory, file), source);
      return join(workspace, name);
    };
    const live = await site("live", "protocol-check.ts", "MINT_STAGE_SHARES");
    const next = await site("next", "params-check.ts", "NOT_PUBLISHED");
    const accepted = run(live);
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.equal(accepted.stdout.match(/^accepted: /gm).length, 2);
    const refused = run(live, next);
    assert.equal(refused.status, 1, refused.stderr);
    assert.equal(refused.stdout.match(/^REFUSED at params.NOT_PUBLISHED: /gm).length, 2);
    assert.equal(run().status, 1);
    assert.match(run(workspace).stderr, /no website checkout/);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
