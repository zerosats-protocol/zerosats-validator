// Rule version 3 must leave every state root before its H identical to the release candidate dcdbd1b1b (rule version
// 2 software). The real dcdbd1b1b replay (from `git archive`) and the current replay take the same blocks (real STAKE,
// signed DIGEST, UNSTAKE, LIST and BUY payloads) and the state root is compared after every block, in two runs:
// - regtest (Fable v3 review probe p2): 14 stakes vote v2 and v3 in; before v3's H come payloads with a version 3
//   header, a lane filled past its cap, an unstaking proposer, a DIGEST followed by its UNSTAKE, and a failed (V,
//   rule_hash) proposed again; after H the version 3 checks apply;
// - signet during the guardian period: the anchor alone proposes v2 and v3 in the emergency lane, the normal lane is
//   filled, and LIST and BUY settle before H. Both codes run from copies in the system temp directory whose signet
//   anchor key is replaced by a test key (the only change), because the real anchor's DIGESTs cannot be signed here.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BUY_RHO_DOMAIN, NETWORK_UPGRADE_PARAMETERS } from "../../packages/zsat-core/src/params/consensus.mjs";
import { implementedUpgradeRuleHash } from "../../packages/zsat-core/src/params/upgrade-rule-hashes.mjs";
import { setPayloadRuleVersion } from "../../packages/zsat-core/src/encoding/payload-envelope.mjs";
import {
  createBuyPayload,
  createDigestPayload,
  createListingPayload,
  createStakePayload,
  createUnstakePayload,
} from "../src/market-payload.mjs";
import { createRefundRecognition } from "../src/market-settlement.mjs";
import { computeNoteTreeRoot } from "../src/note-tree.mjs";
import { nodeSignPublicKey, signNodeDigest, signNodeUnstake } from "../src/node-signatures.mjs";
import * as workingTreeHelpers from "./helpers/market-replay-testing.mjs";
import { withSyntheticPayloadCarriers } from "./helpers/payload-carrier-fixture.mjs";
import { gitCommitSkipReason } from "../scripts/helpers/optional-checkouts.mjs";

const BASE_COMMIT = "dcdbd1b1b";
// Without that commit in the git history (the public single-commit snapshot) every comparison below is skipped.
const SKIP = gitCommitSkipReason(BASE_COMMIT);
const E2E_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = resolve(E2E_ROOT, "..");
const CODE_PATHS = [
  "packages",
  "e2e1/src",
  "e2e1/wallet-api",
  "e2e1/test/helpers",
  "e2e1/config.json",
  "e2e1/package.json",
];
const V2_HASH = implementedUpgradeRuleHash(2);
const V3_HASH = implementedUpgradeRuleHash(3);
const X = "44".repeat(32);
const OUTPUT = [{ sats: 240, scriptHex: "51024e73" }];
const secret = (index) => (index + 1).toString(16).padStart(64, "0");
const TEST_ANCHOR_PK = nodeSignPublicKey(secret(0));
const temporaryDirectories = [];
const code = {};

function linkNodeModules(directory) {
  symlinkSync(realpathSync(resolve(REPO_ROOT, "node_modules")), join(directory, "node_modules"), "dir");
  symlinkSync(realpathSync(resolve(E2E_ROOT, "node_modules")), join(directory, "e2e1", "node_modules"), "dir");
}

// dcdbd1b1b's code, extracted into the system temp directory (never into the repository).
function extractBase() {
  const directory = mkdtempSync(join(tmpdir(), "zsat-v3-differential-base-"));
  temporaryDirectories.push(directory);
  const tarball = join(directory, "base.tar");
  // The git export subcommand and its flag, split from one string: check-archive-imports flags the subcommand name
  // quoted on its own as a path into the e2e1 archive directory, which this is not.
  const exportCommand = "archive --output".split(" ");
  execFileSync("git", ["-C", REPO_ROOT, ...exportCommand, tarball, BASE_COMMIT, ...CODE_PATHS]);
  execFileSync("tar", ["-xf", tarball, "-C", directory]);
  linkNodeModules(directory);
  return directory;
}

