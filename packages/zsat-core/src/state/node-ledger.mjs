import { Bytes } from "../encoding/bytes.mjs";
import {
  BN254_SCALAR_MODULUS,
  GENESIS_RULE_VERSION,
  NETWORK_MARKET_PARAMETERS,
  assertSupportedNetwork,
  minimumStakeAtomicForRuleVersion,
} from "../params/consensus.mjs";
import { ruleVersionTableError } from "../params/rule-version-table-error.mjs";
import { asBigInt } from "./node-eligibility.mjs";
const FIELD = BN254_SCALAR_MODULUS;
import { deriveMarketNote } from "../rules/market-note.mjs";
import {
  STATUS_DIGEST_INTERVAL_BLOCKS,
  UNSTAKE_DELAY_BLOCKS,
  UNSTAKE_RHO_DOMAIN,
  VOUCHER_SETTLEMENT_PERIOD_BLOCKS,
} from "../params/consensus.mjs";
import { ruleVersionsFor } from "../params/rule-versions.mjs";
import { assertMarketConfigMatchesConsensus, assertNodeConfigMatchesConsensus } from "../params/market-config.mjs";
import { isAllowedPayoutScriptHex } from "../encoding/script-validation.mjs";
import { appendStateMmrValue } from "./state-root-v2.mjs";
import { markNodeLedgerStateKeyDirty } from "./state-root-v2-cache.mjs";
import { latestDigestHeightIndex } from "./digest-index.mjs";
import { marketOpenRequirement, marketOpensAtHeight } from "./market-open-status.mjs";
import { ensureActiveStakePayoutScriptIndex, updateActiveStakePayoutScriptIndex } from "./payout-script-index.mjs";
import { validateNodeApiUrl } from "../rules/node-api-url.mjs";

export { getMarketOpenStatus } from "./market-open-status.mjs";

const asField = (value, label) => {
  let parsed;
  try {
    parsed = BigInt(value);
  } catch {
    throw new TypeError(`${label} must be a field element`);
  }
  if (parsed < 0n || parsed >= BN254_SCALAR_MODULUS) throw new RangeError(`${label} must be a canonical field element`);
  return parsed;
};

export function createNodeLedger(config, { testConfiguration = null } = {}) {
  const nodes = config.nodes;
  const market = config.market;
  const network = assertSupportedNetwork(config?.protocol?.network);
  const networkParameters = NETWORK_MARKET_PARAMETERS[network];
  const strictParameters = testConfiguration === null;
  assertNodeConfigMatchesConsensus(nodes, { strict: strictParameters, network: config?.protocol?.network });
  assertMarketConfigMatchesConsensus(market, {
    strict: strictParameters,
    network: config?.protocol?.network,
  });
  if (
    nodes.unstake_delay_blocks !== UNSTAKE_DELAY_BLOCKS ||
    nodes.status_digest_interval_blocks !== STATUS_DIGEST_INTERVAL_BLOCKS ||
    !Number.isSafeInteger(market?.min_valid_nodes_to_open) ||
    market.min_valid_nodes_to_open < 1 ||
    !Number.isSafeInteger(market?.open_warmup_blocks) ||
    market.open_warmup_blocks < 0
  )
    throw new TypeError("node block intervals and market opening parameters must be valid");
  return {
    stakes: new Map(),
    // Scalars-group counter (ENCODING.md "stakeRecordCount"): STAKE records whose UNSTAKE has not completed.
    stakeRecordCount: 0,
    activeStakePayoutScriptIndex: new Map(),
    digests: [],
    latestDigestHeightByStakeTxid: new Map(),
    voucherBatches: new Map(),
    settlements: [],
    // Sealed M5 settlement period records keyed by period k (the voucher-settlements state-root group).
    voucherSettlements: new Map(),
    firstDigestDivergence: null,
    digestConsensusByHeight: [],
    deviantStakeTxids: [],
    upgradeVoting: {
      proposals: [],
      latestSignals: [],
      failureCooldowns: [],
    },
    upgradeRequired: null,
    upgradeStatus: "CURRENT",
    marketOpenedAtHeight: null,
    marketCandidateSinceHeight: null,
    ruleVersions: testConfiguration?.ruleVersions ?? ruleVersionsFor(network),
    params: {
      minimumStakeAtomic: strictParameters
        ? networkParameters.minimumStakeAtomic
        : asBigInt(nodes.stake_atomic_zsat, "minimum stake"),
      unstakeDelayBlocks: UNSTAKE_DELAY_BLOCKS,
      digestIntervalBlocks: STATUS_DIGEST_INTERVAL_BLOCKS,
      voucherValueSats: nodes.voucher_value_sats,
      settlementPeriodBlocks: VOUCHER_SETTLEMENT_PERIOD_BLOCKS,
      settlementThreshold: nodes.settlement_multisig_threshold,
      settlementParticipants: nodes.settlement_multisig_participants,
      minimumNodes: strictParameters ? networkParameters.minimumNodes : market.min_valid_nodes_to_open,
      marketWarmupBlocks: strictParameters ? networkParameters.marketWarmupBlocks : market.open_warmup_blocks,
      openFallbackDelayBlocks: networkParameters.openFallbackDelayBlocks,
      fallbackMinimumNodes: networkParameters.fallbackMinimumNodes,
    },
  };
}

