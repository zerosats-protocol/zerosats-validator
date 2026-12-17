import { estimateFeeRate } from "./fee-estimates.mjs";
import { feeSatsForVsize } from "../../packages/zsat-core/src/rules/fee-rate.mjs";
import { schnorr } from "@noble/curves/secp256k1.js";
import {
  MARKET_CARRIER_COMMIT_SATS,
  MARKET_DUST_THRESHOLD_SATS,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { buildPsbt, finalize } from "../wallet-api/psbt.mjs";
import { payloadCarrier } from "../wallet-api/shared.mjs";
import { createRelayDigestWallet } from "./relay-digest-wallet.mjs";
import { signCarrierInput } from "./relay-carrier-crypto.mjs";
import {
  estimateRelayPhaseVsize,
  PLACEHOLDER_RELAY_CARRIER_SCRIPT_HEX,
  relayCarrierWitnessEstimate,
  relayError,
} from "../wallet-api/relay-rules.mjs";
import { TaprootControlBlock, Transaction } from "@scure/btc-signer";
import { tapLeafHash } from "@scure/btc-signer/payment.js";

export { deriveRelayCarrierSecret, signCarrierInput } from "./relay-carrier-crypto.mjs";

const MAX_WALLET_INPUTS_PER_PHASE = 50;
// A commit or reveal this node signed, read back from the wallet: its outputs include the P2A marker.
const RAW_TRANSACTION_OPTIONS = { allowUnknownInputs: true, allowUnknownOutputs: true };

function btcAmountToSats(value) {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)(?:\.([0-9]{1,8}))?$/.test(value)) {
    throw new TypeError("bitcoind wallet returned a noncanonical BTC amount");
  }
  const [whole, fraction = ""] = value.split(".");
  return (BigInt(whole) * 100_000_000n + BigInt(fraction.padEnd(8, "0"))).toString();
}

function normalizeWalletUtxo(row) {
  const vout = Number.isSafeInteger(row?.vout)
    ? row.vout
    : typeof row?.vout === "string" && /^(0|[1-9][0-9]*)$/.test(row.vout)
      ? Number(row.vout)
      : Number.NaN;
  if (
    typeof row?.txid !== "string" ||
    !/^[0-9a-f]{64}$/.test(row.txid) ||
    !Number.isSafeInteger(vout) ||
    vout < 0 ||
    row.spendable !== true ||
    row.solvable !== true
  ) {
    return null;
  }
  const scriptHex = String(row.scriptPubKey ?? "").toLowerCase();
  if (!/^(?:0014[0-9a-f]{40}|5120[0-9a-f]{64})$/.test(scriptHex)) return null;
  return {
    txid: row.txid,
    vout,
    amountSats: btcAmountToSats(String(row.amount)),
    scriptHex,
  };
}

function sortWalletUtxos(rows) {
  return rows.toSorted((left, right) => {
    const leftAmount = BigInt(left.amountSats);
    const rightAmount = BigInt(right.amountSats);
    if (leftAmount !== rightAmount) return leftAmount < rightAmount ? -1 : 1;
    if (left.txid !== right.txid) return left.txid < right.txid ? -1 : 1;
    return left.vout - right.vout;
  });
}

function pickInputs({ candidates, fixedOutputs, externalValueSats, feeSats }) {
  const outputTotal = fixedOutputs.reduce((total, output) => total + BigInt(output.amountSats), 0n);
  let selected = [];
  let selectedValue = 0n;
  for (const candidate of candidates) {
    selected = [...selected, candidate];
    selectedValue += BigInt(candidate.amountSats);
    const changeValue = selectedValue + externalValueSats - outputTotal - feeSats;
    if (changeValue >= MARKET_DUST_THRESHOLD_SATS) {
      return { inputs: selected, changeValue };
    }
    if (selected.length >= MAX_WALLET_INPUTS_PER_PHASE) break;
  }
  const error = new Error("node wallet has no unlocked UTXO set that funds the quoted transaction");
  error.code = "INSUFFICIENT_NODE_FUNDS";
  throw error;
}

// Every relay input is final: no relative timelock (BIP68) and no replacement signal. The relay cannot replace its own
// reveal anyway, since the payload binds every reveal output. Set explicitly: an index passed by Array.map once became
// the sequence, so the k-th input required k confirmations.
export const RELAY_INPUT_SEQUENCE = 0xffffffff;
// A swept carrier output must stay above the dust limit of a P2TR wallet output.
export const RELAY_SWEEP_MIN_OUTPUT_SATS = 330n;

