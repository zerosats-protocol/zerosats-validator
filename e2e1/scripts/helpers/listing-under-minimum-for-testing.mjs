import { Transaction, p2tr } from "@scure/btc-signer";
import { pubSchnorr } from "@scure/btc-signer/utils.js";
import {
  ENVELOPE_TYPES,
  computeMarketPayloadHbody,
  computeShareTableHash,
  encodeEnvelope,
  encodeGroth16Proof,
} from "../../../packages/zsat-core/src/index.mjs";
import { Bytes } from "../../../packages/zsat-core/src/encoding/bytes.mjs";
import {
  createListingPayloadBrowser,
  bytesHex,
  encodeCanonicalBinaryPayloadBrowser,
} from "../../src/market-payload-browser.mjs";
import { buildPsbt, finalize } from "../../wallet-api/index.mjs";
import { payloadCarrier } from "../../wallet-api/shared.mjs";

const packageAtomicForGross = (grossSats, unitPriceSats) =>
  ((BigInt(grossSats) - 1n) * 100_000_000n) / BigInt(unitPriceSats) + 1n;

function placeholderProof() {
  return {
    proof: encodeGroth16Proof({
      pi_a: ["1", "2", "1"],
      pi_b: [
        [
          "19796311400156888133079967286663171588043593508478936591618129142218893309782",
          "13307286058605622421046670428202460749239244802569884853959866179061029561780",
        ],
        [
          "8097780778755903974450473635095080689587683989244228841391843301232357494771",
          "16132771321353795901220209607162607088118842229838766682313747818637211132169",
        ],
        ["1", "0"],
      ],
      pi_c: ["1", "2", "1"],
      protocol: "groth16",
      curve: "bn128",
    }),
    publicSignals: Array(12).fill("0"),
  };
}

function encodeInvalidPayload({ valueAtomic, outputs, nodePayoutScriptHex, noteRoot, refHeight, currentPrice }) {
  const validValue = packageAtomicForGross(100_000, 225).toString();
  const legal = createListingPayloadBrowser({
    shareTableAtomic: [validValue],
    sharePricesSats: [225],
    anchorOutputIndexes: [0],
    outputs,
    sellerRefundPk: "1",
    sellerRefundViewPkHex: "11".repeat(32),
    sellerRecognitionCiphertextHex: "22".repeat(176),
    nodePayoutScriptHex,
    rulesVersion: 1,
    refHeight,
    currentPrice,
    noteRoot,
    changeCiphertextHex: "33".repeat(176),
    listingProof: placeholderProof(),
  });
  const {
    type: _type,
    version: _version,
    envelopeHex: _envelopeHex,
    hbody: _hbody,
    payload: _payload,
    payloadHex: _payloadHex,
    ...fields
  } = legal;
  const shareTableHash = computeShareTableHash([valueAtomic], [225]);
  fields.shareTableAtomic = [String(valueAtomic)];
  fields.sharePricesSats = [225];
  fields.unitPriceSats = [225];
  fields.lotGrossPricesSats = [99_999];
  fields.shareTableHash = shareTableHash;
  const envelope = Bytes.from(
    encodeEnvelope({
      type: ENVELOPE_TYPES.LIST,
      version: 1,
      assetId: 0,
      memoHash: Bytes.from(shareTableHash, "hex"),
    }),
  );
  fields.hbody = computeMarketPayloadHbody({
    type: "LIST",
    fields,
    outputs,
    envelope,
  });
  fields.envelopeHex = envelope.toString("hex");
  const record = { type: "LIST", version: 1, ...fields };
  return encodeCanonicalBinaryPayloadBrowser("LIST", record, {
    compactRecord: true,
  }).toString("hex");
}

function signAndFinalize(psbt, signingSecrets) {
  const tx = Transaction.fromPSBT(Buffer.from(psbt, "base64"));
  for (const signingSecret of signingSecrets) {
    try {
      tx.sign(signingSecret);
    } catch (error) {
      if (error.message !== "No inputs signed") throw error;
    }
  }
  return finalize(Buffer.from(tx.toPSBT()).toString("base64"));
}

export function buildListingUnderMinimumForTesting({
  fundingUtxo,
  carrierFundingUtxo,
  ownerWallet,
  fundingSecret,
  carrierSecret,
  anchorSecret,
  carrierValueSats,
  nodePayoutScriptHex,
  noteRoot,
  refHeight,
  currentPrice,
}) {
  const grossSats = 99_999n;
  const valueAtomic = packageAtomicForGross(grossSats, 225);
  const anchorScriptHex = bytesHex(p2tr(pubSchnorr(anchorSecret)).script);
  const outputs = [
    { sats: 330, scriptHex: anchorScriptHex },
    { sats: 240, scriptHex: "51024e73" },
    {
      sats: Number(BigInt(fundingUtxo.amountSats) - 20_240n),
      scriptHex: ownerWallet.scriptHex,
    },
  ];
  const payloadHex = encodeInvalidPayload({
    valueAtomic: valueAtomic.toString(),
    outputs,
    nodePayoutScriptHex,
    noteRoot,
    refHeight,
    currentPrice,
  });
  const carrier = payloadCarrier(payloadHex, bytesHex(pubSchnorr(carrierSecret)));
  const carrierValue = BigInt(carrierValueSats);
  const normalizeInput = (row) => ({
    txid: row.txid,
    index: row.index,
    witnessUtxo: { scriptHex: row.scriptHex, amountSats: row.amountSats },
    estimatedWitnessBytes: 109,
  });
  const normalizedCarrierFunding = normalizeInput(carrierFundingUtxo);
  const normalizedFunding = normalizeInput(fundingUtxo);
  const commit = buildPsbt({
    inputs: [normalizedCarrierFunding],
    outputs: [
      {
        scriptHex: bytesHex(carrier.script),
        amountSats: carrierValue.toString(),
      },
      {
        scriptHex: carrierFundingUtxo.scriptHex,
        amountSats: (BigInt(carrierFundingUtxo.amountSats) - carrierValue - 2_000n).toString(),
      },
    ],
  });
  const commitTx = Transaction.fromPSBT(Buffer.from(commit.psbt, "base64"));
  const revealInput = {
    txid: commitTx.id,
    index: 0,
    witnessUtxo: {
      scriptHex: bytesHex(carrier.script),
      amountSats: carrierValue.toString(),
    },
    tapInternalKey: carrier.tapInternalKey,
    tapMerkleRoot: carrier.tapMerkleRoot,
    tapLeafScript: carrier.tapLeafScript,
    estimatedWitnessBytes: 2300,
  };
  const reveal = buildPsbt({
    inputs: [normalizedFunding, revealInput],
    outputs: outputs.map((row) => ({
      scriptHex: row.scriptHex,
      amountSats: String(row.sats),
    })),
  });
  const finalized = [
    signAndFinalize(commit.psbt, [fundingSecret]),
    signAndFinalize(
      reveal.psbt,
      [fundingSecret, carrierSecret],
      [
        {
          psbtIndex: 0,
          inputIndex: 1,
          chunks: [],
          allowEmptyChunks: true,
          leafScriptHex: bytesHex(carrier.leaves[0].script),
          controlBlockHex: bytesHex(carrier.leaves[0].controlBlock),
        },
      ],
    ),
  ];
  return { raws: finalized, grossSats: grossSats.toString(), payloadHex };
}
