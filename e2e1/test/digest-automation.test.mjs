import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, chmod, stat, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDigestAutomation,
  digestFieldsForTip,
  digestPayloadRuleVersion,
  MAX_FOLLOWED_NORMAL_H_OFFSET,
  MAX_IMMEDIATE_EMERGENCY_SIGNAL_RETRIES,
  NORMAL_SIGNAL_H_MARGIN_BLOCKS,
  nextPersistedUpgradeSignal,
  parseUpgradeSignalSetting,
  planUpgradeSignal,
  DIGEST_ERROR_CODES,
  loadNodeSigningSecret,
  validateDigestSafetyMargin,
  digestFeeCap,
  validateDigestFeeCaps,
  validateDigestStateFilePath,
} from "../node-api/digest-automation.mjs";
import { createBitcoindRelayWallet } from "../node-api/relay-wallet.mjs";
import { NETWORK_MINT_PARAMETERS, NETWORK_UPGRADE_PARAMETERS } from "../../packages/zsat-core/src/params/consensus.mjs";
import {
  advanceUpgradeVoting,
  createUpgradeVotingState,
  observeUpgradeDigest,
} from "../../packages/zsat-core/src/state/upgrade-voting.mjs";
import { implementedUpgradeRuleHash } from "../../packages/zsat-core/src/params/upgrade-rule-hashes.mjs";

const V2_RULE_HASH = implementedUpgradeRuleHash(2);
const V3_RULE_HASH = implementedUpgradeRuleHash(3);
import { createRelayDigestWallet } from "../node-api/relay-digest-wallet.mjs";
import { BitcoindRpcError } from "../node-api/bitcoind-rpc.mjs";
import { Transaction } from "@scure/btc-signer";
import { createNodeApiServer } from "../node-api/server.mjs";
import {
  nodeSignPublicKey,
  signNodeDigest,
  verifyNodeDigest,
} from "../../packages/zsat-core/src/state/node-signatures.mjs";
import { setWalletNetwork } from "../wallet-api/wallet-network.mjs";
import { decodeMarketPayloadBrowser, hexBytes } from "../src/market-payload-browser.mjs";
import { submitStakeDigest } from "../../packages/zsat-core/src/state/node-ledger.mjs";
import { ruleVersionsFor } from "../../packages/zsat-core/src/params/rule-versions.mjs";

const RULE_VERSIONS = ruleVersionsFor("regtest");

function harness({
  height = 200,
  stakes = [stake()],
  accepted = new Map(),
  send = async () => ({ txid: "ab".repeat(32) }),
  stateFile,
  recoverPendingInputs = async () => false,
  network = "regtest",
  genesisHash = "aa".repeat(32),
  blockHash = "bb".repeat(32),
  getBlockHash = async () => blockHash,
  isTransactionKnown,
  log = () => {},
  feeCaps = {},
  upgradeSignalSetting = null,
} = {}) {
  const snapshot = {
    height,
    nodeLedger: {
      ruleVersions: RULE_VERSIONS,
      stakes: new Map(stakes.map((stake) => [stake.stakeTxid, stake])),
      latestDigestHeightByStakeTxid: accepted,
    },
    blockRecords: new Map([[height, { hash: blockHash }]]),
  };
  const follower = { height, read: async (read) => read(snapshot) };
  const automation = createDigestAutomation({
    secretHex: "01".repeat(32),
    publicKey: "02".repeat(32),
    follower,
    stateFile,
    network,
    genesisHash,
    getBlockHash,
    isTransactionKnown,
    recoverPendingInputs,
    buildAndBroadcast: send,
    log,
    ...feeCaps,
    upgradeSignalSetting,
  });
  return { automation, snapshot };
}

function stake(stakeTxid = "11".repeat(32), stakedAtHeight = 1) {
  return {
    stakeTxid,
    nodeSignPk: "02".repeat(32),
    stakedAtHeight,
    unstakeCompleted: false,
    unstakeRequestedHeight: null,
  };
}

test("digest scheduler respects the 120-block boundary and supports first digest", async () => {
  const accepted = new Map([[stake().stakeTxid, 80]]);
  const { automation } = harness({ accepted });
  await automation.poll();
  assert.equal(automation.status.state, "pending");
  const atBoundary = harness({ height: 199, accepted });
  await atBoundary.automation.poll();
  assert.equal(atBoundary.automation.status.lastAttemptHeight, null);
  const neverSent = harness({ accepted: new Map() });
  await neverSent.automation.poll();
  assert.equal(neverSent.automation.status.lastAttemptHeight, 200);
});

