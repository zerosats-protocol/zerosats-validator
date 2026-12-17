import {
  EMERGENCY_ACTIVATION_DELAY,
  EMERGENCY_MAX_CONCURRENT_PROPOSALS,
  EMERGENCY_PROPOSAL_FAILURE_COOLDOWN_BLOCKS,
  EMERGENCY_SIGNAL_BLOCKS,
  EMERGENCY_THRESHOLD_BPS,
  MAX_CONCURRENT_PROPOSALS_PER_LANE,
  MIN_VALID_NODES_TO_OPEN,
  NORMAL_ACTIVATION_DELAY,
  NORMAL_SIGNAL_BLOCKS,
  NORMAL_THRESHOLD_BPS,
  PROPOSAL_FAILURE_COOLDOWN_BLOCKS,
  QUIET_PERIOD_BLOCKS,
  NETWORK_UPGRADE_PARAMETERS,
  assertSupportedNetwork,
  isInUpgradeGuardianPeriod,
} from "../params/consensus.mjs";
import { ruleVersionsOf } from "../params/rule-versions.mjs";
import { compareCodePoints } from "../encoding/canonical-order.mjs";
import { ledgerForNodeRootCache, markNodeLedgerStateKeyDirty } from "./state-root-v2-cache.mjs";
import { captureMarketUndoField } from "./market-undo.mjs";
import { getValidMarketNodes } from "./node-ledger.mjs";
import { activeRuleVersionAt } from "./upgrade-enforcement.mjs";

// From rule version 3 (docs/rules/zsat-rules-v3.md) the opening checks of a new proposal change: a FAILED proposal
// blocks only its own (V, H, rule_hash), only an active stake can open, and during the guardian period the lane cap
// does not apply to the anchor. The version active at the height of the block that confirms the opening DIGEST
// decides.
export const PROPOSAL_OPENING_RULE_VERSION = 3;
// From rule version 4 a new proposal must name a version above the one active at that height. A proposal for the active
// version or a lower one can never activate, but it would take a lane slot and, once locked in under another rule hash,
// make every node report itself OUTDATED.
export const PROPOSAL_VERSION_FLOOR_RULE_VERSION = 4;

const ZERO_HASH = "0".repeat(64);

export function isInWalletQuietPeriod(height, upgradeRequired) {
  if (!Number.isSafeInteger(height) || height < 0) throw new TypeError("height must be a nonnegative integer");
  const activationHeight = upgradeRequired?.H ?? upgradeRequired?.activationHeight;
  if (!Number.isSafeInteger(activationHeight) || activationHeight < 0) return false;
  // spec-upgrade-safety.md R4: wallet-only half-open interval [H - 12, H); consensus never rejects these spends.
  return height >= activationHeight - QUIET_PERIOD_BLOCKS && height < activationHeight;
}

export function createUpgradeVotingState() {
  return { proposals: [], latestSignals: [], failureCooldowns: [] };
}

/**
 * Records a stake's latest DIGEST signal at block `height` and opens its proposal when no signalling one matches.
 * `mintContext` ({ network, mintStartHeight, mintSoldOutHeight }) places `height` in or after the guardian period; the
 * version 3 opening checks need it on networks with a guardian period (replay always passes it).
 */
