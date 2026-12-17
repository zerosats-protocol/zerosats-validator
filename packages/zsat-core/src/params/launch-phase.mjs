import { assertSupportedNetwork } from "./consensus.mjs";
import { isMintClosedAfterHeight } from "../rules/mint-height.mjs";

// A staged network launches with MINT and the registration-only CLAIM alone (phase one). Every other payload type opens
// in phase two. The test networks are not staged: every type has been open from their start.
// `phaseTwoRuleVersion` is the lowest rule version phase two runs under. Mainnet's version 4 is phase one alone
// (docs/rules), so no opening height lets version 4 accept another type.
// `phaseTwoOpeningHeight` null means phase two never opens. A release may move a height that has not been reached; one
// that has been reached must never change. It is not in the state root, so nodes with different heights agree until the
// first phase two transaction: wallets compare the height nodes report with their own
// (wallet-api/wallet-network-rules.mjs).
const PHASE_TWO_RULE_VERSION = 5;
const NOT_STAGED = Object.freeze({ staged: false, phaseTwoOpeningHeight: null, phaseTwoRuleVersion: null });
const LAUNCH_PHASES = Object.freeze({
  regtest: NOT_STAGED,
  signet: NOT_STAGED,
  mainnet: Object.freeze({ staged: true, phaseTwoOpeningHeight: null, phaseTwoRuleVersion: PHASE_TWO_RULE_VERSION }),
  rehearsal: Object.freeze({ staged: true, phaseTwoOpeningHeight: null, phaseTwoRuleVersion: PHASE_TWO_RULE_VERSION }),
});

// Rules that must change in the release that sets mainnet's opening height; the launch guard refuses one while this
// list is not empty. The first two periods run out while the network waits for phase two, so they must count from the
// later of the mint close and the phase two opening. The tests ask every rule that can be asked, all but the third,
// which is not decided; its entry goes together with a test of the decided rule.
export const PHASE_TWO_BLOCKERS = Object.freeze([
  "the market-open fallback counts from the mint close height (state/market-open-status.mjs)",
  "the upgrade guardian period counts from the mint (params/consensus.mjs upgradeGuardianEndHeight)",
  "the upgrade voting rule for a time with few staked nodes is not decided (state/upgrade-voting.mjs)",
  "a version that is locked in and not yet active can be proposed again (state/upgrade-voting.mjs)",
  "rule version 5, which phase two runs under, is not implemented (params/rule-versions.mjs)",
]);

export function launchPhaseFor(network) {
  return LAUNCH_PHASES[assertSupportedNetwork(network)];
}

function isPhaseTwoRuleVersion({ phaseTwoRuleVersion }, ruleVersion) {
  if (!Number.isInteger(phaseTwoRuleVersion)) throw new TypeError("a staged network names phase two's rule version");
  return Number.isInteger(ruleVersion) && ruleVersion >= phaseTwoRuleVersion;
}

/**
 * Whether phase two payloads are open in block `height`, whose active rule version is `ruleVersion`: only under phase
 * two's version, from the opening height on, and never in a block that can still hold a MINT. The last mint block is
 * the one at `mintCloseHeight`, by sell-out or by timeout, so the answer is the same for every transaction of a block.
 * An opening height that is not a positive integer never opens it: mainnet's is checked by the launch guard, but a
 * comparison alone would take "5", 5.5 or -1 for a height that has been reached.
 */
export function isPhaseTwoOpen(launchPhase, { height, mintCloseHeight, ruleVersion }) {
  const { staged, phaseTwoOpeningHeight } = launchPhase;
  if (!staged) return true;
  if (!isPhaseTwoRuleVersion(launchPhase, ruleVersion)) return false;
  if (!Number.isSafeInteger(phaseTwoOpeningHeight) || phaseTwoOpeningHeight < 1) return false;
  return height >= phaseTwoOpeningHeight && isMintClosedAfterHeight(height, mintCloseHeight);
}

/**
 * The `launchPhase` field of a node's status at `height`, as object fields; none on a network that is not staged.
 * `ruleVersionAt` gives the rule version active at a height.
 */
export function launchPhaseStatusField(launchPhase, { height, mintCloseHeight = null, ruleVersionAt }) {
  if (!launchPhase.staged) return {};
  const isOpenAt = (blockHeight) =>
    isPhaseTwoOpen(launchPhase, { height: blockHeight, mintCloseHeight, ruleVersion: ruleVersionAt(blockHeight) });
  return {
    launchPhase: {
      phase: isOpenAt(height) ? 2 : 1,
      phaseTwoOpeningHeight: launchPhase.phaseTwoOpeningHeight,
      openAtNextBlock: isOpenAt(height + 1),
    },
  };
}

/** True when `reported`, a node's launchPhase status, names the opening height of `own`. */
export function isSameLaunchPhase(own, reported) {
  return !own.staged || (Boolean(reported) && reported.phaseTwoOpeningHeight === own.phaseTwoOpeningHeight);
}

/**
 * A wallet may build a phase two payload under `ruleVersion`: that is a version of phase two, its own opening height is
 * set, and the node names that height and calls it open.
 */
export function isPhaseTwoOpenForWallet(own, reported, ruleVersion) {
  if (!own.staged) return true;
  if (!isPhaseTwoRuleVersion(own, ruleVersion)) return false;
  return own.phaseTwoOpeningHeight !== null && isSameLaunchPhase(own, reported) && reported.openAtNextBlock === true;
}

/** Mainnet's launch phases: staged, and an opening height only once nothing in `blockers` is left. */
export function assertMainnetLaunchPhase(launchPhase, { mintStartHeight, blockers = PHASE_TWO_BLOCKERS }) {
  const { staged, phaseTwoOpeningHeight } = launchPhase;
  if (staged !== true) throw new TypeError("MAINNET_LAUNCH_PARAMETER_INVALID: staged");
  if (phaseTwoOpeningHeight === null) return true;
  if (
    !Number.isSafeInteger(phaseTwoOpeningHeight) ||
    !Number.isSafeInteger(mintStartHeight) ||
    phaseTwoOpeningHeight <= mintStartHeight
  ) {
    throw new RangeError("MAINNET_LAUNCH_PARAMETER_INVALID: phaseTwoOpeningHeight");
  }
  if (blockers.length > 0) throw new Error(`MAINNET_PHASE_TWO_BLOCKED: ${blockers.join("; ")}`);
  return true;
}
