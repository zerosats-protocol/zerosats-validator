import test from "node:test";
import assert from "node:assert/strict";
import {
  createDigestPayload,
  createStakePayload,
  createUnstakePayload,
  decodeMarketPayload,
} from "../src/market-payload.mjs";
import { createStakePayloadBrowser } from "../src/market-payload-browser.mjs";
import { digestSigningMessage, nodeSignPublicKey, signNodeDigest, verifyNodeDigest } from "../src/node-signatures.mjs";

const output = [{ sats: 240, scriptHex: "51024e73" }];

test("STAKE payload commits payout and unstake recognition data under the STAKE envelope", () => {
  const fields = {
    stakeAtomic: "10000000000000",
    nodePayoutScriptHex: `5120${"ab".repeat(32)}`,
    nodeSignPk: "cd".repeat(32),
    unstakeRefundPk: "123",
    unstakeRefundViewPkHex: "ef".repeat(32),
    unstakeRecognitionCiphertextHex: "fe".repeat(176),
    noteRoot: "456",
    changeCiphertextHex: "12".repeat(176),
  };
  const stake = createStakePayload({ ...fields, outputs: output });
  const browserStake = createStakePayloadBrowser({ ...fields, outputs: output });
  assert.deepEqual(
    Array.from(browserStake.payload),
    Array.from(stake.payload),
    "browser STAKE encoding matches consensus bytes",
  );
  const decoded = decodeMarketPayload(stake.payload);
  assert.equal(decoded.type, "STAKE");
  assert.equal(decoded.hbody, stake.hbody);
  assert.notEqual(
    createStakePayload({ ...fields, nodePayoutScriptHex: `5120${"ac".repeat(32)}`, outputs: output }).hbody,
    stake.hbody,
  );
});

test("DIGEST v4 signature covers stake, height, version, signal, state root, block hash, and apiUrl", () => {
  const secret = "01".padStart(64, "0");
  const nodeSignPk = nodeSignPublicKey(secret);
  const fields = {
    stakeTxid: "11".repeat(32),
    height: 100,
    running_version: 3,
    signal: { V: 2, H: 2_116, rule_hash: "33".repeat(32) },
    stateRoot: "22".repeat(32),
    blockHash: "66".repeat(32),
    apiUrl: "https://node.example",
  };
  const sig = signNodeDigest(fields, secret);
  assert.equal(verifyNodeDigest({ ...fields, nodeSignPk, sig }), true);
  // A node on another fork signs a different block hash at the same height.
  assert.equal(verifyNodeDigest({ ...fields, blockHash: "67".repeat(32), nodeSignPk, sig }), false);
  assert.equal(verifyNodeDigest({ ...fields, apiUrl: "https://node.examplf", nodeSignPk, sig }), false);
  assert.throws(
    () => digestSigningMessage({ ...fields, blockHash: undefined }),
    /DIGEST blockHash must be 32-byte hex/,
  );
  assert.equal(verifyNodeDigest({ ...fields, height: 101, nodeSignPk, sig }), false);
  assert.equal(verifyNodeDigest({ ...fields, running_version: 4, nodeSignPk, sig }), false);
  assert.equal(verifyNodeDigest({ ...fields, signal: { ...fields.signal, V: 4 }, nodeSignPk, sig }), false);
  assert.equal(verifyNodeDigest({ ...fields, signal: { ...fields.signal, H: 2_117 }, nodeSignPk, sig }), false);
  assert.equal(
    verifyNodeDigest({ ...fields, signal: { ...fields.signal, rule_hash: "44".repeat(32) }, nodeSignPk, sig }),
    false,
  );
  assert.equal(verifyNodeDigest({ ...fields, stateRoot: "55".repeat(32), nodeSignPk, sig }), false);
  assert.equal(digestSigningMessage(fields).length, 32);
  assert.throws(() => digestSigningMessage({ ...fields, running_version: undefined }), /u16/);
  assert.throws(() => digestSigningMessage({ ...fields, signal: undefined }), /signal/);
  assert.throws(() => digestSigningMessage({ ...fields, signal: { ...fields.signal, V: undefined } }), /u16/);
  assert.throws(() => digestSigningMessage({ ...fields, signal: { ...fields.signal, H: undefined } }), /u32/);
  assert.throws(
    () => digestSigningMessage({ ...fields, signal: { ...fields.signal, rule_hash: undefined } }),
    /32-byte hex/,
  );
  assert.equal(verifyNodeDigest({ ...fields, running_version: undefined, nodeSignPk, sig }), false);
  assert.equal(verifyNodeDigest({ ...fields, signal: undefined, nodeSignPk, sig }), false);
  const digest = createDigestPayload({ ...fields, sig, outputs: output });
  assert.equal(decodeMarketPayload(digest.payload).hbody, digest.hbody);
  assert.notEqual(createDigestPayload({ ...fields, height: 101, sig, outputs: output }).hbody, digest.hbody);
});

test("UNSTAKE payload binds stake txid and node signature", () => {
  const payload = createUnstakePayload({ stakeTxid: "33".repeat(32), sig: "44".repeat(64), outputs: output });
  const decoded = decodeMarketPayload(payload.payload);
  assert.equal(decoded.type, "UNSTAKE");
  assert.equal(decoded.hbody, payload.hbody);
});
