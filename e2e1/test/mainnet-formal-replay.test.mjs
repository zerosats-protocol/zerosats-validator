// The formal replay of the mainnet network itself, in a process whose empty launch parameters a test loader fills: the
// other phase and rule version tests replay regtest with mainnet's settings and cannot see which settings mainnet gets.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { filledSource, setLaunchValues } from "./helpers/filled-mainnet-loader.mjs";
import { PHASE_TWO_BLOCKERS } from "../../packages/zsat-core/src/params/launch-phase.mjs";
import { implementedUpgradeRuleHash } from "../../packages/zsat-core/src/params/upgrade-rule-hashes.mjs";

const run = promisify(execFile);
const REGISTER = `data:text/javascript,${encodeURIComponent(
  `import { register } from "node:module"; register(${JSON.stringify(
    new URL("./helpers/filled-mainnet-loader.mjs", import.meta.url).href,
  )});`,
)}`;

function runOnMainnet(script, env = {}) {
  return run(process.execPath, ["--import", REGISTER, new URL(script, import.meta.url).pathname], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, ...env },
  });
}

async function mainnetReplay(env) {
  return JSON.parse((await runOnMainnet("./helpers/mainnet-formal-replay.mjs", env)).stdout);
}

test("a mainnet replay runs rule version 4 and refuses every phase two type", async () => {
  const { payloads } = JSON.parse(
    await readFile(new URL("./fixtures/phase-two-payloads.json", import.meta.url), "utf8"),
  );
  const result = await mainnetReplay();
  assert.deepEqual(
    result.reasons,
    Object.keys(payloads).map((type) => [type, false, `${type}: not open before phase two`]),
  );
  assert.equal(result.ruleVersion, 4);
  assert.deepEqual(result.launchPhase, { phase: 1, phaseTwoOpeningHeight: null, openAtNextBlock: false });
});

test("a mainnet node reports the hashes of its rule documents and refuses any other text", async () => {
  const result = await mainnetReplay();
  assert.deepEqual(result.ruleDocuments, result.documentHashes);
  assert.deepEqual(result.rawRuleDocuments, result.documentHashes);
  assert.deepEqual(result.walletRuleDocuments, result.documentHashes);
  assert.deepEqual(result.documentRefusals, [
    ["RULE_DOCUMENT_HASH_MISMATCH", "ruleHash"],
    ["RULE_DOCUMENT_HASH_MISMATCH", "parameterHash"],
    ["RULE_DOCUMENT_HASH_MISMATCH", "encodingHash"],
    ["RULE_DOCUMENT_MISMATCH", "encoding document"],
    ["RULE_DOCUMENT_MISMATCH", "Mint duration `D`, in blocks"],
  ]);
});

test("a mainnet node reads its proof keys from mainnet's own directory", async () => {
  const { stdout } = await runOnMainnet("./helpers/mainnet-key-paths.mjs", { ZSAT_TEST_MAINNET_KEY_FILES: "1" });
  const { preload, status, ...readers } = JSON.parse(stdout);
  const key = (circuit) => `build/mainnet/${circuit}/verification_key.json`;
  // These two read several keys at once and report the first that is missing.
  for (const path of [preload, status]) assert.match(path, /^build\/mainnet\/[a-z0-9-]+\/verification_key\.json$/);
  assert.deepEqual(readers, {
    transfer: key("transfer2x2-referral"),
    stake: key("transfer2x2-referral"),
    claim: key("claim-owner"),
    claimProof: key("claim-owner"),
    hold: key("hold"),
    relay: key("transfer2x2-referral"),
    relaySpendTransfer: key("transfer2x2-referral"),
    relaySpendList: key("transfer2x2-referral"),
    relaySpendStake: key("transfer2x2-referral"),
  });
});

const REFUSED_REGISTRATIONS = [
  "CLAIM payoutSeq does not match the current referrer sequence",
  "CLAIM payoutSeq does not match the current referrer sequence",
  "CLAIM referrer payout registration needs a qualified referrer (a MINT of at least one share)",
  "CLAIM referrer payout script is a protocol script",
  "CLAIM changes the referrer payout script within 144 blocks of the last change",
];

