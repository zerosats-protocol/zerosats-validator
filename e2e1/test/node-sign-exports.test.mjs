import assert from "node:assert/strict";
import test from "node:test";
import * as core from "../../packages/zsat-core/src/state/node-signatures.mjs";
import * as walletBrowser from "../src/wallet-browser.mjs";
import * as walletApi from "../wallet-api/index.mjs";

const secretHex = "01".padStart(64, "0");
const fields = {
  stakeTxid: "11".repeat(32),
  height: 123,
  running_version: 1,
  signal: { V: 2, H: 456, rule_hash: "22".repeat(32) },
  stateRoot: "33".repeat(32),
  blockHash: "44".repeat(32),
  apiUrl: "https://node.example",
};

function mutateLastHexDigit(value) {
  const replacement = value.at(-1) === "0" ? "1" : "0";
  return `${value.slice(0, -1)}${replacement}`;
}

test("wallet node signing exports are direct core re-exports", () => {
  for (const name of ["nodeSignPublicKey", "signNodeDigest", "signNodeUnstake"]) {
    assert.equal(walletBrowser[name], core[name], `${name} wallet-browser function identity`);
    assert.equal(walletApi[name], core[name], `${name} wallet-api function identity`);
  }
  assert.equal(
    walletBrowser.nodeSignPublicKey(secretHex),
    "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
  );
  assert.equal(walletApi.nodeSignPublicKey(secretHex), walletBrowser.nodeSignPublicKey(secretHex));

  const digestSignature = walletBrowser.signNodeDigest(fields, secretHex);
  assert.equal(digestSignature.length, 128);
  assert.equal(
    core.verifyNodeDigest({ ...fields, nodeSignPk: walletBrowser.nodeSignPublicKey(secretHex), sig: digestSignature }),
    true,
  );

  const unstakeSignature = walletApi.signNodeUnstake(fields.stakeTxid, secretHex);
  assert.equal(unstakeSignature.length, 128);
  assert.equal(
    core.verifyNodeUnstake({
      stakeTxid: fields.stakeTxid,
      nodeSignPk: walletBrowser.nodeSignPublicKey(secretHex),
      sig: unstakeSignature,
    }),
    true,
  );
});

test("wallet node signature verification exports verify and reject malformed or altered signatures", () => {
  const nodeSignPk = walletBrowser.nodeSignPublicKey(secretHex);
  const digestSignature = walletBrowser.signNodeDigest(fields, secretHex);
  const unstakeSignature = walletApi.signNodeUnstake(fields.stakeTxid, secretHex);
  for (const wallet of [walletBrowser, walletApi]) {
    assert.equal(wallet.verifyNodeUnstake(fields.stakeTxid, unstakeSignature, nodeSignPk), true);
    assert.equal(wallet.verifyNodeUnstake(fields.stakeTxid, mutateLastHexDigit(unstakeSignature), nodeSignPk), false);
    assert.equal(wallet.verifyNodeUnstake("12".repeat(32), unstakeSignature, nodeSignPk), false);
    assert.equal(wallet.verifyNodeUnstake(fields.stakeTxid, unstakeSignature, "ff".repeat(32)), false);
    assert.equal(wallet.verifyNodeUnstake("bad", unstakeSignature, nodeSignPk), false);
    assert.equal(wallet.verifyNodeUnstake(fields.stakeTxid, "bad", nodeSignPk), false);
    assert.equal(wallet.verifyNodeUnstake(fields.stakeTxid, unstakeSignature, "bad"), false);
    assert.equal(wallet.verifyNodeDigest(fields, digestSignature, nodeSignPk), true);
    assert.equal(wallet.verifyNodeDigest({ ...fields, height: 124 }, digestSignature, nodeSignPk), false);
    assert.equal(wallet.verifyNodeDigest(fields, mutateLastHexDigit(digestSignature), nodeSignPk), false);
    assert.equal(wallet.verifyNodeDigest(fields, digestSignature, "ff".repeat(32)), false);
    assert.equal(wallet.verifyNodeDigest({}, digestSignature, nodeSignPk), false);
  }
  assert.equal(walletBrowser.verifyNodeUnstake, walletApi.verifyNodeUnstake);
  assert.equal(walletBrowser.verifyNodeDigest, walletApi.verifyNodeDigest);
});