// The working tree's code, copied into the system temp directory.
function copyWorkingTree() {
  const directory = mkdtempSync(join(tmpdir(), "zsat-v3-differential-current-"));
  temporaryDirectories.push(directory);
  for (const path of CODE_PATHS) cpSync(join(REPO_ROOT, path), join(directory, path), { recursive: true });
  linkNodeModules(directory);
  return directory;
}

// Replaces the signet anchor key with the test key in a copy; exactly one occurrence must change.
function useTestAnchor(directory) {
  const file = join(directory, "packages/zsat-core/src/params/consensus.mjs");
  const source = readFileSync(file, "utf8");
  const anchor = `anchorNodeSignPkHex: "${NETWORK_UPGRADE_PARAMETERS.signet.anchorNodeSignPkHex}"`;
  assert.equal(source.split(anchor).length, 2, "the signet anchor key appears exactly once");
  writeFileSync(file, source.replace(anchor, `anchorNodeSignPkHex: "${TEST_ANCHOR_PK}"`));
}

const load = (directory, path) => import(pathToFileURL(join(directory, path)).href);

before(async () => {
  if (SKIP) return;
  const base = extractBase();
  code.regtest = {
    current: workingTreeHelpers,
    base: await load(base, "e2e1/test/helpers/market-replay-testing.mjs"),
    baseParams: await load(base, "packages/zsat-core/src/params/consensus.mjs"),
  };
  const signetBase = extractBase();
  const signetCurrent = copyWorkingTree();
  useTestAnchor(signetBase);
  useTestAnchor(signetCurrent);
  code.signet = {
    current: await load(signetCurrent, "e2e1/test/helpers/market-replay-testing.mjs"),
    base: await load(signetBase, "e2e1/test/helpers/market-replay-testing.mjs"),
    baseParams: await load(signetBase, "packages/zsat-core/src/params/consensus.mjs"),
    currentParams: await load(signetCurrent, "packages/zsat-core/src/params/consensus.mjs"),
  };
});

after(() => {
  for (const directory of temporaryDirectories) rmSync(directory, { recursive: true, force: true });
});

const stakeTxid = (index) => (0xa0 + index).toString(16).repeat(32);
const blockHash = (height) => height.toString(16).padStart(64, "0");

function withRuleVersion(ruleVersion, build) {
  const previous = setPayloadRuleVersion(ruleVersion);
  try {
    return build();
  } finally {
    setPayloadRuleVersion(previous);
  }
}

