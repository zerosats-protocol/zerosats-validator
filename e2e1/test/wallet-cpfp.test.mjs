import test from "node:test";
import assert from "node:assert/strict";
import { Transaction, p2wpkh } from "@scure/btc-signer";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { buildCpfpChild, finalize } from "../wallet-api/index.mjs";
import { psbtSigningPlan } from "../src/describe-psbt-browser.mjs";
import { P2A_MARKER_SCRIPT_HEX } from "../../packages/zsat-core/src/params/consensus.mjs";

const PARENT_TXID = "ab".repeat(32);
const secret = new Uint8Array(32);
secret[31] = 9;
const wallet = p2wpkh(secp256k1.getPublicKey(secret, true));
const WALLET_SCRIPT_HEX = Buffer.from(wallet.script).toString("hex");
const p2aAnchor = { kind: "p2a", vout: 2, amountSats: "240", scriptHex: P2A_MARKER_SCRIPT_HEX };
const funding = { txid: "cd".repeat(32), index: 0, scriptHex: WALLET_SCRIPT_HEX, amountSats: "20000" };

test("a P2A CPFP child brings the package to the target rate and finalizes with an empty P2A witness", () => {
  const child = buildCpfpChild({
    parent: { txid: PARENT_TXID, vsize: 200, feeSats: "200" },
    anchor: p2aAnchor,
    fundingUtxos: [funding],
    changeScriptHex: WALLET_SCRIPT_HEX,
    targetFeeRateSatVb: 10,
  });
  // One P2A input (41 vB) and one P2WPKH input and output: 41 + 68 + 31 + 11 (rounded up).
  assert.equal(child.childVsize, 151);
  assert.equal(child.packageVsize, 351);
  // 10 sat/vB on 351 vB is 3,510; the parent paid 200.
  assert.equal(child.feeSats, "3310");
  assert.equal(child.packageFeeSats, "3510");
  assert.equal(child.changeSats, String(20_000 + 240 - 3_310));
  assert.equal(child.inputCount, 2);
  const unsigned = Transaction.fromPSBT(Buffer.from(child.psbt, "base64"), { allowUnknownInputs: true });
  assert.deepEqual(
    [0, 1].map((index) => [Buffer.from(unsigned.getInput(index).txid).toString("hex"), unsigned.getInput(index).index]),
    [
      [PARENT_TXID, 2],
      ["cd".repeat(32), 0],
    ],
  );
  assert.deepEqual(
    [0, 1].map((index) => unsigned.getInput(index).sequence),
    [0xfffffffd, 0xfffffffd],
  );
  // Only the wallet input is signed; the P2A input has nothing to sign.
  assert.deepEqual(
    psbtSigningPlan(child.psbt, { network: "regtest" }).map(({ inputIndex, role }) => [inputIndex, role]),
    [[1, "funding"]],
  );
  unsigned.signIdx(secret, 1);
  const finalized = finalize(Buffer.from(unsigned.toPSBT()).toString("base64"));
  const raw = Transaction.fromRaw(Buffer.from(finalized.rawTransactionHex, "hex"), { allowUnknownInputs: true });
  assert.deepEqual(raw.getInput(0).finalScriptWitness ?? [], []);
  assert.equal(raw.getInput(1).finalScriptWitness.length, 2);
  assert.ok(finalized.vsize <= child.childVsize, `real ${finalized.vsize} vB vs estimate ${child.childVsize}`);
});

test("a change anchor pays for the child alone when it is large enough", () => {
  const child = buildCpfpChild({
    parent: { txid: PARENT_TXID, vsize: 150, feeSats: "150" },
    anchor: { kind: "change", vout: 1, amountSats: "50000", scriptHex: WALLET_SCRIPT_HEX },
    fundingUtxos: [funding],
    changeScriptHex: WALLET_SCRIPT_HEX,
    targetFeeRateSatVb: 5,
  });
  assert.equal(child.inputCount, 1);
  assert.equal(child.childVsize, 110);
  assert.equal(child.feeSats, String(5 * (150 + 110) - 150));
  assert.equal(child.changeSats, String(50_000 - (5 * 260 - 150)));
});

