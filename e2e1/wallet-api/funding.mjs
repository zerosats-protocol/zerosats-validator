import { MARKET_DUST_THRESHOLD_SATS } from "../../packages/zsat-core/src/params/consensus.mjs";
import { MAX_FEE_RATE_SAT_VB, MAX_WALLET_CONSTRUCTION_FEE_SATS } from "../../packages/zsat-core/src/params/wallet.mjs";
import { feeSatsForVsize } from "../../packages/zsat-core/src/rules/fee-rate.mjs";
import { describePsbt } from "../src/describe-psbt-browser.mjs";
import { buildPsbt, estimatePsbtVsize } from "./psbt.mjs";
import { walletFundingSequence } from "./shared.mjs";

function canonicalSats(value, label) {
  const text = typeof value === "bigint" ? value.toString() : value;
  if (typeof text !== "string" || !/^(0|[1-9][0-9]*)$/.test(text)) {
    throw new TypeError(`${label} must be a canonical nonnegative integer`);
  }
  return text;
}

function inputAmount(input) {
  const value = input?.witnessUtxo?.amountSats;
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value)) {
    throw new TypeError("funding input witnessUtxo.amountSats must be a canonical integer");
  }
  return BigInt(value);
}

function outpoint(input) {
  return `${String(input.txid).toLowerCase()}:${input.index}`;
}

function sortFundingInputs(inputs) {
  return inputs
    .map((input) => ({ input, amount: inputAmount(input), outpoint: outpoint(input) }))
    .sort((left, right) => {
      if (left.amount !== right.amount) return left.amount < right.amount ? -1 : 1;
      if (left.outpoint === right.outpoint) return 0;
      return left.outpoint < right.outpoint ? -1 : 1;
    });
}

function assertFeeLimit(feeSats, feeRateSatVb, vsize) {
  const proportionalLimit = (feeSatsForVsize(feeRateSatVb, vsize) * 3n + 1n) / 2n;
  const allowedFee =
    proportionalLimit > MAX_WALLET_CONSTRUCTION_FEE_SATS ? proportionalLimit : MAX_WALLET_CONSTRUCTION_FEE_SATS;
  if (feeSats > allowedFee) {
    throw Object.assign(new RangeError("planned transaction fee exceeds the wallet construction limit"), {
      code: "WALLET_FEE_LIMIT_EXCEEDED",
    });
  }
}

/**
 * Signer metadata a change output paid back to the funding script shares with that funding input (same key, same
 * spend path), so a wallet can sign a later spend of the change the same way.
 */
export function changeSignerFields(fundingInput) {
  return {
    ...(fundingInput?.tapInternalKey !== undefined ? { tapInternalKey: fundingInput.tapInternalKey } : {}),
    ...(fundingInput?.estimatedWitnessBytes !== undefined
      ? { estimatedWitnessBytes: fundingInput.estimatedWitnessBytes }
      : {}),
    ...(fundingInput?.sighashType !== undefined ? { sighashType: fundingInput.sighashType } : {}),
  };
}

export function commitChangeInput(commitPlan, commitTx, label = "commit", operation = null) {
  if (commitPlan.inputs.some((input) => !isSegwitScript(input.witnessUtxo.scriptHex))) {
    throw Object.assign(new TypeError(`${label} funding inputs must be SegWit for child transaction fees`), {
      code: "NON_SEGWIT_FUNDING_INPUT",
    });
  }
  const changeOutput = commitPlan.outputs[1];
  if (!changeOutput) return null;
  const fundingInput = commitPlan.inputs[0];
  return {
    txid: commitTx.id,
    index: 1,
    witnessUtxo: {
      scriptHex: changeOutput.scriptHex,
      amountSats: changeOutput.amountSats,
    },
    ...(fundingInput?.witnessUtxo?.scriptHex === changeOutput.scriptHex ? changeSignerFields(fundingInput) : {}),
    ...walletFundingSequence(operation),
  };
}

/** Whether a script is a native SegWit output (a v0 or later witness program), so its spends keep a fixed txid. */
export function isSegwitScript(scriptHex) {
  const script = String(scriptHex).toLowerCase();
  const version = script.slice(0, 2);
  const programLength = script.slice(2, 4);
  const programHex = script.slice(4);
  const supportedVersion = /^(?:00|5[1-9a-f]|60)$/.test(version);
  const validProgram =
    (programLength === "14" && /^[0-9a-f]{40}$/.test(programHex)) ||
    (programLength === "20" && /^[0-9a-f]{64}$/.test(programHex));
  return supportedVersion && validProgram;
}

