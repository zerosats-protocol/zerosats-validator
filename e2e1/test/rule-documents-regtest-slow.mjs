// Two real node programs on one regtest chain, one of them with another network parameter, other rules or another phase
// two opening height. Nothing has happened on the chain that these values decide, so height and state root agree, and
// only the hashes and the opening height in /status tell the nodes apart: a wallet of either release leaves the
// other's node out. A node whose configuration or parameter document is not its release's does not start.
//
// Starts bitcoind: run it only while holding the regtest lock (REGTEST-LOCK.md), for example through
// with-regtest-lock.sh "rule documents" npm run -s check:rule-documents-regtest
import { assertRegtestLockHeld } from "../scripts/helpers/regtest-lock-guard.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { filledRehearsalConfig } from "./helpers/filled-mainnet-config.mjs";
import { OTHER_NO_REFERRER_BYTE } from "./helpers/filled-mainnet-loader.mjs";
import { findBitcoind, freePort, startRegtestBitcoind, stopChild } from "./helpers/regtest-processes.mjs";
import { LOADER_ARGUMENTS, startRehearsalNode } from "./helpers/rehearsal-node.mjs";

const bitcoindPath = await findBitcoind();
const CREDENTIALS = { user: "documents", password: "documentssecret" };
const HEIGHT = 20;

// What a wallet of the release with the settings `env` makes of both nodes, and of each node's view when it is asked to
// build a MINT. A process of its own, because a release's values are fixed when its modules load.
const WALLET = `
  import { setWalletNetwork } from "./wallet-api/wallet-network.mjs";
  import { verifyNodeEndpointAgreement } from "./wallet-api/node-discovery.mjs";
  import { payloadRuleVersionForBuild } from "./wallet-api/payload-rule-guard.mjs";
  setWalletNetwork("rehearsal");
  const endpoints = process.argv.slice(1).map((apiUrl, index) => ({ stakeId: String(index), apiUrl }));
  const agreement = await verifyNodeEndpointAgreement({ endpoints });
  const mint = [];
  for (const { apiUrl } of endpoints) {
    try {
      mint.push(payloadRuleVersionForBuild(await (await fetch(new URL("/status-view", apiUrl))).json(), "MINT"));
    } catch (error) {
      mint.push(error.code);
    }
  }
  const statusOf = new Map(agreement.endpoints.map((row) => [row.stakeId, row.upgradeStatus]));
  console.log(JSON.stringify({ nodes: endpoints.map((row) => statusOf.get(row.stakeId)), tradeable: agreement.tradeable,
    compared: agreement.comparedEndpoints.map((row) => row.apiUrl).sort(), mint }));
`;
async function walletVerdict(env, urls) {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [...LOADER_ARGUMENTS, "--input-type=module", "-e", WALLET, ...urls],
    { cwd: new URL("..", import.meta.url).pathname, env: { ...process.env, ...env } },
  );
  return JSON.parse(stdout);
}

const MISMATCH = "RULE_DOCUMENTS_MISMATCH";
const OTHER_RELEASES = [
  {
    label: "another no-referrer script",
    env: { ZSAT_TEST_OTHER_NO_REFERRER: "1" },
    noReferrer: OTHER_NO_REFERRER_BYTE,
    differs: ["parameterHash"],
    mint: MISMATCH,
  },
  { label: "other rules", env: { ZSAT_TEST_OTHER_RULES: "1" }, differs: ["ruleHash"], mint: MISMATCH },
  {
    // The MINT does not depend on the opening height; the agreement between the nodes leaves this one out.
    label: "another phase two opening height",
    env: { ZSAT_TEST_PHASE_TWO_HEIGHT: "5000", ZSAT_TEST_NO_PHASE_TWO_BLOCKERS: "1" },
    differs: ["phaseTwoOpeningHeight"],
    mint: 4,
  },
];
const launchValuesOf = (status) => ({
  ...status.ruleDocuments,
  phaseTwoOpeningHeight: status.launchPhase.phaseTwoOpeningHeight,
});