test("a parent already above the target still gets a child paying its own relay minimum", () => {
  const child = buildCpfpChild({
    parent: { txid: PARENT_TXID, vsize: 150, feeSats: "5000" },
    anchor: { kind: "change", vout: 1, amountSats: "50000", scriptHex: WALLET_SCRIPT_HEX },
    changeScriptHex: WALLET_SCRIPT_HEX,
    targetFeeRateSatVb: 2,
  });
  assert.equal(child.feeSats, "110");
});

test("CPFP refuses an unfunded child, a foreign P2A script and an out-of-range rate", () => {
  assert.throws(
    () =>
      buildCpfpChild({
        parent: { txid: PARENT_TXID, vsize: 200, feeSats: "200" },
        anchor: p2aAnchor,
        changeScriptHex: WALLET_SCRIPT_HEX,
        targetFeeRateSatVb: 10,
      }),
    { code: "CPFP_INSUFFICIENT_FUNDS" },
  );
  assert.throws(
    () =>
      buildCpfpChild({
        parent: { txid: PARENT_TXID, vsize: 200, feeSats: "200" },
        anchor: { ...p2aAnchor, scriptHex: "51024e74" },
        fundingUtxos: [funding],
        changeScriptHex: WALLET_SCRIPT_HEX,
        targetFeeRateSatVb: 10,
      }),
    /protocol P2A marker/,
  );
  assert.throws(
    () =>
      buildCpfpChild({
        parent: { txid: PARENT_TXID, vsize: 200, feeSats: "200" },
        anchor: p2aAnchor,
        fundingUtxos: [funding],
        changeScriptHex: WALLET_SCRIPT_HEX,
        targetFeeRateSatVb: 1001,
      }),
    { code: "FEE_RATE_TOO_HIGH" },
  );
});

test("C1: unconfirmed ancestors count toward the package rate (a stuck commit and reveal)", () => {
  const commit = { txid: "c0".repeat(32), vsize: 153, feeSats: "153" };
  const child = buildCpfpChild({
    parent: { txid: PARENT_TXID, vsize: 200, feeSats: "200" },
    unconfirmedAncestors: [commit],
    anchor: p2aAnchor,
    fundingUtxos: [funding],
    changeScriptHex: WALLET_SCRIPT_HEX,
    targetFeeRateSatVb: 10,
  });
  assert.equal(child.childVsize, 151);
  assert.equal(child.packageVsize, 153 + 200 + 151);
  // 10 sat/vB on 504 vB is 5,040; commit and reveal paid 353.
  assert.equal(child.feeSats, "4687");
  assert.equal(child.packageFeeSats, "5040");
  assert.throws(
    () =>
      buildCpfpChild({
        parent: { txid: PARENT_TXID, vsize: 200, feeSats: "200" },
        unconfirmedAncestors: [{ ...commit, txid: PARENT_TXID }],
        anchor: p2aAnchor,
        fundingUtxos: [funding],
        changeScriptHex: WALLET_SCRIPT_HEX,
        targetFeeRateSatVb: 10,
      }),
    /must be distinct/,
  );
});

test("C2: a commit paying above the target does not lower what the child pays for the reveal", () => {
  // The miner can take the 50 sat/vB commit alone; the reveal and child must still reach 6 sat/vB together.
  const child = buildCpfpChild({
    parent: { txid: PARENT_TXID, vsize: 200, feeSats: "400" },
    unconfirmedAncestors: [{ txid: "c0".repeat(32), vsize: 153, feeSats: String(153 * 50) }],
    anchor: p2aAnchor,
    fundingUtxos: [funding],
    changeScriptHex: WALLET_SCRIPT_HEX,
    targetFeeRateSatVb: 6,
  });
  assert.equal(child.childVsize, 151);
  // Reveal and child: 6 sat/vB on 351 vB is 2,106; the reveal paid 400.
  assert.equal(child.feeSats, "1706");
  // Reveal and child together pay exactly 6 sat/vB on their 351 vB.
  assert.equal(400n + BigInt(child.feeSats), 6n * (200n + 151n));
});