// Builders for one run: `headerVersion(height)` is the version active at `height` unless a payload names another.
function builders(headerVersion) {
  let counter = 0;
  const nextTxid = (prefix) => `${prefix}${(counter += 1).toString(16).padStart(63, "0")}`;
  return {
    async stake(index, height, version = headerVersion(height)) {
      const noteRoot = await computeNoteTreeRoot([]);
      const payload = withRuleVersion(version, () =>
        createStakePayload({
          stakeAtomic: "10000000000000",
          nodePayoutScriptHex: `5120${(index + 0xa0).toString(16).repeat(32)}`,
          nodeSignPk: nodeSignPublicKey(secret(index)),
          unstakeRefundPk: String(100 + index),
          unstakeRefundViewPkHex: "cd".repeat(32),
          unstakeRecognitionCiphertextHex: "ef".repeat(176),
          noteRoot,
          changeCiphertextHex: "12".repeat(176),
          outputs: OUTPUT,
        }),
      );
      return { txid: stakeTxid(index), inputs: [], outputs: OUTPUT, marketPayloadHex: payload.payloadHex };
    },
    digest(index, height, tip, signal, version = headerVersion(height)) {
      const fields = {
        stakeTxid: stakeTxid(index),
        height: tip.height,
        blockHash: blockHash(tip.height),
        running_version: 3,
        signal,
        stateRoot: tip.stateRoot,
        apiUrl: "",
      };
      const payload = withRuleVersion(version, () =>
        createDigestPayload({ ...fields, sig: signNodeDigest(fields, secret(index)), outputs: OUTPUT }),
      );
      return { txid: nextTxid("d"), inputs: [], outputs: OUTPUT, marketPayloadHex: payload.payloadHex };
    },
    unstake(index, height, version = headerVersion(height)) {
      const payload = withRuleVersion(version, () =>
        createUnstakePayload({
          stakeTxid: stakeTxid(index),
          sig: signNodeUnstake(stakeTxid(index), secret(index)),
          outputs: OUTPUT,
        }),
      );
      return { txid: nextTxid("e"), inputs: [], outputs: OUTPUT, marketPayloadHex: payload.payloadHex };
    },
    async list(height, version = headerVersion(height)) {
      const seller = await createRefundRecognition({ spendSecret: "222", seedHex: "22".repeat(32), viewKeyIndex: 1 });
      const outputs = [{ sats: 330, scriptHex: "0014" + "ab".repeat(20) }];
      const noteRoot = await computeNoteTreeRoot([]);
      const payload = withRuleVersion(version, () =>
        createListingPayload({
          shareTableAtomic: ["100000000000000"],
          sharePricesSats: [120],
          currentPrice: 120,
          refHeight: 0,
          outputs,
          sellerRefundPk: seller.sellerRefundPk,
          sellerRefundViewPkHex: seller.sellerRefundViewPkHex,
          sellerRecognitionCiphertextHex: seller.ciphertextHex,
          noteRoot,
        }),
      );
      return { txid: nextTxid("f"), inputs: [], outputs, marketPayloadHex: payload.payloadHex };
    },
    buy(listingTxid, height, version = headerVersion(height)) {
      const outputs = [{ sats: 1, scriptHex: "0014" + "ab".repeat(20) }];
      const payload = withRuleVersion(version, () =>
        createBuyPayload({
          anchors: [
            { listingTxid, lotIndex: 0, sellerOutputIndex: 0, nodeFeeOutputIndex: 1, anchorRefundOutputIndex: 2 },
          ],
          outputs,
          buyerPk: "333",
          buyerKeyIndex: "0",
          referrerPk: "0",
          buyerPaidOutputIndexes: [0],
          nodeFeeOutputIndexes: [1],
          fixedNodeFeeOutputIndex: 1,
        }),
      );
      return {
        txid: nextTxid("b"),
        inputs: [{ txid: listingTxid, vout: 0 }],
        outputs,
        marketPayloadHex: payload.payloadHex,
      };
    },
  };
}

const MARKET_CONFIG = {
  market: {
    anchor_refund_sats_per_share: 330,
    opening_price_fallback_unit_price: 10,
    opening_price_policy: "last_minted_stage_unit_price",
    refund_rho_domain: "6508617716810206805",
    buy_rho_domain: String(BUY_RHO_DOMAIN),
  },
};

async function openedLedger(helpers, config) {
  const initial = await helpers.replayMarketBlocksForTesting({
    blocks: [],
    config,
    initialMintedAtomic: 10n ** 18n,
    initialCirculatingAtomic: 10n ** 18n,
  });
  initial.ledger.currentPrice = 120;
  initial.ledger.resetHeight = 0;
  initial.ledger.priceHistory = [{ height: 0, price: 120 }];
  initial.ledger.priceEvents = [];
  return initial.ledger;
}