export function observeUpgradeDigest(nodeLedger, { stakeTxid, height, signal }, mintContext = null) {
  const normalized = normalizeSignal(signal);
  // The opening rules in force at `height`, resolved before the ledger changes: the guardian check throws without a
  // mint context, and must not leave the previous vote removed (Fable v3 review, item 8). Under versions 1 and 2 it is
  // never evaluated.
  const openerStake = nodeLedger.stakes?.get(String(stakeTxid).toLowerCase()) ?? null;
  const activeVersion = activeRuleVersionAt(nodeLedger, height);
  const tripleRules = activeVersion >= PROPOSAL_OPENING_RULE_VERSION;
  const guardianAnchor =
    tripleRules &&
    openerStake !== null &&
    !isNoSignal(normalized) &&
    isGuardianAnchorStake(nodeLedger, openerStake, height, mintContext);
  const ledger = ledgerForNodeRootCache(nodeLedger);
  if (ledger) captureMarketUndoField(ledger, nodeLedger, "upgradeVoting");
  const state = ensureUpgradeState(nodeLedger);
  const priorSignal = state.latestSignals.find((item) => item.stakeTxid === String(stakeTxid).toLowerCase());
  if (priorSignal) {
    const priorProposal = state.proposals.find((proposal) => proposal.id === priorSignal.proposalId);
    if (priorProposal) markUpgradeProposalDirty(nodeLedger, priorProposal);
  }
  removePreviousVote(state, String(stakeTxid).toLowerCase());
  markUpgradeVotingDirty(nodeLedger);
  const txid = String(stakeTxid).toLowerCase();
  const existingProposal = isNoSignal(normalized)
    ? null
    : state.proposals.find(
        (candidate) =>
          candidate.version === normalized.V &&
          candidate.activationHeight === normalized.H &&
          candidate.ruleHash === normalized.rule_hash &&
          isSignaling(candidate),
      );
  const channel = isNoSignal(normalized) ? null : (existingProposal?.channel ?? classifyChannel(normalized, height));
  if (!channel) {
    return;
  }
  let proposal = existingProposal ?? findProposal(state, channel, normalized);
  if (!proposal) {
    if (activeVersion >= PROPOSAL_VERSION_FLOOR_RULE_VERSION && normalized.V <= activeVersion) return;
    const opening = { txid, channel, signal: normalized, height, tripleRules, guardianAnchor, mintContext };
    if (!openingAllowed(nodeLedger, state, opening)) return;
    proposal = createProposal(channel, normalized, height, txid);
    state.proposals.push(proposal);
    markUpgradeProposalDirty(nodeLedger, proposal);
  }
  if (!isSignaling(proposal) || height < proposal.firstSignalHeight || height > proposal.windowEndHeight) return;
  const vote = { stakeTxid: txid, height, ...normalized };
  markUpgradeProposalDirty(nodeLedger, proposal);
  state.latestSignals.push({ proposalId: proposal.id, ...vote });
  state.latestSignals.sort(compareSignalEntries);
  proposal.latestSignals.push(vote);
  proposal.latestSignals.sort(compareSignals);
}

/**
 * `mintContext` ({ network, mintStartHeight, mintSoldOutHeight }) places `height` inside or after the upgrade
 * guardian period (B1 rule v3). Networks with a guardian period require it whenever a proposal window closes.
 */
export function advanceUpgradeVoting(nodeLedger, height, mintContext = null) {
  const ledger = ledgerForNodeRootCache(nodeLedger);
  if (ledger) captureMarketUndoField(ledger, nodeLedger, "upgradeVoting");
  const state = ensureUpgradeState(nodeLedger);
  markUpgradeVotingDirty(nodeLedger);
  for (const proposal of state.proposals) {
    if (proposal.status === "DEFINED") {
      markUpgradeProposalDirty(nodeLedger, proposal);
      proposal.status = "SIGNALING";
    }
    if (proposal.status === "LOCKED_IN" && height >= proposal.activationHeight) {
      markUpgradeProposalDirty(nodeLedger, proposal);
      proposal.status = "ACTIVE";
    }
  }
  // Settle emergency first, then normal; within each lane sort by proposal id bytes.
  const due = state.proposals.filter((proposal) => isSignaling(proposal) && height >= proposal.windowEndHeight);
  due.sort((left, right) => laneOrder(left.channel) - laneOrder(right.channel) || compareProposalIds(left, right));
  for (const proposal of due) {
    if (!isSignaling(proposal)) continue;
    markUpgradeProposalDirty(nodeLedger, proposal);
    finalizeProposal(nodeLedger, proposal, height, mintContext);
    if (proposal.status === "LOCKED_IN") cancelCompetingProposals(nodeLedger, state, proposal, height);
  }
  pruneExpiredFailureCooldowns(state, height);
  updateUpgradeRequirement(nodeLedger, height);
}

// The rooted upgradeRequired / upgradeStatus pair records a locked upgrade above the genesis version and whether its H
// has been reached. It never depends on which versions this software implements. Whether this node itself must
// upgrade is getNodeUpgradeStatus (upgrade-enforcement.mjs), which is not rooted.
export function updateUpgradeStatus(nodeLedger, height) {
  if (!nodeLedger.upgradeRequired) return;
  nodeLedger.upgradeStatus = height >= nodeLedger.upgradeRequired.H ? "OUTDATED" : "UPGRADE_REQUIRED";
}

