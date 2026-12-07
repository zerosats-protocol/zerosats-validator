import test from "node:test";
import assert from "node:assert/strict";
import { NETWORK_MINT_PARAMETERS } from "../../packages/zsat-core/src/params/consensus.mjs";
import {
  voucherSettlementEventsAtHeight,
  voucherSettlementSealHeight,
  voucherSettlementSnapshotHeight,
} from "../../packages/zsat-core/src/rules/voucher-settlement-schedule.mjs";

const NO_SETTLEMENT_EVENT = Object.freeze({ sealPeriod: null, snapshotPeriod: null });

test("settlement schedule gives concrete regtest seal and snapshot heights", () => {
  const regtestMintStart = NETWORK_MINT_PARAMETERS.regtest.mintStartHeight;
  assert.equal(regtestMintStart, 0);
  const eventsAt = (height) => voucherSettlementEventsAtHeight(regtestMintStart, height);
  assert.equal(voucherSettlementSealHeight(regtestMintStart, 1), 1008);
  assert.equal(voucherSettlementSnapshotHeight(regtestMintStart, 1), 1003);
  assert.equal(voucherSettlementSealHeight(regtestMintStart, 2), 2016);
  assert.equal(voucherSettlementSnapshotHeight(regtestMintStart, 2), 2011);
  assert.deepEqual(eventsAt(1002), NO_SETTLEMENT_EVENT);
  assert.deepEqual(eventsAt(1003), { sealPeriod: null, snapshotPeriod: 1 });
  assert.deepEqual(eventsAt(1008), { sealPeriod: 1, snapshotPeriod: null });
  assert.deepEqual(eventsAt(1009), NO_SETTLEMENT_EVENT);
  assert.deepEqual(eventsAt(0), NO_SETTLEMENT_EVENT);
  assert.deepEqual(eventsAt(2011), { sealPeriod: null, snapshotPeriod: 2 });
});

test("settlement schedule offsets every period by the signet mint start height", () => {
  const signetMintStart = NETWORK_MINT_PARAMETERS.signet.mintStartHeight;
  assert.equal(signetMintStart, 330980);
  const eventsAt = (height) => voucherSettlementEventsAtHeight(signetMintStart, height);
  assert.equal(voucherSettlementSealHeight(signetMintStart, 1), 331988);
  assert.equal(voucherSettlementSnapshotHeight(signetMintStart, 1), 331983);
  assert.deepEqual(eventsAt(331582), NO_SETTLEMENT_EVENT);
  assert.deepEqual(eventsAt(331983), { sealPeriod: null, snapshotPeriod: 1 });
  assert.deepEqual(eventsAt(331988), { sealPeriod: 1, snapshotPeriod: null });
  assert.deepEqual(eventsAt(331589), NO_SETTLEMENT_EVENT);
  assert.deepEqual(eventsAt(330980), NO_SETTLEMENT_EVENT);
  assert.deepEqual(eventsAt(1008), NO_SETTLEMENT_EVENT);
});

test("settlement schedule rejects a period below 1 and non-integer heights", () => {
  assert.throws(() => voucherSettlementSealHeight(0, 0), {
    name: "RangeError",
    message: "settlement period must be an integer >= 1",
  });
  assert.throws(() => voucherSettlementEventsAtHeight(0, -1), {
    name: "RangeError",
    message: "height must be a nonnegative block height",
  });
  assert.throws(() => voucherSettlementSnapshotHeight(1.5, 1), {
    name: "RangeError",
    message: "mintStartHeight must be a nonnegative block height",
  });
});