test(
  "slow regtest: wallets leave out a node with other rules, parameters or opening height",
  {
    skip: bitcoindPath ? false : "skipped: bitcoind was not found in PATH or /opt/homebrew/bin",
    timeout: 1_200_000,
  },
  async () => {
    assertRegtestLockHeld();
    const workspace = await mkdtemp(join(tmpdir(), "zsat-rule-documents-regtest-"));
    const datadir = join(workspace, "bitcoin");
    const credentialsPath = join(workspace, "rpc.credentials");
    await mkdir(datadir);
    await writeFile(credentialsPath, `${CREDENTIALS.user}:${CREDENTIALS.password}\n`, { mode: 0o600 });
    const rpcPort = await freePort();
    const started = [];
    let bitcoind;
    const startNode = async ({ env, noReferrer } = {}) => {
      const config = await filledRehearsalConfig({ noReferrer });
      const node = await startRehearsalNode({
        workspace,
        config,
        credentialsPath,
        rpcPort,
        apiPort: await freePort(),
        env,
      });
      started.push(node);
      return node;
    };
    try {
      bitcoind = await startRegtestBitcoind({ bitcoindPath, datadir, rpcPort, ...CREDENTIALS });
      await bitcoind.rpc("createwallet", ["documents"]);
      const address = await bitcoind.rpc("getnewaddress");
      await bitcoind.rpc("generatetoaddress", [HEIGHT, address]);

      const node = await startNode();
      const status = await node.statusAt(HEIGHT);
      const launchValues = launchValuesOf(status);
      assert.match(launchValues.ruleHash, /^[0-9a-f]{64}$/);
      assert.match(launchValues.parameterHash, /^[0-9a-f]{64}$/);

      const twin = await startNode();
      assert.deepEqual(launchValuesOf(await twin.statusAt(HEIGHT)), launchValues);
      assert.deepEqual(await walletVerdict({}, [node.url, twin.url]), {
        nodes: ["CURRENT", "CURRENT"],
        tradeable: true,
        compared: [node.url, twin.url].sort(),
        mint: [4, 4],
      });
      await stopChild(twin.process);

      for (const { label, env, noReferrer, differs, mint } of OTHER_RELEASES) {
        const other = await startNode({ env, noReferrer });
        const otherStatus = await other.statusAt(HEIGHT);
        assert.equal(otherStatus.stateRoot, status.stateRoot, label);
        const otherValues = launchValuesOf(otherStatus);
        const different = Object.keys(launchValues).filter((name) => otherValues[name] !== launchValues[name]);
        assert.deepEqual(different, differs, label);
        const urls = [node.url, other.url];
        assert.deepEqual(
          await walletVerdict({}, urls),
          { nodes: ["CURRENT", "OUTDATED"], tradeable: false, compared: [node.url], mint: [4, mint] },
          label,
        );
        assert.deepEqual(
          await walletVerdict(env, urls),
          { nodes: ["OUTDATED", "CURRENT"], tradeable: false, compared: [other.url], mint: [mint, 4] },
          `${label}: the other release's wallet`,
        );
        await stopChild(other.process);
      }

      const wrongConfig = await (await startNode({ noReferrer: OTHER_NO_REFERRER_BYTE })).stopped();
      assert.equal(wrongConfig.exitCode, 1);
      assert.match(wrongConfig.stderr, /no_referrer/);
      const wrongDocument = await (await startNode({ env: { ZSAT_TEST_OTHER_PARAMETER_DOCUMENT: "1" } })).stopped();
      assert.equal(wrongDocument.exitCode, 1);
      assert.match(wrongDocument.stderr, /RULE_DOCUMENT_(HASH_)?MISMATCH/);
    } finally {
      for (const node of started) await stopChild(node.process);
      await stopChild(bitcoind?.process);
      await rm(workspace, { recursive: true, force: true });
    }
  },
);
