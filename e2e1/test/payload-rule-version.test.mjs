// spec-upgrade-safety R1/R4: the payload header may carry any rule version this software implements; replay then
// accepts only the version active at the transaction's height (upgrade-enforcement.test.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import { GENESIS_RULE_VERSION } from "../../packages/zsat-core/src/params/consensus.mjs";
import { HIGHEST_PAYLOAD_RULE_VERSION } from "../../packages/zsat-core/src/params/rule-versions.mjs";
import {
  PAYLOAD_RULE_VERSION,
  currentPayloadRuleVersion,
  decodePayloadHeader,
  encodePayloadHeader,
  isSupportedPayloadRuleVersion,
  setPayloadRuleVersion,
} from "../../packages/zsat-core/src/encoding/payload-envelope.mjs";
import { setWalletNetwork } from "../wallet-api/wallet-network.mjs";

setWalletNetwork("regtest");

function header(ruleVersion) {
  const bytes = Buffer.from("5a534154" + "01" + "0000" + "04", "hex");
  bytes.writeUInt16LE(ruleVersion, 5);
  return bytes;
}

test("the header decoder accepts every implemented rule version and nothing outside that range", () => {
  for (let ruleVersion = GENESIS_RULE_VERSION; ruleVersion <= HIGHEST_PAYLOAD_RULE_VERSION; ruleVersion += 1) {
    assert.equal(isSupportedPayloadRuleVersion(ruleVersion), true);
    assert.deepEqual(decodePayloadHeader(header(ruleVersion)), {
      protocol: "ZSAT",
      formatVersion: 1,
      ruleVersion,
      type: "BUY",
      typeId: 4,
    });
  }
  for (const ruleVersion of [0, HIGHEST_PAYLOAD_RULE_VERSION + 1, 0xffff]) {
    assert.equal(isSupportedPayloadRuleVersion(ruleVersion), false);
    assert.throws(() => decodePayloadHeader(header(ruleVersion)), {
      name: "TypeError",
      message: "unsupported payload rule version",
    });
  }
  // Rule version 1 payloads already on chain always stay decodable.
  assert.equal(decodePayloadHeader(header(1)).ruleVersion, 1);
});

test("builders write the genesis version until the process switches to the active version", () => {
  assert.equal(PAYLOAD_RULE_VERSION, GENESIS_RULE_VERSION);
  assert.equal(currentPayloadRuleVersion(), GENESIS_RULE_VERSION);
  assert.equal(encodePayloadHeader("BUY").toString("hex"), "5a5341540101" + "0004");
  for (let ruleVersion = GENESIS_RULE_VERSION; ruleVersion <= HIGHEST_PAYLOAD_RULE_VERSION; ruleVersion += 1) {
    const previous = setPayloadRuleVersion(ruleVersion);
    try {
      assert.equal(encodePayloadHeader("BUY").readUInt16LE(5), ruleVersion);
      assert.equal(encodePayloadHeader("BUY", { ruleVersion: GENESIS_RULE_VERSION }).readUInt16LE(5), 1);
    } finally {
      setPayloadRuleVersion(previous);
    }
  }
  assert.equal(currentPayloadRuleVersion(), GENESIS_RULE_VERSION);
  for (const ruleVersion of [0, HIGHEST_PAYLOAD_RULE_VERSION + 1, 1.5, "1"]) {
    assert.throws(() => setPayloadRuleVersion(ruleVersion), { name: "RangeError" });
    assert.throws(() => encodePayloadHeader("BUY", { ruleVersion }), { name: "RangeError" });
  }
  assert.equal(currentPayloadRuleVersion(), GENESIS_RULE_VERSION);
});

test("the wallet sets the header rule version of the payloads it builds", async () => {
  const walletApi = await import("../wallet-api/index.mjs");
  const walletBrowser = await import("../src/wallet-browser.mjs");
  assert.equal(walletBrowser.setWalletPayloadRuleVersion, walletApi.setWalletPayloadRuleVersion);
  assert.equal(walletApi.walletPayloadRuleVersion(), 1);
  assert.equal(walletApi.setWalletPayloadRuleVersion(2), 1);
  try {
    assert.equal(walletApi.walletPayloadRuleVersion(), 2);
    assert.equal(encodePayloadHeader("CANCEL").readUInt16LE(5), 2);
    assert.equal(walletApi.setWalletPayloadRuleVersion(3), 2);
    assert.equal(encodePayloadHeader("CANCEL").readUInt16LE(5), 3);
    assert.throws(() => walletApi.setWalletPayloadRuleVersion(4), { name: "RangeError" });
  } finally {
    walletApi.setWalletPayloadRuleVersion(1);
  }
  assert.equal(encodePayloadHeader("CANCEL").readUInt16LE(5), 1);
});