test("DIGEST RPC failures expose only the method in status and sanitized diagnostics in logs", async (t) => {
  const rpcMessage = [
    "wallet RPC failed at /var/private/relay/credentials",
    "config /workspace/node/wallet.conf",
    "http://operator:rpc-password@127.0.0.1:18443/wallet/private-wallet",
    "wallet address 1BoatSLRHtKNngkdXEeobR76b53LETtpyT",
    `private ${"ab".repeat(32)}`,
    "PSBT cHNidP8AAABsecretpayload",
    `raw ${"cd".repeat(40)}`,
  ].join(" ");
  const rpc = {
    async call(method) {
      throw new BitcoindRpcError(method, -19, rpcMessage);
    },
  };
  const logLines = [];
  const currentStake = stake();
  const follower = {
    height: 200,
    read: async (read) =>
      read({
        height: 200,
        nodeLedger: {
          ruleVersions: RULE_VERSIONS,
          stakes: new Map([[currentStake.stakeTxid, currentStake]]),
          latestDigestHeightByStakeTxid: new Map(),
        },
      }),
  };
  const automation = createDigestAutomation({
    secretHex: "01".repeat(32),
    publicKey: currentStake.nodeSignPk,
    follower,
    buildAndBroadcast: async () => rpc.call("listunspent", []),
    log: (line) => logLines.push(line),
  });
  const server = createNodeApiServer({
    follower,
    network: "regtest",
    relayTransaction: async () => "00".repeat(32),
    proofKeySha256: {},
    getSyncStatus: () => ({ syncing: true }),
    getDigestStatus: () => automation.status,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  await automation.poll();
  const response = await fetch(`http://127.0.0.1:${server.address().port}/status`);
  const body = await response.json();

  assert.deepEqual(body.digest, {
    state: "error",
    lastError: "DIGEST_RPC_ERROR",
    lastRpcMethod: "listunspent",
    lastAttemptHeight: 200,
    lastAcceptedHeight: null,
    pendingTxid: null,
    stakeTxid: currentStake.stakeTxid,
    deadlineHeight: null,
    blocksUntilDeadline: null,
    feeCapSatPerVb: 50,
    emergencyFeeCap: false,
    upgradeSignal: null,
  });
  assert.equal(logLines.length, 1);
  assert.match(logLines[0], /listunspent/);
  assert.match(logLines[0], /-19/);
  assert.match(logLines[0], /wallet RPC failed/);
  for (const sensitiveText of [
    "/var/private/relay/credentials",
    "/workspace/node/wallet.conf",
    "rpc-password",
    "private-wallet",
    "1BoatSLRHtKNngkdXEeobR76b53LETtpyT",
    "ab".repeat(32),
    "cHNidP8",
    "cd".repeat(40),
  ]) {
    assert.equal(logLines[0].includes(sensitiveText), false);
  }
  assert.equal(logLines[0].includes("\n"), false);
});

test("digest scheduler moves from no_stake to a matching stake and prevents same-height duplicates", async () => {
  const { automation, snapshot } = harness({ stakes: [] });
  await automation.poll();
  assert.equal(automation.status.state, "no_stake");
  snapshot.nodeLedger.stakes.set(stake().stakeTxid, stake());
  await automation.poll();
  assert.equal(automation.status.state, "pending");
  await automation.poll();
  assert.equal(automation.status.lastAttemptHeight, 200);
});

test("digest scheduler replaces an unaccepted digest at the same height after the next block", async () => {
  const directory = await mkdtemp(join(tmpdir(), "zsat-digest-replacement-fields-"));
  const stateFile = join(directory, "state.json");
  const calls = [];
  const accepted = new Map();
  const { automation, snapshot } = harness({
    stateFile,
    send: async ({ height, replacementOf, reorg = false }) => {
      calls.push({ height, replacementOf, reorg });
      const fields = digestFieldsForTip({ snapshot, stake: stake(), height, apiUrl: "https://node.example" });
      fields.sig = signNodeDigest(fields, "01".repeat(32));
      return {
        txid: `${calls.length}`.padStart(64, "0"),
        feeRateSatPerVb: calls.length,
        fields,
      };
    },
    accepted,
  });
  try {
    snapshot.stateRoot = "22".repeat(32);
    snapshot.blockRecords = new Map([[200, { hash: "33".repeat(32) }]]);
    await automation.poll();
    snapshot.height = 201;
    snapshot.stateRoot = "44".repeat(32);
    snapshot.blockRecords.set(201, { hash: "55".repeat(32) });
    await automation.poll();
    assert.equal(calls.length, 2);
    assert.equal(calls[1].height, 201);
    assert.equal(calls[1].replacementOf.height, 200);
    assert.equal(automation.status.lastAttemptHeight, 201);
    assert.equal(automation.status.state, "pending");
    assert.equal(automation.status.pendingTxid, "2".padStart(64, "0"));
    const saved = JSON.parse(await readFile(stateFile, "utf8"));
    assert.equal(saved.pending.height, 201);
    assert.equal(saved.pending.fields.height, 201);
    assert.equal(saved.pending.fields.stateRoot, "44".repeat(32));
    assert.equal(saved.pending.fields.blockHash, "55".repeat(32));
    assert.equal(
      verifyNodeDigest({
        ...saved.pending.fields,
        nodeSignPk: nodeSignPublicKey("01".repeat(32)),
      }),
      true,
    );
    await automation.poll();
    assert.equal(calls.length, 2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("digest scheduler resends after a previously accepted digest is removed by a reorg", async () => {
  const accepted = new Map();
  const calls = [];
  const { automation, snapshot } = harness({
    accepted,
    send: async ({ height, replacementOf, reorg = false }) => {
      calls.push({ height, replacementOf, reorg });
      return { txid: String(calls.length).padStart(64, "0"), feeRateSatPerVb: 1 };
    },
  });
  await automation.poll();
  accepted.set(stake().stakeTxid, 200);
  await automation.poll();
  assert.equal(automation.status.state, "ready");
  accepted.clear();
  snapshot.height = 201;
  await automation.poll();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].height, 201);
  assert.equal(calls[1].replacementOf.height, 200);
  assert.equal(calls[1].reorg, true);
});

test("digest scheduler replaces a pending checkpoint when its block is reorganized at the same height", async () => {
  const calls = [];
  const { automation, snapshot } = harness({
    send: async ({ height, replacementOf, reorg = false }) => {
      calls.push({ height, replacementOf, reorg });
      return {
        txid: String(calls.length).padStart(64, "0"),
        feeRateSatPerVb: 1,
        fields: { blockHash: reorg ? "bb".repeat(32) : "aa".repeat(32) },
        replacement: { carrierSecretKeyHex: "99".repeat(32) },
      };
    },
  });
  await automation.poll();
  snapshot.blockRecords = new Map([[200, { hash: "bb".repeat(32) }]]);
  await automation.poll();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].height, 200);
  assert.equal(calls[1].reorg, true);
  assert.equal(automation.status.pendingTxid, "2".padStart(64, "0"));
});

test("reorg fee-cap fallback preserves pending height and its signed fields", async () => {
  const directory = await mkdtemp(join(tmpdir(), "zsat-digest-reorg-fallback-"));
  const stateFile = join(directory, "state.json");
  const { snapshot } = harness();
  const withState = createDigestAutomation({
    secretHex: "01".repeat(32),
    publicKey: "02".repeat(32),
    follower: { height: 200, read: async (read) => read(snapshot) },
    stateFile,
    network: "regtest",
    genesisHash: "aa".repeat(32),
    getBlockHash: async () => "aa".repeat(32),
    buildAndBroadcast: async (args) => automationBuilder(args),
  });
  async function automationBuilder(args) {
    return args.reorg
      ? {
          txid: "1".padStart(64, "0"),
          height: 200,
          reusedPrevious: true,
          fields: { height: 200, blockHash: "aa".repeat(32) },
        }
      : { txid: "1".padStart(64, "0"), fields: { height: 200, blockHash: "aa".repeat(32) } };
  }
  try {
    await withState.poll();
    snapshot.blockRecords = new Map([[200, { hash: "bb".repeat(32) }]]);
    await withState.poll();
    const saved = JSON.parse(await readFile(stateFile, "utf8"));
    assert.equal(saved.pending.height, 200);
    assert.equal(saved.pending.fields.height, 200);
    assert.equal(saved.pending.fields.blockHash, "aa".repeat(32));
    assert.equal(withState.status.state, "fee_capped");
    assert.equal(withState.status.lastError, DIGEST_ERROR_CODES.FEE_CAP);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("digest construction failures are recorded without escaping the poll", async () => {
  let logCount = 0;
  const failing = createDigestAutomation({
    secretHex: "01".repeat(32),
    publicKey: "02".repeat(32),
    follower: {
      height: 200,
      read: async (read) =>
        read({
          height: 200,
          nodeLedger: {
            ruleVersions: RULE_VERSIONS,
            stakes: new Map([[stake().stakeTxid, stake()]]),
            latestDigestHeightByStakeTxid: new Map(),
          },
        }),
    },
    buildAndBroadcast: async () => {
      throw new Error("test RPC failure");
    },
    log: () => {
      logCount += 1;
    },
  });
  await failing.poll();
  await failing.poll();
  assert.equal(failing.status.state, "error");
  assert.equal(failing.status.lastError, DIGEST_ERROR_CODES.RPC);
  assert.equal(failing.status.lastAttemptHeight, 200);
  assert.equal(logCount, 1);
});

test("fee capped pending DIGEST rejected after the 144-block consensus window recovers with a new input", async () => {
  const calls = [];
  const accepted = new Map();
  const { automation, snapshot } = harness({
    height: 200,
    accepted,
    send: async ({ height, replacementOf }) => {
      calls.push({ height, replacementOf });
      return { txid: String(calls.length).padStart(64, "0"), fields: { height } };
    },
  });
  await automation.poll();
  snapshot.height = 345;
  snapshot.blockRecords = new Map([[345, { payloads: [{ txid: "1".padStart(64, "0") }] }]]);
  await automation.poll();
  assert.equal(automation.status.state, "recovering");
  assert.equal(automation.status.lastError, DIGEST_ERROR_CODES.REJECTED);
  await automation.poll();
  assert.equal(automation.status.state, "pending");
  assert.equal(automation.status.lastAttemptHeight, 345);
  assert.equal(calls[1].height, 345);
  assert.equal(calls[1].replacementOf, null);
  accepted.set(stake().stakeTxid, 345);
  snapshot.height = 346;
  await automation.poll();
  assert.equal(automation.status.lastAcceptedHeight, 345);
  assert.equal(automation.status.pendingTxid, null);
});

test("recovery heights are accepted by core DIGEST consensus at the current tip", () => {
  const stakeTxid = "11".repeat(32);
  const ledger = {
    ruleVersions: RULE_VERSIONS,
    stakes: new Map([[stakeTxid, { stakeTxid, stakedAtHeight: 1 }]]),
    params: { digestIntervalBlocks: 144 },
    latestDigestHeightByStakeTxid: new Map(),
    digests: [],
  };
  assert.throws(
    () =>
      submitStakeDigest(ledger, {
        stakeTxid,
        height: 200,
        currentHeight: 345,
        stateRoot: "22".repeat(32),
        signatureValid: true,
        network: "regtest",
      }),
    /outside the current 144-block window/,
  );
  assert.equal(ledger.digests.length, 0);
  const accepted = submitStakeDigest(ledger, {
    stakeTxid,
    height: 345,
    currentHeight: 345,
    stateRoot: "33".repeat(32),
    signatureValid: true,
    network: "regtest",
  });
  assert.equal(accepted.height, 345);
  assert.equal(ledger.latestDigestHeightByStakeTxid.get(stakeTxid), 345);
});

test("confirmed or missing input errors recover once and allow a fresh send", async (context) => {
  for (const failure of [
    Object.assign(new Error("bad-txns-inputs-missingorspent"), { code: -25 }),
    Object.assign(new Error("bad-txns-inputs-missingorspent"), { code: -26 }),
    new Error("missing inputs"),
  ]) {
    await context.test(`${failure.code ?? "RPC"}: ${failure.message}`, async () => {
      let callCount = 0;
      let recoveryCount = 0;
      const { automation, snapshot } = harness({
        recoverPendingInputs: async () => {
          recoveryCount += 1;
          return true;
        },
        send: async () => {
          callCount += 1;
          if (callCount === 2) throw failure;
          return { txid: String(callCount).padStart(64, "0"), fields: { height: callCount === 1 ? 200 : 201 } };
        },
      });
      await automation.poll();
      snapshot.height = 201;
      await automation.poll();
      assert.equal(automation.status.state, "recovering");
      assert.equal(automation.status.lastError, DIGEST_ERROR_CODES.INPUTS_SPENT);
      await automation.poll();
      assert.equal(automation.status.state, "pending");
      assert.equal(callCount, 3);
      assert.equal(recoveryCount, 1);
    });
  }
});

test("insufficient-fee and min-relay-fee -26 errors preserve pending until next-block replacement", async (context) => {
  for (const reason of ["insufficient fee", "min relay fee not met"]) {
    await context.test(reason, async () => {
      let callCount = 0;
      const { automation, snapshot } = harness({
        send: async ({ height, replacementOf }) => {
          callCount += 1;
          if (callCount === 2) throw Object.assign(new Error(reason), { code: -26 });
          return {
            txid: String(callCount).padStart(64, "0"),
            fields: { height },
            replacementOf,
          };
        },
      });
      await automation.poll();
      const originalPendingTxid = automation.status.pendingTxid;
      snapshot.height = 201;
      await automation.poll();
      assert.equal(automation.status.pendingTxid, originalPendingTxid);
      assert.equal(automation.status.lastError, DIGEST_ERROR_CODES.REPLACEMENT_REJECTED);
      assert.equal(automation.status.state, "error");
      snapshot.height = 202;
      await automation.poll();
      assert.equal(callCount, 3);
      assert.equal(automation.status.pendingTxid, "3".padStart(64, "0"));
      assert.equal(automation.status.state, "pending");
    });
  }
});

test("mempool conflict recovers only after the callback confirms a chain spend", async (context) => {
  for (const confirmedSpend of [false, true]) {
    await context.test(`confirmed=${confirmedSpend}`, async () => {
      let callCount = 0;
      const { automation, snapshot } = harness({
        recoverPendingInputs: async () => confirmedSpend,
        send: async ({ height }) => {
          callCount += 1;
          if (callCount === 2) throw Object.assign(new Error("txn-mempool-conflict"), { code: -26 });
          return { txid: String(callCount).padStart(64, "0"), fields: { height } };
        },
      });
      await automation.poll();
      const originalPendingTxid = automation.status.pendingTxid;
      snapshot.height = 201;
      await automation.poll();
      if (confirmedSpend) {
        assert.equal(automation.status.state, "recovering");
        assert.equal(automation.status.pendingTxid, null);
      } else {
        assert.equal(automation.status.state, "error");
        assert.equal(automation.status.pendingTxid, originalPendingTxid);
        assert.equal(automation.status.lastError, DIGEST_ERROR_CODES.REPLACEMENT_REJECTED);
      }
    });
  }
});

test("failed replacement keeps old pending input locks", async () => {
  const rpcCalls = [];
  const wallet = createRelayDigestWallet({
    rpc: {
      call: async (...args) => {
        rpcCalls.push(args);
        return true;
      },
    },
    carrierValue: 1n,
    getCarrierKey: async () => ({ secretKey: new Uint8Array(32) }),
    estimateFeeRate: async () => ({ feeRateSatPerVb: 1 }),
    listSpendableUtxos: async () => [],
    freshChangeScript: async () => "",
    walletInput: () => ({}),
    signWalletInputs: async () => {
      throw Object.assign(new Error("insufficient fee"), { code: -26 });
    },
    signCarrierInput: () => ({}),
  });
  await assert.rejects(
    wallet.signAndBroadcastDigest({
      draft: { commitPsbt: {} },
      carrierSecretKey: new Uint8Array(32),
      inputs: [{ txid: "11".repeat(32), vout: 0 }],
      isReplacement: true,
    }),
    { code: -26 },
  );
  assert.deepEqual(rpcCalls, []);
});

test("digest state file path must be absolute", () => {
  assert.equal(validateDigestStateFilePath("/tmp/digest-state.json"), "/tmp/digest-state.json");
  assert.throws(() => validateDigestStateFilePath("./digest-state.json"), { code: "DIGEST_STATE_PATH_INVALID" });
});

test("legacy pending DIGEST state is discarded on a new chain and immediately resubmitted", async () => {
  const directory = await mkdtemp(join(tmpdir(), "zsat-digest-cross-chain-"));
  const stateFile = join(directory, "digest-state.json");
  const oldPendingTxid = "77".repeat(32);
  const currentTipHash = "88".repeat(32);
  const currentStake = stake();
  const snapshot = {
    height: 300,
    blockRecords: new Map([[300, { hash: currentTipHash }]]),
    nodeLedger: {
      ruleVersions: RULE_VERSIONS,
      stakes: new Map([[currentStake.stakeTxid, currentStake]]),
      latestDigestHeightByStakeTxid: new Map(),
    },
  };
  const logLines = [];
  let sendCount = 0;
  const legacyState = {
    version: 1,
    attemptedHeights: [200],
    pending: { height: 200, txid: oldPendingTxid },
    accepted: null,
  };
  await writeFile(stateFile, `${JSON.stringify(legacyState)}\n`, { mode: 0o600 });
  const automation = createDigestAutomation({
    secretHex: "01".repeat(32),
    publicKey: currentStake.nodeSignPk,
    follower: { height: snapshot.height, read: async (read) => read(snapshot) },
    stateFile,
    network: "regtest",
    genesisHash: "99".repeat(32),
    getBlockHash: async () => currentTipHash,
    buildAndBroadcast: async () => {
      sendCount += 1;
      return { txid: "aa".repeat(32), fields: { height: snapshot.height } };
    },
    log: (line) => logLines.push(line),
  });

  try {
    await automation.restore({
      network: "regtest",
      genesisHash: "99".repeat(32),
      getBlockHash: async () => currentTipHash,
    });
    assert.equal(automation.status.pendingTxid, null);
    await automation.poll();
    assert.equal(sendCount, 1);
    assert.equal(automation.status.pendingTxid, "aa".repeat(32));
    assert.equal(logLines.length, 1);
    assert.match(logLines[0], /discarded.*DIGEST.*state/i);
    const saved = JSON.parse(await readFile(stateFile, "utf8"));
    assert.equal(saved.network, "regtest");
    assert.equal(saved.genesisHash, "99".repeat(32));
    assert.equal(saved.tipHeight, 300);
    assert.equal(saved.tipHash, currentTipHash);
    assert.equal(saved.pending.txid, "aa".repeat(32));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("pending DIGEST state is discarded when its recorded tip hash is no longer on the chain", async () => {
  const directory = await mkdtemp(join(tmpdir(), "zsat-digest-stale-tip-"));
  const stateFile = join(directory, "digest-state.json");
  const currentTipHash = "88".repeat(32);
  const currentStake = stake();
  const snapshot = {
    height: 300,
    blockRecords: new Map([[300, { hash: currentTipHash }]]),
    nodeLedger: {
      ruleVersions: RULE_VERSIONS,
      stakes: new Map([[currentStake.stakeTxid, currentStake]]),
      latestDigestHeightByStakeTxid: new Map(),
    },
  };
  const logLines = [];
  let sendCount = 0;
  await writeFile(
    stateFile,
    `${JSON.stringify({
      version: 2,
      network: "regtest",
      genesisHash: "99".repeat(32),
      tipHeight: 299,
      tipHash: "77".repeat(32),
      attemptedHeights: [200],
      pending: { height: 200, txid: "66".repeat(32) },
      accepted: null,
    })}\n`,
    { mode: 0o600 },
  );
  const automation = createDigestAutomation({
    secretHex: "01".repeat(32),
    publicKey: currentStake.nodeSignPk,
    follower: { height: snapshot.height, read: async (read) => read(snapshot) },
    stateFile,
    network: "regtest",
    genesisHash: "99".repeat(32),
    getBlockHash: async () => currentTipHash,
    buildAndBroadcast: async () => {
      sendCount += 1;
      return { txid: "aa".repeat(32) };
    },
    log: (line) => logLines.push(line),
  });

  try {
    await automation.restore();
    assert.equal(automation.status.pendingTxid, null);
    await automation.poll();
    assert.equal(sendCount, 1);
    assert.equal(automation.status.pendingTxid, "aa".repeat(32));
    assert.equal(logLines.length, 1);
    const currentState = JSON.parse(await readFile(stateFile, "utf8"));
    currentState.genesisHash = "66".repeat(32);
    await writeFile(stateFile, `${JSON.stringify(currentState)}\n`, { mode: 0o600 });
    const genesisMismatch = createDigestAutomation({
      secretHex: "01".repeat(32),
      publicKey: currentStake.nodeSignPk,
      follower: { height: snapshot.height, read: async (read) => read(snapshot) },
      stateFile,
      network: "regtest",
      genesisHash: "99".repeat(32),
      getBlockHash: async () => currentTipHash,
      buildAndBroadcast: async () => ({ txid: "bb".repeat(32) }),
      log: (line) => logLines.push(line),
    });
    await genesisMismatch.restore();
    assert.equal(genesisMismatch.status.pendingTxid, null);
    assert.equal(logLines.length, 2);

    currentState.network = "signet";
    currentState.genesisHash = "99".repeat(32);
    await writeFile(stateFile, `${JSON.stringify(currentState)}\n`, { mode: 0o600 });
    const networkMismatch = createDigestAutomation({
      secretHex: "01".repeat(32),
      publicKey: currentStake.nodeSignPk,
      follower: { height: snapshot.height, read: async (read) => read(snapshot) },
      stateFile,
      network: "regtest",
      genesisHash: "99".repeat(32),
      getBlockHash: async () => currentTipHash,
      buildAndBroadcast: async () => ({ txid: "bb".repeat(32) }),
      log: (line) => logLines.push(line),
    });
    await networkMismatch.restore();
    assert.equal(networkMismatch.status.pendingTxid, null);
    assert.equal(logLines.length, 3);

    currentState.network = "regtest";
    currentState.tipHeight = 999;
    currentState.tipHash = "77".repeat(32);
    await writeFile(stateFile, `${JSON.stringify(currentState)}\n`, { mode: 0o600 });
    const tipBeyondCurrentHeight = createDigestAutomation({
      secretHex: "01".repeat(32),
      publicKey: currentStake.nodeSignPk,
      follower: { height: snapshot.height, read: async (read) => read(snapshot) },
      stateFile,
      network: "regtest",
      genesisHash: "99".repeat(32),
      getBlockHash: async () => {
        throw Object.assign(new Error("Block height out of range"), { code: -8 });
      },
      buildAndBroadcast: async () => ({ txid: "cc".repeat(32) }),
      log: (line) => logLines.push(line),
    });
    await tipBeyondCurrentHeight.restore();
    assert.equal(tipBeyondCurrentHeight.status.pendingTxid, null);
    assert.equal(logLines.length, 4);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("missing pending transactions with spent inputs clear and resend without an RPC error", async () => {
  const directory = await mkdtemp(join(tmpdir(), "zsat-digest-lost-pending-"));
  const stateFile = join(directory, "digest-state.json");
  const { snapshot } = harness({ stateFile });
  const rpcCalls = [];
  const rpc = {
    async call(method, params) {
      rpcCalls.push({ method, params });
      if (method === "gettxout" && params[0] === "11".repeat(32) && params[2] === false) return null;
      if (method === "gettxout") return { value: "1.0" };
      if (method === "lockunspent") return true;
      throw new Error(`unexpected RPC method ${method}`);
    },
  };
  const digestWallet = createRelayDigestWallet({
    rpc,
    carrierValue: 330n,
    getCarrierKey: async () => ({ secretKey: new Uint8Array(32) }),
    estimateFeeRate: async () => ({ exactSatPerVb: "1" }),
    listSpendableUtxos: async () => [],
    freshChangeScript: async () => "",
    walletInput: () => ({}),
    signWalletInputs: async () => ({}),
    signCarrierInput: () => ({}),
  });
  let sendCount = 0;
  let recoveryCount = 0;
  const settings = {
    secretHex: "01".repeat(32),
    publicKey: "02".repeat(32),
    follower: { height: snapshot.height, read: async (read) => read(snapshot) },
    stateFile,
    network: "regtest",
    genesisHash: "aa".repeat(32),
    getBlockHash: async () => "bb".repeat(32),
    buildAndBroadcast: async () => {
      sendCount += 1;
      return {
        txid: String(sendCount).repeat(64).slice(0, 64),
        commitTxid: "33".repeat(32),
        replacement: {
          fundingRow: { txid: "11".repeat(32), vout: 0 },
          carrierRow: { txid: "22".repeat(32), vout: 1 },
        },
      };
    },
  };

  try {
    const first = createDigestAutomation(settings);
    await first.poll();
    const second = createDigestAutomation({
      ...settings,
      isTransactionKnown: async () => false,
      recoverPendingInputs: async (pending) => {
        recoveryCount += 1;
        return digestWallet.recoverPendingInputs(pending);
      },
    });
    await second.restore();
    await second.poll();

    assert.equal(recoveryCount, 1);
    assert.equal(sendCount, 2);
    assert.equal(second.status.pendingTxid, "2".repeat(64));
    assert.equal(second.status.state, "pending");
    assert.notEqual(second.status.lastError, DIGEST_ERROR_CODES.RPC);
    assert.deepEqual(
      rpcCalls.filter((call) => call.method === "gettxout").map(({ params }) => params[2]),
      [false, true, false, true],
    );
    const saved = JSON.parse(await readFile(stateFile, "utf8"));
    assert.equal(saved.pending.txid, "2".repeat(64));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("pending digest state survives restart in a private file without exposing the carrier key in status", async () => {
  const directory = await mkdtemp(join(tmpdir(), "zsat-digest-state-"));
  const stateFile = join(directory, "digest-state.json");
  let sendCount = 0;
  const settings = {
    secretHex: "01".repeat(32),
    publicKey: "02".repeat(32),
    follower: {
      height: 200,
      read: async (read) =>
        read({
          height: 200,
          blockRecords: new Map([[200, { hash: "bb".repeat(32) }]]),
          nodeLedger: {
            ruleVersions: RULE_VERSIONS,
            stakes: new Map([[stake().stakeTxid, stake()]]),
            latestDigestHeightByStakeTxid: new Map(),
          },
        }),
    },
    stateFile,
    network: "regtest",
    genesisHash: "aa".repeat(32),
    getBlockHash: async () => "bb".repeat(32),
    buildAndBroadcast: async () => {
      sendCount += 1;
      return {
        txid: "77".repeat(32),
        feeRateSatPerVb: 2,
        fields: { stateRoot: "88".repeat(32) },
        replacement: { carrierSecretKeyHex: "99".repeat(32) },
      };
    },
  };
  try {
    const first = createDigestAutomation(settings);
    await first.poll();
    assert.equal(first.status.pendingTxid, "77".repeat(32));
    assert.equal(JSON.stringify(first.status).includes("99".repeat(32)), false);
    const fileInfo = await stat(stateFile);
    assert.equal(fileInfo.mode & 0o777, 0o600);
    const saved = JSON.parse(await readFile(stateFile, "utf8"));
    assert.equal(saved.version, 2);
    assert.equal(saved.network, "regtest");
    assert.equal(saved.genesisHash, "aa".repeat(32));
    assert.equal(saved.tipHeight, 200);
    assert.equal(saved.tipHash, "bb".repeat(32));
    const second = createDigestAutomation(settings);
    await second.restore();
    assert.equal(second.status.pendingTxid, "77".repeat(32));
    await second.poll();
    assert.equal(sendCount, 1);
    assert.equal(second.status.pendingTxid, "77".repeat(32));
    assert.match(await readFile(stateFile, "utf8"), /99{32}/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("relay wallet builds a signed DIGEST carrier draft from locked hot-wallet UTXOs", async () => {
  setWalletNetwork("regtest");
  const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
  const lockCalls = [];
  const rows = [
    {
      txid: "55".repeat(32),
      vout: 0,
      scriptPubKey: `0014${"55".repeat(20)}`,
      amount: "0.02000000",
      spendable: true,
      solvable: true,
    },
    {
      txid: "66".repeat(32),
      vout: 1,
      scriptPubKey: `0014${"66".repeat(20)}`,
      amount: "0.02000000",
      spendable: true,
      solvable: true,
    },
  ];
  const rpc = {
    call: async (method, parameters) => {
      if (method === "estimatesmartfee") return { feerate: "0.00001000" };
      if (method === "listunspent") return rows;
      if (method === "getrawchangeaddress") return "bcrt1qchange";
      if (method === "getaddressinfo") return { scriptPubKey: `0014${"77".repeat(20)}` };
      if (method === "gettxout") {
        const [txid, , includeMempool] = parameters;
        if (txid === "55".repeat(32)) return { value: "0.02" };
        if (txid === "66".repeat(32) && includeMempool === false) return null;
        if (txid === "66".repeat(32)) return null;
      }
      if (method === "lockunspent") {
        lockCalls.push({ unlock: parameters[0], outpoints: parameters[1] });
        return true;
      }
      throw new Error(`unexpected fake RPC method ${method}`);
    },
  };
  const carrierSecretKey = new Uint8Array(32);
  carrierSecretKey[31] = 1;
  const wallet = createBitcoindRelayWallet({
    rpc,
    carrierCommitSats: config.market.carrier_commit_sats,
    getCarrierKey: async () => ({ secretKey: carrierSecretKey }),
  });
  const fields = {
    stakeTxid: "11".repeat(32),
    height: 200,
    stateRoot: "22".repeat(32),
    blockHash: "33".repeat(32),
    running_version: 1,
    signal: { V: 0, H: 0, rule_hash: "00".repeat(32) },
    apiUrl: "https://node.example",
  };
  const nodeSecretHex = "01".padStart(64, "0");
  const signature = signNodeDigest(fields, nodeSecretHex);
  assert.equal(verifyNodeDigest({ ...fields, sig: signature, nodeSignPk: nodeSignPublicKey(nodeSecretHex) }), true);
  const prepared = await wallet.createDigestDraft({
    fields: { ...fields, sig: signature },
    markerScriptHex: config.mint.p2a_marker_script,
    markerSats: config.mint.p2a_marker_sats,
    statusView: { config },
    maxFeeRateSatPerVb: 50,
  });
  assert.equal(prepared.draft.operation, "DIGEST");
  assert.equal(decodeMarketPayloadBrowser(hexBytes(prepared.draft.payloadHex)).type, "DIGEST");
  assert.equal(prepared.feeRateSatPerVb, 1);
  assert.equal(prepared.inputs.length, 2);
  // The DIGEST funding inputs signal replacement (BIP125), so a pending DIGEST can be fee-bumped at the next block;
  // one signalling input per transaction is enough, and the reveal's carrier input stays final.
  const sequences = (psbt) => {
    const transaction = Transaction.fromPSBT(Buffer.from(psbt, "base64"));
    return Array.from({ length: transaction.inputsLength }, (_, index) => transaction.getInput(index).sequence);
  };
  assert.deepEqual(sequences(prepared.draft.commitPsbt), [0xfffffffd]);
  assert.deepEqual(sequences(prepared.draft.revealPsbt), [0xfffffffd, 0xffffffff]);
  assert.equal(lockCalls.length, 1);
  assert.equal(lockCalls[0].unlock, false);
  assert.equal(lockCalls[0].outpoints.length, 2);
  const replacement = await wallet.createDigestDraft({
    fields: { ...fields, sig: signature },
    markerScriptHex: config.mint.p2a_marker_script,
    markerSats: config.mint.p2a_marker_sats,
    statusView: { config },
    maxFeeRateSatPerVb: 50,
    replacement: prepared.replacement,
    minimumFeeRateSatPerVb: prepared.feeRateSatPerVb + 1,
  });
  const replacementPackageMinimumFeeRate =
    (BigInt(prepared.replacement.networkFeeSats) + BigInt(prepared.replacement.commitVsize) * 2n - 1n) /
    BigInt(prepared.replacement.commitVsize);
  assert.equal(
    replacement.feeRateSatPerVb,
    Math.max(prepared.feeRateSatPerVb + 1, Number(replacementPackageMinimumFeeRate)),
  );
  assert.deepEqual(
    replacement.inputs.map(({ txid, vout }) => `${txid}:${vout}`),
    prepared.inputs.map(({ txid, vout }) => `${txid}:${vout}`),
  );
  const confirmedSpend = await wallet.recoverPendingInputs({
    replacement: {
      fundingRow: { txid: "55".repeat(32), vout: 0 },
      carrierRow: { txid: "66".repeat(32), vout: 1 },
    },
  });
  assert.equal(confirmedSpend, true);
  assert.deepEqual(lockCalls.at(-1), {
    unlock: true,
    outpoints: [{ txid: "55".repeat(32), vout: 0 }],
  });
});

test("digest safety margin and key file validation reject out-of-range settings", async () => {
  assert.equal(validateDigestSafetyMargin(24), 24);
  assert.throws(() => validateDigestSafetyMargin(144), /safety margin/);
  const directory = await mkdtemp(join(tmpdir(), "zsat-digest-key-"));
  const keyPath = join(directory, "node.key");
  try {
    await writeFile(keyPath, `${"01".repeat(32)}\n`, { mode: 0o600 });
    assert.equal(await loadNodeSigningSecret(keyPath), "01".repeat(32));
    await chmod(keyPath, 0o644);
    await assert.rejects(loadNodeSigningSecret(keyPath), /permissions/);
    await chmod(keyPath, 0o600);
    await writeFile(keyPath, "not-a-key\n", { mode: 0o600 });
    await assert.rejects(loadNodeSigningSecret(keyPath), /32 bytes/);
    await writeFile(keyPath, ` ${"01".repeat(32)}\n`, { mode: 0o600 });
    await assert.rejects(loadNodeSigningSecret(keyPath), /32 bytes/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a fee bump stopped by the fee cap reports fee_capped with a deadline warning until a bump succeeds", async () => {
  const accepted = new Map([[stake().stakeTxid, 80]]);
  const logs = [];
  let capped = true;
  let sends = 0;
  const { automation, snapshot } = harness({
    accepted,
    log: (message) => logs.push(message),
    send: async ({ replacementOf }) => {
      sends += 1;
      if (replacementOf && capped) return { ...replacementOf, reusedPrevious: true };
      return { txid: `${sends}`.padStart(64, "0"), feeRateSatPerVb: sends };
    },
  });
  await automation.poll();
  assert.equal(automation.status.state, "pending");
  assert.equal(automation.status.deadlineHeight, 224);
  assert.equal(automation.status.blocksUntilDeadline, 24);

  snapshot.height = 201;
  snapshot.blockRecords.set(201, { hash: "cc".repeat(32) });
  await automation.poll();
  assert.equal(automation.status.state, "fee_capped");
  assert.equal(automation.status.lastError, DIGEST_ERROR_CODES.FEE_CAP);
  assert.equal(automation.status.pendingTxid, "1".padStart(64, "0"));
  assert.equal(automation.status.blocksUntilDeadline, 23);
  assert.deepEqual(logs, [
    "WARNING: DIGEST fee bump exceeds the fee cap; the pending DIGEST was rebroadcast unchanged (23 blocks left " +
      "before this node loses its recent DIGEST; raise ZSAT_DIGEST_MAX_FEE_RATE_SAT_VB, or set " +
      "ZSAT_DIGEST_EMERGENCY_MAX_FEE_RATE_SAT_VB for the last ZSAT_DIGEST_EMERGENCY_BLOCKS blocks, to bump it)",
  ]);
  // A later poll at the same tip keeps the capped state instead of reverting to a quiet "pending".
  await automation.poll();
  assert.equal(automation.status.state, "fee_capped");
  assert.equal(sends, 2);

  capped = false;
  snapshot.height = 202;
  snapshot.blockRecords.set(202, { hash: "dd".repeat(32) });
  await automation.poll();
  assert.equal(automation.status.state, "pending");
  assert.equal(automation.status.lastError, null);
  assert.equal(automation.status.pendingTxid, "3".padStart(64, "0"));
  assert.equal(automation.status.blocksUntilDeadline, 22);
});

test("digestFeeCap switches to the emergency cap within the emergency blocks of the deadline", () => {
  const caps = { maxFeeRateSatPerVb: 50, emergencyMaxFeeRateSatPerVb: 200, emergencyBlocks: 6 };
  assert.deepEqual(digestFeeCap({ ...caps, blocksUntilDeadline: 7 }), { feeCapSatPerVb: 50, emergency: false });
  assert.deepEqual(digestFeeCap({ ...caps, blocksUntilDeadline: 6 }), { feeCapSatPerVb: 200, emergency: true });
  assert.deepEqual(digestFeeCap({ ...caps, blocksUntilDeadline: -3 }), { feeCapSatPerVb: 200, emergency: true });
  // No accepted DIGEST yet: no deadline, so no emergency.
  assert.deepEqual(digestFeeCap({ ...caps, blocksUntilDeadline: null }), { feeCapSatPerVb: 50, emergency: false });
  // An emergency cap equal to the normal cap (the default) is off.
  assert.deepEqual(digestFeeCap({ ...caps, emergencyMaxFeeRateSatPerVb: 50, blocksUntilDeadline: 1 }), {
    feeCapSatPerVb: 50,
    emergency: false,
  });
  assert.throws(
    () => validateDigestFeeCaps({ ...caps, emergencyMaxFeeRateSatPerVb: 49 }),
    /no lower than the normal cap/,
  );
  assert.throws(() => validateDigestFeeCaps({ ...caps, emergencyBlocks: 144 }), /from 0 to 143/);
  assert.throws(() => validateDigestFeeCaps({ ...caps, maxFeeRateSatPerVb: 0 }), /positive integer/);
});

test("DIGEST broadcasts get the emergency fee cap near the deadline and report it in status", async () => {
  const accepted = new Map([[stake().stakeTxid, 80]]);
  const logs = [];
  const capsSeen = [];
  let sends = 0;
  const { automation, snapshot } = harness({
    accepted,
    log: (message) => logs.push(message),
    feeCaps: { maxFeeRateSatPerVb: 50, emergencyMaxFeeRateSatPerVb: 200, emergencyBlocks: 6 },
    send: async ({ maxFeeRateSatPerVb }) => {
      sends += 1;
      capsSeen.push(maxFeeRateSatPerVb);
      return { txid: `${sends}`.padStart(64, "0"), feeRateSatPerVb: sends };
    },
  });
  await automation.poll();
  assert.equal(automation.status.blocksUntilDeadline, 24);
  assert.deepEqual([automation.status.feeCapSatPerVb, automation.status.emergencyFeeCap], [50, false]);
  snapshot.height = 218;
  snapshot.blockRecords.set(218, { hash: "ee".repeat(32) });
  await automation.poll();
  assert.equal(automation.status.blocksUntilDeadline, 6);
  assert.deepEqual(capsSeen, [50, 200]);
  assert.deepEqual([automation.status.feeCapSatPerVb, automation.status.emergencyFeeCap], [200, true]);
  assert.deepEqual(logs, [
    "WARNING: 6 blocks before the DIGEST deadline; fee bumps may now reach the emergency cap of 200 sat/vB " +
      "(ZSAT_DIGEST_EMERGENCY_MAX_FEE_RATE_SAT_VB)",
  ]);
});

test("DIGEST fields report running_version 3 and the planned upgrade signal", () => {
  const snapshot = {
    stateRoot: "22".repeat(32),
    blockRecords: new Map([[200, { hash: "33".repeat(32) }]]),
    nodeLedger: { ruleVersions: RULE_VERSIONS, upgradeVoting: { proposals: [] } },
  };
  const plain = digestFieldsForTip({ snapshot, stake: { stakeTxid: "11".repeat(32) }, height: 200, apiUrl: "" });
  assert.equal(plain.running_version, 3);
  assert.deepEqual(plain.signal, { V: 0, H: 0, rule_hash: "00".repeat(32) });
  const signal = { V: 2, H: 2_361, rule_hash: V2_RULE_HASH };
  const signalled = digestFieldsForTip({
    snapshot,
    stake: { stakeTxid: "11".repeat(32) },
    height: 200,
    apiUrl: "",
    upgradeSignal: signal,
  });
  assert.deepEqual(signalled.signal, signal);
  const sig = signNodeDigest(signalled, "01".repeat(32));
  assert.equal(verifyNodeDigest({ ...signalled, sig, nodeSignPk: nodeSignPublicKey("01".repeat(32)) }), true);
});

test("the upgrade signal setting names a lane and an implemented version with its implemented rule hash", () => {
  assert.equal(parseUpgradeSignalSetting(undefined, RULE_VERSIONS), null);
  assert.equal(parseUpgradeSignalSetting("", RULE_VERSIONS), null);
  assert.deepEqual(parseUpgradeSignalSetting(`normal:2:${V2_RULE_HASH.toUpperCase()}`, RULE_VERSIONS), {
    lane: "normal",
    V: 2,
    ruleHash: V2_RULE_HASH,
  });
  assert.deepEqual(parseUpgradeSignalSetting(`Emergency:2:${V2_RULE_HASH}`, RULE_VERSIONS), {
    lane: "emergency",
    V: 2,
    ruleHash: V2_RULE_HASH,
  });
  // The node chooses H: the former V:H:rule_hash form is refused.
  assert.throws(() => parseUpgradeSignalSetting(`2:5000:${V2_RULE_HASH}`, RULE_VERSIONS), { name: "TypeError" });
  assert.throws(() => parseUpgradeSignalSetting(`fast:2:${V2_RULE_HASH}`, RULE_VERSIONS), { name: "TypeError" });
  assert.deepEqual(parseUpgradeSignalSetting(`emergency:3:${V3_RULE_HASH}`, RULE_VERSIONS), {
    lane: "emergency",
    V: 3,
    ruleHash: V3_RULE_HASH,
  });
  assert.throws(() => parseUpgradeSignalSetting(`normal:3:${V2_RULE_HASH}`, RULE_VERSIONS), {
    message: "ZSAT_DIGEST_UPGRADE_SIGNAL rule_hash is not the implemented rule hash of version 3",
  });
  assert.throws(() => parseUpgradeSignalSetting(`normal:4:${V3_RULE_HASH}`, RULE_VERSIONS), {
    message: "ZSAT_DIGEST_UPGRADE_SIGNAL version 4 is not an upgrade this software implements",
  });
  assert.throws(() => parseUpgradeSignalSetting(`normal:1:${V2_RULE_HASH}`, RULE_VERSIONS), {
    message: "ZSAT_DIGEST_UPGRADE_SIGNAL version 1 is not an upgrade this software implements",
  });
  assert.throws(() => parseUpgradeSignalSetting(`normal:2:${"ab".repeat(32)}`, RULE_VERSIONS), {
    message: "ZSAT_DIGEST_UPGRADE_SIGNAL rule_hash is not the implemented rule hash of version 2",
  });
});

test("the planner chooses H per lane, persists the normal H and stops once the tuple is decided", () => {
  const normal = { lane: "normal", V: 2, ruleHash: V2_RULE_HASH };
  const emergency = { lane: "emergency", V: 2, ruleHash: V2_RULE_HASH };
  const own = "a0".repeat(32);
  const empty = { ruleVersions: RULE_VERSIONS, upgradeVoting: { proposals: [] } };
  // Normal: next block 201 + 2,016 + 144 margin; emergency: exactly next block + 288.
  const opening = planUpgradeSignal({ setting: normal, nodeLedger: empty, height: 200, ownStakeTxid: own });
  assert.equal(NORMAL_SIGNAL_H_MARGIN_BLOCKS, 144);
  assert.deepEqual(opening, {
    lane: "normal",
    V: 2,
    state: "opening",
    H: 2_361,
    proposalId: null,
    sendNow: true,
    signal: { V: 2, H: 2_361, rule_hash: V2_RULE_HASH },
  });
  assert.equal(planUpgradeSignal({ setting: emergency, nodeLedger: empty, height: 200 }).H, 489);
  // The persisted normal H is reused while it is still at least next block + 2,016, then replaced.
  const persisted = { lane: "normal", V: 2, ruleHash: V2_RULE_HASH, H: 2_361, sentHeight: 200 };
  assert.equal(planUpgradeSignal({ setting: normal, nodeLedger: empty, height: 300, persisted }).H, 2_361);
  assert.equal(planUpgradeSignal({ setting: normal, nodeLedger: empty, height: 344, persisted }).H, 2_361);
  assert.equal(planUpgradeSignal({ setting: normal, nodeLedger: empty, height: 345, persisted }).H, 2_506);
  // An accepted signal that opened nothing: warn and choose again; the normal lane waits for the regular DIGEST.
  const unbacked = planUpgradeSignal({
    setting: normal,
    nodeLedger: empty,
    height: 210,
    persisted,
    acceptedHeight: 200,
  });
  assert.equal(unbacked.state, "unbacked");
  assert.equal(unbacked.H, 2_371);
  assert.equal(unbacked.sendNow, false);
  assert.match(unbacked.reason, /opened no proposal/);
  const emergencyPersisted = { ...persisted, lane: "emergency", H: 489 };
  const lateEmergency = planUpgradeSignal({
    setting: emergency,
    nodeLedger: empty,
    height: 202,
    persisted: emergencyPersisted,
    acceptedHeight: 200,
  });
  assert.equal(lateEmergency.state, "unbacked");
  assert.equal(lateEmergency.H, 491);
  assert.equal(lateEmergency.sendNow, true);
  // This node's own live proposal is followed; once the tuple is decided the node stops.
  const proposal = {
    id: `normal:2:2361:${V2_RULE_HASH}:201`,
    channel: "normal",
    version: 2,
    activationHeight: 2_361,
    ruleHash: V2_RULE_HASH,
    proposerStakeTxid: own,
    firstSignalHeight: 201,
    windowEndHeight: 1_208,
    status: "SIGNALING",
  };
  const withProposal = { ruleVersions: RULE_VERSIONS, upgradeVoting: { proposals: [proposal] } };
  assert.deepEqual(planUpgradeSignal({ setting: normal, nodeLedger: withProposal, height: 500, ownStakeTxid: own }), {
    lane: "normal",
    V: 2,
    state: "signaling",
    H: 2_361,
    proposalId: proposal.id,
    proposer: "this node",
    sendNow: false,
    signal: { V: 2, H: 2_361, rule_hash: V2_RULE_HASH },
  });
  for (const status of ["LOCKED_IN", "ACTIVE", "FAILED"]) {
    const stopped = planUpgradeSignal({
      setting: normal,
      nodeLedger: {
        ruleVersions: RULE_VERSIONS,
        upgradeVoting: { proposals: [{ ...proposal, status, proposerStakeTxid: "b0".repeat(32) }] },
      },
      height: 1_300,
      ownStakeTxid: own,
    });
    assert.equal(stopped.state, "stopped");
    assert.equal(stopped.signal, null);
    assert.match(stopped.reason, new RegExp(`proposal ${proposal.id} (is ${status}|FAILED)`));
  }
  // This node's own proposal cancelled, or past its window: stop rather than open a duplicate.
  for (const ended of [{ status: "CANCELLED_BY_LOCK" }, { status: "SIGNALING", windowEndHeight: 1_000 }]) {
    const plan = planUpgradeSignal({
      setting: normal,
      nodeLedger: { ruleVersions: RULE_VERSIONS, upgradeVoting: { proposals: [{ ...proposal, ...ended }] } },
      height: 1_100,
      ownStakeTxid: own,
    });
    assert.equal(plan.state, "stopped");
  }
});

test("Fable round 2 hostile cases: foreign far H ignored, full lane backs off, other lanes ignored", () => {
  const START = NETWORK_MINT_PARAMETERS.signet.mintStartHeight;
  const ANCHOR = NETWORK_UPGRADE_PARAMETERS.signet.anchorNodeSignPkHex;
  const GUARDIAN = { mintStartHeight: START, mintSoldOutHeight: null };
  const id = (index) => index.toString(16).padStart(64, "0");
  const ledgerOf = (count) => {
    const stakes = new Map();
    const digests = [];
    for (let index = 0; index < count; index += 1) {
      stakes.set(id(index), {
        stakeTxid: id(index),
        nodeSignPk: index === 0 ? ANCHOR : (index + 1).toString(16).padStart(64, "f"),
        stakedAtHeight: START,
        unstakeRequestedHeight: null,
        unstakeCompleted: false,
        runningVersion: 2,
      });
      digests.push({ stakeTxid: id(index), height: START });
    }
    return {
      stakes,
      params: { digestIntervalBlocks: 144 },
      digests,
      deviantStakeTxids: [],
      firstDigestDivergence: null,
      marketOpenedAtHeight: null,
      marketCandidateSinceHeight: null,
      ruleVersions: RULE_VERSIONS,
      upgradeVoting: createUpgradeVotingState(),
      network: "signet",
    };
  };
  const setting = parseUpgradeSignalSetting(`normal:2:${V2_RULE_HASH}`, RULE_VERSIONS);
  const h = START + 100;

  // 1. A non-anchor stake opens (2, real hash) with H 4,000,000,000: the anchor ignores it, opens its own proposal,
  //    and the anchor's proposal is the one that locks in with a reachable H.
  const hostile = ledgerOf(2);
  observeUpgradeDigest(hostile, {
    stakeTxid: id(1),
    height: h,
    signal: { V: 2, H: 4_000_000_000, rule_hash: V2_RULE_HASH },
  });
  advanceUpgradeVoting(hostile, h, GUARDIAN);
  const plan = planUpgradeSignal({ setting, nodeLedger: hostile, height: h, ownStakeTxid: id(0) });
  assert.equal(plan.state, "opening");
  assert.equal(plan.H, h + 1 + 2_016 + 144);
  assert.match(plan.reason, /H 4000000000 is too far/);
  observeUpgradeDigest(hostile, { stakeTxid: id(0), height: h + 1, signal: plan.signal });
  const following = planUpgradeSignal({ setting, nodeLedger: hostile, height: h + 1, ownStakeTxid: id(0) });
  assert.equal(following.state, "signaling");
  assert.equal(following.proposer, "this node");
  assert.equal(following.H, plan.H);
  for (let height = h + 1; height <= h + 1 + 1_007; height += 1) advanceUpgradeVoting(hostile, height, GUARDIAN);
  const statuses = Object.fromEntries(
    hostile.upgradeVoting.proposals.map((proposal) => [proposal.activationHeight, proposal.status]),
  );
  assert.equal(statuses[plan.H], "LOCKED_IN");
  assert.equal(statuses[4_000_000_000], "FAILED");
  assert.deepEqual(hostile.upgradeRequired, { V: 2, H: plan.H });

  // 2. Eight foreign proposals fill the normal lane: the anchor is blocked and sends nothing extra.
  const full = ledgerOf(10);
  for (let index = 1; index <= 8; index += 1) {
    observeUpgradeDigest(full, {
      stakeTxid: id(index),
      height: h,
      signal: { V: 3, H: 3_000_000_000 + index, rule_hash: "33".repeat(32) },
    });
  }
  advanceUpgradeVoting(full, h, GUARDIAN);
  const blocked = planUpgradeSignal({ setting, nodeLedger: full, height: h, ownStakeTxid: id(0) });
  assert.equal(blocked.state, "blocked");
  assert.equal(blocked.sendNow, false);
  assert.equal(blocked.reason, "the normal lane already has 8 signalling proposals");
  const persisted = { lane: "normal", V: 2, ruleHash: V2_RULE_HASH, H: blocked.H, sentHeight: h };
  const later = planUpgradeSignal({
    setting,
    nodeLedger: full,
    height: h + 5,
    persisted,
    acceptedHeight: h,
    ownStakeTxid: id(0),
  });
  assert.equal(later.state, "blocked");
  assert.equal(later.sendNow, false);

  // 3. A foreign emergency proposal for the same tuple does not stop the anchor's normal-lane signal.
  const otherLane = ledgerOf(2);
  observeUpgradeDigest(otherLane, {
    stakeTxid: id(1),
    height: h,
    signal: { V: 2, H: h + 288, rule_hash: V2_RULE_HASH },
  });
  advanceUpgradeVoting(otherLane, h, GUARDIAN);
  assert.equal(otherLane.upgradeVoting.proposals[0].channel, "emergency");
  assert.equal(planUpgradeSignal({ setting, nodeLedger: otherLane, height: h, ownStakeTxid: id(0) }).state, "opening");

  // A foreign normal proposal with a sane H is followed.
  const sane = ledgerOf(2);
  observeUpgradeDigest(sane, { stakeTxid: id(1), height: h, signal: { V: 2, H: h + 2_100, rule_hash: V2_RULE_HASH } });
  advanceUpgradeVoting(sane, h, GUARDIAN);
  const followForeign = planUpgradeSignal({ setting, nodeLedger: sane, height: h, ownStakeTxid: id(0) });
  assert.equal(followForeign.state, "signaling");
  assert.equal(followForeign.proposer, id(1));
  assert.equal(MAX_FOLLOWED_NORMAL_H_OFFSET, 2_304);
});

test("the automation sends a signalling DIGEST at once, persists its H and reports the plan", async () => {
  const sent = [];
  const logs = [];
  const { automation, snapshot } = harness({
    accepted: new Map([["11".repeat(32), 190]]),
    send: async ({ height, upgradeSignal }) => (sent.push({ height, upgradeSignal }), { txid: "ab".repeat(32) }),
    log: (line) => logs.push(line),
    upgradeSignalSetting: { lane: "normal", V: 2, ruleHash: V2_RULE_HASH },
  });
  snapshot.nodeLedger.upgradeVoting = { proposals: [] };
  // The last DIGEST is only 10 blocks old, but a signal that still has to open its proposal goes out now.
  await automation.poll();
  assert.deepEqual(sent, [{ height: 200, upgradeSignal: { V: 2, H: 2_361, rule_hash: V2_RULE_HASH } }]);
  assert.deepEqual(automation.status.upgradeSignal, {
    lane: "normal",
    V: 2,
    state: "opening",
    H: 2_361,
    proposalId: null,
  });
  assert.match(logs.join("\n"), /no SIGNALING proposal of this node yet; the next DIGEST opens one with H 2361/);
});

test("a DIGEST header carries the rule version active at the next block", () => {
  const proposal = { status: "LOCKED_IN", version: 2, activationHeight: 300, ruleHash: V2_RULE_HASH };
  const snapshot = { nodeLedger: { ruleVersions: RULE_VERSIONS, upgradeVoting: { proposals: [proposal] } } };
  assert.equal(digestPayloadRuleVersion(snapshot, 298), 1);
  assert.equal(digestPayloadRuleVersion(snapshot, 299), 2);
  assert.equal(
    digestPayloadRuleVersion({ nodeLedger: { ruleVersions: RULE_VERSIONS, upgradeVoting: { proposals: [] } } }, 299),
    1,
  );
  // Another rule set under version 2 is not this software's version 2.
  const other = {
    nodeLedger: {
      ruleVersions: RULE_VERSIONS,
      upgradeVoting: { proposals: [{ ...proposal, ruleHash: "ab".repeat(32) }] },
    },
  };
  assert.equal(digestPayloadRuleVersion(other, 299), 1);
});

test("an OUTDATED node stops sending DIGESTs and says so once", async () => {
  const sent = [];
  const logs = [];
  const { automation, snapshot } = harness({
    send: async ({ height }) => (sent.push(height), { txid: "ab".repeat(32) }),
    log: (line) => logs.push(line),
  });
  // An unknown version 3 activates at the next block (height 201).
  snapshot.nodeLedger.upgradeVoting = {
    proposals: [{ status: "LOCKED_IN", version: 3, activationHeight: 201, ruleHash: "33".repeat(32) }],
  };
  await automation.poll();
  await automation.poll();
  assert.deepEqual(sent, []);
  assert.equal(automation.status.state, "outdated");
  assert.deepEqual(
    logs.filter((line) => line.includes("outdated")),
    ["this node runs outdated rules: automatic DIGEST stopped; upgrade the node software"],
  );
  // This release's own version 2 never stops it.
  snapshot.nodeLedger.upgradeVoting.proposals = [
    { status: "LOCKED_IN", version: 2, activationHeight: 201, ruleHash: V2_RULE_HASH },
  ];
  await automation.poll();
  assert.deepEqual(sent, [200]);
});

test("R1: a foreign emergency proposal failing mid-window does not stop the anchor's normal proposal", () => {
  const START = NETWORK_MINT_PARAMETERS.signet.mintStartHeight;
  const ANCHOR = NETWORK_UPGRADE_PARAMETERS.signet.anchorNodeSignPkHex;
  const GUARDIAN = { mintStartHeight: START, mintSoldOutHeight: null };
  const id = (index) => index.toString(16).padStart(64, "0");
  const NO_SIGNAL = { V: 0, H: 0, rule_hash: "00".repeat(32) };
  const setting = parseUpgradeSignalSetting(`normal:2:${V2_RULE_HASH}`, RULE_VERSIONS);
  const ledger = {
    ruleVersions: RULE_VERSIONS,
    stakes: new Map(
      [0, 1].map((index) => [
        id(index),
        {
          stakeTxid: id(index),
          nodeSignPk: index === 0 ? ANCHOR : "ff".repeat(32),
          stakedAtHeight: START,
          unstakeRequestedHeight: null,
          unstakeCompleted: false,
          runningVersion: 2,
        },
      ]),
    ),
    params: { digestIntervalBlocks: 144 },
    digests: [0, 1].map((index) => ({ stakeTxid: id(index), height: START })),
    deviantStakeTxids: [],
    firstDigestDivergence: null,
    marketOpenedAtHeight: null,
    marketCandidateSinceHeight: null,
    upgradeVoting: createUpgradeVotingState(),
    network: "signet",
  };
  const h = START + 100;
  const first = planUpgradeSignal({ setting, nodeLedger: ledger, height: h - 1, ownStakeTxid: id(0) });
  const states = [];
  // The anchor opens its normal proposal at h and sends a DIGEST every 120 blocks from the planner; 300 blocks into its
  // window a foreign stake signals an emergency proposal for the same (V, rule_hash), which fails 144 blocks later.
  for (let height = h; height <= h + 1_007; height += 1) {
    if (height === h) {
      observeUpgradeDigest(ledger, { stakeTxid: id(0), height, signal: first.signal });
    } else if ((height - h) % 120 === 0) {
      const plan = planUpgradeSignal({ setting, nodeLedger: ledger, height: height - 1, ownStakeTxid: id(0) });
      states.push(plan.state);
      observeUpgradeDigest(ledger, { stakeTxid: id(0), height, signal: plan.signal ?? NO_SIGNAL });
    }
    if (height === h + 300) {
      observeUpgradeDigest(ledger, {
        stakeTxid: id(1),
        height,
        signal: { V: 2, H: height + 288, rule_hash: V2_RULE_HASH },
      });
    }
    advanceUpgradeVoting(ledger, height, GUARDIAN);
  }
  assert.deepEqual(states, Array(8).fill("signaling"));
  assert.deepEqual(
    ledger.upgradeVoting.proposals.map((proposal) => [proposal.channel, proposal.status]),
    [
      ["normal", "LOCKED_IN"],
      ["emergency", "FAILED"],
    ],
  );
  assert.deepEqual(ledger.upgradeRequired, { V: 2, H: first.H });
  // With nothing live left, the failed tuple stops the planner as before.
  const afterLock = planUpgradeSignal({ setting, nodeLedger: ledger, height: h + 1_008, ownStakeTxid: id(0) });
  assert.equal(afterLock.state, "stopped");
});

test("R3: emergency retries at once are bounded, and following a foreign proposal is logged as a warning", async () => {
  const emergency = { lane: "emergency", V: 2, ruleHash: V2_RULE_HASH };
  const empty = { ruleVersions: RULE_VERSIONS, upgradeVoting: { proposals: [] } };
  const persisted = (retries) => ({
    lane: "emergency",
    V: 2,
    ruleHash: V2_RULE_HASH,
    H: 489,
    sentHeight: 200,
    retries,
  });
  assert.equal(MAX_IMMEDIATE_EMERGENCY_SIGNAL_RETRIES, 6);
  const plan = (retries) =>
    planUpgradeSignal({
      setting: emergency,
      nodeLedger: empty,
      height: 202,
      persisted: persisted(retries),
      acceptedHeight: 200,
    });
  assert.equal(plan(0).sendNow, true);
  assert.equal(plan(5).sendNow, true);
  assert.equal(plan(6).state, "unbacked");
  assert.equal(plan(6).sendNow, false);

  const logs = [];
  const foreign = "b0".repeat(32);
  const { automation, snapshot } = harness({
    accepted: new Map([["11".repeat(32), 190]]),
    log: (line) => logs.push(line),
    upgradeSignalSetting: { lane: "normal", V: 2, ruleHash: V2_RULE_HASH },
  });
  snapshot.nodeLedger.upgradeVoting = {
    proposals: [
      {
        id: `normal:2:2300:${V2_RULE_HASH}:195`,
        channel: "normal",
        version: 2,
        activationHeight: 2_300,
        ruleHash: V2_RULE_HASH,
        proposerStakeTxid: foreign,
        firstSignalHeight: 195,
        windowEndHeight: 1_202,
        status: "SIGNALING",
      },
    ],
  };
  await automation.poll();
  assert.equal(automation.status.upgradeSignal.state, "signaling");
  assert.match(
    logs.join("\n"),
    new RegExp(`WARNING: upgrade signal normal V=2 follows proposal .* opened by stake ${foreign}`),
  );
});

test("round 4: the emergency retry count survives replacement broadcasts and restarts only with a proposal", () => {
  const signal = (H) => ({ V: 2, H, rule_hash: V2_RULE_HASH });
  const plan = (state, H) => ({ lane: "emergency", V: 2, state, signal: signal(H) });
  let persisted = nextPersistedUpgradeSignal(null, plan("opening", 489), 200);
  assert.equal(persisted.retries, 0);
  // Late confirmations: each unbacked attempt counts, and an opening-state replacement in between keeps the count.
  persisted = nextPersistedUpgradeSignal(persisted, plan("unbacked", 491), 202);
  persisted = nextPersistedUpgradeSignal(persisted, plan("opening", 492), 203);
  persisted = nextPersistedUpgradeSignal(persisted, plan("unbacked", 494), 205);
  assert.deepEqual(persisted, {
    lane: "emergency",
    V: 2,
    ruleHash: V2_RULE_HASH,
    H: 494,
    sentHeight: 205,
    retries: 2,
  });
  // Six unbacked attempts reach the bound even with replacements in between.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    persisted = nextPersistedUpgradeSignal(persisted, plan("opening", 500 + attempt), 210 + attempt);
    persisted = nextPersistedUpgradeSignal(persisted, plan("unbacked", 520 + attempt), 230 + attempt);
  }
  assert.equal(persisted.retries, 6);
  const bounded = planUpgradeSignal({
    setting: { lane: "emergency", V: 2, ruleHash: V2_RULE_HASH },
    nodeLedger: { ruleVersions: RULE_VERSIONS, upgradeVoting: { proposals: [] } },
    height: 240,
    persisted,
    acceptedHeight: 233,
  });
  assert.equal(bounded.state, "unbacked");
  assert.equal(bounded.sendNow, false);
  // A different setting starts from zero.
  assert.equal(nextPersistedUpgradeSignal(persisted, { ...plan("opening", 600), lane: "normal" }, 250).retries, 0);
});
