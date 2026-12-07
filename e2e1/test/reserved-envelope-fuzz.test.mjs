import test from "node:test";
import assert from "node:assert/strict";
import { applyEnvelope, encodeEnvelope, ENVELOPE_TYPES, parseEnvelope } from "../src/exp2/envelope.mjs";

function randomBytes(seed, length) {
  let state = seed >>> 0;
  const bytes = Buffer.alloc(length);
  for (let i = 0; i < length; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    bytes[i] = state & 0xff;
  }
  return bytes;
}

test("PAY and DEPLOY are ignored and preserve validator state", () => {
  const state = { root: "state-before", sequence: 7 };
  for (const type of [ENVELOPE_TYPES.PAY, ENVELOPE_TYPES.DEPLOY]) {
    const parsed = parseEnvelope(encodeEnvelope({ type, assetId: 0, memoHash: Buffer.alloc(32, type) }));
    assert.equal(parsed.kind, "ignored");
    assert.equal(parsed.reason, "reserved_type");
    assert.equal(applyEnvelope(state, encodeEnvelope({ type, assetId: 0 })), state);
  }
});

test("envelope parser handles 100000 deterministic random byte strings without throwing", () => {
  let accepted = 0,
    ignored = 0,
    malformed = 0;
  for (let i = 0; i < 100000; i++) {
    const length = randomBytes(0x5a17 + i, 4)[0] % 80;
    const parsed = parseEnvelope(randomBytes(0x5a17 + i, length));
    assert.ok(["active", "ignored", "malformed"].includes(parsed.kind));
    if (parsed.kind === "active") accepted++;
    else if (parsed.kind === "ignored") ignored++;
    else malformed++;
  }
  assert.equal(accepted + ignored + malformed, 100000);
});
