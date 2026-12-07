import test from "node:test";
import assert from "node:assert/strict";
import { listNodeEndpoints, validateNodeApiUrl } from "../../packages/zsat-core/src/rules/node-endpoints.mjs";

test("DIGEST apiUrl accepts the network-specific host, port, and length boundaries", () => {
  assert.equal(validateNodeApiUrl("", "mainnet"), "");
  assert.equal(validateNodeApiUrl("https://node.example.org", "mainnet"), "https://node.example.org");
  assert.equal(validateNodeApiUrl("https://203.0.113.9:8443", "signet"), "https://203.0.113.9:8443");
  assert.equal(validateNodeApiUrl("http://localhost:8443", "regtest"), "http://localhost:8443");
  assert.equal(validateNodeApiUrl("http://192.168.1.10", "regtest"), "http://192.168.1.10");
  assert.equal(validateNodeApiUrl(`https://${"a".repeat(60)}.${"b".repeat(47)}.com`, "signet").length, 120);
});

test("DIGEST apiUrl rejects non-HTTPS production URLs and malformed authorities", () => {
  for (const [url, network] of [
    ["http://node.example.org", "mainnet"],
    ["http://node.example.org", "signet"],
    ["http://8.8.8.8", "regtest"],
    ["https://node.example.org/path", "regtest"],
    ["https://node.example.org?query=1", "regtest"],
    ["https://user@node.example.org", "regtest"],
    ["https://[fe80::1%25eth0]", "regtest"],
    ["https://node.example.org:65536", "regtest"],
    ["https://999.1.1.1", "mainnet"],
    [`https://${"a".repeat(60)}.${"b".repeat(48)}.com`, "signet"],
    ["https://nøde.example", "signet"],
  ]) {
    assert.throws(() => validateNodeApiUrl(url, network), TypeError, url);
  }
});

test("listNodeEndpoints returns only valid, publishing stakes in stakeId order", () => {
  const oldStake = {
    stakeTxid: "02".repeat(32),
    stakedAtHeight: 1,
    unstakeRequestedHeight: null,
    unstakeCompleted: false,
    apiUrl: "https://second.example.org",
    apiUrlHeight: 10,
  };
  const newStake = {
    stakeTxid: "01".repeat(32),
    stakedAtHeight: 1,
    unstakeRequestedHeight: null,
    unstakeCompleted: false,
    apiUrl: "https://first.example.org",
    apiUrlHeight: 12,
  };
  const ledger = {
    stakes: new Map([
      [oldStake.stakeTxid, oldStake],
      [newStake.stakeTxid, newStake],
    ]),
    digests: [
      { stakeTxid: oldStake.stakeTxid, height: 10 },
      { stakeTxid: newStake.stakeTxid, height: 12 },
    ],
    params: { digestIntervalBlocks: 144 },
    deviantStakeTxids: [],
  };
  assert.deepEqual(listNodeEndpoints({ nodeLedger: ledger, height: 12 }), [
    { stakeId: newStake.stakeTxid, apiUrl: newStake.apiUrl, lastDigestHeight: 12 },
    { stakeId: oldStake.stakeTxid, apiUrl: oldStake.apiUrl, lastDigestHeight: 10 },
  ]);
  oldStake.apiUrl = "";
  newStake.unstakeCompleted = true;
  assert.deepEqual(listNodeEndpoints({ nodeLedger: ledger, height: 12 }), []);
});