test("the pinned roots outlive the release that fills in mainnet's real launch parameters", async () => {
  const modules = new URL("../../packages/zsat-core/src/params/", import.meta.url);
  const hex = "ab".repeat(32);
  const withKeyPins = (source) => source.replace(/: ""(?=,\n)/g, `: "${hex}"`);
  const releases = {
    "consensus.mjs": (source) =>
      Object.entries({
        mintStartHeight: 987_654,
        treasuryAddress: `bc1p${hex}`,
        voucherPoolAddress: `bc1p${hex}`,
        voucherHotPayoutAddress: `bc1p${hex}`,
        noReferrerPayoutScriptHex: `5120${hex}`,
        anchorNodeSignPkHex: hex,
      }).reduce((text, [name, value]) => setLaunchValues(text, name, 4, { 0: value, 3: value }), withKeyPins(source)),
    "verification-key-files.mjs": withKeyPins,
    "upgrade-rule-hashes.mjs": (source) =>
      source
        .replace(/(MAINNET_GENESIS_RULE_HASH =)\s*"[0-9a-f]*"/, `$1\n  "${hex}"`)
        .replace(/(mainnet|rehearsal): "[0-9a-f]*"/g, `$1: "${hex}"`),
    "launch-phase.mjs": (source) => setLaunchValues(source, "phaseTwoOpeningHeight", 3, { 1: 1_000_000, 2: 1_000_000 }),
  };
  for (const [name, release] of Object.entries(releases)) {
    const { href } = new URL(name, modules);
    const source = await readFile(new URL(href), "utf8");
    const released = release(source);
    assert.ok(released.includes(hex) || released.includes("1000000"), name);
    const withoutOtherValues = (text) => text.replace(/noReferrerReward(OwnerId|ViewPkHex): "[0-9a-f]*"/g, "");
    assert.equal(
      withoutOtherValues(filledSource(href, released)),
      withoutOtherValues(filledSource(href, source)),
      name,
    );
  }
});

// The chains are fixed (helpers/mainnet-phase-one-chain.mjs): every root, event and reason below is what the release
// that opens phase two has to reproduce for the blocks before the opening.
test("mainnet accepts MINT and registrations only, with the same root in every block of two fixed chains", async () => {
  const { chains } = JSON.parse(
    await readFile(new URL("./fixtures/mainnet-phase-one-chain.json", import.meta.url), "utf8"),
  );
  const { stdout } = await runOnMainnet("./helpers/mainnet-phase-one-chain.mjs");
  const results = JSON.parse(stdout);
  assert.deepEqual(Object.keys(results), ["timedOut", "soldOut"]);
  for (const [name, result] of Object.entries(results)) {
    assert.deepEqual(result, chains[name].expected, name);
    // What the fixture must show, so that a new one cannot pin something else.
    const eventsAt = (height) => {
      const { transactions } = chains[name].blocks.find((block) => block.height === height);
      return transactions.map(({ txid }) => {
        const { type, accepted, reason, referralPaidSats } = result.events.find((event) => event.txid === txid);
        return [type, accepted ? (referralPaidSats ?? "registered") : reason];
      });
    };
    const oldVersion = (type) => [type, `${type} rule_version 3 is not the active rule version 4`];
    assert.deepEqual(eventsAt(1), [...Array(3)].fill(["MINT", "0"]));
    assert.deepEqual(eventsAt(2), [["CLAIM", "registered"]]);
    assert.deepEqual(eventsAt(3), [["MINT", "10000"], oldVersion("MINT"), oldVersion("CLAIM")]);
    assert.deepEqual(
      eventsAt(5).map(([, reason]) => reason),
      REFUSED_REGISTRATIONS,
    );
    assert.deepEqual(eventsAt(150), [["CLAIM", "registered"]]);
    assert.deepEqual(eventsAt(151), [["MINT", "10000"]]);
    const { height: lastHeight } = chains[name].blocks.at(-1);
    const refused = eventsAt(4);
    assert.ok(refused.every(([type, reason]) => reason === `${type}: not open before phase two`));
    assert.deepEqual(refused.map(([type]) => type).sort(), [
      "BUY",
      "CANCEL",
      "CLAIM",
      "DIGEST",
      "LIST",
      "STAKE",
      "TRANSFER",
      "UNSTAKE",
      "VOUCHER_BUY",
    ]);
    assert.deepEqual(eventsAt(lastHeight), [["MINT", "mint cutoff reached"], ["CLAIM", "registered"], ...refused]);
    assert.equal(result.mintCloseHeight, lastHeight - 1);
    assert.deepEqual([result.noteCommitments, result.stakes], [0, 0]);
    assert.equal(result.blockCount, lastHeight);
    // Refusals change no root; every block with something accepted and the end of every voucher period does.
    const changes = result.stateRoots.map(([height]) => height);
    const shared = [1, 2, 3, 150, 151];
    const periodEnds = Array.from({ length: 12 }, (_, index) => 1 + 1_008 * (index + 1));
    assert.deepEqual(changes, [...shared, ...(name === "soldOut" ? [152, 153, 154] : [...periodEnds, 12_098])]);
  }
  const soldOut = results.soldOut.events.filter(({ type, accepted }) => type === "MINT" && accepted);
  assert.equal(soldOut.length, 5 + 105);
  assert.ok(results.soldOut.events.some(({ reason }) => reason === "mint exceeds remaining supply"));
});

