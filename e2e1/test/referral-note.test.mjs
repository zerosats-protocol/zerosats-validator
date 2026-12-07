import test from "node:test";
import assert from "node:assert/strict";
import { buildReferralNote, scanReferralNote } from "../src/referral-note.mjs";
import { REFERRAL_REWARD_ATOMIC_PER_SHARE } from "../../packages/zsat-core/src/params/consensus.mjs";

test("referral reward uses the specified Poseidon5 commitment and decrypts to that note", async () => {
  const viewSk = Buffer.alloc(32, 7);
  const { record, ciphertext } = await buildReferralNote({
    assetId: 0,
    shares: 3,
    rewardAtomicPerShare: REFERRAL_REWARD_ATOMIC_PER_SHARE.toString(),
    referrerViewSecretKey: viewSk,
    referrerPk: "1234567",
    rewardRho: "9876543",
    memoHash: Buffer.alloc(32, 4),
  });
  assert.equal(record.value, "300000000000");
  assert.equal(record.credits, "0");
  assert.equal(record.s, "0");
  assert.equal(
    (await scanReferralNote(viewSk, ciphertext, record.commitment, { referrerPk: "1234567", value: "300000000000" }))
      .ok,
    true,
  );
  assert.equal(
    (await scanReferralNote(viewSk, ciphertext, record.commitment, { referrerPk: "7654321", value: "300000000000" }))
      .reason,
    "reward commitment mismatch",
  );
  assert.equal(
    (await scanReferralNote(viewSk, ciphertext, record.commitment, { referrerPk: "1234567", value: "333333333334" }))
      .reason,
    "reward value mismatch",
  );
  assert.equal(
    (await scanReferralNote(Buffer.alloc(32, 8), ciphertext, record.commitment, { referrerPk: "1234567" })).ok,
    false,
  );
  const changed = Buffer.from(ciphertext);
  changed[changed.length - 1] ^= 1;
  assert.equal((await scanReferralNote(viewSk, changed, record.commitment, { referrerPk: "1234567" })).ok, false);
});

test("referral view key mismatch cannot authenticate changed ciphertext", async () => {
  const a = await buildReferralNote({
    assetId: 0,
    shares: 1,
    rewardAtomicPerShare: REFERRAL_REWARD_ATOMIC_PER_SHARE.toString(),
    referrerViewSecretKey: Buffer.alloc(32, 1),
    referrerPk: "99",
    rewardRho: "101",
    memoHash: Buffer.alloc(32),
  });
  const b = await buildReferralNote({
    assetId: 0,
    shares: 1,
    rewardAtomicPerShare: REFERRAL_REWARD_ATOMIC_PER_SHARE.toString(),
    referrerViewSecretKey: Buffer.alloc(32, 2),
    referrerPk: "99",
    rewardRho: "101",
    memoHash: Buffer.alloc(32),
  });
  assert.notDeepEqual(a.ciphertext, b.ciphertext);
});