/** Deterministically select wallet UTXOs, then correct the fee against the constructed PSBT vsize. */
export function planFunding({
  fundingUtxos,
  requiredInputs = [],
  outputs,
  changeScriptHex,
  feeRateSatVb,
  network,
  ownScriptHexes = [],
  preserveOutputs = false,
}) {
  if (
    !Array.isArray(fundingUtxos) ||
    !Array.isArray(requiredInputs) ||
    fundingUtxos.length + requiredInputs.length === 0
  ) {
    throw new TypeError("planFunding requires wallet funding UTXOs or required inputs");
  }
  if (!Array.isArray(outputs) || outputs.length === 0) throw new TypeError("planFunding requires fixed outputs");
  if (!/^(?:[0-9a-f]{2})+$/i.test(changeScriptHex ?? "")) {
    throw new TypeError("changeScriptHex must be a nonempty script hex string");
  }
  if (typeof feeRateSatVb !== "number" || !Number.isFinite(feeRateSatVb) || feeRateSatVb <= 0) {
    throw new RangeError("feeRateSatVb must be a positive finite number");
  }
  // The one fee-rate ceiling: /fees reports no higher rate and no wallet transaction is built above it.
  if (feeRateSatVb > MAX_FEE_RATE_SAT_VB) {
    throw Object.assign(new RangeError(`feeRateSatVb must not exceed ${MAX_FEE_RATE_SAT_VB} sat/vB`), {
      code: "FEE_RATE_TOO_HIGH",
    });
  }

  const orderedInputs = sortFundingInputs(fundingUtxos);
  for (const input of [...fundingUtxos, ...requiredInputs]) {
    if (!isSegwitScript(input.witnessUtxo.scriptHex)) {
      throw Object.assign(new TypeError("wallet funding inputs must be SegWit witness outputs"), {
        code: "NON_SEGWIT_FUNDING_INPUT",
      });
    }
  }
  const changeScript = changeScriptHex.toLowerCase();
  // The wallet's change output is its own money; the signing summary must not show it as a payment.
  const ownScripts = [...new Set([...ownScriptHexes.map((script) => String(script).toLowerCase()), changeScript])];
  const fixedOutputs = outputs.map((output) => ({
    scriptHex: String(output.scriptHex).toLowerCase(),
    amountSats: canonicalSats(output.amountSats ?? output.sats, "planFunding output amountSats"),
  }));
  const fixedTotal = fixedOutputs.reduce((sum, output) => sum + BigInt(output.amountSats), 0n);
  const mandatoryInputs = requiredInputs.map((input) => ({
    input,
    amount: inputAmount(input),
    outpoint: outpoint(input),
  }));
  const mandatoryOutpoints = mandatoryInputs.map((row) => row.outpoint);
  const candidateOutpoints = orderedInputs.map((row) => row.outpoint);
  if (
    new Set([...mandatoryOutpoints, ...candidateOutpoints]).size !==
    mandatoryOutpoints.length + candidateOutpoints.length
  ) {
    throw new TypeError("planFunding input outpoints must be unique");
  }
  const mandatoryTotal = mandatoryInputs.reduce((sum, row) => sum + row.amount, 0n);
  if (preserveOutputs) {
    const inputs = [...requiredInputs, ...fundingUtxos];
    const planned = buildPsbt({ inputs, outputs: fixedOutputs });
    const minimumFee = feeSatsForVsize(feeRateSatVb, planned.estimatedVsize);
    const feeSats = BigInt(planned.feeSats);
    if (feeSats < minimumFee) {
      throw Object.assign(new RangeError("proof-bound outputs leave insufficient network fee"), {
        code: "INSUFFICIENT_FEE",
      });
    }
    assertFeeLimit(feeSats, feeRateSatVb, planned.estimatedVsize);
    return {
      ...planned,
      inputs,
      outputs: fixedOutputs,
      changeSats: "0",
      feeSats: feeSats.toString(),
      summary: describePsbt(planned.psbt, { network, ownScriptHexes: ownScripts }),
    };
  }

  // Sizes the fee with a change output first. Change at or above dust is kept, so the fee was sized for the final
  // shape; change below dust is dropped and goes to the fee, which then exceeds the smaller transaction's minimum.
  // The constructed PSBT is checked against the rate, so an estimate that undershoots adds another input instead.
  function planWithSelectedInputs(inputs, inputTotal) {
    const withChangeVsize = estimatePsbtVsize({
      inputs,
      outputs: [...fixedOutputs, { scriptHex: changeScript, amountSats: "0" }],
    });
    const change = inputTotal - fixedTotal - feeSatsForVsize(feeRateSatVb, withChangeVsize);
    const includeChange = change >= MARKET_DUST_THRESHOLD_SATS;
    const plannedOutputs = includeChange
      ? [...fixedOutputs, { scriptHex: changeScript, amountSats: change.toString() }]
      : fixedOutputs;
    const planned = buildPsbt({ inputs, outputs: plannedOutputs });
    const feeSats = BigInt(planned.feeSats);
    if (feeSats < 0n || feeSats < feeSatsForVsize(feeRateSatVb, planned.estimatedVsize)) return null;
    assertFeeLimit(feeSats, feeRateSatVb, planned.estimatedVsize);
    return {
      ...planned,
      inputs: [...inputs],
      outputs: plannedOutputs,
      changeSats: includeChange ? change.toString() : "0",
      feeSats: feeSats.toString(),
      summary: describePsbt(planned.psbt, { network, ownScriptHexes: ownScripts }),
    };
  }

  // First the required inputs alone, then the smallest single UTXO that covers everything with them; otherwise add
  // UTXOs largest first, so a UTXO worth less than its own input fee is never spent ahead of one that suffices.
  const requiredOnly =
    mandatoryTotal >= fixedTotal ? planWithSelectedInputs([...requiredInputs], mandatoryTotal) : null;
  if (requiredOnly) return requiredOnly;
  for (const candidate of orderedInputs) {
    const total = mandatoryTotal + candidate.amount;
    if (total < fixedTotal) continue;
    const plan = planWithSelectedInputs([...requiredInputs, candidate.input], total);
    if (plan) return plan;
  }
  const selected = [...requiredInputs];
  let selectedTotal = mandatoryTotal;
  for (const candidate of [...orderedInputs].reverse()) {
    selected.push(candidate.input);
    selectedTotal += candidate.amount;
    if (selectedTotal < fixedTotal) continue;
    const plan = planWithSelectedInputs(selected, selectedTotal);
    if (plan) return plan;
  }
  const allInputs = [...requiredInputs, ...fundingUtxos];
  const allInputTotal = mandatoryTotal + orderedInputs.reduce((sum, row) => sum + row.amount, 0n);
  const minimumNoChangeFee =
    allInputTotal < fixedTotal
      ? 0n
      : feeSatsForVsize(feeRateSatVb, estimatePsbtVsize({ inputs: allInputs, outputs: fixedOutputs }));
  const splitRequired = allInputTotal >= fixedTotal + minimumNoChangeFee && allInputTotal >= fixedTotal;
  throw Object.assign(
    new RangeError(
      splitRequired
        ? "wallet total covers outputs and fees, but deterministic input selection could not construct the transaction"
        : "wallet UTXOs do not cover outputs and the estimated network fee",
    ),
    splitRequired
      ? { code: "FUNDING_SPLIT_REQUIRED" }
      : {
          code: "INSUFFICIENT_FUNDS",
          shortfallSats: fundingShortfallSats({
            inputs: allInputs,
            outputs: fixedOutputs,
            changeScriptHex: changeScript,
            feeRateSatVb,
          }),
        },
  );
}