function countStakeRecordsWithoutCompletedUnstake(ledger) {
  let count = 0;
  for (const stake of ledger.stakes?.values() ?? []) {
    if (!stake.unstakeCompleted) count += 1;
  }
  return count;
}

// Number of registered STAKE records whose UNSTAKE has not completed (ENCODING.md "stakeRecordCount"). A ledger from a
// checkpoint written before the counter existed has no field; its value is then derived from the stakes map.
export function stakeRecordCountOf(ledger) {
  if (ledger.stakeRecordCount === undefined) return countStakeRecordsWithoutCompletedUnstake(ledger);
  return ledger.stakeRecordCount;
}

// Replay start: fill the counter on an older checkpoint once, and reject a stored value that disagrees with the stakes.
export function initializeStakeRecordCount(ledger) {
  const counted = countStakeRecordsWithoutCompletedUnstake(ledger);
  if (ledger.stakeRecordCount === undefined) {
    ledger.stakeRecordCount = counted;
    return counted;
  }
  if (!Number.isSafeInteger(ledger.stakeRecordCount) || ledger.stakeRecordCount !== counted) {
    throw new TypeError(`node ledger stakeRecordCount must equal the ${counted} stakes without a completed UNSTAKE`);
  }
  return counted;
}

// A payout script can back one stake at a time; it is free again once that stake's UNSTAKE has completed (audit L3).
export function payoutScriptHasActiveStake(ledger, payoutScriptHex) {
  const payoutScript = String(payoutScriptHex).toLowerCase();
  return ensureActiveStakePayoutScriptIndex(ledger).has(payoutScript);
}

// The minimum a STAKE must meet under `ruleVersion`, the version active at its height. Under rule version 1, and under
// any later version whose table entry equals the version 1 entry (rule versions 2 and 3 change no number), consensus
// reads `ledger.params.minimumStakeAtomic` (the network table's genesis entry, or the value a test configuration set),
// so such an upgrade never changes a STAKE result. A version that changes the amount reads the network's table
// (ENCODING.md "Minimum stake by rule version"); the table's unchanged entries serve node /status and the
// ./consensus/params export.
function minimumStakeAtomicAt(ledger, { network, ruleVersion }) {
  if (!Number.isSafeInteger(ruleVersion))
    throw ruleVersionTableError(`no minimum stake for rule version ${ruleVersion}`);
  if (ruleVersion === GENESIS_RULE_VERSION) return ledger.params.minimumStakeAtomic;
  const minimumAtomic = minimumStakeAtomicForRuleVersion(network, ruleVersion);
  if (minimumAtomic === minimumStakeAtomicForRuleVersion(network, GENESIS_RULE_VERSION)) {
    return ledger.params.minimumStakeAtomic;
  }
  return minimumAtomic;
}

