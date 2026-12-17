import test from "node:test";
import assert from "node:assert/strict";
import {
  ALLOWED_PAYOUT_SCRIPT_TYPES,
  bitcoinAddressToScriptHex,
  scriptHexToBitcoinAddress,
} from "../src/consensus-browser.mjs";
import { isAllowedPayoutScriptHex } from "../../packages/zsat-core/src/encoding/script-validation.mjs";
import { createStakePayload } from "../../packages/zsat-core/src/encoding/market-payload-staking.mjs";
import { encodeSegwitAddress } from "../../packages/zsat-core/src/encoding/bech32.mjs";

const NETWORKS = ["mainnet", "signet", "regtest", "rehearsal"];
const SCRIPTS = [
  // Official scriptPubKey vectors from https://github.com/bitcoin/bips/blob/master/bip-0350.mediawiki.
  // The conversion test applies each network's configured HRP.
  ["P2WPKH", "0014751e76e8199196d454941c45d1b3a323f1433bd6"],
  ["P2WSH", "0020000000c4a5cad46221b2a187905e5266362b99d5e91c6ce24d165dab93e86433"],
  ["P2TR", "512079be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"],
];

test("payout address conversion round-trips each allowed script on every network", () => {
  assert.deepEqual(Object.keys(ALLOWED_PAYOUT_SCRIPT_TYPES), ["P2WPKH", "P2WSH", "P2TR"]);
  for (const network of NETWORKS) {
    for (const [type, scriptHex] of SCRIPTS) {
      const address = scriptHexToBitcoinAddress(scriptHex, network);
      assert.equal(bitcoinAddressToScriptHex(address, network), scriptHex, `${network} ${type}`);
      assert.equal(isAllowedPayoutScriptHex(scriptHex), true, `${network} ${type} consensus predicate`);
    }
  }
});

test("STAKE consensus payload validation accepts the shared types and rejects every other script class", () => {
  const stakeFields = {
    stakeAtomic: "1",
    nodePayoutScriptHex: "",
    nodeSignPk: "11".repeat(32),
    unstakeRefundPk: "1",
    unstakeRefundViewPkHex: "22".repeat(32),
    unstakeRecognitionCiphertextHex: "33".repeat(176),
    noteRoot: "1",
    changeCiphertextHex: "44".repeat(176),
    outputs: [],
  };
  for (const [, scriptHex] of SCRIPTS) {
    const payload = createStakePayload({ ...stakeFields, nodePayoutScriptHex: scriptHex });
    assert.equal(payload.nodePayoutScriptHex, scriptHex);
  }
  for (const scriptHex of [
    `0014${"44".repeat(19)}`,
    `0020${"55".repeat(31)}`,
    `5120${"66".repeat(31)}`,
    `a914${"77".repeat(20)}87`,
    `76a914${"88".repeat(20)}88ac`,
    "5202aabb",
    "6002aabb",
    "6a00",
  ]) {
    assert.throws(() => createStakePayload({ ...stakeFields, nodePayoutScriptHex: scriptHex }), /nodePayoutScriptHex/);
  }
});

test("payout address conversion reports wrong network, malformed data, and disallowed script types", () => {
  const mainnetAddress = scriptHexToBitcoinAddress(SCRIPTS[0][1], "mainnet");
  assert.throws(() => bitcoinAddressToScriptHex(mainnetAddress, "signet"), { code: "ADDRESS_WRONG_NETWORK" });
  assert.throws(() => bitcoinAddressToScriptHex("bc1invalid", "mainnet"), { code: "ADDRESS_INVALID" });
  assert.throws(() => bitcoinAddressToScriptHex("1BoatSLRHtKNngkdXEeobR76b53LETtpyT", "mainnet"), {
    code: "ADDRESS_TYPE_NOT_ALLOWED",
  });
  assert.throws(() => bitcoinAddressToScriptHex("3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy", "mainnet"), {
    code: "ADDRESS_TYPE_NOT_ALLOWED",
  });
  assert.throws(() => bitcoinAddressToScriptHex("bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kemeawh", "mainnet"), {
    code: "ADDRESS_INVALID",
  });
  assert.throws(
    () => bitcoinAddressToScriptHex("bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqh2y7hd", "mainnet"),
    { code: "ADDRESS_INVALID" },
  );
  assert.throws(() => bitcoinAddressToScriptHex(`${mainnetAddress}${"q".repeat(60)}`, "mainnet"), {
    code: "ADDRESS_INVALID",
  });
  const futureWitnessAddress = encodeSegwitAddress("bc", "5202aabb");
  assert.throws(() => bitcoinAddressToScriptHex(futureWitnessAddress, "mainnet"), {
    code: "ADDRESS_TYPE_NOT_ALLOWED",
  });
  assert.throws(() => bitcoinAddressToScriptHex("bc1qg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3", "mainnet"), {
    code: "ADDRESS_INVALID",
  });
  for (const scriptHex of [
    `0014${"44".repeat(19)}`,
    `5120${"55".repeat(31)}`,
    `a914${"66".repeat(20)}87`,
    `76a914${"77".repeat(20)}88ac`,
    `0021${"88".repeat(33)}`,
    `5120${"99".repeat(31)}`,
    "5202aabb",
    "6002aabb",
    "6a00",
  ]) {
    assert.equal(isAllowedPayoutScriptHex(scriptHex), false, scriptHex);
    assert.throws(() => scriptHexToBitcoinAddress(scriptHex, "mainnet"), { code: "ADDRESS_TYPE_NOT_ALLOWED" });
  }
});