test("wallet builders take the header version from statusView and pause trades around H", async () => {
  const { payloadRuleVersionForBuild, withStatusRuleVersion } = await import("../wallet-api/payload-rule-guard.mjs");
  const view = (ruleVersion, upgrade) => ({ ruleVersion, upgrade });
  const current = { status: "CURRENT", quietPeriod: false };
  assert.equal(payloadRuleVersionForBuild(view(2, current), "BUY"), 2);
  assert.equal(payloadRuleVersionForBuild(view(1, current), "LIST"), 1);
  assert.equal(payloadRuleVersionForBuild(view(3, current), "BUY"), 3);
  for (const missing of [undefined, 0, 4, "2"]) {
    assert.throws(() => payloadRuleVersionForBuild(view(missing, current), "CANCEL"), {
      code: "STATUS_RULE_VERSION_MISSING",
    });
  }
  for (const operation of ["LIST", "BUY", "TRANSFER"]) {
    assert.throws(() => payloadRuleVersionForBuild(view(1, { status: "CURRENT", quietPeriod: true }), operation), {
      code: "UPGRADE_QUIET_PERIOD",
    });
    assert.throws(() => payloadRuleVersionForBuild(view(1, { status: "OUTDATED", quietPeriod: false }), operation), {
      code: "NODE_NOT_CURRENT",
    });
    assert.throws(() => payloadRuleVersionForBuild(view(1, undefined), operation), { code: "STATUS_UPGRADE_MISSING" });
  }
  // CANCEL, STAKE, UNSTAKE, MINT, CLAIM and VOUCHER_BUY are not paused: a seller can always cancel an expired lot.
  for (const operation of ["CANCEL", "STAKE", "UNSTAKE", "MINT", "CLAIM", "VOUCHER_BUY"]) {
    assert.equal(payloadRuleVersionForBuild(view(2, { status: "OUTDATED", quietPeriod: true }), operation), 2);
  }
  // The version applies inside the build and is restored afterwards, also for async builds and failures.
  assert.equal(
    withStatusRuleVersion(view(2, current), "CANCEL", () => encodePayloadHeader("CANCEL").readUInt16LE(5)),
    2,
  );
  assert.equal(currentPayloadRuleVersion(), 1);
  assert.equal(
    await withStatusRuleVersion(view(2, current), "BUY", async () => encodePayloadHeader("BUY").readUInt16LE(5)),
    2,
  );
  assert.equal(currentPayloadRuleVersion(), 1);
  assert.throws(() =>
    withStatusRuleVersion(view(2, current), "CANCEL", () => {
      throw new Error("build failed");
    }),
  );
  assert.equal(currentPayloadRuleVersion(), 1);
});

test("wallet builders refuse a statusView without the rule state", async () => {
  const walletApi = await import("../wallet-api/index.mjs");
  await assert.rejects(walletApi.buildBuy({ statusView: { config: {} } }), { code: "STATUS_RULE_VERSION_MISSING" });
  await assert.rejects(
    walletApi.buildList({ statusView: { ruleVersion: 2, upgrade: { status: "CURRENT", quietPeriod: true } } }),
    {
      code: "UPGRADE_QUIET_PERIOD",
    },
  );
  assert.throws(() => walletApi.buildUnstake({ statusView: {} }), { code: "STATUS_RULE_VERSION_MISSING" });
  await assert.rejects(walletApi.buildStake({ statusView: { ruleVersion: 9 } }), {
    code: "STATUS_RULE_VERSION_MISSING",
  });
});

test("round 4: LIST, BUY, TRANSFER, MINT and VOUCHER_BUY refuse an agreement that compared too few nodes", async () => {
  const { payloadRuleVersionForBuild, withAgreement } = await import("../wallet-api/payload-rule-guard.mjs");
  const walletApi = await import("../wallet-api/index.mjs");
  const current = { ruleVersion: 2, upgrade: { status: "CURRENT", quietPeriod: false } };
  const lone = { tradeable: false, askedNodes: 3, comparedNodes: 1 };
  const agreed = { tradeable: true, askedNodes: 3, comparedNodes: 3 };
  for (const operation of ["LIST", "BUY", "TRANSFER", "MINT", "VOUCHER_BUY"]) {
    assert.throws(() => payloadRuleVersionForBuild({ ...current, agreement: lone }, operation), {
      code: "NODE_AGREEMENT_NOT_TRADEABLE",
      message: `${operation}: only 1 of 3 asked nodes could be compared`,
    });
    assert.equal(payloadRuleVersionForBuild({ ...current, agreement: agreed }, operation), 2);
  }
  // CANCEL and the other builders do not depend on the agreement.
  for (const operation of ["CANCEL", "CLAIM", "STAKE", "UNSTAKE"]) {
    assert.equal(payloadRuleVersionForBuild({ ...current, agreement: lone }, operation), 2);
  }
  // MINT and VOUCHER_BUY need the agreement but are not paused in the quiet period.
  const quiet = { ruleVersion: 2, upgrade: { status: "CURRENT", quietPeriod: true }, agreement: agreed };
  assert.equal(payloadRuleVersionForBuild(quiet, "MINT"), 2);
  assert.equal(payloadRuleVersionForBuild(quiet, "VOUCHER_BUY"), 2);
  // The builder's agreement argument is attached to its statusView.
  assert.deepEqual(withAgreement({ statusView: current, agreement: lone }), { ...current, agreement: lone });
  assert.equal(withAgreement({ statusView: current }), current);
  await assert.rejects(walletApi.buildBuy({ statusView: current, agreement: lone }), {
    code: "NODE_AGREEMENT_NOT_TRADEABLE",
  });
  await assert.rejects(walletApi.buildList({ statusView: { ...current, agreement: lone } }), {
    code: "NODE_AGREEMENT_NOT_TRADEABLE",
  });
  await assert.rejects(walletApi.buildTransfer({ statusView: current, agreement: lone }), {
    code: "NODE_AGREEMENT_NOT_TRADEABLE",
  });
  await assert.rejects(walletApi.buildMint({ statusView: current, agreement: lone }), {
    code: "NODE_AGREEMENT_NOT_TRADEABLE",
  });
  await assert.rejects(walletApi.buildVoucherBuy({ statusView: { ...current, agreement: lone } }), {
    code: "NODE_AGREEMENT_NOT_TRADEABLE",
  });
});