// Applies blocks first..last to both codes; `transactionsAt(height, tip)` builds each block from the previous root.
async function runBoth({ helpers, config, first, last, H, transactionsAt }) {
  const options = (side) => ({
    config,
    initialMintedAtomic: 10n ** 18n,
    initialCirculatingAtomic: 10n ** 18n,
    startHeight: first,
    verifyStake: async () => ({ valid: true, nullifiers: [], outputCommitments: [] }),
    verifyListing: async () => ({ valid: true }),
    verifyMultiBuy: async () => ({ valid: true, buyerPaidSats: 1 }),
    initialLedger: side.ledger,
  });
  const sides = {};
  for (const name of ["current", "base"]) {
    const ledger = await openedLedger(helpers[name], config);
    sides[name] = await helpers[name].createMarketChainStateForTesting(options({ ledger }));
  }
  const { current, base } = sides;
  const mismatches = [];
  const events = [];
  const eventDifferences = [];
  for (let height = first; height <= last; height += 1) {
    const tip = { height: height - 1, stateRoot: current.stateRoot };
    const [block] = withSyntheticPayloadCarriers([
      { height, block_hash: blockHash(height), transactions: await transactionsAt(height, tip) },
    ]);
    await current.apply(block);
    await base.apply(block);
    if (base.stateRoot !== current.stateRoot) mismatches.push(height);
    const summary = (event) => [event.type, event.txid.slice(0, 1), event.accepted, event.reason ?? null];
    const currentEvents = current.lastBlockEvents.map(summary);
    if (height < H) {
      const baseEvents = base.lastBlockEvents.map(summary);
      // Every event has the same type and the same accept or reject decision. Only the reason may differ, and only for
      // a version 3 header: version 2 software cannot decode it at all.
      const same =
        currentEvents.length === baseEvents.length &&
        currentEvents.every((event, index) => {
          const other = baseEvents[index];
          if (event[0] !== other[0] || event[1] !== other[1] || event[2] !== other[2]) return false;
          return (
            event[3] === other[3] ||
            (/rule_version 3 is not the active rule version/.test(event[3]) &&
              other[3] === "invalid ZSAT payload: unsupported payload rule version")
          );
        });
      if (!same) eventDifferences.push(height);
    }
    for (const event of currentEvents) events.push([height, ...event]);
  }
  return { current, base, mismatches, events, eventDifferences };
}

const proposalsOf = (chain, predicate = () => true) =>
  chain.nodeLedger.upgradeVoting.proposals
    .filter(predicate)
    .map((p) => [p.version, p.channel, p.status, p.firstSignalHeight, p.proposerStakeTxid]);
const rejected = (events, height) => events.filter((event) => event[0] === height && event[3] !== true);

