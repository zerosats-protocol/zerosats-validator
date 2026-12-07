import test from "node:test";
import assert from "node:assert/strict";
import { chooseTransferMode, validateTransferCreditSpend } from "../src/transfer-policy.mjs";

test("wallet rejects full-private mode when vouchers are insufficient", () => {
  assert.deepEqual(chooseTransferMode({ requestedMode: "full_private", availableCredits: 0 }), {
    ok: false,
    reason: "VOUCHERS_INSUFFICIENT",
    code: "VOUCHERS_INSUFFICIENT",
  });
});
test("wallet selects semi-private only with explicit self fee mode", () => {
  assert.equal(chooseTransferMode({ feeMode: "self", availableCredits: 0 }).mode, "semi_private");
});
test("wallet permits requested credit spends above three when available", () => {
  assert.equal(
    chooseTransferMode({ requestedMode: "full_private", availableCredits: 3, creditsToSpend: 2 }).creditsSpent,
    2,
  );
  assert.equal(
    chooseTransferMode({ requestedMode: "full_private", availableCredits: 3, creditsToSpend: 3 }).creditsSpent,
    3,
  );
  assert.equal(
    chooseTransferMode({ requestedMode: "full_private", availableCredits: 4, creditsToSpend: 4 }).creditsSpent,
    4,
  );
});
test("wallet derives voucher debit from the shared fee coverage formula", () => {
  assert.equal(
    chooseTransferMode({ requestedMode: "full_private", availableCredits: 3, vsize: 405, feeRateSatPerVb: 20 })
      .creditsSpent,
    3,
  );
});
test("validator rejects an attempted spend greater than the note credits", () => {
  assert.equal(validateTransferCreditSpend({ availableCredits: 5, creditsSpent: 6 }).ok, false);
});

test("wallet validates formula inputs before voucher arithmetic and reports formula override", () => {
  assert.equal(
    chooseTransferMode({ requestedMode: "full_private", availableCredits: 3, vsize: 0, feeRateSatPerVb: 1 }).ok,
    false,
  );
  const choice = chooseTransferMode({
    requestedMode: "full_private",
    availableCredits: 3,
    creditsToSpend: 1,
    vsize: 405,
    feeRateSatPerVb: 20,
  });
  assert.equal(choice.creditsSpent, 3);
  assert.match(choice.reason, /formula-based spend/);
});
