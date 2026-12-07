// Fable review 2026-11-22, finding 4: the relay must not broadcast or fund a payload the next block would reject. A
// payload header must carry the rule version active at the next block, and LIST, BUY and TRANSFER are refused in the
// quiet period [H - 12, H) (spec-upgrade-safety R4), on /relay/tx, /relay/quote and /relay/submit alike.
import { Transaction } from "@scure/btc-signer";
import { PAYLOAD_PROTOCOL_ID, PAYLOAD_TYPES } from "../../packages/zsat-core/src/encoding/payload-envelope.mjs";
import { statusRuleState } from "../../packages/zsat-core/src/status-view-raw.mjs";
import { inlineCarrierPayloadOfWitness } from "../../packages/zsat-core/src/encoding/script-validation.mjs";

const QUIET_PERIOD_TYPE_IDS = new Set([PAYLOAD_TYPES.LIST, PAYLOAD_TYPES.BUY, PAYLOAD_TYPES.TRANSFER]);
const TYPE_NAMES = new Map(Object.entries(PAYLOAD_TYPES).map(([name, id]) => [id, name]));

// The header at `offset` of `bytes` ({ ruleVersion, typeId }), or null when no format 1 ZSAT header starts there.
function headerAt(bytes, offset) {
  if (offset + 8 > bytes.length) return null;
  for (let index = 0; index < PAYLOAD_PROTOCOL_ID.length; index += 1) {
    if (bytes[offset + index] !== PAYLOAD_PROTOCOL_ID[index]) return null;
  }
  if (bytes[offset + 4] !== 1) return null;
  return { ruleVersion: bytes[offset + 5] | (bytes[offset + 6] << 8), typeId: bytes[offset + 7] };
}

// The header of a payload that starts at byte 0, as a one-element list, or an empty list.
export function payloadHeaderAtStart(bytes) {
  const header = headerAt(bytes, 0);
  return header ? [header] : [];
}

// The ZSAT payload headers of a raw transaction: the header at offset 0 of each inline carrier payload (the payload in
// a carrier leaf script, the second-to-last witness item before a taproot control block), as consensus reads it. Bytes
// elsewhere in the witness are never read as a header (Fable review round 2, N5). Throws when the hex is not a
// transaction this parser reads; the relay then refuses it (fail-closed, server.mjs).
export function payloadHeadersInRawTransaction(rawTxHex) {
  const transaction = Transaction.fromRaw(Buffer.from(rawTxHex, "hex"), {
    allowUnknownInputs: true,
    allowUnknownOutputs: true,
    disableScriptCheck: true,
  });
  const headers = [];
  for (let index = 0; index < transaction.inputsLength; index += 1) {
    const witness = (transaction.getInput(index).finalScriptWitness ?? []).map((item) => Uint8Array.from(item));
    const payload = inlineCarrierPayloadOfWitness(witness);
    if (payload) headers.push(...payloadHeaderAtStart(payload));
  }
  return headers;
}

// Why the relay refuses these headers under `ruleState` ({ ruleVersion, upgrade: { quietPeriod } }), or null.
export function relayRuleRefusal(ruleState, headers) {
  // A follower that returned no rule state (only test doubles do) gives nothing to check against.
  if (!Number.isSafeInteger(ruleState?.ruleVersion)) return null;
  for (const { ruleVersion, typeId } of headers) {
    const type = TYPE_NAMES.get(typeId) ?? `type ${typeId}`;
    if (ruleVersion !== ruleState.ruleVersion) {
      return {
        status: 422,
        code: "RULE_VERSION_MISMATCH",
        message: `${type} payload carries rule version ${ruleVersion}; the next block requires ${ruleState.ruleVersion}`,
      };
    }
    if (ruleState.upgrade?.quietPeriod === true && QUIET_PERIOD_TYPE_IDS.has(typeId)) {
      return quietPeriodRefusal(type);
    }
  }
  return null;
}

export function quietPeriodRefusal(type) {
  return {
    status: 503,
    code: "UPGRADE_QUIET_PERIOD",
    message: `${type} is paused: a rule upgrade activates within 12 blocks`,
  };
}

// The rule state of the next block, read from the follower's current snapshot.
export async function currentRelayRuleState(follower) {
  return follower.read((snapshot) => statusRuleState(snapshot?.nodeLedger, snapshot?.height ?? -1));
}
