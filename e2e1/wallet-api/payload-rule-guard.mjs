// Fable review 2026-11-22, finding 3: every payload a wallet builds must carry the rule version active at the next
// block, which the node reports in statusView.ruleVersion (agreed across nodes by verifyNodeEndpointAgreement). LIST,
// BUY and TRANSFER are refused during the quiet period [H - 12, H) and whenever the node's upgrade status is not
// CURRENT (spec-upgrade-safety R3/R4), so no trade is built under one rule version and confirmed under the other.
import {
  currentPayloadRuleVersion,
  decodePayloadHeader,
  PAYLOAD_HEADER_LENGTH,
  setPayloadRuleVersion,
} from "../../packages/zsat-core/src/encoding/payload-envelope.mjs";
// The package's browser-safe byte class: wallet builders run in the browser, where Buffer does not exist.
import { Bytes } from "../../packages/zsat-core/src/encoding/bytes.mjs";
import { areWalletRuleDocuments, isWalletPhaseTwoOpen, isWalletRuleVersion } from "./wallet-network-rules.mjs";

export const QUIET_PERIOD_OPERATIONS = Object.freeze(["LIST", "BUY", "TRANSFER"]);
// Builders that spend the user's coins on what the nodes report, and so need an agreement that compared enough nodes.
// MINT and VOUCHER_BUY are not paused in the quiet period, but they are refused on an agreement that is not tradeable.
export const AGREEMENT_OPERATIONS = Object.freeze(["LIST", "BUY", "TRANSFER", "MINT", "VOUCHER_BUY"]);

function ruleError(code, message) {
  return Object.assign(new Error(message), { code });
}

// The header rule version for `operation` built from `statusView`; throws when the view has no usable rule state or
// when a trade must wait. `openInPhaseOne`: the payload is valid before phase two (MINT, registration-only CLAIM).
export function payloadRuleVersionForBuild(statusView, operation, { openInPhaseOne = operation === "MINT" } = {}) {
  const ruleVersion = statusView?.ruleVersion;
  if (!isWalletRuleVersion(ruleVersion)) {
    throw ruleError(
      "STATUS_RULE_VERSION_MISSING",
      `${operation}: statusView.ruleVersion is missing or not a rule version this wallet implements`,
    );
  }
  if (!areWalletRuleDocuments(statusView.ruleDocuments)) {
    throw ruleError(
      "RULE_DOCUMENTS_MISMATCH",
      `${operation}: the node runs other rules or network parameters than this wallet`,
    );
  }
  if (!openInPhaseOne && !isWalletPhaseTwoOpen(statusView.launchPhase, ruleVersion)) {
    throw ruleError("PHASE_TWO_NOT_OPEN", `${operation} is not open before phase two`);
  }
  if (QUIET_PERIOD_OPERATIONS.includes(operation)) {
    const upgrade = statusView.upgrade;
    if (!upgrade || typeof upgrade !== "object") {
      throw ruleError("STATUS_UPGRADE_MISSING", `${operation}: statusView.upgrade is missing`);
    }
    if (upgrade.quietPeriod === true) {
      throw ruleError(
        "UPGRADE_QUIET_PERIOD",
        `${operation} is paused: a rule upgrade activates within 12 blocks (quiet period)`,
      );
    }
    if (upgrade.status !== "CURRENT") {
      throw ruleError("NODE_NOT_CURRENT", `${operation}: the node's upgrade status is ${upgrade.status}, not CURRENT`);
    }
  }
  // Fable review round 4: a trade (and a MINT or VOUCHER_BUY) is built only on an agreement that compared enough
  // nodes. The caller passes the verifyNodeEndpointAgreement result as statusView.agreement (or the builder's
  // agreement argument).
  const agreement = statusView.agreement;
  if (AGREEMENT_OPERATIONS.includes(operation) && agreement && agreement.tradeable !== true) {
    throw ruleError(
      "NODE_AGREEMENT_NOT_TRADEABLE",
      `${operation}: only ${agreement.comparedNodes} of ${agreement.askedNodes} asked nodes could be compared`,
    );
  }
  return ruleVersion;
}

// `payloadHex` with header bytes 5-6 (the u16 rule version) set to `ruleVersion`. The header is outside hbody and every
// proof statement, so a payload encoded earlier (a TRANSFER proof result) can take the version of the build.
export function withPayloadHeaderRuleVersion(payloadHex, ruleVersion) {
  const bytes = Bytes.from(String(payloadHex), "hex");
  decodePayloadHeader(bytes.subarray(0, PAYLOAD_HEADER_LENGTH));
  if (!isWalletRuleVersion(ruleVersion)) throw new RangeError("unsupported payload rule version");
  bytes.writeUInt16LE(ruleVersion, 5);
  return bytes.toString("hex");
}

// Throws unless the header of `payloadHex` carries `ruleVersion`.
export function assertPayloadHeaderRuleVersion(payloadHex, ruleVersion, operation) {
  const header = decodePayloadHeader(Bytes.from(String(payloadHex), "hex").subarray(0, PAYLOAD_HEADER_LENGTH));
  if (header.ruleVersion !== ruleVersion) {
    throw ruleError(
      "PAYLOAD_RULE_VERSION_MISMATCH",
      `${operation}: the payload carries rule version ${header.ruleVersion}, not statusView.ruleVersion ${ruleVersion}`,
    );
  }
}

// Every built transaction must carry the version it was built for (Fable review round 2, N1).
function checkedBuildResult(result, ruleVersion, operation) {
  if (typeof result?.payloadHex === "string") assertPayloadHeaderRuleVersion(result.payloadHex, ruleVersion, operation);
  return result;
}

// The statusView a trading builder checks: the caller's statusView with the builder's `agreement` argument (the
// verifyNodeEndpointAgreement result), when given, attached as statusView.agreement.
export function withAgreement(args) {
  if (!args?.agreement) return args?.statusView;
  return { ...args.statusView, agreement: args.agreement };
}

// Runs `build` with the payload header rule version taken from `statusView`, then restores the previous version and
// checks the header of the payload the build returns.
export function withStatusRuleVersion(statusView, operation, build, phaseOptions = {}) {
  const ruleVersion = payloadRuleVersionForBuild(statusView, operation, phaseOptions);
  const previous = currentPayloadRuleVersion();
  setPayloadRuleVersion(ruleVersion);
  let result;
  try {
    result = build(ruleVersion);
  } catch (error) {
    setPayloadRuleVersion(previous);
    throw error;
  }
  if (result && typeof result.then === "function") {
    return result
      .finally(() => setPayloadRuleVersion(previous))
      .then((built) => checkedBuildResult(built, ruleVersion, operation));
  }
  setPayloadRuleVersion(previous);
  return checkedBuildResult(result, ruleVersion, operation);
}