// The DIGEST wallet passes its own RBF sequence; relay callers wrap this in an arrow so no index can leak in.
function walletInput(input, sequence = RELAY_INPUT_SEQUENCE) {
  return {
    txid: input.txid,
    index: input.vout,
    witnessUtxo: { scriptHex: input.scriptHex, amountSats: input.amountSats },
    sequence,
  };
}

function outpointKey({ txid, vout }) {
  return `${txid}:${Number(vout)}`;
}

// The wallet outpoints bitcoind currently holds locked (lockunspent), as outpointKey strings.
async function lockedOutpointKeys(rpc) {
  const lockedRows = await rpc.call("listlockunspent", []);
  if (!Array.isArray(lockedRows)) throw new TypeError("listlockunspent did not return a list");
  return new Set(lockedRows.map(outpointKey));
}

function rpcOutpoints(inputs) {
  return inputs.map(({ txid, vout }) => ({ txid, vout }));
}

async function freshChangeScript(rpc) {
  const address = await rpc.call("getrawchangeaddress", ["bech32m"]);
  const info = await rpc.call("getaddressinfo", [address]);
  const scriptHex = String(info.scriptPubKey ?? "").toLowerCase();
  if (!/^(?:0014[0-9a-f]{40}|5120[0-9a-f]{64})$/.test(scriptHex)) {
    throw new TypeError("node wallet returned an unsupported change script");
  }
  return scriptHex;
}

function selectPhase({
  operation,
  lotCount,
  candidates,
  outputs,
  externalValueSats,
  feeRateSatPerVb,
  changeScriptHex,
  includeCarrier,
}) {
  let assumedInputCount = 1;
  for (let attempt = 0; attempt < MAX_WALLET_INPUTS_PER_PHASE; attempt += 1) {
    const estimatedInputs = candidates.slice(0, assumedInputCount);
    if (!estimatedInputs.length) {
      const error = new Error("node wallet has no unlocked UTXO left for this phase");
      error.code = "INSUFFICIENT_NODE_FUNDS";
      throw error;
    }
    const vsize = estimateRelayPhaseVsize({
      operation,
      lotCount,
      inputs: estimatedInputs,
      outputs,
      includeCarrier,
      changeScriptHex,
    });
    const feeSats = feeSatsForVsize(feeRateSatPerVb, vsize);
    const picked = pickInputs({ candidates, fixedOutputs: outputs, externalValueSats, feeSats });
    const exactVsize = estimateRelayPhaseVsize({
      operation,
      lotCount,
      inputs: picked.inputs,
      outputs,
      includeCarrier,
      changeScriptHex,
    });
    const exactFeeSats = feeSatsForVsize(feeRateSatPerVb, exactVsize);
    const exactPick = pickInputs({ candidates, fixedOutputs: outputs, externalValueSats, feeSats: exactFeeSats });
    if (
      exactPick.inputs.length === picked.inputs.length &&
      exactPick.inputs.every(
        (input, index) => input.txid === picked.inputs[index].txid && input.vout === picked.inputs[index].vout,
      )
    ) {
      return {
        inputs: exactPick.inputs,
        vsize: exactVsize,
        feeSats: exactFeeSats.toString(),
        changeOutput: { scriptHex: changeScriptHex, amountSats: exactPick.changeValue.toString() },
      };
    }
    assumedInputCount = exactPick.inputs.length;
  }
  throw new Error("relay input selection did not converge to a stable exact vsize");
}