// Which locked upgrade the rooted record names. Until some locked upgrade has reached its activation height, the
// order of 4caffddd8 applies (earliest H, then highest version), so version 1 and version 2 software keep identical
// roots up to the first H even with several locked proposals. From the first H on, the highest version wins (then
// the earliest H), so a later, higher upgrade replaces the record of an active one. The switch depends only on chain
// heights (Fable review 2026-11-22, finding 1).
function updateUpgradeRequirement(nodeLedger, height) {
  const { genesisVersion } = ruleVersionsOf(nodeLedger);
  const candidates = nodeLedger.upgradeVoting.proposals.filter(
    (proposal) => proposal.version > genesisVersion && ["LOCKED_IN", "ACTIVE"].includes(proposal.status),
  );
  const someLockedUpgradeReachedH = candidates.some((proposal) => height >= proposal.activationHeight);
  candidates.sort((left, right) =>
    someLockedUpgradeReachedH
      ? right.version - left.version ||
        left.activationHeight - right.activationHeight ||
        compareProposalIds(left, right)
      : left.activationHeight - right.activationHeight ||
        right.version - left.version ||
        compareProposalIds(left, right),
  );
  const required = candidates[0];
  if (!required) return;
  nodeLedger.upgradeRequired = { V: required.version, H: required.activationHeight };
  nodeLedger.upgradeStatus = height >= required.activationHeight ? "OUTDATED" : "UPGRADE_REQUIRED";
}

function normalizeSignal(signal) {
  if (!signal || typeof signal !== "object" || Array.isArray(signal)) throw new TypeError("DIGEST signal is required");
  const { V, H, rule_hash: ruleHash } = signal;
  if (!Number.isInteger(V) || V < 0 || V > 0xffff) throw new RangeError("signal V must fit u16");
  if (!Number.isSafeInteger(H) || H < 0 || H > 0xffffffff) throw new RangeError("signal H must fit u32");
  if (typeof ruleHash !== "string" || !/^(?:[0-9a-f]{2}){32}$/i.test(ruleHash))
    throw new TypeError("signal rule_hash must be 32-byte hex");
  return { V, H, rule_hash: ruleHash.toLowerCase() };
}

function isNoSignal(signal) {
  return signal.V === 0 && signal.H === 0 && signal.rule_hash === ZERO_HASH;
}

function classifyChannel(signal, height) {
  const normalMinimumHeight = height + NORMAL_SIGNAL_BLOCKS + NORMAL_ACTIVATION_DELAY;
  if (signal.H >= normalMinimumHeight) return "normal";
  // The window occupies firstSignalHeight..firstSignalHeight+143. The following 144 blocks
  // are the full delay; H is the first block after that delay, hence +144 + 144 = +288.
  const emergencyHeight = height + EMERGENCY_SIGNAL_BLOCKS + EMERGENCY_ACTIVATION_DELAY;
  if (signal.H === emergencyHeight) return "emergency";
  return null;
}

function createProposal(channel, signal, firstSignalHeight, proposerStakeTxid) {
  const windowBlocks = channel === "normal" ? NORMAL_SIGNAL_BLOCKS : EMERGENCY_SIGNAL_BLOCKS;
  // The height suffix makes a cancelled retry unique; the id remains ASCII for byte-order sorting.
  const id = `${channel}:${signal.V}:${signal.H}:${signal.rule_hash}:${firstSignalHeight}`;
  return {
    id,
    channel,
    version: signal.V,
    activationHeight: signal.H,
    ruleHash: signal.rule_hash,
    proposerStakeTxid,
    firstSignalHeight,
    windowEndHeight: firstSignalHeight + windowBlocks - 1,
    status: "DEFINED",
    latestSignals: [],
    votes: [],
    requiredVotes: null,
    closedHeight: null,
  };
}