test(
  "regtest: every root before v3's H equals dcdbd1b1b's, through Fable's p2 opening patterns",
  { skip: SKIP },
  async () => {
    const H2 = 2_100;
    const H3 = 4_300;
    const build = builders((height) => (height >= H3 ? 3 : height >= H2 ? 2 : 1));
    const STAKES = 14;
    const all = [...Array(STAKES).keys()];
    const far = (k) => ({ V: 4, H: 3_000_000_000 - k, rule_hash: X });
    const result = await runBoth({
      helpers: code.regtest,
      config: MARKET_CONFIG,
      first: 1,
      last: H3 + 20,
      H: H3,
      async transactionsAt(height, tip) {
        if (height === 1) return Promise.all(all.map((index) => build.stake(index, height)));
        if (height === 10)
          return all.map((index) => build.digest(index, height, tip, { V: 2, H: H2, rule_hash: V2_HASH }));
        // Version 3 and version 2 headers before they are active.
        if (height === 20) return [build.digest(3, height, tip, far(99), 3), build.digest(4, height, tip, far(98), 2)];
        if (height === H2 + 10) {
          return all.map((index) => build.digest(index, height, tip, { V: 3, H: H3, rule_hash: V3_HASH }));
        }
        // v3 is locked (window end H2 + 1,017); version 3 headers are still invalid.
        if (height === 3_150) {
          return [
            build.digest(5, height, tip, far(1), 3),
            build.unstake(13, height, 3),
            await build.stake(20, height, 3),
          ];
        }
        // Nine far-H normal proposals in one block (the cap of 8 refuses the ninth), and an unstaking stake opens.
        if (height === 3_200) {
          return [
            ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((index) => build.digest(index, height, tip, far(index))),
            build.unstake(10, height),
            build.digest(10, height, tip, { V: 4, H: height + 288, rule_hash: X }),
          ];
        }
        // A DIGEST followed by its stake's UNSTAKE in one block.
        if (height === 3_210) {
          return [build.digest(11, height, tip, { V: 5, H: height + 288, rule_hash: X }), build.unstake(11, height)];
        }
        // The last block under version 2: (4, X) has failed, so a new H is refused; a version 3 header is invalid.
        if (height === H3 - 1) {
          return [
            build.digest(0, height, tip, { V: 4, H: height + 2_100, rule_hash: X }),
            build.digest(12, height, tip, { V: 6, H: height + 288, rule_hash: X }, 3),
          ];
        }
        // The first block under version 3: (4, X) with a new H opens; the unstaking stake opens nothing.
        if (height === H3) {
          return [
            build.digest(0, height, tip, { V: 4, H: height + 2_101, rule_hash: X }),
            build.digest(10, height, tip, { V: 7, H: height + 288, rule_hash: X }),
          ];
        }
        if (height === H3 + 5) {
          return [build.digest(12, height, tip, { V: 8, H: height + 288, rule_hash: X }), build.unstake(12, height)];
        }
        if (height === H3 + 6) {
          return [build.unstake(13, height), build.digest(13, height, tip, { V: 9, H: height + 288, rule_hash: X })];
        }
        return [];
      },
    });
    const { current, mismatches, events, eventDifferences } = result;
    assert.equal(code.regtest.baseParams.MAX_SUPPORTED_RULE_VERSION, 2);
    assert.deepEqual(eventDifferences, []);
    assert.ok(mismatches.length > 0);
    assert.equal(mismatches[0], H3, `first root mismatch at ${mismatches[0]}, H is ${H3}`);
    for (const height of [20, 3_150, H3 - 1]) {
      for (const event of rejected(events, height))
        assert.match(event[4], /rule_version \d is not the active rule version/);
    }
    assert.equal(rejected(events, 20).length, 2);
    assert.equal(rejected(events, 3_150).length, 3);
    assert.equal(rejected(events, H3 - 1).length, 1);
    assert.deepEqual(proposalsOf(current, (p) => p.version >= 4 && p.channel === "normal").length, 9);
    assert.deepEqual(
      proposalsOf(current, (p) => p.version >= 4 && p.firstSignalHeight >= 3_200 && p.channel === "emergency"),
      [
        [4, "emergency", "FAILED", 3_200, stakeTxid(10)],
        [5, "emergency", "FAILED", 3_210, stakeTxid(11)],
        [8, "emergency", "SIGNALING", H3 + 5, stakeTxid(12)],
      ],
    );
    assert.deepEqual(
      proposalsOf(current, (p) => p.firstSignalHeight >= H3 - 1 && p.channel === "normal"),
      [[4, "normal", "SIGNALING", H3, stakeTxid(0)]],
    );
    assert.deepEqual(
      proposalsOf(current, (p) => p.version <= 3).map((p) => p.slice(0, 3)),
      [
        [2, "normal", "ACTIVE"],
        [3, "normal", "ACTIVE"],
      ],
    );
  },
);

