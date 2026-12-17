// The payer of a MINT on mainnet, from the origin index a node keeps. The other fixed chains (mainnet-formal-replay
// .test.mjs) name no carrier input, so a helper gives them carriers with a ready-made origin instead.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
const REGISTER = `data:text/javascript,${encodeURIComponent(
  `import { register } from "node:module"; register(${JSON.stringify(
    new URL("./helpers/filled-mainnet-loader.mjs", import.meta.url).href,
  )});`,
)}`;
const bindingKey = (scriptHex) => createHash("sha256").update(Buffer.from(scriptHex, "hex")).digest("hex");

test("a mainnet MINT's payer is the first input of the transaction that created its carrier", async () => {
  const { names, referrers, blocks, expected } = JSON.parse(
    await readFile(new URL("./fixtures/mainnet-payer-chain.json", import.meta.url), "utf8"),
  );
  const { stdout } = await run(
    process.execPath,
    ["--import", REGISTER, new URL("./helpers/mainnet-payer-chain.mjs", import.meta.url).pathname],
    { cwd: new URL("..", import.meta.url).pathname },
  );
  const { memory, disk } = JSON.parse(stdout);
  assert.deepEqual(memory, expected);
  assert.deepEqual(disk, expected);

  // What the fixture must show, so that a new one cannot pin something else.
  const payloadTransactions = blocks.flatMap(({ transactions }) => transactions.filter((tx) => tx.zsat_payload_hex));
  for (const tx of payloadTransactions) assert.ok(Number.isInteger(tx.carrier_input_index));
  const keyHash = (byte) => `0014${byte.repeat(20)}`;
  const taproot = `5120${"f0".repeat(32)}`;
  const judged = Object.fromEntries(
    Object.entries(names).map(([name, txid]) => {
      const event = memory.events.find((candidate) => candidate.txid === txid);
      assert.equal(event.accepted, true, name);
      // Every MINT here pays one share's price; without an established referral it buys what the treasury got.
      const isShort = event.referralIgnoredReason !== null;
      assert.equal(event.allocatedAtomic, isShort ? "900000000000" : "1000000000000", name);
      return [name, [event.payerScriptHex, event.referralIgnoredReason, event.referralPaidSats]];
    }),
  );
  assert.deepEqual(judged, {
    qualifyReferrer: [keyHash("a9"), null, "0"],
    qualifyOther: [keyHash("b9"), null, "0"],
    firstOfTwoInputs: [keyHash("aa"), null, "10000"],
    boundPayer: [keyHash("aa"), null, "10000"],
    secondInputIsFree: [keyHash("ab"), null, "10000"],
    sameAsReferrer: [keyHash("a9"), "SELF", "0"],
    ownInputIsNotPayer: [keyHash("ac"), null, "10000"],
    carrierBeforeStart: [null, "PAYER_UNRESOLVED", "0"],
    carrierFromCoinbase: [null, "PAYER_UNRESOLVED", "0"],
    taprootPayer: [taproot, null, "10000"],
  });
  assert.deepEqual(memory.referralBindings, {
    [bindingKey(keyHash("aa"))]: referrers.referrer.ownerPk,
    [bindingKey(keyHash("ab"))]: referrers.other.ownerPk,
    [bindingKey(keyHash("ac"))]: referrers.other.ownerPk,
    [bindingKey(taproot)]: referrers.other.ownerPk,
  });
});