function finalizeProposal(nodeLedger, proposal, height, mintContext) {
  const signals = new Map(proposal.latestSignals.map((signal) => [signal.stakeTxid, signal]));
  // Voters and the vote denominator are the active, non-DEVIANT stakes. The emergency channel additionally needs the
  // market's valid-node count, which requires a recent DIGEST (A3, project decision).
  const deviantStakeTxids = new Set((nodeLedger.deviantStakeTxids ?? []).map((txid) => String(txid).toLowerCase()));
  const activeStakes = [...nodeLedger.stakes.values()].filter(
    (stake) => isActiveStake(stake, height) && !deviantStakeTxids.has(stake.stakeTxid),
  );
  const votesFor = (stake) => {
    const signal = signals.get(stake.stakeTxid);
    return Boolean(
      signal &&
        signal.height >= proposal.firstSignalHeight &&
        signal.height <= proposal.windowEndHeight &&
        signal.V === proposal.version &&
        signal.H === proposal.activationHeight &&
        signal.rule_hash === proposal.ruleHash,
    );
  };
  const voterTxids = activeStakes
    .filter(votesFor)
    .map((stake) => stake.stakeTxid)
    .sort();
  const thresholdBps = proposal.channel === "normal" ? NORMAL_THRESHOLD_BPS : EMERGENCY_THRESHOLD_BPS;
  // Ceiling division prevents a fractional node vote from satisfying a whole-node threshold.
  const requiredVotes = Number((BigInt(activeStakes.length) * BigInt(thresholdBps) + 9_999n) / 10_000n);
  proposal.votes = voterTxids;
  proposal.requiredVotes = requiredVotes;
  proposal.closedHeight = height;
  proposal.latestSignals = [];
  const validNodeCount = getValidMarketNodes(nodeLedger, height).length;
  const emergencyHasQuorum = proposal.channel !== "emergency" || validNodeCount >= MIN_VALID_NODES_TO_OPEN;
  // The replay passes its configured network; unit tests set it on the node ledger. Neither path defaults.
  const network = assertSupportedNetwork(
    mintContext?.network ?? nodeLedger.network,
    "upgrade voting needs the configured network",
  );
  const upgradeParameters = NETWORK_UPGRADE_PARAMETERS[network];
  let lockedIn;
  if (upgradeParameters.guardianEnabled && inGuardianPeriod(network, height, mintContext)) {
    // B1 rule v3 (project decision): inside the guardian period the genesis anchor node decides alone. Its stake must
    // be active (not DEVIANT, not unstaking) and signal this exact proposal; other votes are recorded but not counted.
    // An anchor key that matches no stake fails every proposal. The DEVIANT and active-stake rules above apply to it.
    const anchorPk = String(upgradeParameters.anchorNodeSignPkHex ?? "").toLowerCase();
    lockedIn =
      anchorPk.length === 64 &&
      activeStakes.some((stake) => String(stake.nodeSignPk ?? "").toLowerCase() === anchorPk && votesFor(stake));
  } else {
    // After the guardian period the anchor has no privilege: the network needs at least minValidNodesToLockIn valid
    // nodes (same valid-node definition as the market gate) and the lane threshold of all active stakes.
    lockedIn =
      emergencyHasQuorum &&
      validNodeCount >= upgradeParameters.minValidNodesToLockIn &&
      activeStakes.length > 0 &&
      voterTxids.length > 0 &&
      voterTxids.length >= requiredVotes;
  }
  proposal.status = lockedIn ? "LOCKED_IN" : "FAILED";
  removeProposalVotes(ensureUpgradeState(nodeLedger), proposal.id);
  if (proposal.status === "FAILED") {
    ensureUpgradeState(nodeLedger).failureCooldowns.push({
      stakeTxid: proposal.proposerStakeTxid,
      channel: proposal.channel,
      failedHeight: height,
    });
    ensureUpgradeState(nodeLedger).failureCooldowns.sort(compareCooldowns);
  }
  markUpgradeProposalDirty(nodeLedger, proposal);
}

// The opening checks for a new proposal by stake `txid` in `channel` at block `height`. Before rule version 3: no
// FAILED proposal for (V, rule_hash), not already a proposer in the lane, no cooldown, and room under the lane cap.
// From rule version 3: the opener must be an active stake, a FAILED proposal blocks only the same (V, H, rule_hash),
// and during the guardian period one proposal per lane from a stake with the anchor key is not held to the lane cap, so
// a lane holds at most cap + 1.
function openingAllowed(
  nodeLedger,
  state,
  { txid, channel, signal, height, tripleRules, guardianAnchor, mintContext },
) {
  if (!tripleRules) {
    if (wasFailed(state, signal) || activeProposer(state, txid, channel)) return false;
    if (!cooldownAllows(state, txid, channel, height)) return false;
    return signalingProposals(state, channel).length < proposalLimit(channel);
  }
  const stake = nodeLedger.stakes?.get(txid);
  if (!stake || !isActiveStake(stake, height)) return false;
  if (wasFailedTriple(state, signal) || activeProposer(state, txid, channel)) return false;
  if (!cooldownAllows(state, txid, channel, height)) return false;
  if (guardianAnchor && !laneHasAnchorProposal(nodeLedger, channel, mintContext)) return true;
  return signalingProposals(state, channel).length < proposalLimit(channel);
}