// Rule version 4 is phase one alone (docs/rules). The guard refuses to start with an opening height, so the list that
// makes it do so is emptied here; the rule itself still refuses every phase two payload after the opening. The release
// that implements version 5 changes the last block's reasons, and has to remove the entry of the list.
test("with an opening height reached, version 4 replays the two fixed chains as before", async () => {
  const { chains } = JSON.parse(
    await readFile(new URL("./fixtures/mainnet-phase-one-chain.json", import.meta.url), "utf8"),
  );
  const { stdout } = await runOnMainnet("./helpers/mainnet-phase-one-chain.mjs", {
    ZSAT_TEST_PHASE_TWO_HEIGHT: "154",
    ZSAT_TEST_NO_PHASE_TWO_BLOCKERS: "1",
  });
  const results = JSON.parse(stdout);
  const isVersion4Alone = Object.entries(chains).every(([name, { expected }]) =>
    isDeepStrictEqual(results[name], expected),
  );
  const isListed = PHASE_TWO_BLOCKERS.some((blocker) => blocker.startsWith("rule version 5, which phase two runs"));
  assert.deepEqual([isVersion4Alone, isListed], [true, true]);
});

test("a mainnet node refuses to start with an opening height while a blocker is left", async () => {
  await assert.rejects(mainnetReplay({ ZSAT_TEST_PHASE_TWO_HEIGHT: "900000" }), (error) => {
    assert.match(error.stderr, /MAINNET_PHASE_TWO_BLOCKED: /);
    return true;
  });
});

test("a mainnet node refuses a test network's upgrade signal and a wrong parameter document", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "zsat-mainnet-node-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configPath = join(directory, "config.json");
  await runOnMainnet("./helpers/filled-mainnet-config.mjs", { ZSAT_TEST_CONFIG_OUT: configPath });
  const start = (version, settings = {}) =>
    runOnMainnet("../node-api/main.mjs", {
      ...settings,
      ZSAT_NETWORK: "mainnet",
      ZSAT_CONFIG: configPath,
      ZSAT_PUBLIC_API_URL: "",
      ZSAT_POLL_SECONDS: "1",
      ZSAT_API_PORT: "1",
      ZSAT_API_HOST: "127.0.0.1",
      ZSAT_NODE_SIGN_KEY_FILE: "",
      ZSAT_DIGEST_UPGRADE_SIGNAL: version === null ? "" : `normal:${version}:${implementedUpgradeRuleHash(version)}`,
      ZSAT_BITCOIND_RPC_URL: "",
    });
  // Version 3 is a real upgrade, with its real rule hash, on signet only: mainnet starts above it.
  await assert.rejects(start(3), (error) => {
    assert.match(error.stderr, /ZSAT_DIGEST_UPGRADE_SIGNAL version 3 is not an upgrade this software implements/);
    return true;
  });
  await assert.rejects(start(null, { ZSAT_TEST_OTHER_PARAMETER_DOCUMENT: "1" }), (error) => {
    assert.match(error.stderr, /RULE_DOCUMENT_MISMATCH: Mint start height/);
    return true;
  });
  // Without the signal the same node gets past that setting, to the first one this test leaves out.
  await assert.rejects(start(null), (error) => {
    assert.match(error.stderr, /ZSAT_BITCOIND_RPC_URL/);
    return true;
  });
});

test("the node program needs an on-disk origin index on mainnet and on its rehearsal", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "zsat-mainnet-node-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const credentialsPath = join(directory, "credentials");
  await writeFile(credentialsPath, "user:password", { mode: 0o600 });
  for (const network of ["mainnet", "rehearsal"]) {
    const configPath = join(directory, `${network}.json`);
    await runOnMainnet("./helpers/filled-mainnet-config.mjs", {
      ZSAT_NETWORK: network,
      ZSAT_TEST_CONFIG_OUT: configPath,
    });
    // It stops at the missing file, before it calls bitcoind.
    const start = runOnMainnet("../node-api/main.mjs", {
      ZSAT_NETWORK: network,
      ZSAT_CONFIG: configPath,
      ZSAT_PUBLIC_API_URL: "",
      ZSAT_POLL_SECONDS: "1",
      ZSAT_API_PORT: "1",
      ZSAT_API_HOST: "127.0.0.1",
      ZSAT_BITCOIND_RPC_URL: "http://127.0.0.1:1",
      ZSAT_BITCOIND_CREDENTIALS: credentialsPath,
      ZSAT_ORIGIN_INDEX_FILE: "",
    });
    await assert.rejects(start, (error) => {
      assert.ok(error.stderr.includes(`ZSAT_ORIGIN_INDEX_FILE is required on ${network}`), error.stderr);
      return true;
    });
  }
});