/**
 * Roughly how many more sats `inputs` need to pay `outputs` and the network fee, sized with a change output so the
 * figure errs high. The size estimate gives the inputs placeholder amounts (virtual size does not depend on them);
 * with no inputs it assumes one input of the change script's type. Returned as a safe-integer number of at least 1.
 */
export function fundingShortfallSats({ inputs, outputs, changeScriptHex, feeRateSatVb }) {
  const outputSats = outputs.reduce((sum, output) => sum + BigInt(output.amountSats), 0n);
  const inputSats = inputs.reduce((sum, input) => sum + BigInt(input.witnessUtxo.amountSats), 0n);
  const placeholderSats = (outputSats + 1n).toString();
  const sizingInputs =
    inputs.length > 0
      ? inputs.map((input) => ({ ...input, witnessUtxo: { ...input.witnessUtxo, amountSats: placeholderSats } }))
      : [{ txid: "00".repeat(32), index: 0, witnessUtxo: { scriptHex: changeScriptHex, amountSats: placeholderSats } }];
  const vsize = estimatePsbtVsize({
    inputs: sizingInputs,
    outputs: [...outputs, { scriptHex: changeScriptHex, amountSats: "0" }],
  });
  const missing = outputSats + feeSatsForVsize(feeRateSatVb, vsize) - inputSats;
  if (missing < 1n) return 1;
  return missing > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(missing);
}

/** Route a final proof-bound PSBT through the same fee and maximum-fee checks without editing its outputs. */
export function buildPlannedPsbt({ inputs, outputs, feeRateSatVb, network, ownScriptHexes = [] }) {
  if (!Array.isArray(inputs) || inputs.length === 0) throw new TypeError("buildPlannedPsbt requires inputs");
  return planFunding({
    fundingUtxos: inputs,
    outputs,
    changeScriptHex: inputs[0].witnessUtxo.scriptHex,
    feeRateSatVb,
    network,
    ownScriptHexes,
    preserveOutputs: true,
  });
}