// True when a signalling proposal in `channel` was opened by a stake with the anchor key: the version 3 lane-cap
// exemption covers one proposal per lane, however many stakes carry the anchor key.
export function laneHasAnchorProposal(nodeLedger, channel, mintContext = null) {
  const network = assertSupportedNetwork(
    mintContext?.network ?? nodeLedger.network,
    "upgrade voting needs the configured network",
  );
  const lane = (nodeLedger.upgradeVoting?.proposals ?? []).filter(
    (proposal) => proposal.channel === channel && isSignaling(proposal),
  );
  return lane.some((proposal) => isAnchorKeyStake(network, nodeLedger.stakes?.get(proposal.proposerStakeTxid)));
}

function isAnchorKeyStake(network, stake) {
  const anchorPk = String(NETWORK_UPGRADE_PARAMETERS[network].anchorNodeSignPkHex ?? "").toLowerCase();
  return anchorPk.length === 64 && String(stake?.nodeSignPk ?? "").toLowerCase() === anchorPk;
}

/**
 * True when `stake` belongs to the genesis anchor node and `height` is inside the upgrade guardian period of the
 * network (`mintContext.network`, else the node ledger's). False on networks without a guardian period.
 */
export function isGuardianAnchorStake(nodeLedger, stake, height, mintContext = null) {
  const network = assertSupportedNetwork(
    mintContext?.network ?? nodeLedger.network,
    "upgrade voting needs the configured network",
  );
  const upgradeParameters = NETWORK_UPGRADE_PARAMETERS[network];
  if (!upgradeParameters.guardianEnabled) return false;
  const anchorPk = String(upgradeParameters.anchorNodeSignPkHex ?? "").toLowerCase();
  if (anchorPk.length !== 64 || String(stake?.nodeSignPk ?? "").toLowerCase() !== anchorPk) return false;
  return inGuardianPeriod(network, height, mintContext);
}

function inGuardianPeriod(network, height, mintContext) {
  if (!mintContext || !Number.isSafeInteger(mintContext.mintStartHeight)) {
    const error = new TypeError(`upgrade voting on ${network} needs the mint start and sold-out heights`);
    error.code = "UPGRADE_GUARDIAN_CONTEXT_REQUIRED";
    throw error;
  }
  return isInUpgradeGuardianPeriod(network, height, {
    mintStartHeight: mintContext.mintStartHeight,
    mintSoldOutHeight: mintContext.mintSoldOutHeight ?? null,
  });
}

function cancelCompetingProposals(nodeLedger, state, lockedProposal, height) {
  for (const proposal of state.proposals) {
    if (!isSignaling(proposal)) continue;
    const cancel =
      proposal.id !== lockedProposal.id &&
      (proposal.channel === lockedProposal.channel ||
        (lockedProposal.channel === "emergency" && proposal.channel === "normal"));
    if (!cancel) continue;
    markUpgradeProposalDirty(nodeLedger, proposal);
    proposal.status =
      lockedProposal.channel === "emergency" && proposal.channel === "normal"
        ? "CANCELLED_BY_EMERGENCY"
        : "CANCELLED_BY_LOCK";
    proposal.closedHeight = height;
    proposal.latestSignals = [];
    removeProposalVotes(state, proposal.id);
    markUpgradeProposalDirty(nodeLedger, proposal);
  }
}

function removePreviousVote(state, stakeTxid) {
  const prior = state.latestSignals.find((item) => item.stakeTxid === stakeTxid);
  if (!prior) return null;
  state.latestSignals = state.latestSignals.filter((item) => item.stakeTxid !== stakeTxid);
  const proposal = state.proposals.find((item) => item.id === prior.proposalId);
  if (proposal) proposal.latestSignals = proposal.latestSignals.filter((item) => item.stakeTxid !== stakeTxid);
  return prior.proposalId;
}

function removeProposalVotes(state, proposalId) {
  state.latestSignals = state.latestSignals.filter((item) => item.proposalId !== proposalId);
}

function signalingProposals(state, channel) {
  return state.proposals.filter((proposal) => proposal.channel === channel && isSignaling(proposal));
}

// Per-channel proposer limits preserve emergency initiation during a normal proposal (coordinator, 2026-10-29;
// spec v0.4 item 5 applies the proposer rule to the emergency channel as well).
function activeProposer(state, stakeTxid, channel) {
  return state.proposals.some(
    (proposal) => isSignaling(proposal) && proposal.channel === channel && proposal.proposerStakeTxid === stakeTxid,
  );
}

