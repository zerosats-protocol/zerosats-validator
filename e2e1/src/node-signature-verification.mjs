import {
  verifyNodeDigest as verifyCoreNodeDigest,
  verifyNodeUnstake as verifyCoreNodeUnstake,
} from "../../packages/zsat-core/src/state/node-signatures.mjs";

const TXID_HEX = /^[0-9a-f]{64}$/i;
const SIGNATURE_HEX = /^[0-9a-f]{128}$/i;
const PUBLIC_KEY_HEX = /^[0-9a-f]{64}$/i;

/** Verify a canonical node UNSTAKE signature. Invalid formats return false. */
export function verifyNodeUnstake(stakeTxid, sigHex, nodeSignPk) {
  if (
    typeof stakeTxid !== "string" ||
    !TXID_HEX.test(stakeTxid) ||
    typeof sigHex !== "string" ||
    !SIGNATURE_HEX.test(sigHex) ||
    typeof nodeSignPk !== "string" ||
    !PUBLIC_KEY_HEX.test(nodeSignPk)
  ) {
    return false;
  }
  return verifyCoreNodeUnstake({ stakeTxid, sig: sigHex, nodeSignPk });
}

/** Verify a canonical node DIGEST signature. Invalid or incomplete fields return false. */
export function verifyNodeDigest(fields, sigHex, nodeSignPk) {
  if (
    !fields ||
    typeof fields !== "object" ||
    Array.isArray(fields) ||
    typeof fields.stakeTxid !== "string" ||
    !TXID_HEX.test(fields.stakeTxid) ||
    !Number.isSafeInteger(fields.height) ||
    !Number.isSafeInteger(fields.running_version) ||
    !fields.signal ||
    typeof fields.signal !== "object" ||
    !Number.isSafeInteger(fields.signal.V) ||
    !Number.isSafeInteger(fields.signal.H) ||
    typeof fields.signal.rule_hash !== "string" ||
    !TXID_HEX.test(fields.signal.rule_hash) ||
    typeof (fields.stateRoot ?? fields.state_root) !== "string" ||
    !TXID_HEX.test(fields.stateRoot ?? fields.state_root) ||
    typeof fields.blockHash !== "string" ||
    !TXID_HEX.test(fields.blockHash) ||
    typeof sigHex !== "string" ||
    !SIGNATURE_HEX.test(sigHex) ||
    typeof nodeSignPk !== "string" ||
    !PUBLIC_KEY_HEX.test(nodeSignPk)
  ) {
    return false;
  }
  return verifyCoreNodeDigest({ ...fields, sig: sigHex, nodeSignPk });
}