// `ruleVersion` (active at the STAKE's height) is required; the replay passes it with `network`. A missing version is
// a software defect that stops replay (params/rule-version-table-error.mjs), never a silent genesis minimum.
// `network` is read only for a non-genesis version.
export function registerStakedNode(
  ledger,
  {
    stakeTxid,
    stakeAtomic,
    nodePayoutScriptHex,
    nodeSignPk,
    unstakeRefundPk,
    unstakeRefundViewPkHex,
    height,
    proofValid,
    ruleVersion,
    network = null,
  },
) {
  if (proofValid !== true) throw new Error("STAKE vPub proof is invalid");
  if (!/^[0-9a-f]{64}$/i.test(String(stakeTxid))) throw new TypeError("stakeTxid must be 32-byte hex");
  if (!isAllowedPayoutScriptHex(String(nodePayoutScriptHex)))
    throw new TypeError("node payout script must be standard-length hex");
  if (!/^[0-9a-f]{64}$/i.test(String(nodeSignPk))) throw new TypeError("nodeSignPk must be 32-byte x-only hex");
  if (!Number.isSafeInteger(height) || height < 0) throw new TypeError("STAKE height must be non-negative");
  const amount = asBigInt(stakeAtomic, "stake amount");
  if (amount < minimumStakeAtomicAt(ledger, { network, ruleVersion }))
    throw new RangeError("stake is below minimum stake");
  if (ledger.stakes.has(stakeTxid.toLowerCase())) throw new Error("duplicate stake txid");
  const payoutScript = nodePayoutScriptHex.toLowerCase();
  if (payoutScriptHasActiveStake(ledger, payoutScript))
    throw new Error("node payout script already has a registered stake");
  if (Bytes.from(unstakeRefundViewPkHex, "hex").length !== 32)
    throw new TypeError("unstakeRefundViewPk must be 32 bytes");
  const stake = {
    stakeTxid: stakeTxid.toLowerCase(),
    stakeAtomic: amount.toString(),
    nodePayoutScriptHex: payoutScript,
    nodeSignPk: nodeSignPk.toLowerCase(),
    unstakeRefundPk: asField(unstakeRefundPk, "unstakeRefundPk").toString(),
    unstakeRefundViewPkHex: unstakeRefundViewPkHex.toLowerCase(),
    stakedAtHeight: height,
    unstakeRequestedHeight: null,
    unlockHeight: null,
    unstakeCompleted: false,
    // M5 voucher settlement counters (logs/m5-impl-design.md "stakes 叶"), decimal strings fixed from registration so
    // the stakes leaf keeps one shape: credited, at the latest snapshot, included in a period list, and paid.
    vouchersOwed: "0",
    vouchersSnapshot: "0",
    vouchersSettled: "0",
    vouchersPaid: "0",
  };
  markNodeLedgerStateKeyDirty(ledger, "stakes", stake.stakeTxid);
  ledger.stakeRecordCount = stakeRecordCountOf(ledger) + 1;
  ledger.stakes.set(stake.stakeTxid, stake);
  updateActiveStakePayoutScriptIndex(ledger, stake.stakeTxid, payoutScript, true);
  return stake;
}

export function submitStakeDigest(
  ledger,
  {
    stakeTxid,
    height,
    currentHeight,
    stateRoot,
    runningVersion = 1,
    computedStateRoot = null,
    signatureValid,
    apiUrl = "",
    network,
  },
) {
  assertSupportedNetwork(network);
  const stake = ledger.stakes.get(String(stakeTxid).toLowerCase());
  if (!stake) throw new Error("DIGEST references unknown stake");
  if (signatureValid !== true) throw new Error("DIGEST signature is invalid");
  if (
    !Number.isSafeInteger(height) ||
    height < stake.stakedAtHeight ||
    height > currentHeight ||
    currentHeight - height > ledger.params.digestIntervalBlocks
  )
    throw new RangeError(`DIGEST height is outside the current ${ledger.params.digestIntervalBlocks}-block window`);
  if (!/^[0-9a-f]{64}$/i.test(String(stateRoot))) throw new TypeError("DIGEST stateRoot must be 32-byte hex");
  if (!Number.isInteger(runningVersion) || runningVersion < 0 || runningVersion > 0xffff)
    throw new RangeError("DIGEST running_version must fit u16");
  const validatedApiUrl = validateNodeApiUrl(apiUrl, network);
  const digest = {
    stakeTxid: stake.stakeTxid,
    height,
    stateRoot: stateRoot.toLowerCase(),
    runningVersion,
  };
  const latestDigestHeight = latestDigestHeightFor(ledger, stake.stakeTxid);
  if (latestDigestHeight !== null && height <= latestDigestHeight) {
    throw new RangeError(`DIGEST height ${height} is not above this stake's previous DIGEST at ${latestDigestHeight}`);
  }
  markNodeLedgerStateKeyDirty(ledger, "stakes", stake.stakeTxid);
  stake.runningVersion = runningVersion;
  stake.apiUrl = validatedApiUrl;
  stake.apiUrlHeight = height;
  appendStateMmrValue("digests", ledger.digests, digest);
  ledger.latestDigestHeightByStakeTxid.set(stake.stakeTxid, height);
  if (computedStateRoot && String(computedStateRoot).toLowerCase() !== digest.stateRoot) {
    ledger.firstDigestDivergence ??= {
      stakeTxid: stake.stakeTxid,
      height,
      reportedRoot: digest.stateRoot,
      computedRoot: String(computedStateRoot).toLowerCase(),
    };
  }
  return digest;
}

export function requestNodeUnstake(ledger, { stakeTxid, height, signatureValid }) {
  const stake = ledger.stakes.get(String(stakeTxid).toLowerCase());
  if (!stake) throw new Error("UNSTAKE references unknown stake");
  if (signatureValid !== true) throw new Error("UNSTAKE signature is invalid");
  if (!Number.isSafeInteger(height) || height < stake.stakedAtHeight) throw new TypeError("UNSTAKE height is invalid");
  if (stake.unstakeRequestedHeight !== null) throw new Error("stake already has an UNSTAKE request");
  markNodeLedgerStateKeyDirty(ledger, "stakes", stake.stakeTxid);
  stake.unstakeRequestedHeight = height;
  stake.unlockHeight = height + ledger.params.unstakeDelayBlocks;
  return stake;
}