export function createBitcoindRelayWallet({
  rpc,
  carrierCommitSats = MARKET_CARRIER_COMMIT_SATS,
  getCarrierKey,
  // (x-only public key hex) => the secret of a carrier this node made, or null (relay-key-store.mjs).
  findCarrierSecret = getCarrierKey?.findSecret ?? (async () => null),
} = {}) {
  if (!rpc || typeof rpc.call !== "function") throw new TypeError("relay wallet requires a bitcoind RPC client");
  if (typeof getCarrierKey !== "function") throw new TypeError("relay wallet requires a local carrier key provider");
  const carrierValue = BigInt(carrierCommitSats);

  // The same estimate GET /fees publishes (two-block target), so a quote never uses a rate the node does not show.
  async function feeRateSatPerVb() {
    return (await estimateFeeRate(rpc, 2)).exactSatPerVb;
  }

  async function listSpendableUtxos() {
    const rows = await rpc.call("listunspent", [1, 9_999_999, [], true], { exactNumbers: true });
    if (!Array.isArray(rows)) throw new TypeError("bitcoind listunspent response is malformed");
    return sortWalletUtxos(rows.map(normalizeWalletUtxo).filter(Boolean));
  }

  // For /status: how many confirmed, unlocked, spendable UTXOs the relay wallet holds and their total. Never published.
  async function fundingSnapshot() {
    const candidates = await listSpendableUtxos();
    return {
      utxoCount: candidates.length,
      totalSats: candidates.reduce((sum, row) => sum + BigInt(row.amountSats), 0n),
    };
  }

  async function createFundingQuote(request) {
    const rate = await feeRateSatPerVb();
    const baseOutputs = request.outputs;
    const candidates = await listSpendableUtxos();
    if (candidates.length < 2) {
      const error = new Error(`node wallet needs two unlocked confirmed UTXOs, found ${candidates.length}`);
      error.code = "INSUFFICIENT_NODE_FUNDS";
      throw error;
    }
    const commitChangeScriptHex = await freshChangeScript(rpc);
    const revealChangeScriptHex = await freshChangeScript(rpc);
    const carrierKey = await getCarrierKey();
    const carrierSigningPubKeyHex = Buffer.from(schnorr.getPublicKey(carrierKey.secretKey)).toString("hex");
    const commitOutputs = [{ scriptHex: PLACEHOLDER_RELAY_CARRIER_SCRIPT_HEX, amountSats: carrierValue.toString() }];
    const commit = selectPhase({
      operation: request.operation,
      lotCount: request.lotCount,
      candidates,
      outputs: commitOutputs,
      externalValueSats: 0n,
      feeRateSatPerVb: rate,
      changeScriptHex: commitChangeScriptHex,
      includeCarrier: false,
    });
    const usedOutpoints = new Set(commit.inputs.map((input) => `${input.txid}:${input.vout}`));
    const revealCandidates = candidates.filter((input) => !usedOutpoints.has(`${input.txid}:${input.vout}`));
    const reveal = selectPhase({
      operation: request.operation,
      lotCount: request.lotCount,
      candidates: revealCandidates,
      outputs: baseOutputs,
      externalValueSats: carrierValue,
      feeRateSatPerVb: rate,
      changeScriptHex: revealChangeScriptHex,
      includeCarrier: true,
    });
    const allInputs = [...commit.inputs, ...reveal.inputs];
    const locked = await rpc.call("lockunspent", [false, rpcOutpoints(allInputs)]);
    if (locked !== true) {
      const error = new Error("node wallet could not lock the selected relay inputs");
      error.code = "UTXO_LOCK_FAILED";
      throw error;
    }
    return {
      feeRateSatPerVb: rate,
      carrierSigningPubKeyHex,
      carrierSecretKey: carrierKey.secretKey,
      commit,
      reveal: { ...reveal, outputs: [...baseOutputs, reveal.changeOutput] },
    };
  }

  // Unlocks the plan's inputs that are still locked and unspent. Bitcoin Core refuses to unlock an output that is not
  // locked ("expected locked output", RPC -8), and an input may already be unlocked here: a cancellation interrupted
  // after its unlock is finished again at startup, and bitcoind drops its (non-persistent) locks when it restarts.
  // Releasing is therefore idempotent; an input that is not locked needs nothing.
  async function releaseInputs(plan) {
    const inputs = [...(plan.commit?.inputs ?? []), ...(plan.reveal?.inputs ?? [])];
    const lockedOutpoints = await lockedOutpointKeys(rpc);
    const unlockable = [];
    for (const input of inputs) {
      if (!lockedOutpoints.has(outpointKey(input))) continue;
      const unspent = await rpc.call("gettxout", [input.txid, input.vout, true]);
      if (unspent) unlockable.push(input);
    }
    if (unlockable.length) await rpc.call("lockunspent", [true, rpcOutpoints(unlockable)]);
  }

  // Locks the plan's unspent inputs again at startup. Bitcoin Core refuses to lock an output twice ("output already
  // locked", RPC -8), and when only the node restarted, bitcoind still holds the (non-persistent) locks it took for
  // the quote. Restoring is therefore idempotent: an input that is already locked needs nothing.
  async function restoreInputs(plan) {
    const inputs = [...(plan.commit?.inputs ?? []), ...(plan.reveal?.inputs ?? [])];
    if (!inputs.length) throw new TypeError("restored relay quote has no funding inputs");
    const unspentInputs = [];
    for (const input of inputs) {
      const unspent = await rpc.call("gettxout", [input.txid, input.vout, true]);
      if (unspent) unspentInputs.push(input);
    }
    if (!unspentInputs.length) throw new Error("restored relay quote has no unspent funding inputs");
    const lockedOutpoints = await lockedOutpointKeys(rpc);
    const toLock = unspentInputs.filter((input) => !lockedOutpoints.has(outpointKey(input)));
    if (!toLock.length) return;
    const locked = await rpc.call("lockunspent", [false, rpcOutpoints(toLock)]);
    if (locked !== true) throw new Error("node wallet could not restore active relay quote input locks");
  }

  async function signAndBroadcast({ draft, quote, plan, onCommitPrepared, onCommitBroadcast, revealOnly = false }) {
    const carrier = payloadCarrier(draft.payloadHex, quote.carrierSigningPubKeyHex);
    const commitPsbt = buildPsbt({
      inputs: plan.commit.inputs.map((input) => walletInput(input)),
      outputs: [
        { scriptHex: Buffer.from(carrier.script).toString("hex"), amountSats: carrierValue.toString() },
        quote.commit.changeOutput,
      ],
    });
    if (commitPsbt.estimatedVsize !== quote.commit.vsize || commitPsbt.feeSats !== quote.commit.feeSats) {
      throw new Error(
        `commit transaction differs from the locked relay quote (vsize ${commitPsbt.estimatedVsize}/${quote.commit.vsize}, fee ${commitPsbt.feeSats}/${quote.commit.feeSats})`,
      );
    }
    const commitTx = Transaction.fromPSBT(Buffer.from(commitPsbt.psbt, "base64"));
    const carrierInput = {
      txid: commitTx.id,
      index: 0,
      sequence: RELAY_INPUT_SEQUENCE,
      witnessUtxo: {
        scriptHex: Buffer.from(carrier.script).toString("hex"),
        amountSats: carrierValue.toString(),
      },
      tapInternalKey: carrier.tapInternalKey,
      tapMerkleRoot: carrier.tapMerkleRoot,
      tapLeafScript: carrier.tapLeafScript,
      estimatedWitnessBytes: relayCarrierWitnessEstimate(quote.operation, quote.lotCount),
    };
    const revealPsbt = buildPsbt({
      inputs: [...plan.reveal.inputs.map((input) => walletInput(input)), carrierInput],
      outputs: quote.reveal.outputs,
    });
    if (revealPsbt.estimatedVsize !== quote.reveal.vsize || revealPsbt.feeSats !== quote.reveal.feeSats) {
      throw new Error("reveal transaction differs from the locked relay quote");
    }
    const signedCommit = await signWalletInputs(commitPsbt.psbt);
    const signedReveal = await signWalletInputs(revealPsbt.psbt);
    const carrierSignedReveal = signCarrierInput(signedReveal, plan.carrierSecretKey);
    const finalizedCommit = finalize(signedCommit);
    const finalizedReveal = finalize(carrierSignedReveal);
    const commitOutputs = [
      { scriptHex: Buffer.from(carrier.script).toString("hex"), amountSats: carrierValue.toString() },
      quote.commit.changeOutput,
    ];
    const feeRate = quote.feeRateSatPerVb ?? plan.feeRateSatPerVb;
    assertSignedPhase(finalizedCommit, quote.commit, commitOutputs, feeRate, "commit");
    assertSignedPhase(finalizedReveal, quote.reveal, quote.reveal.outputs, feeRate, "reveal");
    if (finalizedCommit.txid !== commitTx.id) {
      throw relayError("RELAY_SIGNED_TX_MISMATCH", "signed commit changed the quoted carrier outpoint");
    }
    if (!revealOnly) {
      await onCommitPrepared?.(finalizedCommit.txid, finalizedCommit.rawTransactionHex, finalizedReveal.txid);
    }
    const commitTxid = revealOnly
      ? finalizedCommit.txid
      : await rpc.sendRawTransaction(finalizedCommit.rawTransactionHex);
    if (commitTxid !== finalizedCommit.txid) {
      throw relayError("RELAY_SIGNED_TX_MISMATCH", "broadcast commit txid differs from signed transaction");
    }
    if (!revealOnly) await onCommitBroadcast?.(commitTxid);
    const revealTxid = await rpc.sendRawTransaction(finalizedReveal.rawTransactionHex);
    return { commitTxid, revealTxid };
  }

  function assertSignedPhase(finalized, quotedPhase, expectedOutputs, feeRateSatPerVb, phase) {
    const transaction = Transaction.fromRaw(Buffer.from(finalized.rawTransactionHex, "hex"));
    if (transaction.outputsLength !== expectedOutputs.length) {
      throw relayError("RELAY_SIGNED_TX_MISMATCH", `${phase} signed output count differs from the quote`);
    }
    for (let index = 0; index < expectedOutputs.length; index += 1) {
      const actualOutput = transaction.getOutput(index);
      const expectedOutput = expectedOutputs[index];
      if (
        actualOutput.amount !== BigInt(expectedOutput.amountSats) ||
        Buffer.from(actualOutput.script).toString("hex") !== expectedOutput.scriptHex
      ) {
        throw relayError("RELAY_SIGNED_TX_MISMATCH", `${phase} signed outputs differ from the quote`);
      }
    }
    const inputSats = quotedPhase.inputs.reduce((sum, input) => sum + BigInt(input.amountSats), 0n);
    const carrierSats = phase === "reveal" ? carrierValue : 0n;
    const outputSats = expectedOutputs.reduce((sum, output) => sum + BigInt(output.amountSats), 0n);
    const actualFeeSats = inputSats + carrierSats - outputSats;
    if (
      finalized.vsize > quotedPhase.vsize ||
      actualFeeSats !== BigInt(quotedPhase.feeSats) ||
      actualFeeSats < feeSatsForVsize(feeRateSatPerVb, finalized.vsize)
    ) {
      throw relayError("RELAY_SIGNED_TX_MISMATCH", `${phase} signed size or fee differs from the quote`);
    }
  }

  async function signWalletInputs(psbt) {
    const result = await rpc.call("walletprocesspsbt", [psbt, true, "DEFAULT", true]);
    if (typeof result?.psbt !== "string") {
      throw new Error("node wallet did not return a partially signed relay PSBT");
    }
    const signedTransaction = Transaction.fromPSBT(Buffer.from(result.psbt, "base64"));
    for (let inputIndex = 0; inputIndex < signedTransaction.inputsLength; inputIndex += 1) {
      const input = signedTransaction.getInput(inputIndex);
      if (input.tapLeafScript?.length) continue;
      const hasSignature =
        input.finalScriptSig?.length > 0 ||
        input.finalScriptWitness?.length > 0 ||
        input.tapKeySig?.length > 0 ||
        input.tapScriptSig?.length ||
        input.partialSig?.length;
      if (!hasSignature) {
        throw new Error(`Bitcoin Core did not sign relay funding input ${inputIndex}`);
      }
    }
    return result.psbt;
  }

  // Known means confirmed (the wallet funds both phases, so gettransaction sees them) or in the mempool right now.
  // The wallet keeps an evicted transaction at 0 confirmations, so 0 alone is not proof it is still pending.
  async function getCommitStatus(txid) {
    try {
      const transaction = await rpc.call("gettransaction", [txid]);
      if (Number.isSafeInteger(transaction?.confirmations) && transaction.confirmations > 0) return "confirmed";
    } catch (error) {
      if (error?.code !== -5) throw error;
    }
    try {
      await rpc.call("getmempoolentry", [txid]);
      return "mempool";
    } catch (error) {
      if (error?.code === -5) return "absent";
      throw error;
    }
  }

  async function isTransactionKnown(txid) {
    return (await getCommitStatus(txid)) !== "absent";
  }

  // The wallet's own count: above 0 in the chain, 0 unconfirmed or unknown, negative when a confirmed transaction
  // conflicts with this one or with an unconfirmed parent of it (Bitcoin Core marks descendants as well). height is the
  // confirming block's.
  async function getConfirmation(txid) {
    try {
      const { confirmations, blockheight } = await rpc.call("gettransaction", [txid]);
      if (!Number.isSafeInteger(confirmations)) throw new TypeError("gettransaction returned no confirmation count");
      return { confirmations, height: blockheight ?? null };
    } catch (error) {
      if (error?.code === -5) return { confirmations: 0, height: null };
      throw error;
    }
  }

  // What became of the commit under a reveal: { status, height, feeSats }, height and feeSats null when the wallet does
  // not have them. Ledger rows from before the loss guard do not name their commit: it is the transaction the reveal's
  // last input spends (signAndBroadcast puts the carrier there). status is "unknown" when the wallet lacks that reveal.
  async function getCommitPayment({ revealTxid, commitTxid }) {
    let txid = commitTxid;
    if (!txid) {
      try {
        txid = (await rpc.call("gettransaction", [revealTxid, true, true]))?.decoded?.vin?.at(-1)?.txid;
      } catch (error) {
        if (error?.code !== -5) throw error;
      }
      if (!txid) return { status: "unknown", height: null, feeSats: null };
    }
    const status = await getCommitStatus(txid);
    if (status !== "confirmed") return { status, height: null, feeSats: null };
    const { blockheight, fee } = await rpc.call("gettransaction", [txid], { exactNumbers: true });
    return {
      status,
      height: Number.isSafeInteger(Number(blockheight)) ? Number(blockheight) : null,
      feeSats: typeof fee === "string" ? btcAmountToSats(fee.replace(/^-/, "")) : null,
    };
  }

  async function areCommitInputsUnspent(inputs) {
    for (const input of inputs) {
      if (!(await rpc.call("gettxout", [input.txid, input.vout, true]))) return false;
    }
    return true;
  }

  async function areInputsUnspentOnChain(inputs) {
    for (const input of inputs) {
      if (!(await rpc.call("gettxout", [input.txid, input.vout, false]))) return false;
    }
    return true;
  }

  async function releaseCommitOutputs(txid) {
    const locked = await rpc.call("listlockunspent", []);
    const outpoints = locked.filter((row) => row.txid === txid && (row.vout === 0 || row.vout === 1));
    if (outpoints.length) await rpc.call("lockunspent", [true, outpoints]);
  }

  // RB4: returns an expired quote's carrier output to the node wallet. The carrier can only be spent through its
  // payload leaf (the internal key is NUMS), so the sweep's witness carries the payload; with no P2A output the
  // extractor does not read that payload, so the sweep is not a ZSAT transaction and replay ignores it.
  async function sweepCarrierOutput({ draft, quote, plan, commitTxid }) {
    const carrier = payloadCarrier(draft.payloadHex, quote.carrierSigningPubKeyHex);
    const carrierInput = {
      txid: commitTxid,
      index: 0,
      sequence: RELAY_INPUT_SEQUENCE,
      witnessUtxo: { scriptHex: Buffer.from(carrier.script).toString("hex"), amountSats: carrierValue.toString() },
      tapInternalKey: carrier.tapInternalKey,
      tapMerkleRoot: carrier.tapMerkleRoot,
      tapLeafScript: carrier.tapLeafScript,
      estimatedWitnessBytes: relayCarrierWitnessEstimate(quote.operation, quote.lotCount),
    };
    return (await spendToWallet(carrierInput, (psbt) => signCarrierInput(psbt, plan.carrierSecretKey))).txid;
  }

  // Broadcasts a transaction that returns one output to the node wallet: { txid, feeSats }.
  async function spendToWallet(input, sign) {
    const walletScriptHex = await freshChangeScript(rpc);
    const inputSats = BigInt(input.witnessUtxo.amountSats);
    // Sized with the whole input value as the output; the amount does not change the size.
    const sized = buildPsbt({
      inputs: [input],
      outputs: [{ scriptHex: walletScriptHex, amountSats: inputSats.toString() }],
    });
    const feeSats = BigInt(feeSatsForVsize(await feeRateSatPerVb(), sized.estimatedVsize));
    const outputSats = inputSats - feeSats;
    if (outputSats < RELAY_SWEEP_MIN_OUTPUT_SATS) {
      throw relayError("RELAY_SWEEP_UNECONOMIC", `carrier sweep would leave ${outputSats} sats after fees`);
    }
    const spend = buildPsbt({
      inputs: [input],
      outputs: [{ scriptHex: walletScriptHex, amountSats: outputSats.toString() }],
    });
    const finalized = finalize(await sign(spend.psbt));
    const txid = await rpc.sendRawTransaction(finalized.rawTransactionHex);
    if (txid !== finalized.txid) {
      throw relayError("RELAY_SIGNED_TX_MISMATCH", "broadcast sweep txid differs from the signed transaction");
    }
    return { txid, feeSats: feeSats.toString() };
  }

  // Makes sure an absent reveal can never confirm, by spending an input of it back to this wallet. Over a confirmed
  // commit that is the carrier output, which would otherwise stay out of the wallet's reach; under an absent commit it is
  // an input of the commit, so that neither can confirm. Returns { txid, feeSats }, or null while the commit waits in the
  // mempool or something already spends the output.
  async function cancelReveal({ revealTxid }) {
    const reveal = await walletTransaction(revealTxid);
    const carrierInput = reveal.getInput(reveal.inputsLength - 1);
    const commitTxid = Buffer.from(carrierInput.txid).toString("hex");
    const commitStatus = await getCommitStatus(commitTxid);
    if (commitStatus === "mempool") return null;
    if (commitStatus === "confirmed") {
      const utxo = await unspentOutput({ txid: commitTxid, vout: carrierInput.index });
      if (!utxo) return null;
      // The reveal's own witness holds the leaf and its control block; the key is found again by its public key.
      const [, script, controlBlock] = carrierInput.finalScriptWitness;
      const publicKeyHex = Buffer.from(script.subarray(1, 33)).toString("hex");
      const secretKey = await findCarrierSecret(publicKeyHex);
      if (!secretKey) throw new Error(`no carrier key of this node matches ${publicKeyHex}`);
      const control = TaprootControlBlock.decode(controlBlock);
      const leafVersion = control.version & 0xfe;
      const input = {
        ...walletInput(utxo),
        tapInternalKey: control.internalKey,
        tapMerkleRoot: tapLeafHash(script, leafVersion),
        tapLeafScript: [[control, Uint8Array.from([...script, leafVersion])]],
        // Every witness item and its length prefix, and the item count.
        estimatedWitnessBytes: carrierInput.finalScriptWitness.reduce((total, item) => total + item.length + 5, 1),
      };
      return spendToWallet(input, (psbt) => signCarrierInput(psbt, secretKey));
    }
    const commit = await walletTransaction(commitTxid);
    const utxos = [];
    for (let index = 0; index < commit.inputsLength; index += 1) {
      const input = commit.getInput(index);
      const utxo = await unspentOutput({ txid: Buffer.from(input.txid).toString("hex"), vout: input.index });
      // One of them is already spent, so the commit is dead as soon as that spend confirms.
      if (!utxo) return null;
      utxos.push(utxo);
    }
    return spendToWallet(walletInput(sortWalletUtxos(utxos).at(-1)), signWalletInputs);
  }

  async function walletTransaction(txid) {
    const { hex } = await rpc.call("gettransaction", [txid]);
    return Transaction.fromRaw(Buffer.from(hex, "hex"), RAW_TRANSACTION_OPTIONS);
  }

  // The output if nothing, not even an unconfirmed transaction, spends it.
  async function unspentOutput({ txid, vout }) {
    const output = await rpc.call("gettxout", [txid, vout, true], { exactNumbers: true });
    if (!output) return null;
    return { txid, vout, amountSats: btcAmountToSats(String(output.value)), scriptHex: output.scriptPubKey.hex };
  }

  const digestWallet = createRelayDigestWallet({
    rpc,
    carrierValue,
    getCarrierKey,
    estimateFeeRate,
    listSpendableUtxos,
    freshChangeScript,
    walletInput,
    signWalletInputs,
    signCarrierInput,
  });

  return {
    createFundingQuote,
    fundingSnapshot,
    ...digestWallet,
    releaseInputs,
    restoreInputs,
    signAndBroadcast,
    isTransactionKnown,
    getCommitStatus,
    getConfirmation,
    getCommitPayment,
    areCommitInputsUnspent,
    areInputsUnspentOnChain,
    broadcastRawTransaction: (rawHex) => rpc.sendRawTransaction(rawHex),
    releaseCommitOutputs,
    sweepCarrierOutput,
    cancelReveal,
  };
}
