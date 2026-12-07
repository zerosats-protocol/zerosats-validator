import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isZsatCarrierInput } from "../../packages/zsat-core/src/encoding/script-validation.mjs";
import { isCarrierLeafForPubkey, isNumsCarrierSpend, TAPROOT_NUMS_KEY } from "../src/taproot-carrier.mjs";
import { p2tr } from "@scure/btc-signer";
import * as walletApi from "../wallet-api/index.mjs";
import * as walletBrowser from "../src/wallet-browser.mjs";
import * as consensusBrowser from "../src/consensus-browser.mjs";

const vectorsPath = resolve(import.meta.dirname, "vectors/carrier-witness-vectors.json");
const { vectors } = JSON.parse(readFileSync(vectorsPath, "utf8"));

test("carrier helpers and NUMS key are exported by wallet and consensus browser entries", () => {
  for (const entry of [walletApi, walletBrowser, consensusBrowser]) {
    assert.equal(entry.TAPROOT_NUMS_KEY, TAPROOT_NUMS_KEY);
    assert.equal(entry.isCarrierLeafForPubkey, isCarrierLeafForPubkey);
    assert.equal(entry.isNumsCarrierSpend, isNumsCarrierSpend);
  }
});

test("the shared carrier vectors cover annex, inline, witness-drop, legacy JSON and control-block inputs", () => {
  assert.deepEqual(
    vectors.map(({ name }) => name),
    [
      "inline payload without annex",
      "inline payload with a non-protocol annex",
      "inline payload with a protocol annex",
      "annex payload only",
      "witness-drop payload",
      "legacy JSON payload in an inline leaf",
      "legacy JSON payload in an annex",
      "two-item witness with an inline leaf",
      "carrier prefix without payload (36-byte script)",
      "inline payload in one input and a protocol annex in another",
      "carrier-shaped push in a P2WSH witness",
      "control block of invalid length",
      "control block with the wrong leaf version",
      "control block with odd output-key parity (0xc1)",
      "control block deeper than 128 levels",
      "multiple inline payloads have no unique carrier index",
      "v2 prevout with forged inline carrier and valid control block",
    ],
  );
});

test("JS isZsatCarrierInput reaches the extractor's inline-carrier decision for every input", () => {
  for (const vector of vectors) {
    assert.deepEqual(
      vector.witnesses.map((witness, index) =>
        isZsatCarrierInput({ witness }, { scriptHex: vector.prevoutScriptHex[index] }),
      ),
      vector.jsInlineCarrierByInput,
      vector.name,
    );
  }
});

test("carrier leaf and NUMS spend checks reuse the shared witness vector", () => {
  const witnessVector = vectors[0];
  const leafScriptHex = witnessVector.witnesses[0][1];
  const xOnlyPubkeyHex = leafScriptHex.slice(2, 66);
  const leafScript = Uint8Array.from(leafScriptHex.match(/.{2}/g), (byte) => Number.parseInt(byte, 16));
  const taprootOutput = p2tr(
    Uint8Array.from(TAPROOT_NUMS_KEY.match(/.{2}/g), (byte) => Number.parseInt(byte, 16)),
    { script: leafScript, leafVersion: 0xc0 },
    undefined,
    true,
  );
  const outputScript = taprootOutput.script;
  const controlBlockHex = Array.from(taprootOutput.leaves[0].controlBlock, (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  const controlBlock = Uint8Array.from(controlBlockHex.match(/.{2}/g), (byte) => Number.parseInt(byte, 16));
  const outputKeyHex = Array.from(outputScript.slice(2), (byte) => byte.toString(16).padStart(2, "0")).join("");

  assert.equal(isCarrierLeafForPubkey(leafScriptHex, xOnlyPubkeyHex), true);
  assert.equal(isCarrierLeafForPubkey(leafScriptHex, "11".repeat(32)), false);
  assert.equal(
    isCarrierLeafForPubkey(`${leafScriptHex.slice(0, 68)}51${leafScriptHex.slice(70)}`, xOnlyPubkeyHex),
    false,
  );
  assert.equal(isNumsCarrierSpend(controlBlockHex, leafScriptHex, outputKeyHex), true);
  assert.equal(isNumsCarrierSpend(`c0${"11".repeat(32)}`, leafScriptHex, outputKeyHex), false);
  assert.equal(isNumsCarrierSpend(controlBlockHex, `${leafScriptHex.slice(0, -2)}69`, outputKeyHex), false);
  assert.equal(controlBlock.length, 33);
});

test("the Python extractor reproduces every vector", () => {
  const script = [
    "import json, sys",
    "sys.path.insert(0, 'scripts')",
    "from extract_chain_transactions import extract_transaction_payloads, inline_leaf_payload",
    "vectors = json.load(open(sys.argv[1]))['vectors']",
    "rows = []",
    "for vector in vectors:",
    "    witnesses = [[bytes.fromhex(item) for item in witness] for witness in vector['witnesses']]",
    "    extracted = extract_transaction_payloads(witnesses, [bytes.fromhex('51024e73')])",
    "    rows.append({",
    "        'inlineCarrierByInput': [inline_leaf_payload(witness) is not None for witness in witnesses],",
    "        'payloads': [payload.hex() for payload in extracted['payloads']],",
    "        'payloadRejection': extracted['payload_rejection'],",
    "        'carrierInputIndex': extracted['carrier_input_index'],",
    "    })",
    "print(json.dumps(rows))",
  ].join("\n");
  const python = spawnSync("python3", ["-c", script, vectorsPath], {
    cwd: resolve(import.meta.dirname, ".."),
    encoding: "utf8",
  });
  assert.equal(python.status, 0, python.stderr);
  assert.deepEqual(
    JSON.parse(python.stdout),
    vectors.map(({ inlineCarrierByInput, payloads, payloadRejection }) => ({
      inlineCarrierByInput,
      payloads,
      payloadRejection,
      carrierInputIndex: payloads.length === 1 ? inlineCarrierByInput.indexOf(true) : null,
    })),
  );
});
