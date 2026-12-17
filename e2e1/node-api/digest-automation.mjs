import { chmod, readFile, rename, stat, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import {
  EMERGENCY_ACTIVATION_DELAY,
  EMERGENCY_MAX_CONCURRENT_PROPOSALS,
  EMERGENCY_PROPOSAL_FAILURE_COOLDOWN_BLOCKS,
  EMERGENCY_SIGNAL_BLOCKS,
  MAX_CONCURRENT_PROPOSALS_PER_LANE,
  PROPOSAL_FAILURE_COOLDOWN_BLOCKS,
  NETWORK_MINT_PARAMETERS,
  NORMAL_ACTIVATION_DELAY,
  getMintStartHeight,
  NORMAL_SIGNAL_BLOCKS,
  STATUS_DIGEST_INTERVAL_BLOCKS,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { ruleVersionsOf } from "../../packages/zsat-core/src/params/rule-versions.mjs";
import { implementedUpgradeRuleHash } from "../../packages/zsat-core/src/params/upgrade-rule-hashes.mjs";
import { activeRuleVersionAt, getNodeUpgradeStatus } from "../../packages/zsat-core/src/state/upgrade-enforcement.mjs";
import {
  PROPOSAL_OPENING_RULE_VERSION,
  isGuardianAnchorStake,
  laneHasAnchorProposal,
} from "../../packages/zsat-core/src/state/upgrade-voting.mjs";
import { mintSoldOutHeightFromClose } from "../../packages/zsat-core/src/rules/mint-claim.mjs";
import {
  DEFAULT_DIGEST_EMERGENCY_BLOCKS,
  DEFAULT_DIGEST_MAX_FEE_RATE_SAT_VB,
  DEFAULT_DIGEST_SAFETY_MARGIN_BLOCKS,
} from "../../packages/zsat-core/src/params/wallet.mjs";

export { validateDigestStateFilePath } from "./node-persistence-paths.mjs";

const BLOCK_HASH_PATTERN = /^[0-9a-f]{64}$/;

function emptyStoredState() {
  return { version: 2, attemptedHeights: [], pending: null, accepted: null };
}

export const DIGEST_ERROR_CODES = Object.freeze({
  FEE_CAP: "DIGEST_FEE_CAP_EXCEEDED",
  INSUFFICIENT_FUNDS: "DIGEST_INSUFFICIENT_FUNDS",
  INPUTS_SPENT: "DIGEST_INPUTS_SPENT",
  REJECTED: "DIGEST_REJECTED_BY_CONSENSUS",
  REPLACEMENT_REJECTED: "DIGEST_REPLACEMENT_REJECTED",
  RPC: "DIGEST_RPC_ERROR",
  RELAY: "DIGEST_RELAY_UNAVAILABLE",
});

function isMissingInputError(error) {
  const message = String(error?.message ?? error).toLowerCase();
  return /bad-txns-inputs-missingorspent|missing-inputs|missing inputs/.test(message);
}

function digestErrorCode(error) {
  const message = String(error?.message ?? error).toLowerCase();
  if (error?.code === "DIGEST_FEE_RATE_TOO_HIGH") return DIGEST_ERROR_CODES.FEE_CAP;
  if (error?.code === "INSUFFICIENT_NODE_FUNDS") return DIGEST_ERROR_CODES.INSUFFICIENT_FUNDS;
  if (error?.code === -25 || isMissingInputError(error)) return DIGEST_ERROR_CODES.INPUTS_SPENT;
  if (error?.code === -26) return DIGEST_ERROR_CODES.REPLACEMENT_REJECTED;
  if (/relay wallet is unavailable|relay hot wallet is disabled/.test(message)) return DIGEST_ERROR_CODES.RELAY;
  return DIGEST_ERROR_CODES.RPC;
}

function sanitizeRpcDiagnosticMessage(message) {
  return String(message)
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[redacted URL]")
    .replace(/\/(?:[^/\s"'<>]+\/)*[^/\s"'<>]+/g, "[redacted path]")
    .replace(/[A-Za-z]:\\(?:[^\\\s]+\\)*[^\\\s]*/g, "[redacted path]")
    .replace(/cHNidP8[A-Za-z0-9+/=]*/gi, "[redacted PSBT]")
    .replace(/\bPSBT\b[^\s,;]*/gi, "[redacted PSBT]")
    .replace(/\b[5KL][1-9A-HJ-NP-Za-km-z]{50,51}\b/g, "[redacted private key]")
    .replace(/(?<![0-9a-f])[0-9a-f]{64,}(?![0-9a-f])/gi, "[redacted hex]")
    .replace(/\b(?:bc1|tb1|bcrt1)[ac-hj-np-z02-9]{10,90}\b/gi, "[redacted address]")
    .replace(/\b[13][a-km-zA-HJ-NP-Z1-9]{25,34}\b/g, "[redacted address]")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function formatRpcDiagnostic(error, errorCode = DIGEST_ERROR_CODES.RPC) {
  const rpcMethod = /^[a-z][a-z0-9_]*$/i.test(error?.rpcMethod ?? "") ? error.rpcMethod : "unknown";
  const rpcCode = Number.isInteger(error?.code) ? String(error.code) : "unknown";
  const rpcMessage = sanitizeRpcDiagnosticMessage(error?.message ?? error ?? "");
  return `${errorCode} method=${rpcMethod} code=${rpcCode} message=${rpcMessage || "no message"}`;
}

function isMempoolConflict(error) {
  return /txn-mempool-conflict/.test(String(error?.message ?? error).toLowerCase());
}

function blockContainsDigest(blockRecord, txids) {
  return (blockRecord?.payloads ?? []).some((payload) => txids.has(String(payload.txid).toLowerCase()));
}

export const NO_UPGRADE_SIGNAL = Object.freeze({ V: 0, H: 0, rule_hash: "00".repeat(32) });

// The DIGEST reports the highest rule version this software implements (spec-upgrade-safety R1 running_version) and
// the operator's upgrade signal, if one is configured (parseUpgradeSignalSetting), otherwise "no signal".
export function digestFieldsForTip({ snapshot, stake, height, apiUrl, upgradeSignal = null }) {
  const tipRecord = snapshot.blockRecords?.get(height);
  if (!tipRecord?.hash) throw new Error("DIGEST tip block hash is unavailable in the replay snapshot");
  return {
    stakeTxid: stake.stakeTxid,
    height,
    stateRoot: snapshot.stateRoot,
    blockHash: tipRecord.hash,
    running_version: ruleVersionsOf(snapshot.nodeLedger).maxSupportedVersion,
    signal: upgradeSignal ?? NO_UPGRADE_SIGNAL,
    apiUrl,
  };
}

// The header rule version of a DIGEST built at tip `height`: the version active at the next block, the earliest block
// that can confirm it. A DIGEST built just before H that confirms at H or later is invalid and is sent again.
export function digestPayloadRuleVersion(snapshot, height) {
  return activeRuleVersionAt(snapshot.nodeLedger, Math.max(0, height + 1));
}

// ZSAT_DIGEST_UPGRADE_SIGNAL = "lane:V:rule_hash", lane normal or emergency (spec-upgrade-safety v0.2 item 1, Fable
// review 2026-11-22 finding 6). V must be an upgrade this software implements and rule_hash its implemented hash, so an
// operator cannot signal a rule set the node would not run. The node chooses H itself (planUpgradeSignal).
export function parseUpgradeSignalSetting(text, { genesisVersion, maxSupportedVersion }) {
  if (text === undefined || text === null || String(text).trim() === "") return null;
  const match = /^(normal|emergency):(\d{1,5}):([0-9a-f]{64})$/i.exec(String(text).trim());
  if (!match) {
    throw new TypeError(
      "ZSAT_DIGEST_UPGRADE_SIGNAL must be lane:V:rule_hash with lane normal or emergency (the node chooses H)",
    );
  }
  const setting = { lane: match[1].toLowerCase(), V: Number(match[2]), ruleHash: match[3].toLowerCase() };
  if (setting.V <= genesisVersion || setting.V > maxSupportedVersion) {
    throw new RangeError(`ZSAT_DIGEST_UPGRADE_SIGNAL version ${setting.V} is not an upgrade this software implements`);
  }
  if (setting.ruleHash !== implementedUpgradeRuleHash(setting.V)) {
    throw new RangeError(
      `ZSAT_DIGEST_UPGRADE_SIGNAL rule_hash is not the implemented rule hash of version ${setting.V}`,
    );
  }
  return setting;
}

// Extra blocks a normal-lane H leaves after the 2,016-block minimum, so a first signalling DIGEST that confirms up to
// this many blocks late still opens the proposal.
export const NORMAL_SIGNAL_H_MARGIN_BLOCKS = STATUS_DIGEST_INTERVAL_BLOCKS;
// A normal-lane proposal another stake opened is followed only when its H is at most this far after its first signal
// (the H this node would choose itself plus one more margin). A proposal with a far H would lock an activation that
// never comes, so the node opens its own instead (Fable review round 2, N2). Emergency H is fixed by consensus.
export const MAX_FOLLOWED_NORMAL_H_OFFSET =
  NORMAL_SIGNAL_BLOCKS + NORMAL_ACTIVATION_DELAY + 2 * NORMAL_SIGNAL_H_MARGIN_BLOCKS;

// From rule version 3 a node proposes again after its own proposal failed; after this many of its own proposals for the
// tuple in the lane failed in a row it stops and asks the operator to remove the setting (Fable v3 review, item 7).
export const MAX_CONSECUTIVE_OWN_FAILED_PROPOSALS = 3;

// At most this many unbacked emergency-lane signals are retried at once; later attempts ride on the regular DIGESTs
// (Fable review round 3, R3).
export const MAX_IMMEDIATE_EMERGENCY_SIGNAL_RETRIES = 6;

// The persisted signal after a DIGEST built at `sentHeight` carries `plan`'s signal (opening or unbacked). retries
// counts the unbacked attempts for this setting and is carried over by every later attempt, a fee-bump replacement in
// the opening state included, so the emergency bound holds; it restarts once a proposal backs the signal (Fable
// review round 4).
export function nextPersistedUpgradeSignal(previous, plan, sentHeight) {
  const sameSetting =
    previous && previous.lane === plan.lane && previous.V === plan.V && previous.ruleHash === plan.signal.rule_hash;
  const carried = sameSetting ? (previous.retries ?? 0) : 0;
  return {
    lane: plan.lane,
    V: plan.V,
    ruleHash: plan.signal.rule_hash,
    H: plan.signal.H,
    sentHeight,
    retries: plan.state === "unbacked" ? carried + 1 : carried,
  };
}

function isSignalingProposal(proposal) {
  return proposal.status === "DEFINED" || proposal.status === "SIGNALING";
}

// Why the stake's own proposal cannot open in `lane` at `nextHeight` (upgrade-voting.mjs rules), or null. From rule
// version 3 the anchor's stake is not held to the lane cap during the guardian period (`anchorExempt`).
function proposalBlockedReason(nodeLedger, lane, ownStakeTxid, nextHeight, anchorExempt = false) {
  const voting = nodeLedger?.upgradeVoting ?? {};
  const stake = ownStakeTxid ? nodeLedger?.stakes?.get?.(ownStakeTxid) : null;
  if (
    stake &&
    (stake.unstakeCompleted ||
      (stake.unstakeRequestedHeight !== null &&
        stake.unstakeRequestedHeight !== undefined &&
        stake.unstakeRequestedHeight <= nextHeight))
  ) {
    return "this node's stake is unstaking";
  }
  const laneSignaling = (voting.proposals ?? []).filter(
    (proposal) => proposal.channel === lane && isSignalingProposal(proposal),
  );
  const ownOther = laneSignaling.find((proposal) => proposal.proposerStakeTxid === ownStakeTxid);
  if (ownOther) return `this node's stake already proposes ${ownOther.id} in the ${lane} lane`;
  const cooldownBlocks =
    lane === "normal" ? PROPOSAL_FAILURE_COOLDOWN_BLOCKS : EMERGENCY_PROPOSAL_FAILURE_COOLDOWN_BLOCKS;
  const cooldown = (voting.failureCooldowns ?? []).find(
    (record) =>
      record.stakeTxid === ownStakeTxid && record.channel === lane && nextHeight < record.failedHeight + cooldownBlocks,
  );
  if (cooldown)
    return `this node's stake is in its ${lane}-lane cooldown until ${cooldown.failedHeight + cooldownBlocks}`;
  const limit = lane === "normal" ? MAX_CONCURRENT_PROPOSALS_PER_LANE : EMERGENCY_MAX_CONCURRENT_PROPOSALS;
  if (!anchorExempt && laneSignaling.length >= limit) {
    return `the ${lane} lane already has ${laneSignaling.length} signalling proposals`;
  }
  return null;
}

/**
 * The upgrade signal for a DIGEST built at tip `height` (it confirms at `height + 1` at the earliest), from the operator
 * `setting`, the chain's proposals, this node's stake `ownStakeTxid` and `persisted` (the H this node signalled before,
 * from the DIGEST state file). `sendNow` asks for a DIGEST before the regular interval.
 * - stopped: send no signal. A proposal for (V, rule_hash) is locked in or active; or, before rule version 3, one
 *   failed and no live proposal is left to follow (a failed tuple can no longer be proposed); or this node's own
 *   proposal was cancelled or its window ended; or, from rule version 3, this node's last 3 proposals for the tuple in
 *   the lane FAILED ("repeated failures"); or version V - 1 FAILED, no proposal for it is live and the active rules are
 *   older than version 3, so V cannot follow it automatically (H is null then);
 * - signaling: vote for a live proposal in the lane that this node's stake proposed, or whose H is sane
 *   (MAX_FOLLOWED_NORMAL_H_OFFSET); a foreign proposal with a far H is ignored;
 * - opening: open this node's own proposal. Normal lane: the persisted H while it is still at least next block +
 *   2,016, else next block + 2,016 + margin. Emergency lane: next block + 288 (opens only if the DIGEST confirms in the
 *   next block). Sent at once;
 * - unbacked: a DIGEST carrying the persisted signal was accepted but opened nothing: warn and choose again. The
 *   emergency lane retries at once (its H depends on timing); the normal lane waits for the regular DIGEST;
 * - holding: this stake's latest vote backs a live, undecided proposal for another (V, rule_hash), or for this
 *   setting's own (V, rule_hash) while version V - 1 is not decided yet. Every DIGEST replaces the stake's vote, so
 *   the plan repeats that vote until the proposal is decided (Fable v3 review, item 2, and round 2, N2); H is the
 *   held proposal's H;
 * - waiting: version V - 1 is not LOCKED_IN or ACTIVE yet, so the setting for V waits and the DIGEST carries no signal
 *   (H is null);
 * - blocked: the stake cannot open a proposal now (already a proposer in the lane, cooldown, lane full, unstaking):
 *   report why and keep the signal in the regular DIGESTs only, so no DIGEST is spent per block (N3).
 * From rule version 3 active at the next block (docs/rules/zsat-rules-v3.md) a FAILED proposal blocks only its own
 * (V, H, rule_hash): it no longer stops the node, the chosen H skips every failed H, and an emergency H that already
 * failed waits a block (blocked). The anchor's stake ignores a full lane during the guardian period; `mintContext`
 * ({ network, mintStartHeight, mintSoldOutHeight }) places the next block in it, and without it the anchor is treated
 * like any stake.
 * The returned H is the activation height the plan signals or reports, and null when there is none (waiting, and
 * stopped because V - 1 FAILED); `/status.digest.upgradeSignal` also starts as `configured` with H null.
 */
export function planUpgradeSignal({
  setting,
  nodeLedger,
  height,
  persisted = null,
  acceptedHeight = null,
  ownStakeTxid = null,
  mintContext = null,
}) {
  if (!setting) return null;
  const nextHeight = height + 1;
  const held = heldVote(nodeLedger, ownStakeTxid, nextHeight);
  const holding = (reason) => ({
    lane: setting.lane,
    V: setting.V,
    state: "holding",
    H: held.activationHeight,
    proposalId: held.id,
    reason,
    sendNow: false,
    signal: { V: held.version, H: held.activationHeight, rule_hash: held.ruleHash },
  });
  if (held && (held.version !== setting.V || held.ruleHash !== setting.ruleHash)) {
    return holding(`this node's vote backs ${held.id} until that proposal is decided`);
  }
  const previous = previousVersionState(nodeLedger, setting.V, nextHeight);
  // A live vote for this setting's own (V, rule_hash) is kept while V - 1 is undecided too: a waiting or stopped plan
  // sends no signal, which would withdraw it (Fable v3 review round 2, N2).
  if (held && previous.state !== "decided") {
    return holding(`version ${setting.V - 1} is not LOCKED_IN or ACTIVE; keeping this node's vote for ${held.id}`);
  }
  if (previous.state === "failed") {
    return {
      lane: setting.lane,
      V: setting.V,
      state: "stopped",
      H: null,
      proposalId: previous.proposal.id,
      reason:
        `version ${setting.V - 1} FAILED (${previous.proposal.id}) and can no longer be proposed; version ` +
        `${setting.V} cannot follow it automatically`,
      sendNow: false,
      signal: null,
    };
  }
  if (previous.state !== "decided") {
    return {
      lane: setting.lane,
      V: setting.V,
      state: "waiting",
      H: null,
      proposalId: null,
      reason: `version ${setting.V - 1} is not LOCKED_IN or ACTIVE yet`,
      sendNow: false,
      signal: null,
    };
  }
  const tripleRules = activeRuleVersionAt(nodeLedger, nextHeight) >= PROPOSAL_OPENING_RULE_VERSION;
  const base = { lane: setting.lane, V: setting.V };
  const matches = (nodeLedger?.upgradeVoting?.proposals ?? []).filter(
    (proposal) => proposal.version === setting.V && proposal.ruleHash === setting.ruleHash,
  );
  const stopped = (proposal, reason) => ({
    ...base,
    state: "stopped",
    H: proposal.activationHeight,
    proposalId: proposal.id,
    reason,
    sendNow: false,
    signal: null,
  });
  const decided = matches.find((proposal) => ["LOCKED_IN", "ACTIVE"].includes(proposal.status));
  if (decided) return stopped(decided, `proposal ${decided.id} is ${decided.status}`);
  const laneLive = matches.filter(
    (proposal) =>
      proposal.channel === setting.lane &&
      isSignalingProposal(proposal) &&
      nextHeight <= proposal.windowEndHeight &&
      proposal.activationHeight > nextHeight,
  );
  const sane = (proposal) =>
    setting.lane === "emergency" ||
    proposal.activationHeight - proposal.firstSignalHeight <= MAX_FOLLOWED_NORMAL_H_OFFSET;
  const followed =
    laneLive.find((proposal) => ownStakeTxid && proposal.proposerStakeTxid === ownStakeTxid) ?? laneLive.find(sane);
  if (followed) {
    return {
      ...base,
      state: "signaling",
      H: followed.activationHeight,
      proposalId: followed.id,
      proposer: followed.proposerStakeTxid === ownStakeTxid ? "this node" : followed.proposerStakeTxid,
      sendNow: false,
      signal: { V: setting.V, H: followed.activationHeight, rule_hash: setting.ruleHash },
    };
  }
  // A FAILED proposal for the tuple stops the node only when nothing live is left to follow: consensus checks a failed
  // tuple only when a new proposal opens, so a live one keeps counting votes (Fable review round 3, R1).
  const failed = matches.find((proposal) => proposal.status === "FAILED");
  if (failed && !tripleRules) {
    return stopped(failed, `proposal ${failed.id} FAILED; this (V, rule_hash) can no longer be proposed`);
  }
  // From rule version 3 the node's own FAILED proposal does not stop it either: its cooldown blocks it, then it opens
  // again with another H, until MAX_CONSECUTIVE_OWN_FAILED_PROPOSALS of its own proposals in the lane failed in a row.
  // A cancelled proposal still stops it.
  if (tripleRules) {
    const own = matches
      .filter(
        (proposal) => ownStakeTxid && proposal.proposerStakeTxid === ownStakeTxid && proposal.channel === setting.lane,
      )
      .sort((left, right) => left.firstSignalHeight - right.firstSignalHeight);
    const lastFailures = own.slice(-MAX_CONSECUTIVE_OWN_FAILED_PROPOSALS);
    if (
      lastFailures.length === MAX_CONSECUTIVE_OWN_FAILED_PROPOSALS &&
      lastFailures.every((proposal) => proposal.status === "FAILED")
    ) {
      return stopped(
        lastFailures.at(-1),
        `repeated failures: this node's last ${MAX_CONSECUTIVE_OWN_FAILED_PROPOSALS} proposals for this (V, rule_hash) ` +
          `in the ${setting.lane} lane FAILED`,
      );
    }
  }
  const ownEnded = matches.find(
    (proposal) =>
      ownStakeTxid &&
      proposal.proposerStakeTxid === ownStakeTxid &&
      proposal.channel === setting.lane &&
      !(tripleRules && proposal.status === "FAILED"),
  );
  if (ownEnded)
    return stopped(ownEnded, `this node's proposal ${ownEnded.id} is ${ownEnded.status} or its window ended`);
  const ignored = laneLive.map((proposal) => `${proposal.id} (H ${proposal.activationHeight} is too far)`);
  const samePersisted =
    persisted &&
    persisted.lane === setting.lane &&
    persisted.V === setting.V &&
    persisted.ruleHash === setting.ruleHash;
  const unbacked =
    samePersisted && Number.isSafeInteger(acceptedHeight) && acceptedHeight >= (persisted.sentHeight ?? Infinity);
  const failedHeights = new Set(
    tripleRules ? matches.filter((proposal) => proposal.status === "FAILED").map((p) => p.activationHeight) : [],
  );
  let H;
  if (setting.lane === "emergency") {
    H = nextHeight + EMERGENCY_SIGNAL_BLOCKS + EMERGENCY_ACTIVATION_DELAY;
  } else {
    const minimum = nextHeight + NORMAL_SIGNAL_BLOCKS + NORMAL_ACTIVATION_DELAY;
    H =
      samePersisted && !unbacked && persisted.H >= minimum && !failedHeights.has(persisted.H)
        ? persisted.H
        : minimum + NORMAL_SIGNAL_H_MARGIN_BLOCKS;
    while (failedHeights.has(H)) H += 1;
  }
  if (!Number.isSafeInteger(H) || H <= nextHeight || H > 0xffffffff) {
    throw new RangeError(`upgrade signal H ${H} does not fit after tip ${height}`);
  }
  const ownStake = ownStakeTxid ? nodeLedger?.stakes?.get?.(ownStakeTxid) : null;
  const anchorExempt =
    tripleRules &&
    Boolean(ownStake) &&
    mintContext !== null &&
    isGuardianAnchorStake(nodeLedger, ownStake, nextHeight, mintContext) &&
    !laneHasAnchorProposal(nodeLedger, setting.lane, mintContext);
  const blockedReason =
    proposalBlockedReason(nodeLedger, setting.lane, ownStakeTxid, nextHeight, anchorExempt) ??
    (failedHeights.has(H) ? `proposal (V ${setting.V}, H ${H}) already FAILED; waiting a block for another H` : null);
  const reasons = [
    ...(blockedReason ? [blockedReason] : []),
    ...(unbacked && !blockedReason
      ? [`a DIGEST signalling H ${persisted.H} was accepted at or after ${persisted.sentHeight} but opened no proposal`]
      : []),
    ...(ignored.length > 0 ? [`ignoring ${ignored.join(", ")}`] : []),
  ];
  const state = blockedReason ? "blocked" : unbacked ? "unbacked" : "opening";
  return {
    ...base,
    state,
    H,
    proposalId: null,
    ...(reasons.length > 0 ? { reason: reasons.join("; ") } : {}),
    sendNow:
      state === "opening" ||
      (state === "unbacked" &&
        setting.lane === "emergency" &&
        (persisted?.retries ?? 0) < MAX_IMMEDIATE_EMERGENCY_SIGNAL_RETRIES),
    signal: { V: setting.V, H, rule_hash: setting.ruleHash },
  };
}

// The live, undecided proposal this stake's latest vote backs at `nextHeight`, or null.
function heldVote(nodeLedger, ownStakeTxid, nextHeight) {
  if (!ownStakeTxid) return null;
  const voting = nodeLedger?.upgradeVoting;
  const latest = (voting?.latestSignals ?? []).find((entry) => entry.stakeTxid === ownStakeTxid);
  if (!latest) return null;
  const proposal = (voting.proposals ?? []).find((candidate) => candidate.id === latest.proposalId);
  return proposal && isSignalingProposal(proposal) && nextHeight <= proposal.windowEndHeight ? proposal : null;
}

// Whether version V may be proposed at `nextHeight`:
// - decided: V - 1 is the genesis version, or a proposal for V - 1 with this software's rule hash is LOCKED_IN or ACTIVE;
// - failed: a proposal for V - 1 FAILED, none is live, and the rules active at `nextHeight` are older than version 3,
//   so (V - 1, rule_hash) can never be proposed again (Fable v3 review round 2, N1). The planner does not jump over V - 1
//   on its own;
// - pending: otherwise (V - 1 may still lock).
function previousVersionState(nodeLedger, V, nextHeight) {
  if (V - 1 <= ruleVersionsOf(nodeLedger).genesisVersion) return { state: "decided" };
  const ruleHash = implementedUpgradeRuleHash(V - 1);
  const previous = (nodeLedger?.upgradeVoting?.proposals ?? []).filter(
    (proposal) => proposal.version === V - 1 && proposal.ruleHash === ruleHash,
  );
  if (previous.some((proposal) => proposal.status === "LOCKED_IN" || proposal.status === "ACTIVE")) {
    return { state: "decided" };
  }
  const failed = previous.find((proposal) => proposal.status === "FAILED");
  if (
    failed &&
    !previous.some(isSignalingProposal) &&
    activeRuleVersionAt(nodeLedger, nextHeight) < PROPOSAL_OPENING_RULE_VERSION
  ) {
    return { state: "failed", proposal: failed };
  }
  return { state: "pending" };
}

// "H 1234", or "no H" for a plan without an activation height (waiting, stopped because V - 1 FAILED, configured).
function heightLabel(H) {
  return Number.isSafeInteger(H) ? `H ${H}` : "no H";
}

function upgradeSignalLogLine(view) {
  const what = `upgrade signal ${view.lane} V=${view.V}`;
  if (view.state === "signaling" && view.proposer !== "this node") {
    return (
      `WARNING: ${what} follows proposal ${view.proposalId}, opened by stake ${view.proposer} (${heightLabel(view.H)}); ` +
      "check that this H is the intended activation height"
    );
  }
  if (view.state === "signaling") {
    return `${what}: signalling proposal ${view.proposalId} (${heightLabel(view.H)}, proposed by ${view.proposer})`;
  }
  if (view.state === "opening") {
    const extra = view.reason ? ` (${view.reason})` : "";
    return `${what}: no SIGNALING proposal of this node yet; the next DIGEST opens one with ${heightLabel(view.H)}${extra}`;
  }
  if (view.state === "holding") {
    return `${what}: holding this node's vote for ${view.proposalId} until it is decided; the new signal waits`;
  }
  if (view.state === "waiting") return `${what}: not signalled yet, ${view.reason}`;
  if (view.state === "stopped") return `${what}: stopped signalling, ${view.reason}; remove ZSAT_DIGEST_UPGRADE_SIGNAL`;
  if (view.state === "blocked") {
    return `WARNING: ${what} cannot open a proposal: ${view.reason}; the signal rides on the regular DIGESTs only`;
  }
  return `WARNING: ${what} is not backed by a SIGNALING proposal: ${view.reason}; signalling again with ${heightLabel(view.H)}`;
}

// The guardian-period context of the planner from the replay snapshot, as replay builds it (upgrade-voting.mjs), or null
// when the network or its mint start is unknown (getMintStartHeight refuses a network whose start is not frozen). The
// sold-out height is read only when the planner needs it.
function upgradeMintContextFor(network, snapshot) {
  if (typeof network !== "string" || !NETWORK_MINT_PARAMETERS[network]) return null;
  let mintStartHeight = snapshot?.ledger?.mintStartHeight;
  if (!Number.isSafeInteger(mintStartHeight)) {
    try {
      mintStartHeight = getMintStartHeight(network);
    } catch {
      return null;
    }
  }
  return {
    network,
    mintStartHeight,
    get mintSoldOutHeight() {
      return mintSoldOutHeightFromClose({
        startHeight: mintStartHeight,
        closeHeight: snapshot?.ledger?.mintCloseHeight ?? null,
        durationBlocks: NETWORK_MINT_PARAMETERS[network].durationBlocks,
      });
    },
  };
}

export function validateDigestSafetyMargin(value) {
  if (!Number.isSafeInteger(value) || value < 0 || value >= STATUS_DIGEST_INTERVAL_BLOCKS) {
    throw new RangeError(`digest safety margin must be an integer from 0 to ${STATUS_DIGEST_INTERVAL_BLOCKS - 1}`);
  }
  return value;
}

/**
 * The fee cap for the next DIGEST broadcast: the operator's emergency cap once at most `emergencyBlocks` blocks remain
 * before the DIGEST deadline, the normal cap otherwise (and before the first accepted DIGEST, which has no deadline).
 */
export function digestFeeCap({
  blocksUntilDeadline,
  maxFeeRateSatPerVb,
  emergencyMaxFeeRateSatPerVb,
  emergencyBlocks,
}) {
  const emergency =
    emergencyMaxFeeRateSatPerVb > maxFeeRateSatPerVb &&
    Number.isSafeInteger(blocksUntilDeadline) &&
    blocksUntilDeadline <= emergencyBlocks;
  return { feeCapSatPerVb: emergency ? emergencyMaxFeeRateSatPerVb : maxFeeRateSatPerVb, emergency };
}

export function validateDigestFeeCaps({ maxFeeRateSatPerVb, emergencyMaxFeeRateSatPerVb, emergencyBlocks }) {
  if (!Number.isSafeInteger(maxFeeRateSatPerVb) || maxFeeRateSatPerVb < 1) {
    throw new RangeError("DIGEST maximum fee rate must be a positive integer");
  }
  if (!Number.isSafeInteger(emergencyMaxFeeRateSatPerVb) || emergencyMaxFeeRateSatPerVb < maxFeeRateSatPerVb) {
    throw new RangeError("DIGEST emergency fee rate cap must be an integer no lower than the normal cap");
  }
  if (
    !Number.isSafeInteger(emergencyBlocks) ||
    emergencyBlocks < 0 ||
    emergencyBlocks >= STATUS_DIGEST_INTERVAL_BLOCKS
  ) {
    throw new RangeError(`DIGEST emergency blocks must be an integer from 0 to ${STATUS_DIGEST_INTERVAL_BLOCKS - 1}`);
  }
}

export async function loadNodeSigningSecret(path, readSecret = readFile) {
  const fileInfo = await stat(path);
  if ((fileInfo.mode & 0o077) !== 0) throw new TypeError("node signing key file permissions must be 600 or stricter");
  const text = String(await readSecret(path, "utf8"));
  const keyMatch = /^(?<secret>(?:[0-9a-f]{2}){32})(?:\r?\n)?$/i.exec(text);
  if (!keyMatch) throw new TypeError("node signing key file must contain exactly 32 bytes of hex");
  return keyMatch.groups.secret.toLowerCase();
}

export function createDigestAutomation({
  secretHex,
  publicKey,
  follower,
  intervalBlocks = STATUS_DIGEST_INTERVAL_BLOCKS,
  safetyMargin = DEFAULT_DIGEST_SAFETY_MARGIN_BLOCKS,
  maxFeeRateSatPerVb = DEFAULT_DIGEST_MAX_FEE_RATE_SAT_VB,
  // Equal to the normal cap (the default) turns the emergency cap off.
  emergencyMaxFeeRateSatPerVb = maxFeeRateSatPerVb,
  emergencyBlocks = DEFAULT_DIGEST_EMERGENCY_BLOCKS,
  stateFile,
  network,
  genesisHash: configuredGenesisHash,
  getBlockHash: configuredGetBlockHash,
  buildAndBroadcast,
  recoverPendingInputs = async () => false,
  isTransactionKnown = async () => true,
  log = () => {},
  // parseUpgradeSignalSetting result, or null: the node signals it in its DIGESTs (planUpgradeSignal).
  upgradeSignalSetting = null,
  // M6: an operator-listed stake (ZSAT_NODE_STAKE_TXID) this instance serves, or null for the default: the earliest
  // active stake whose nodeSignPk is this node's key.
  stakeTxid: servedStakeTxid = null,
}) {
  if (servedStakeTxid !== null && (typeof servedStakeTxid !== "string" || !/^[0-9a-f]{64}$/.test(servedStakeTxid))) {
    throw new TypeError("served stake txid must be 64 lowercase hex");
  }
  const margin = validateDigestSafetyMargin(safetyMargin);
  validateDigestFeeCaps({ maxFeeRateSatPerVb, emergencyMaxFeeRateSatPerVb, emergencyBlocks });
  if (!Number.isSafeInteger(intervalBlocks) || intervalBlocks < 1) throw new RangeError("digest interval is invalid");
  const status = {
    state: secretHex ? "waiting" : "disabled",
    lastError: null,
    lastRpcMethod: null,
    lastAttemptHeight: null,
    lastAcceptedHeight: null,
    pendingTxid: null,
    stakeTxid: null,
    // The last height at which the node still counts as having a recent DIGEST, and how many blocks remain until it.
    deadlineHeight: null,
    blocksUntilDeadline: null,
    // The fee cap the last broadcast used, and whether it was the emergency cap near the deadline.
    feeCapSatPerVb: maxFeeRateSatPerVb,
    emergencyFeeCap: false,
    // The configured upgrade signal and what the node does with it (planUpgradeSignal), or null when none is set.
    upgradeSignal: upgradeSignalSetting
      ? { lane: upgradeSignalSetting.lane, V: upgradeSignalSetting.V, state: "configured", H: null, proposalId: null }
      : null,
  };
  let signalPlan = null;
  let stored = emptyStoredState();
  const upgradeMintContext = (snapshot) => upgradeMintContextFor(activeNetwork, snapshot);
  let activeNetwork = network ?? null;
  let activeGenesisHash = configuredGenesisHash ?? null;
  let activeGetBlockHash = configuredGetBlockHash;
  let latestChainTip = null;
  let lastLoggedError = null;
  let inFlight = false;
  let unavailableReason = null;
  let warnedNoStake = false;

  async function save() {
    if (!stateFile) return;
    if (
      typeof activeNetwork !== "string" ||
      typeof activeGenesisHash !== "string" ||
      !BLOCK_HASH_PATTERN.test(activeGenesisHash) ||
      latestChainTip === null
    ) {
      throw new Error("DIGEST chain identity is unavailable for state persistence");
    }
    stored = {
      ...stored,
      version: 2,
      network: activeNetwork,
      genesisHash: activeGenesisHash,
      tipHeight: latestChainTip.height,
      tipHash: latestChainTip.hash,
    };
    const temporaryPath = `${stateFile}.${randomUUID()}.tmp`;
    await writeFile(temporaryPath, `${JSON.stringify(stored)}\n`, { mode: 0o600, flag: "wx" });
    await chmod(temporaryPath, 0o600);
    await rename(temporaryPath, stateFile);
  }

  async function restore({
    network: restoreNetwork = activeNetwork,
    genesisHash: restoreGenesisHash = activeGenesisHash,
    getBlockHash = activeGetBlockHash,
  } = {}) {
    if (!stateFile) return;
    activeNetwork = restoreNetwork;
    activeGenesisHash = restoreGenesisHash;
    activeGetBlockHash = getBlockHash;
    try {
      const fileInfo = await stat(stateFile);
      if ((fileInfo.mode & 0o077) !== 0) throw new TypeError("DIGEST state file permissions must be 600 or stricter");
      const restored = JSON.parse(await readFile(stateFile, "utf8"));
      const hasChainMetadata =
        restored?.version === 2 &&
        restored.network === activeNetwork &&
        restored.genesisHash === activeGenesisHash &&
        Number.isSafeInteger(restored.tipHeight) &&
        restored.tipHeight >= 0 &&
        typeof restored.tipHash === "string" &&
        BLOCK_HASH_PATTERN.test(restored.tipHash) &&
        typeof activeGetBlockHash === "function";
      let recordedTipHash = null;
      if (hasChainMetadata) {
        try {
          recordedTipHash = await activeGetBlockHash(restored.tipHeight);
        } catch (error) {
          if (error?.code !== -8) throw error;
        }
      }
      const isSameChain = hasChainMetadata && recordedTipHash === restored.tipHash;
      if (
        isSameChain &&
        Array.isArray(restored.attemptedHeights) &&
        restored.attemptedHeights.length <= 2048 &&
        restored.attemptedHeights.every((height) => Number.isSafeInteger(height) && height >= 0)
      ) {
        stored = restored;
        if (stored.pending) {
          status.pendingTxid = stored.pending.txid;
          status.lastAttemptHeight = stored.pending.height;
          status.stakeTxid = stored.pending.stakeTxid ?? null;
        }
      } else {
        stored = emptyStoredState();
        status.pendingTxid = null;
        status.lastAttemptHeight = null;
        status.stakeTxid = null;
        log("discarded DIGEST state because its network, genesis, or recorded tip does not match the current chain");
      }
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }

  function recordError(error, height) {
    const code = digestErrorCode(error);
    const message =
      error?.rpcMethod !== undefined
        ? formatRpcDiagnostic(error, code)
        : error instanceof Error
          ? error.message
          : String(error);
    status.state = "error";
    status.lastError = code;
    status.lastRpcMethod = /^[a-z][a-z0-9_]*$/i.test(error?.rpcMethod ?? "") ? error.rpcMethod : null;
    status.lastAttemptHeight = height;
    if (lastLoggedError !== message) log(message);
    lastLoggedError = message;
  }

  // A broadcast whose fee bump hit ZSAT_DIGEST_MAX_FEE_RATE_SAT_VB only rebroadcast the previous DIGEST
  // (reusedPrevious): report it as fee_capped with a warning instead of a quiet "pending".
  function reportPendingBroadcast(result) {
    status.pendingTxid = result.txid;
    if (result.reusedPrevious !== true) {
      status.state = "pending";
      status.lastError = null;
      return;
    }
    status.state = "fee_capped";
    status.lastError = DIGEST_ERROR_CODES.FEE_CAP;
    const remaining =
      status.blocksUntilDeadline === null ? "no accepted DIGEST yet" : `${status.blocksUntilDeadline} blocks left`;
    log(
      `WARNING: DIGEST fee bump exceeds the fee cap; the pending DIGEST was rebroadcast unchanged (${remaining} ` +
        "before this node loses its recent DIGEST; raise ZSAT_DIGEST_MAX_FEE_RATE_SAT_VB, or set " +
        "ZSAT_DIGEST_EMERGENCY_MAX_FEE_RATE_SAT_VB for the last ZSAT_DIGEST_EMERGENCY_BLOCKS blocks, to bump it)",
    );
  }

  // Every DIGEST broadcast goes through here, so each one gets the cap that fits how close the deadline is.
  async function broadcastDigest(args) {
    const { feeCapSatPerVb, emergency } = digestFeeCap({
      blocksUntilDeadline: status.blocksUntilDeadline,
      maxFeeRateSatPerVb,
      emergencyMaxFeeRateSatPerVb,
      emergencyBlocks,
    });
    if (emergency && !status.emergencyFeeCap) {
      log(
        `WARNING: ${status.blocksUntilDeadline} blocks before the DIGEST deadline; fee bumps may now reach the ` +
          `emergency cap of ${feeCapSatPerVb} sat/vB (ZSAT_DIGEST_EMERGENCY_MAX_FEE_RATE_SAT_VB)`,
      );
    }
    status.feeCapSatPerVb = feeCapSatPerVb;
    status.emergencyFeeCap = emergency;
    const upgradeSignal = signalPlan?.signal ?? null;
    if (upgradeSignal && (signalPlan.state === "opening" || signalPlan.state === "unbacked")) {
      stored.upgradeSignal = nextPersistedUpgradeSignal(stored.upgradeSignal, signalPlan, args.height);
    }
    return buildAndBroadcast({ ...args, maxFeeRateSatPerVb: feeCapSatPerVb, upgradeSignal });
  }

  async function poll() {
    if (!secretHex || unavailableReason || inFlight) return;
    inFlight = true;
    try {
      await pollOnce();
    } catch (error) {
      const code = digestErrorCode(error);
      let shouldRecover = error?.code === -25 || isMissingInputError(error);
      let pendingInputsWereChecked = false;
      if (!shouldRecover && error?.code === -26 && isMempoolConflict(error) && stored.pending) {
        try {
          shouldRecover = await recoverPendingInputs(stored.pending);
          pendingInputsWereChecked = true;
        } catch (recoveryError) {
          recordError(recoveryError, follower.height);
          return;
        }
      }
      if (shouldRecover) {
        if (stored.pending && !pendingInputsWereChecked) {
          try {
            await recoverPendingInputs(stored.pending);
          } catch (recoveryError) {
            recordError(recoveryError, follower.height);
            return;
          }
        }
        if (stored.pending) {
          stored.attemptedHeights = stored.attemptedHeights.filter((height) => height !== stored.pending.height);
        }
        stored.attemptedHeights = stored.attemptedHeights.filter((height) => height !== follower.height);
        stored.pending = null;
        status.pendingTxid = null;
        status.state = "recovering";
        status.lastError = code;
        status.lastAttemptHeight = follower.height;
        const message =
          error?.rpcMethod !== undefined
            ? formatRpcDiagnostic(error, code)
            : error instanceof Error
              ? error.message
              : String(error);
        if (lastLoggedError !== message) log(message);
        lastLoggedError = message;
        await save();
      } else {
        recordError(error, follower.height);
      }
    } finally {
      inFlight = false;
    }
  }

  // Fable review 18 H-1: the state file may record DIGESTs of another stake: a stranger's stake with this key that
  // the file served before ZSAT_NODE_STAKE_TXID was set, the stake of a replaced key (NODE_KEY_REPLACE=1), or a stake
  // unstaked before a restake with the same key. Those DIGESTs say nothing about the stake served now: treating them as
  // its own would "re-issue" them every block from inputs they already spent, and this stake would never get a DIGEST.
  // So they are dropped (a pending one after its still-unspent inputs are unlocked). An entry without a stakeTxid
  // cannot be shown to be this stake's and is dropped too: the stake then gets a fresh DIGEST when one is due.
  async function discardOtherStakeState(stakeTxid) {
    const otherPending = stored.pending && stored.pending.stakeTxid !== stakeTxid ? stored.pending : null;
    const otherAccepted = stored.accepted && stored.accepted.stakeTxid !== stakeTxid ? stored.accepted : null;
    if (!otherPending && !otherAccepted) return;
    if (otherPending) {
      await recoverPendingInputs(otherPending);
      stored.pending = null;
      status.pendingTxid = null;
    }
    if (otherAccepted) stored.accepted = null;
    stored.attemptedHeights = [];
    const recorded = (otherPending ?? otherAccepted).stakeTxid ?? "unknown";
    log(`discarded DIGEST state recorded for STAKE ${recorded}; serving STAKE ${stakeTxid}`);
    await save();
  }

  async function pollOnce() {
    const snapshot = await follower.read((current) => current);
    if (stateFile) {
      const tipHash = snapshot.blockRecords?.get(snapshot.height)?.hash;
      if (
        !Number.isSafeInteger(snapshot.height) ||
        snapshot.height < 0 ||
        typeof tipHash !== "string" ||
        !BLOCK_HASH_PATTERN.test(tipHash)
      ) {
        throw new Error("DIGEST state tip is unavailable for persistence");
      }
      latestChainTip = { height: snapshot.height, hash: tipHash };
    }
    const candidates = [...snapshot.nodeLedger.stakes.values()]
      .filter(
        (stake) =>
          stake.nodeSignPk === publicKey &&
          (servedStakeTxid === null || stake.stakeTxid === servedStakeTxid) &&
          stake.stakedAtHeight <= snapshot.height &&
          !stake.unstakeCompleted &&
          (stake.unstakeRequestedHeight === null || stake.unstakeRequestedHeight > snapshot.height),
      )
      .sort((left, right) => {
        if (left.stakedAtHeight !== right.stakedAtHeight) return left.stakedAtHeight - right.stakedAtHeight;
        if (left.stakeTxid === right.stakeTxid) return 0;
        return left.stakeTxid < right.stakeTxid ? -1 : 1;
      });
    if (candidates.length === 0) {
      status.state = "no_stake";
      status.stakeTxid = null;
      status.lastAcceptedHeight = null;
      status.deadlineHeight = null;
      status.blocksUntilDeadline = null;
      if (!warnedNoStake) {
        log(
          servedStakeTxid === null
            ? "no active STAKE matches the configured node signing key; waiting for a matching STAKE"
            : `listed STAKE ${servedStakeTxid} is not an active stake of this node signing key; skipping it`,
        );
        warnedNoStake = true;
      }
      return;
    }
    warnedNoStake = false;
    const stake = candidates[0];
    await discardOtherStakeState(stake.stakeTxid);
    status.stakeTxid = stake.stakeTxid;
    if (status.state === "no_stake" || status.state === "waiting") {
      status.state = "ready";
      status.lastError = null;
    }
    const acceptedHeight = snapshot.nodeLedger.latestDigestHeightByStakeTxid.get(stake.stakeTxid) ?? null;
    status.lastAcceptedHeight = acceptedHeight;
    status.deadlineHeight = acceptedHeight === null ? null : acceptedHeight + intervalBlocks;
    status.blocksUntilDeadline = acceptedHeight === null ? null : status.deadlineHeight - snapshot.height;
    // spec-upgrade-safety R3 (Fable review 2026-11-22, finding 5c): once the next block runs an upgrade this software
    // does not implement, its DIGESTs would attest roots under the wrong rules. Stop sending and bumping them; the
    // node can still UNSTAKE through a wallet. Upgrading the software resumes automatic DIGEST.
    if (getNodeUpgradeStatus(snapshot.nodeLedger, snapshot.height + 1) === "OUTDATED") {
      if (status.state !== "outdated") {
        log("this node runs outdated rules: automatic DIGEST stopped; upgrade the node software");
      }
      status.state = "outdated";
      return;
    }
    signalPlan = planUpgradeSignal({
      setting: upgradeSignalSetting,
      nodeLedger: snapshot.nodeLedger,
      height: snapshot.height,
      persisted: stored.upgradeSignal ?? null,
      acceptedHeight,
      ownStakeTxid: stake.stakeTxid,
      mintContext: upgradeMintContext(snapshot),
    });
    // A proposal backs the signal now: the next opening starts its retry count afresh.
    if (signalPlan?.state === "signaling" && stored.upgradeSignal?.retries) stored.upgradeSignal.retries = 0;
    if (signalPlan) {
      const view = { ...signalPlan };
      delete view.signal;
      delete view.sendNow;
      if (view.state !== status.upgradeSignal?.state || view.H !== status.upgradeSignal?.H) {
        log(upgradeSignalLogLine(view));
      }
      status.upgradeSignal = view;
    }
    const acceptedDigestWasReorged =
      stored.accepted && (acceptedHeight === null || acceptedHeight < stored.accepted.height);
    if (stored.pending) {
      const pendingTxids = new Set([stored.pending.txid, ...(stored.pending.replacedTxids ?? [])]);
      const includedPendingHeight = [...(snapshot.blockRecords?.entries() ?? [])]
        .filter(([, record]) => blockContainsDigest(record, pendingTxids))
        .map(([blockHeight]) => blockHeight)
        .sort((left, right) => left - right)[0];
      if (includedPendingHeight !== undefined && (acceptedHeight === null || acceptedHeight < stored.pending.height)) {
        stored.attemptedHeights = stored.attemptedHeights.filter((height) => height !== stored.pending.height);
        stored.pending = null;
        status.pendingTxid = null;
        status.state = "recovering";
        status.lastError = DIGEST_ERROR_CODES.REJECTED;
        await save();
        return;
      }
    }
    if (
      stored.pending &&
      (acceptedHeight === null || acceptedHeight < stored.pending.height) &&
      !(await isPendingDigestKnown(stored.pending))
    ) {
      const pendingInputsWereSpent = await recoverPendingInputs(stored.pending);
      if (pendingInputsWereSpent) {
        stored.attemptedHeights = stored.attemptedHeights.filter(
          (height) => height !== stored.pending.height && height !== snapshot.height,
        );
        stored.pending = null;
        status.pendingTxid = null;
        status.state = "recovering";
        status.lastError = DIGEST_ERROR_CODES.INPUTS_SPENT;
        status.lastAttemptHeight = snapshot.height;
        log("discarded DIGEST pending state after its transaction and inputs left the active chain and mempool");
        await save();
      }
    }
    if (stored.pending) {
      const pendingRecord = snapshot.blockRecords?.get(stored.pending.height);
      const pendingBlockWasReorged =
        (acceptedHeight === null || acceptedHeight < stored.pending.height) &&
        (snapshot.height < stored.pending.height ||
          (pendingRecord &&
            stored.pending.fields?.blockHash &&
            pendingRecord.hash !== stored.pending.fields.blockHash));
      if (pendingBlockWasReorged && stored.pending.lastAttemptTip !== snapshot.height) {
        stored.attemptedHeights = stored.attemptedHeights.filter((height) => height !== stored.pending.height);
        status.state = "replacing";
        status.lastAttemptHeight = snapshot.height;
        stored.pending.lastAttemptTip = snapshot.height;
        await save();
        const reissued = await broadcastDigest({
          snapshot,
          stake,
          height: snapshot.height,
          replacementOf: stored.pending,
          reorg: true,
        });
        stored.attemptedHeights.push(snapshot.height);
        stored.attemptedHeights = [...new Set(stored.attemptedHeights)]
          .sort((left, right) => left - right)
          .slice(-2048);
        stored.pending = {
          height: reissued.height ?? snapshot.height,
          lastAttemptTip: snapshot.height,
          stakeTxid: stake.stakeTxid,
          txid: reissued.txid,
          accepted: false,
          commitTxid: reissued.commitTxid,
          commitRawTransactionHex: reissued.commitRawTransactionHex,
          feeRateSatPerVb: reissued.feeRateSatPerVb,
          rawTransactionHex: reissued.rawTransactionHex,
          replacement: reissued.replacement,
          fields: reissued.fields ?? stored.pending.fields,
          feeCapped: reissued.reusedPrevious === true,
        };
        reportPendingBroadcast(reissued);
        await save();
        return;
      }
      status.pendingTxid = stored.pending.txid;
      status.state = stored.pending.feeCapped === true ? "fee_capped" : "pending";
      if (acceptedHeight !== null && acceptedHeight >= stored.pending.height) {
        stored.accepted =
          acceptedHeight === stored.pending.height
            ? stored.pending
            : { height: acceptedHeight, stakeTxid: stake.stakeTxid };
        stored.pending = null;
        status.pendingTxid = null;
        status.state = "ready";
        await save();
      } else if (snapshot.height > stored.pending.height && stored.pending.lastAttemptTip !== snapshot.height) {
        status.state = "replacing";
        status.lastAttemptHeight = snapshot.height;
        stored.pending.lastAttemptTip = snapshot.height;
        await save();
        const replacement = await broadcastDigest({
          snapshot,
          stake,
          height: snapshot.height,
          replacementOf: stored.pending,
        });
        stored.pending = {
          ...stored.pending,
          height: replacement.height ?? snapshot.height,
          replacedTxids: replacement.reusedPrevious
            ? stored.pending.replacedTxids
            : [...new Set([...(stored.pending.replacedTxids ?? []), stored.pending.txid])],
          lastAttemptTip: snapshot.height,
          txid: replacement.txid,
          commitTxid: replacement.commitTxid,
          commitRawTransactionHex: replacement.commitRawTransactionHex,
          feeRateSatPerVb: replacement.feeRateSatPerVb,
          rawTransactionHex: replacement.rawTransactionHex,
          replacement: replacement.replacement,
          fields: replacement.fields ?? stored.pending.fields,
          feeCapped: replacement.reusedPrevious === true,
        };
        reportPendingBroadcast(replacement);
        await save();
        return;
      }
    }
    if (acceptedDigestWasReorged && !stored.pending) {
      if (stored.accepted.lastAttemptTip === snapshot.height) return;
      stored.attemptedHeights = stored.attemptedHeights.filter((height) => height !== stored.accepted.height);
      status.state = "replacing";
      status.lastAttemptHeight = snapshot.height;
      stored.accepted.lastAttemptTip = snapshot.height;
      await save();
      const reissued = await broadcastDigest({
        snapshot,
        stake,
        height: snapshot.height,
        replacementOf: stored.accepted,
        reorg: true,
      });
      stored.attemptedHeights.push(snapshot.height);
      stored.attemptedHeights = [...new Set(stored.attemptedHeights)].sort((left, right) => left - right).slice(-2048);
      stored.pending = {
        height: reissued.height ?? snapshot.height,
        lastAttemptTip: snapshot.height,
        stakeTxid: stake.stakeTxid,
        txid: reissued.txid,
        accepted: false,
        commitTxid: reissued.commitTxid,
        commitRawTransactionHex: reissued.commitRawTransactionHex,
        feeRateSatPerVb: reissued.feeRateSatPerVb,
        rawTransactionHex: reissued.rawTransactionHex,
        replacement: reissued.replacement,
        fields: reissued.fields ?? stored.accepted.fields,
      };
      stored.accepted = null;
      status.pendingTxid = reissued.txid;
      status.state = "pending";
      status.lastError = null;
      await save();
      return;
    }
    // A signal that still has to open its proposal is sent at once instead of waiting for the DIGEST interval.
    const signalNeedsDigest = signalPlan?.sendNow === true;
    const dueHeight =
      acceptedHeight === null || snapshot.height - acceptedHeight >= intervalBlocks - margin || signalNeedsDigest;
    if (!dueHeight || stored.pending || stored.attemptedHeights.includes(snapshot.height)) return;
    if (typeof buildAndBroadcast !== "function") throw new Error("DIGEST relay wallet is unavailable");
    status.state = "sending";
    status.lastAttemptHeight = snapshot.height;
    stored.attemptedHeights.push(snapshot.height);
    stored.attemptedHeights = [...new Set(stored.attemptedHeights)].sort((left, right) => left - right).slice(-2048);
    await save();
    const result = await broadcastDigest({ snapshot, stake, height: snapshot.height, replacementOf: null });
    stored.pending = {
      height: snapshot.height,
      lastAttemptTip: null,
      stakeTxid: stake.stakeTxid,
      txid: result.txid,
      accepted: false,
      commitTxid: result.commitTxid,
      commitRawTransactionHex: result.commitRawTransactionHex,
      feeRateSatPerVb: result.feeRateSatPerVb,
      rawTransactionHex: result.rawTransactionHex,
      replacement: result.replacement,
      fields: result.fields,
    };
    status.pendingTxid = result.txid;
    status.state = "pending";
    status.lastError = null;
    await save();
  }

  async function isPendingDigestKnown(pending) {
    const txids = [...new Set([pending.txid, pending.commitTxid, ...(pending.replacedTxids ?? [])])].filter(
      (txid) => typeof txid === "string" && /^[0-9a-f]{64}$/i.test(txid),
    );
    for (const txid of txids) {
      if (await isTransactionKnown(txid)) return true;
    }
    return false;
  }

  return {
    restore,
    poll,
    recordFailure(error) {
      recordError(error, follower.height);
    },
    setUnavailable(reason) {
      unavailableReason = String(reason);
      status.state = "unavailable";
      status.lastError = DIGEST_ERROR_CODES.RELAY;
      log(unavailableReason);
    },
    get status() {
      return { ...status };
    },
  };
}