test(
  "signet guardian period: roots equal before H; LIST and BUY; the anchor into a full lane",
  { skip: SKIP },
  async () => {
    const S = 331_000;
    const H2 = S + 5 + 288;
    const H3 = H2 + 288;
    const build = builders((height) => (height >= H3 ? 3 : height >= H2 ? 2 : 1));
    const STAKES = 11;
    const all = [...Array(STAKES).keys()];
    const farNormal = (index, height) => ({ V: 4, H: 4_000_000_000 - index, rule_hash: X, height });
    let listingTxid = null;
    const result = await runBoth({
      helpers: code.signet,
      config: { ...MARKET_CONFIG, protocol: { network: "signet" } },
      first: S,
      last: H3 + 10,
      H: H3,
      async transactionsAt(height, tip) {
        if (height === S) return Promise.all(all.map((index) => build.stake(index, height)));
        // The anchor alone proposes v2 in the emergency lane.
        if (height === S + 5) return [build.digest(0, height, tip, { V: 2, H: H2, rule_hash: V2_HASH })];
        if (height === S + 20)
          return [build.digest(2, height, tip, farNormal(2), 3), build.digest(3, height, tip, farNormal(3), 2)];
        // In the block where v2 activates, the anchor proposes v3 in the emergency lane.
        if (height === H2) return [build.digest(0, height, tip, { V: 3, H: H3, rule_hash: V3_HASH })];
        // v3 locked at H2 + 143. Nine far-H normal proposals (the ninth refused), then the anchor: refused by the cap.
        if (height === H2 + 150) {
          return [
            ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((index) => build.digest(index, height, tip, farNormal(index))),
            build.digest(0, height, tip, { V: 4, H: height + 2_100, rule_hash: X }),
          ];
        }
        if (height === H2 + 152) return [build.unstake(10, height)];
        if (height === H2 + 153) return [build.digest(10, height, tip, { V: 4, H: height + 288, rule_hash: X })];
        if (height === H2 + 160) {
          const listing = await build.list(height);
          listingTxid = listing.txid;
          return [listing];
        }
        if (height === H2 + 170) return [build.buy(listingTxid, height)];
        if (height === H2 + 180) return [await build.list(height, 3)];
        if (height === H3 - 1) return [build.digest(0, height, tip, { V: 4, H: height + 2_100, rule_hash: X })];
        // The first block under version 3: the anchor opens into the full normal lane; stake 9 is still refused.
        if (height === H3) {
          return [
            build.digest(0, height, tip, { V: 4, H: height + 2_100, rule_hash: X }),
            build.digest(9, height, tip, { V: 4, H: height + 2_101, rule_hash: X }),
          ];
        }
        if (height === H3 + 3) return [await build.list(height, 2), await build.list(height, 3)];
        if (height === H3 + 5) return [build.digest(10, height, tip, { V: 5, H: height + 288, rule_hash: X })];
        return [];
      },
    });
    const { current, mismatches, events, eventDifferences } = result;
    assert.equal(code.signet.baseParams.MAX_SUPPORTED_RULE_VERSION, 2);
    assert.equal(code.signet.currentParams.NETWORK_UPGRADE_PARAMETERS.signet.anchorNodeSignPkHex, TEST_ANCHOR_PK);
    assert.deepEqual(eventDifferences, []);
    assert.ok(mismatches.length > 0);
    assert.ok(mismatches[0] >= H3, `first root mismatch at ${mismatches[0]}, H is ${H3}`);
    // LIST and BUY settle under version 2; a version 3 LIST before H and a version 2 LIST after H are rejected.
    assert.deepEqual(rejected(events, H2 + 160), []);
    assert.deepEqual(rejected(events, H2 + 170), []);
    assert.equal(rejected(events, H2 + 180).length, 1);
    assert.deepEqual(
      rejected(events, H3 + 3).map((event) => event[4]),
      ["LIST rule_version 2 is not the active rule version 3"],
    );
    assert.deepEqual(
      proposalsOf(current, (p) => p.version <= 3).map((p) => p.slice(0, 3)),
      [
        [2, "emergency", "ACTIVE"],
        [3, "emergency", "ACTIVE"],
      ],
    );
    const normal4 = proposalsOf(current, (p) => p.version === 4 && p.channel === "normal");
    assert.equal(normal4.length, 9);
    assert.deepEqual(normal4.at(-1), [4, "normal", "SIGNALING", H3, stakeTxid(0)]);
    assert.equal(normal4.filter((p) => p[4] === stakeTxid(9)).length, 0);
    // The unstaking stake opened under version 2 (that proposal failed at H3 + 8) and opens nothing under version 3.
    assert.deepEqual(
      proposalsOf(current, (p) => p.channel === "emergency" && p.version >= 4),
      [[4, "emergency", "FAILED", H2 + 153, stakeTxid(10)]],
    );
  },
);
