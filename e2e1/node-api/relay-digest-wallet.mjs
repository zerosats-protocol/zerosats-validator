import { schnorr } from "@noble/curves/secp256k1.js";
import { planFunding } from "../wallet-api/funding.mjs";
import { buildDigest } from "../wallet-api/proof-transactions.mjs";
import { carrierWitnessBytes } from "../wallet-api/proof-carrier.mjs";
import { payloadCarrier } from "../wallet-api/shared.mjs";
import { finalize } from "../wallet-api/psbt.mjs";

const MAX_DIGEST_FUNDING_CANDIDATES = 6;
const RBF_SEQUENCE_NUMBER = 0xfffffffd;
const INITIAL_CARRIER_WITNESS_ESTIMATE_BYTES = 800;
const MAX_DIGEST_FEE_PLAN_ATTEMPTS = 3;

export function createRelayDigestWallet({
  rpc,
  carrierValue,
  getCarrierKey,
  estimateFeeRate,
  listSpendableUtxos,
  freshChangeScript,
  walletInput,
  signWalletInputs,
  signCarrierInput,
}) {
  async function createDigestDraft({
    fields,
    markerScriptHex,
    markerSats,
    statusView,
    maxFeeRateSatPerVb,
    replacement = null,
    minimumFeeRateSatPerVb = 1,
  }) {
    if (!Number.isSafeInteger(maxFeeRateSatPerVb) || maxFeeRateSatPerVb < 1) {
      throw new RangeError("DIGEST maximum fee rate must be a positive integer");
    }
    const estimate = await estimateFeeRate(rpc, 2);
    if (estimate.feeRateSatPerVb > maxFeeRateSatPerVb) {
      const error = new RangeError(`estimated DIGEST fee rate exceeds ${maxFeeRateSatPerVb} sat/vB`);
      error.code = "DIGEST_FEE_RATE_TOO_HIGH";
      throw error;
    }
    const packageReplacementMinimumFeeRate =
      replacement?.networkFeeSats && replacement?.commitVsize
        ? ceilDiv(BigInt(replacement.networkFeeSats) + BigInt(replacement.commitVsize), BigInt(replacement.commitVsize))
        : 1n;
    const minimumFeeRate = Math.max(minimumFeeRateSatPerVb, Number(packageReplacementMinimumFeeRate));
    const feeRate = Math.max(estimate.feeRateSatPerVb, minimumFeeRate);
    if (feeRate > maxFeeRateSatPerVb) {
      const error = new RangeError(`DIGEST replacement fee rate exceeds ${maxFeeRateSatPerVb} sat/vB`);
      error.code = "DIGEST_FEE_RATE_TOO_HIGH";
      throw error;
    }
    const candidates = replacement
      ? [replacement.fundingRow, replacement.carrierRow]
      : (await listSpendableUtxos()).slice(-MAX_DIGEST_FUNDING_CANDIDATES);
    if (candidates.length < 2) {
      const error = new Error("node wallet needs two unlocked confirmed UTXOs to build DIGEST");
      error.code = "INSUFFICIENT_NODE_FUNDS";
      throw error;
    }
    const carrierKey = replacement
      ? { secretKey: Buffer.from(replacement.carrierSecretKeyHex, "hex") }
      : await getCarrierKey();
    const carrierSigningPubKeyHex = Buffer.from(schnorr.getPublicKey(carrierKey.secretKey)).toString("hex");
    const marker = { scriptHex: markerScriptHex, sats: String(markerSats) };
    let lastError;
    const fundingPairs = replacement
      ? [[candidates[0], candidates[1]]]
      : candidates.flatMap((firstRow, firstIndex) =>
          candidates.slice(firstIndex + 1).flatMap((secondRow) => [
            [firstRow, secondRow],
            [secondRow, firstRow],
          ]),
        );
    for (const [fundingRow, carrierRow] of fundingPairs) {
      const fundingInput = walletInput(fundingRow, RBF_SEQUENCE_NUMBER);
      const carrierFundingUtxo = {
        txid: carrierRow.txid,
        index: carrierRow.vout,
        scriptHex: carrierRow.scriptHex,
        amountSats: carrierRow.amountSats,
        sequence: RBF_SEQUENCE_NUMBER,
      };
      try {
        const changeScriptHex = await freshChangeScript(rpc);
        let estimatedCarrierWitnessBytes = INITIAL_CARRIER_WITNESS_ESTIMATE_BYTES;
        let draft;
        let carrier;
        for (let attempt = 0; attempt < MAX_DIGEST_FEE_PLAN_ATTEMPTS; attempt += 1) {
          const carrierInput = {
            txid: "00".repeat(32),
            index: 0,
            witnessUtxo: {
              scriptHex: carrier ? Buffer.from(carrier.script).toString("hex") : `5120${"00".repeat(32)}`,
              amountSats: carrierValue.toString(),
            },
            estimatedWitnessBytes: estimatedCarrierWitnessBytes,
            sequence: RBF_SEQUENCE_NUMBER,
          };
          const fundingPlan = planFunding({
            fundingUtxos: [],
            requiredInputs: [fundingInput, carrierInput],
            outputs: [marker],
            changeScriptHex,
            feeRateSatVb: feeRate,
            network: statusView.config.protocol.network,
          });
          draft = buildDigest({
            ...fields,
            sig: fields.sig,
            outputs: fundingPlan.outputs.map((output) => ({ sats: output.amountSats, scriptHex: output.scriptHex })),
            fundingUtxos: [fundingInput],
            carrierFundingUtxo,
            carrierSigningPubKeyHex,
            feeRateSatVb: feeRate,
            statusView,
          });
          carrier = payloadCarrier(draft.payloadHex, carrierSigningPubKeyHex);
          const actualCarrierWitnessBytes = carrierWitnessBytes(carrier, draft.payloadHex);
          if (actualCarrierWitnessBytes === estimatedCarrierWitnessBytes) break;
          estimatedCarrierWitnessBytes = actualCarrierWitnessBytes;
          if (attempt === MAX_DIGEST_FEE_PLAN_ATTEMPTS - 1) {
            throw new Error("DIGEST fee planning did not converge to an exact carrier size");
          }
        }
        if (!replacement) await lockDigestFunding([fundingRow, carrierRow]);
        return {
          draft,
          carrierSecretKey: carrierKey.secretKey,
          inputs: [fundingRow, carrierRow],
          isReplacement: replacement !== null,
          feeRateSatPerVb: feeRate,
          replacement: {
            fundingRow,
            carrierRow,
            carrierSecretKeyHex: Buffer.from(carrierKey.secretKey).toString("hex"),
            networkFeeSats: draft.networkFeeSats,
            commitVsize: draft.commitVsize,
          },
        };
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError ?? new Error("node wallet could not select DIGEST funding UTXOs");
  }

  async function lockDigestFunding(rows) {
    const outpoints = rows.map(({ txid, vout }) => ({ txid, vout }));
    const planLock = await rpc.call("lockunspent", [false, outpoints]);
    if (planLock !== true) throw new Error("node wallet could not lock DIGEST funding UTXOs");
  }

  async function signAndBroadcastDigest({ draft, carrierSecretKey, inputs = [], isReplacement = false }) {
    try {
      const signedCommit = await signWalletInputs(draft.commitPsbt);
      const signedReveal = await signWalletInputs(draft.revealPsbt);
      const carrierSignedReveal = signCarrierInput(signedReveal, carrierSecretKey);
      const commit = await broadcastDigestPsbt(signedCommit);
      const digest = await broadcastDigestPsbt(carrierSignedReveal);
      return {
        commitTxid: commit.txid,
        commitRawTransactionHex: commit.rawTransactionHex,
        txid: digest.txid,
        rawTransactionHex: digest.rawTransactionHex,
      };
    } catch (error) {
      if (!isReplacement) {
        const unspentInputs = [];
        for (const input of inputs) {
          const unspent = await rpc.call("gettxout", [input.txid, input.vout, true]);
          if (unspent) unspentInputs.push({ txid: input.txid, vout: input.vout });
        }
        if (unspentInputs.length) await rpc.call("lockunspent", [true, unspentInputs]);
      }
      throw error;
    }
  }

  async function rebroadcastDigest({ commitRawTransactionHex, commitTxid, rawTransactionHex, txid }) {
    const commit = await rebroadcastRawTransaction(commitRawTransactionHex, commitTxid);
    const digest = await rebroadcastRawTransaction(rawTransactionHex, txid);
    return {
      commitTxid: commit.txid,
      commitRawTransactionHex: commit.rawTransactionHex,
      txid: digest.txid,
      rawTransactionHex: digest.rawTransactionHex,
    };
  }

  async function rebroadcastRawTransaction(rawTransactionHex, expectedTxid) {
    if (typeof rawTransactionHex !== "string" || !/^(?:[0-9a-f]{2})+$/i.test(rawTransactionHex)) {
      throw new TypeError("persisted DIGEST transaction is malformed");
    }
    try {
      const txid = await rpc.sendRawTransaction(rawTransactionHex);
      if (txid !== expectedTxid) throw new Error("bitcoind returned a different DIGEST txid on rebroadcast");
      return { txid, rawTransactionHex };
    } catch (error) {
      if (error?.code === -27) return { txid: expectedTxid, rawTransactionHex };
      throw error;
    }
  }

  async function recoverPendingInputs(pending) {
    const rows = [pending?.replacement?.fundingRow, pending?.replacement?.carrierRow].filter(
      (row) => typeof row?.txid === "string" && Number.isSafeInteger(row.vout) && row.vout >= 0,
    );
    let confirmedSpendFound = false;
    const unspentOutpoints = [];
    for (const row of rows) {
      const chainUnspent = await rpc.call("gettxout", [row.txid, row.vout, false]);
      const mempoolAwareUnspent = await rpc.call("gettxout", [row.txid, row.vout, true]);
      if (!chainUnspent) confirmedSpendFound = true;
      if (chainUnspent && mempoolAwareUnspent) unspentOutpoints.push({ txid: row.txid, vout: row.vout });
    }
    if (unspentOutpoints.length > 0) {
      const unlocked = await rpc.call("lockunspent", [true, unspentOutpoints]);
      if (unlocked !== true) throw new Error("node wallet could not unlock unspent DIGEST inputs during recovery");
    }
    return confirmedSpendFound;
  }

  async function broadcastDigestPsbt(psbt) {
    const finalized = finalize(psbt);
    try {
      const txid = await rpc.sendRawTransaction(finalized.rawTransactionHex);
      return { txid, rawTransactionHex: finalized.rawTransactionHex };
    } catch (error) {
      if (error?.code === -27) return { txid: finalized.txid, rawTransactionHex: finalized.rawTransactionHex };
      throw error;
    }
  }

  return { createDigestDraft, signAndBroadcastDigest, rebroadcastDigest, recoverPendingInputs };
}

function ceilDiv(numerator, denominator) {
  // Round up so the parent fee alone can replace its previous commit and descendant reveal package.
  return (numerator + denominator - 1n) / denominator;
}