// Cooldowns are counted separately by channel (spec v0.4, item 5).
function cooldownAllows(state, stakeTxid, channel, height) {
  const cooldown = [...state.failureCooldowns]
    .reverse()
    .find((item) => item.stakeTxid === stakeTxid && item.channel === channel);
  if (!cooldown) return true;
  const blocks = channel === "normal" ? PROPOSAL_FAILURE_COOLDOWN_BLOCKS : EMERGENCY_PROPOSAL_FAILURE_COOLDOWN_BLOCKS;
  // F+1..F+cooldown-1 are prohibited; initiation resumes at F+cooldown.
  return height >= cooldown.failedHeight + blocks;
}

function pruneExpiredFailureCooldowns(state, height) {
  // Expiration is a consensus-height predicate, so replaying the same block removes the same records.
  state.failureCooldowns = state.failureCooldowns.filter((record) => {
    const blocks =
      record.channel === "normal" ? PROPOSAL_FAILURE_COOLDOWN_BLOCKS : EMERGENCY_PROPOSAL_FAILURE_COOLDOWN_BLOCKS;
    return height < record.failedHeight + blocks;
  });
}

function wasFailed(state, signal) {
  return state.proposals.some(
    (proposal) =>
      proposal.status === "FAILED" && proposal.version === signal.V && proposal.ruleHash === signal.rule_hash,
  );
}

// Rule version 3: a FAILED proposal blocks only a new proposal with the same V, H and rule_hash, in either lane.
function wasFailedTriple(state, signal) {
  return state.proposals.some(
    (proposal) =>
      proposal.status === "FAILED" &&
      proposal.version === signal.V &&
      proposal.activationHeight === signal.H &&
      proposal.ruleHash === signal.rule_hash,
  );
}

function findProposal(state, channel, signal) {
  return (
    state.proposals.find(
      (proposal) =>
        proposal.channel === channel &&
        proposal.version === signal.V &&
        proposal.activationHeight === signal.H &&
        proposal.ruleHash === signal.rule_hash &&
        proposal.status !== "CANCELLED_BY_LOCK" &&
        proposal.status !== "CANCELLED_BY_EMERGENCY",
    ) ?? null
  );
}

function proposalLimit(channel) {
  return channel === "normal" ? MAX_CONCURRENT_PROPOSALS_PER_LANE : EMERGENCY_MAX_CONCURRENT_PROPOSALS;
}

function isSignaling(proposal) {
  return proposal.status === "DEFINED" || proposal.status === "SIGNALING";
}

function isActiveStake(stake, height) {
  return (
    stake.stakedAtHeight <= height &&
    !stake.unstakeCompleted &&
    (stake.unstakeRequestedHeight === null ||
      stake.unstakeRequestedHeight === undefined ||
      stake.unstakeRequestedHeight > height)
  );
}

function laneOrder(channel) {
  return channel === "emergency" ? 0 : 1;
}

function compareProposalIds(left, right) {
  return compareBytes(left.id, right.id);
}

function compareSignalEntries(left, right) {
  return compareBytes(left.stakeTxid, right.stakeTxid) || compareBytes(left.proposalId, right.proposalId);
}

function compareSignals(left, right) {
  return compareBytes(left.stakeTxid, right.stakeTxid);
}

function compareCooldowns(left, right) {
  return (
    compareBytes(left.stakeTxid, right.stakeTxid) ||
    laneOrder(left.channel) - laneOrder(right.channel) ||
    left.failedHeight - right.failedHeight
  );
}

function compareBytes(left, right) {
  // Proposal ids and txids are ASCII; code-point order equals their UTF-8 byte order.
  return compareCodePoints(left, right);
}

function ensureUpgradeState(nodeLedger) {
  nodeLedger.upgradeVoting ??= createUpgradeVotingState();
  nodeLedger.upgradeVoting.latestSignals ??= [];
  nodeLedger.upgradeVoting.failureCooldowns ??= [];
  return nodeLedger.upgradeVoting;
}

function markUpgradeVotingDirty(nodeLedger) {
  nodeLedger.upgradeProposalIndex ??= new Map();
  markNodeLedgerStateKeyDirty(nodeLedger, "upgrade-voting", "latestSignals");
  markNodeLedgerStateKeyDirty(nodeLedger, "upgrade-voting", "failureCooldowns");
}

function markUpgradeProposalDirty(nodeLedger, proposal) {
  markNodeLedgerStateKeyDirty(nodeLedger, "upgrade-voting", proposal.id);
  nodeLedger.upgradeProposalIndex ??= new Map();
  nodeLedger.upgradeProposalIndex.set(proposal.id, proposal);
}
