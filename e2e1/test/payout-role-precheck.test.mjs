import test from "node:test";
import assert from "node:assert/strict";
import { checkPayoutScriptRole } from "../wallet-api/index.mjs";

const currentScriptHex = `0014${"11".repeat(20)}`;
const nextScriptHex = `0014${"22".repeat(20)}`;
const stakeScriptHex = `0014${"33".repeat(20)}`;
const ownerId = "owner-1";

function statusView({ referrers = {}, stakes = [], height = 100 } = {}) {
  return { height, referrers, nodes: { stakes } };
}

test("referrer payout precheck accepts an unused script", () => {
  assert.deepEqual(
    checkPayoutScriptRole({ statusView: statusView(), scriptHex: nextScriptHex, role: "referrer", ownerId }),
    { ok: true, code: null, checked: true },
  );
});

test("referrer payout precheck rejects a script used by an active stake", () => {
  const view = statusView({ stakes: [{ nodePayoutScriptHex: stakeScriptHex, unstakeCompleted: false }] });
  assert.deepEqual(checkPayoutScriptRole({ statusView: view, scriptHex: stakeScriptHex, role: "referrer", ownerId }), {
    ok: false,
    code: "PAYOUT_SCRIPT_IN_USE_BY_STAKE",
    checked: true,
  });
});

test("referrer payout precheck accepts the owner's already registered script", () => {
  const view = statusView({ referrers: { [ownerId]: { payoutScriptHex: currentScriptHex, registrationHeight: 100 } } });
  assert.deepEqual(
    checkPayoutScriptRole({ statusView: view, scriptHex: currentScriptHex.toUpperCase(), role: "referrer", ownerId }),
    { ok: true, code: null, checked: true },
  );
});

test("referrer payout precheck rejects a change one block before the grace boundary", () => {
  const view = statusView({
    height: 242,
    referrers: { [ownerId]: { payoutScriptHex: currentScriptHex, registrationHeight: 100 } },
  });
  assert.deepEqual(checkPayoutScriptRole({ statusView: view, scriptHex: nextScriptHex, role: "referrer", ownerId }), {
    ok: false,
    code: "REFERRER_PAYOUT_CHANGE_TOO_SOON",
    checked: true,
  });
});

test("referrer payout precheck accepts a change exactly at the grace boundary", () => {
  const view = statusView({
    height: 243,
    referrers: { [ownerId]: { payoutScriptHex: currentScriptHex, registrationHeight: 100 } },
  });
  assert.deepEqual(checkPayoutScriptRole({ statusView: view, scriptHex: nextScriptHex, role: "referrer", ownerId }), {
    ok: true,
    code: null,
    checked: true,
  });
});

test("payout precheck rejects a nonstandard script", () => {
  assert.deepEqual(checkPayoutScriptRole({ statusView: statusView(), scriptHex: "00", role: "referrer", ownerId }), {
    ok: false,
    code: "INVALID_PAYOUT_SCRIPT",
    checked: true,
  });
});

test("stake payout precheck accepts an unregistered script", () => {
  assert.deepEqual(checkPayoutScriptRole({ statusView: statusView(), scriptHex: stakeScriptHex, role: "stake" }), {
    ok: true,
    code: null,
    checked: true,
  });
});

test("stake payout precheck rejects a registered referrer script", () => {
  const view = statusView({ referrers: { [ownerId]: { payoutScriptHex: currentScriptHex } } });
  assert.deepEqual(checkPayoutScriptRole({ statusView: view, scriptHex: currentScriptHex, role: "stake" }), {
    ok: false,
    code: "STAKE_PAYOUT_IS_REFERRER_SCRIPT",
    checked: true,
  });
});

test("payout precheck marks a view without referrers as unchecked", () => {
  const view = { height: 100, nodes: { stakes: [] } };
  assert.deepEqual(checkPayoutScriptRole({ statusView: view, scriptHex: stakeScriptHex, role: "stake" }), {
    ok: null,
    code: "PAYOUT_ROLES_UNAVAILABLE",
    checked: false,
  });
});

test("payout precheck marks a view without nodes.stakes as unchecked", () => {
  const view = { height: 100, referrers: {} };
  assert.deepEqual(checkPayoutScriptRole({ statusView: view, scriptHex: stakeScriptHex, role: "stake" }), {
    ok: null,
    code: "PAYOUT_ROLES_UNAVAILABLE",
    checked: false,
  });
});

test("payout precheck rejects an unknown role", () => {
  assert.throws(() => checkPayoutScriptRole({ statusView: statusView(), scriptHex: stakeScriptHex, role: "buyer" }), {
    name: "TypeError",
    message: "unknown payout role buyer",
  });
});

test("referrer payout precheck requires ownerId so a change is not taken for a first registration", () => {
  for (const missingOwner of [undefined, null]) {
    assert.throws(
      () =>
        checkPayoutScriptRole({
          statusView: statusView(),
          scriptHex: nextScriptHex,
          role: "referrer",
          ownerId: missingOwner,
        }),
      { name: "TypeError", message: "ownerId is required for the referrer role" },
    );
  }
});

test("payout precheck rejects a height that is not a nonnegative safe integer", () => {
  for (const height of [-1, 1.5, "101", Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(
      () => checkPayoutScriptRole({ statusView: statusView(), scriptHex: stakeScriptHex, role: "stake", height }),
      { name: "TypeError", message: "height must be a nonnegative safe integer" },
    );
  }
});

test("payout precheck treats explicit null role lists as unchecked", () => {
  for (const view of [
    { height: 100, referrers: null, nodes: { stakes: [] } },
    { height: 100, referrers: {}, nodes: { stakes: null } },
  ]) {
    assert.deepEqual(checkPayoutScriptRole({ statusView: view, scriptHex: stakeScriptHex, role: "stake" }), {
      ok: null,
      code: "PAYOUT_ROLES_UNAVAILABLE",
      checked: false,
    });
  }
});
