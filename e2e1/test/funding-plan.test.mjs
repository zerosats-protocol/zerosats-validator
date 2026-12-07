import test from "node:test";
import assert from "node:assert/strict";
import { estimatePsbtVsize } from "../wallet-api/psbt.mjs";
import { planFunding } from "../wallet-api/index.mjs";

const walletScript = `0014${"11".repeat(20)}`;
const receiveScript = `0014${"22".repeat(20)}`;
const utxo = (txByte, index, amountSats) => ({
  txid: txByte.repeat(32),
  index,
  witnessUtxo: { scriptHex: walletScript, amountSats: String(amountSats) },
});
const fixedOutputs = [{ scriptHex: receiveScript, amountSats: "10000" }];

test("planFunding selects a small deterministic input and returns exact fee summary", () => {
  const result = planFunding({
    network: "regtest",
    fundingUtxos: [utxo("ff", 0, 100_000), utxo("01", 0, 20_000)],
    outputs: fixedOutputs,
    changeScriptHex: walletScript,
    feeRateSatVb: 2,
  });
  assert.deepEqual(
    result.inputs.map((input) => input.txid),
    ["01".repeat(32)],
  );
  assert.equal(result.summary.feeSats, result.feeSats);
  assert.equal(result.feeSats, (20_000n - 10_000n - BigInt(result.changeSats)).toString());
  assert.ok(result.changeSats !== "0");
});

test("planFunding covers outputs using many small inputs", () => {
  const result = planFunding({
    network: "regtest",
    fundingUtxos: Array.from({ length: 8 }, (_, index) => utxo(String(index + 1).padStart(2, "0"), index, 2_000)),
    outputs: fixedOutputs,
    changeScriptHex: walletScript,
    feeRateSatVb: 1,
  });
  assert.equal(result.inputs.length, 6);
  assert.equal(result.feeSats, result.summary.feeSats);
  assert.ok(BigInt(result.changeSats) >= 546n);
});

test("planFunding reports insufficient funds with a shortfall that, once added, is enough", () => {
  const plan = (amountSats) =>
    planFunding({
      network: "regtest",
      fundingUtxos: [utxo("03", 0, amountSats)],
      outputs: fixedOutputs,
      changeScriptHex: walletScript,
      feeRateSatVb: 2,
    });
  let shortfallSats;
  assert.throws(
    () => plan(10_100),
    (error) => {
      assert.equal(error.code, "INSUFFICIENT_FUNDS");
      shortfallSats = error.shortfallSats;
      return true;
    },
  );
  assert.ok(Number.isSafeInteger(shortfallSats) && shortfallSats > 0);
  assert.equal(plan(10_100 + shortfallSats).inputs.length, 1);
});

test("planFunding folds sub-dust change into the final fee", () => {
  const estimatedVsize = estimatePsbtVsize({
    inputs: [utxo("04", 0, 1_000_000)],
    outputs: [...fixedOutputs, { scriptHex: walletScript, amountSats: "0" }],
  });
  const requiredFee = BigInt(estimatedVsize);
  const result = planFunding({
    network: "regtest",
    fundingUtxos: [utxo("04", 0, 10_000n + requiredFee + 100n)],
    outputs: fixedOutputs,
    changeScriptHex: walletScript,
    feeRateSatVb: 1,
  });
  assert.equal(result.changeSats, "0");
  assert.equal(BigInt(result.feeSats), requiredFee + 100n);
});

test("planFunding returns almost all of a large coinbase input as change", () => {
  const result = planFunding({
    network: "regtest",
    fundingUtxos: [utxo("05", 0, 5_000_000_000)],
    outputs: fixedOutputs,
    changeScriptHex: walletScript,
    feeRateSatVb: 2,
  });
  assert.equal(BigInt(result.feeSats), BigInt(result.estimatedVsize) * 2n);
  assert.equal(BigInt(result.changeSats) + 10_000n + BigInt(result.feeSats), 5_000_000_000n);
});

test("planFunding never pays below the requested rate when change sits near the dust threshold", () => {
  // Sweep input amounts across the range where the change output appears and disappears (08h2 review).
  for (let amount = 10_400; amount <= 11_400; amount += 1) {
    for (const feeRateSatVb of [1, 2, 3]) {
      const result = planFunding({
        network: "regtest",
        fundingUtxos: [utxo("03", 0, amount)],
        outputs: fixedOutputs,
        changeScriptHex: walletScript,
        feeRateSatVb,
      });
      const minimumFee = BigInt(Math.ceil(feeRateSatVb * result.estimatedVsize));
      assert.ok(BigInt(result.feeSats) >= minimumFee, `amount ${amount} at ${feeRateSatVb} sat/vB`);
      assert.equal(BigInt(result.feeSats) + BigInt(result.changeSats) + 10_000n, BigInt(amount));
      if (result.changeSats !== "0") assert.ok(BigInt(result.changeSats) >= 546n);
    }
  }
});

test("planFunding skips UTXOs worth less than their own input fee when one UTXO suffices", () => {
  const dust = Array.from({ length: 200 }, (_, index) => utxo("0a", index, 60));
  const result = planFunding({
    network: "regtest",
    fundingUtxos: [...dust, utxo("0b", 0, 100_000)],
    outputs: fixedOutputs,
    changeScriptHex: walletScript,
    feeRateSatVb: 2,
  });
  assert.deepEqual(
    result.inputs.map((input) => input.txid),
    ["0b".repeat(32)],
  );
});

test("planFunding labels the wallet's change as its own in the signing summary", () => {
  const result = planFunding({
    network: "regtest",
    fundingUtxos: [utxo("0c", 0, 50_000)],
    outputs: fixedOutputs,
    changeScriptHex: walletScript,
    feeRateSatVb: 1,
  });
  assert.deepEqual(
    result.summary.map((output) => [output.scriptHex, output.role]),
    [
      [receiveScript, "PAYMENT"],
      [walletScript, "CHANGE"],
    ],
  );
});

test("planFunding refuses a fee rate above the one MAX_FEE_RATE_SAT_VB ceiling", async () => {
  const { MAX_FEE_RATE_SAT_VB } = await import("../../packages/zsat-core/src/params/wallet.mjs");
  assert.throws(
    () =>
      planFunding({
        network: "regtest",
        fundingUtxos: [utxo("0d", 0, 10_000_000)],
        outputs: fixedOutputs,
        changeScriptHex: walletScript,
        feeRateSatVb: MAX_FEE_RATE_SAT_VB + 1,
      }),
    { code: "FEE_RATE_TOO_HIGH" },
  );
});
