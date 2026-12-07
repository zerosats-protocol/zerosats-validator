import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { buildDigest, planFunding } from "../wallet-api/index.mjs";
import { createDigestPayload } from "../src/market-payload.mjs";
import { createDigestPayloadBrowser } from "../src/market-payload-browser.mjs";
import { decodeMarketPayload } from "../src/market-payload.mjs";
import { nodeSignPublicKey, signNodeDigest, verifyNodeDigest } from "../src/node-signatures.mjs";
import { setWalletNetwork } from "../wallet-api/wallet-network.mjs";
import { buildDraftWithFeeChange } from "../scripts/lib/build-draft-with-fee-change.mjs";
import { MAX_WALLET_CONSTRUCTION_FEE_SATS } from "../../packages/zsat-core/src/params/wallet.mjs";
import { MARKET_CARRIER_COMMIT_SATS } from "../../packages/zsat-core/src/params/consensus.mjs";

// Builders take destinations from the wallet's own network (W4); these tests run on regtest.
setWalletNetwork("regtest");

test("browser DIGEST encoder matches consensus bytes and builds a carrier pair", async () => {
  const fields = {
    stakeTxid: "11".repeat(32),
    height: 123,
    running_version: 513,
    signal: { V: 258, H: 0x01020304, rule_hash: "44".repeat(32) },
    stateRoot: "22".repeat(32),
    blockHash: "33".repeat(32),
  };
  const nodeSecret = "02".padStart(64, "0");
  const nodeSignPk = nodeSignPublicKey(nodeSecret);
  fields.sig = signNodeDigest(fields, nodeSecret);
  assert.equal(verifyNodeDigest({ ...fields, nodeSignPk, stateRoot: fields.stateRoot }), true);
  const fundingScript = `0014${"44".repeat(20)}`;
  const fundingUtxo = {
    txid: "55".repeat(32),
    index: 0,
    witnessUtxo: { scriptHex: fundingScript, amountSats: "100000" },
  };
  const planned = planFunding({
    network: "regtest",
    fundingUtxos: [fundingUtxo],
    requiredInputs: [
      {
        txid: "66".repeat(32),
        index: 0,
        witnessUtxo: { scriptHex: fundingScript, amountSats: "50000" },
        estimatedWitnessBytes: 500,
      },
    ],
    outputs: [
      { amountSats: "240", scriptHex: "51024e73" },
      { amountSats: "60000", scriptHex: fundingScript },
    ],
    changeScriptHex: fundingScript,
    feeRateSatVb: 1,
  });
  const outputs = planned.outputs.map((row) => ({ sats: Number(row.amountSats), scriptHex: row.scriptHex }));
  const consensus = createDigestPayload({ ...fields, outputs });
  const browser = createDigestPayloadBrowser({ ...fields, outputs });
  assert.equal(browser.payloadHex, consensus.payloadHex);
  assert.equal(browser.hbody, consensus.hbody);
  const decoded = decodeMarketPayload(consensus.payload);
  assert.equal(decoded.running_version, 513);
  assert.deepEqual(decoded.signal, fields.signal);
  assert.equal(decoded.state_root, fields.stateRoot);

  const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
  const carrierFundingUtxo = { txid: "66".repeat(32), index: 0, scriptHex: outputs[1].scriptHex, amountSats: "100000" };
  const draft = buildDigest({
    ...fields,
    outputs,
    fundingUtxos: [fundingUtxo],
    carrierFundingUtxo,
    carrierSigningPubKeyHex: "77".repeat(32),
    feeRateSatVb: 1,
    statusView: { config },
  });
  assert.equal(draft.operation, "DIGEST");
  assert.equal(draft.payloadHex, browser.payloadHex);
  assert.ok(BigInt(draft.feeSats) < 100_000n);
  assert.equal(draft.outputs.length, outputs.length);
  assert.equal(Object.hasOwn(draft, "witnessPayloads"), false);
});

test("DIGEST with a 10 BTC funding UTXO estimates fee without exceeding the wallet fee limit", async () => {
  const fields = {
    stakeTxid: "11".repeat(32),
    height: 123,
    running_version: 1,
    signal: { V: 0, H: 0, rule_hash: "00".repeat(32) },
    stateRoot: "22".repeat(32),
    blockHash: "33".repeat(32),
  };
  fields.sig = signNodeDigest(fields, "02".padStart(64, "0"));
  const fundingScript = `0014${"44".repeat(20)}`;
  const fundingUtxo = {
    txid: "55".repeat(32),
    index: 0,
    witnessUtxo: { scriptHex: fundingScript, amountSats: "1000000000" },
  };
  const carrierFundingUtxo = {
    txid: "66".repeat(32),
    index: 0,
    witnessUtxo: { scriptHex: fundingScript, amountSats: "100000" },
  };
  const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
  const marker = {
    sats: String(config.market.p2a_marker_sats ?? config.mint.p2a_marker_sats),
    scriptHex: String(config.market.p2a_marker_script ?? config.mint.p2a_marker_script),
  };
  const result = buildDraftWithFeeChange({
    fundingAmountSats: BigInt(fundingUtxo.witnessUtxo.amountSats),
    carrierAmountSats: MARKET_CARRIER_COMMIT_SATS,
    markerSats: BigInt(marker.sats),
    feeRateSatVb: 1,
    buildDraft: (changeSats) =>
      buildDigest({
        ...fields,
        outputs: [marker, { sats: changeSats, scriptHex: fundingScript }],
        fundingUtxos: [fundingUtxo],
        carrierFundingUtxo,
        carrierSigningPubKeyHex: "77".repeat(32),
        feeRateSatVb: 1,
        statusView: { config },
      }),
  });

  assert.equal(result.draft.operation, "DIGEST");
  assert.equal(BigInt(result.draft.feeSats), BigInt(result.draft.estimatedVsize));
  assert.ok(BigInt(result.draft.feeSats) <= MAX_WALLET_CONSTRUCTION_FEE_SATS);
});