export async function completeMaturedUnstakes(ledger, height, config) {
  const completed = [];
  for (const stake of ledger.stakes.values()) {
    if (stake.unstakeRequestedHeight === null || stake.unstakeCompleted || height < stake.unlockHeight) continue;
    const note = await deriveMarketNote({
      txid: stake.stakeTxid,
      lotIndex: 0,
      valueAtomic: stake.stakeAtomic,
      ownerPk: stake.unstakeRefundPk,
      domain: UNSTAKE_RHO_DOMAIN,
    });
    markNodeLedgerStateKeyDirty(ledger, "stakes", stake.stakeTxid);
    ledger.stakeRecordCount = stakeRecordCountOf(ledger) - 1;
    stake.unstakeCompleted = true;
    updateActiveStakePayoutScriptIndex(ledger, stake.stakeTxid, stake.nodePayoutScriptHex, false);
    stake.unstakedAtHeight = height;
    completed.push({ stakeTxid: stake.stakeTxid, height, note });
  }
  return completed;
}

export function findActiveNodeByPayoutScript(ledger, payoutScriptHex, height) {
  if (!isAllowedPayoutScriptHex(String(payoutScriptHex)) || !Number.isSafeInteger(height) || height < 0) return null;
  const script = String(payoutScriptHex).toLowerCase();
  return (
    [...(ledger.stakes?.values() ?? [])].find((stake) => {
      if (stake.nodePayoutScriptHex !== script || stake.stakedAtHeight > height || stake.unstakeCompleted) return false;
      if (stake.unstakeRequestedHeight !== null && stake.unstakeRequestedHeight <= height) return false;
      return hasRecentDigest(ledger, stake, height);
    }) ?? null
  );
}

// Valid nodes for the opening quorum at `height` (spec R3/R4/R6b): staked, not OUTDATED, not DEVIANT, not unstaking,
// and with a DIGEST inside the digest interval. Wallets pass this count to getMarketOpenStatus.
export function countValidMarketNodes(ledger, height) {
  return getValidMarketNodes(ledger, height).length;
}

export function getValidMarketNodes(ledger, height) {
  const deviants = new Set([
    ...(ledger.deviantStakeTxids ?? []).map((txid) => String(txid).toLowerCase()),
    ...[...(ledger.deviantStakeTxidSet ?? [])].map((txid) => String(txid).toLowerCase()),
  ]);
  return [...(ledger.stakes?.values() ?? [])].filter(
    (stake) =>
      stake.stakedAtHeight <= height &&
      !isStakeOutdated(ledger, stake, height) &&
      !deviants.has(stake.stakeTxid) &&
      !stake.unstakeCompleted &&
      (stake.unstakeRequestedHeight === null || stake.unstakeRequestedHeight > height) &&
      hasRecentDigest(ledger, stake, height),
  );
}

export function hasRecentDigest(ledger, stakeOrTxid, height) {
  const stakeTxid = typeof stakeOrTxid === "string" ? stakeOrTxid : stakeOrTxid.stakeTxid;
  const latestHeight = latestDigestHeightFor(ledger, stakeTxid);
  return latestHeight !== null && latestHeight <= height && height - latestHeight <= ledger.params.digestIntervalBlocks;
}

function latestDigestHeightFor(ledger, stakeTxid) {
  return latestDigestHeightIndex(ledger).get(stakeTxid) ?? null;
}

// An opened market remains open even if the valid node count later drops.
export function updateMarketGate(ledger, { height, mintCloseHeight = null }) {
  const validNodeCount = countValidMarketNodes(ledger, height);
  if (ledger.marketOpenedAtHeight !== null)
    return {
      open: true,
      validNodeCount,
      openedAtHeight: ledger.marketOpenedAtHeight,
    };
  const { requiredNodes } = marketOpenRequirement(ledger.params, mintCloseHeight, height);
  if (validNodeCount >= requiredNodes) ledger.marketCandidateSinceHeight ??= height;
  else ledger.marketCandidateSinceHeight = null;
  if (
    ledger.marketCandidateSinceHeight !== null &&
    height >= marketOpensAtHeight(ledger.params, ledger.marketCandidateSinceHeight)
  )
    ledger.marketOpenedAtHeight = height;
  return {
    open: ledger.marketOpenedAtHeight !== null,
    validNodeCount,
    openedAtHeight: ledger.marketOpenedAtHeight,
  };
}

function isStakeOutdated(ledger, stake, height) {
  const required = ledger.upgradeRequired;
  return Boolean(required && height >= required.H && (stake.runningVersion ?? 1) < required.V);
}

export { issueVouchers, buildVoucherSettlement, verifySettlementPayout } from "./voucher-ledger.mjs";
