import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CLAIM_PAYLOAD_REJECTION_REASONS,
  MINT_PAYLOAD_REJECTION_REASONS,
} from "../../packages/zsat-core/src/encoding/payload-rejection.mjs";
import { isMintPayload } from "../../packages/zsat-core/src/encoding/payload-envelope.mjs";
import { payloadFor } from "../../packages/zsat-core/src/state/market-state.mjs";

const mintPayload = Buffer.from([0x5a, 0x53, 0x41, 0x54, 1, 1, 0, 1, 0xaa]);
const otherZsatPayload = Buffer.from([0x5a, 0x53, 0x41, 0x54, 1, 1, 0, 2, 0xbb]);
const fourElementMintPayload = Buffer.from([0x5a, 0x53, 0x41, 0x54, 1, 1, 0, 1, 0xcc]);
const claimPayload = Buffer.from([0x5a, 0x53, 0x41, 0x54, 1, 1, 0, 6, 0xdd]);
const listPayload = Buffer.from([0x5a, 0x53, 0x41, 0x54, 1, 1, 0, 3, 0xee]);
const signerKey = Buffer.alloc(32, 0x22);
const signature = Buffer.alloc(64, 0x44);

function inlineLeaf(payload) {
  return Buffer.concat([
    Buffer.from([32]),
    signerKey,
    Buffer.from([0xac, 0x00, 0x63, payload.length]),
    payload,
    Buffer.from([0x68]),
  ]);
}

const controlBlock = Buffer.concat([Buffer.from([0xc0]), Buffer.alloc(32, 0x33)]);
const samples = [
  {
    name: "valid inline MINT",
    witnesses: [[signature, inlineLeaf(mintPayload), controlBlock]],
    expectedRejection: null,
  },
  {
    name: "inline MINT and another ZSAT annex payload",
    witnesses: [
      [signature, inlineLeaf(mintPayload), controlBlock],
      [signature, inlineLeaf(otherZsatPayload), controlBlock, Buffer.concat([Buffer.from([0x50]), otherZsatPayload])],
    ],
    expectedRejection: MINT_PAYLOAD_REJECTION_REASONS[0],
  },
  {
    name: "annex MINT and a four-element inline MINT in another input",
    witnesses: [
      [signature, inlineLeaf(otherZsatPayload), controlBlock, Buffer.concat([Buffer.from([0x50]), mintPayload])],
      [signature, Buffer.from([0x00]), inlineLeaf(fourElementMintPayload), controlBlock],
    ],
    expectedRejection: MINT_PAYLOAD_REJECTION_REASONS[0],
  },
  {
    // Only CLAIM has an inline witness-shape rule (coordinator 2026-11-02). Tapscript enforces cleanstack, so an extra
    // witness item is either consumed by the leaf script or makes the spend invalid in Bitcoin itself: a third party
    // cannot use one to change the payload. The CLAIM rule exists because a V1 CLAIM payload was not covered by a
    // signature; a MINT payload is. Every extra rejection rule is one more way a user who paid BTC is judged invalid,
    // so a rule with no security gain is not added.
    name: "four-element inline MINT",
    witnesses: [[signature, Buffer.from([0x00]), inlineLeaf(fourElementMintPayload), controlBlock]],
    expectedRejection: null,
  },
  {
    name: "inline MINT and a four-element inline CLAIM in another input",
    witnesses: [
      [signature, inlineLeaf(mintPayload), controlBlock],
      [signature, Buffer.from([0x00]), inlineLeaf(claimPayload), controlBlock],
    ],
    expectedRejection: CLAIM_PAYLOAD_REJECTION_REASONS[1],
  },
  {
    // Any protocol payload outside a leaf rejects the transaction, whatever its type.
    name: "inline CLAIM and a LIST in another input's annex",
    witnesses: [
      [signature, inlineLeaf(claimPayload), controlBlock],
      [signature, inlineLeaf(otherZsatPayload), controlBlock, Buffer.concat([Buffer.from([0x50]), listPayload])],
    ],
    expectedRejection: CLAIM_PAYLOAD_REJECTION_REASONS[0],
  },
];
const carrierPrevouts = [{ prevout: { scriptHex: `5120${"11".repeat(32)}` } }];

function runPythonExtractors() {
  const script = [
    "import base64, json, sys",
    `sys.path.insert(0, ${JSON.stringify(resolve(dirname(fileURLToPath(import.meta.url)), "../scripts"))})`,
    "from extract_chain_transactions import extract_transaction_payloads, is_mint_payload",
    "from extract_chain_transactions import MINT_PAYLOAD_REJECTION_OUTSIDE_LEAF",
    "from extract_chain_transactions import CLAIM_PAYLOAD_REJECTION_OUTSIDE_LEAF",
    "from extract_chain_transactions import CLAIM_PAYLOAD_REJECTION_WITNESS_SHAPE",
    "from extract_mint_blocks import extract_mint_payloads",
    "rows = json.load(sys.stdin)",
    "decode = lambda row: [[base64.b64decode(item) for item in witness] for witness in row['witnesses']]",
    "result = []",
    "for row in rows:",
    "    witnesses = decode(row)",
    "    market = extract_transaction_payloads(witnesses, [bytes.fromhex('51024e73')])",
    "    mint = extract_mint_payloads(witnesses, [bytes.fromhex('51024e73')])",
    "    result.append({",
    "        'marketPayloads': [item.hex() for item in market['payloads']],",
    "        'marketRejection': market['payload_rejection'],",
    "        'mintPayloads': [item.hex() for item in mint['payloads']],",
    "        'mintRejection': mint['payload_rejection'],",
    "        'hasMintPayload': mint['has_mint_payload'],",
    "        'mintRecognized': [is_mint_payload(bytes.fromhex(item)) for item in row['recognitionSamples']],",
    "    })",
    "print(json.dumps({",
    "    'rows': result,",
    "    'mintReasons': [MINT_PAYLOAD_REJECTION_OUTSIDE_LEAF],",
    "    'claimReasons': [CLAIM_PAYLOAD_REJECTION_OUTSIDE_LEAF, CLAIM_PAYLOAD_REJECTION_WITNESS_SHAPE],",
    "}))",
  ].join("\n");
  const python = spawnSync("python3", ["-c", script], {
    cwd: resolve(dirname(fileURLToPath(import.meta.url)), ".."),
    input: JSON.stringify(
      samples.map((sample) => ({
        ...sample,
        witnesses: sample.witnesses.map((witness) => witness.map((item) => item.toString("base64"))),
        recognitionSamples: [
          mintPayload,
          Buffer.from([0x5a, 0x53, 0x41, 0x54, 1, 2, 0, 1, 0xaa]),
          Buffer.from([0x5a, 0x53, 0x41, 0x54, 1, 1, 0, 2, 0xaa]),
          Buffer.from([0x5a, 0x53, 0x41, 0x54, 1, 1, 0]),
        ].map((item) => item.toString("hex")),
      })),
    ),
    encoding: "utf8",
  });
  assert.equal(python.status, 0, python.stderr);
  return JSON.parse(python.stdout);
}

test("market and MINT Python extractors share one carrier decision for mixed witness cases", () => {
  const pythonResult = runPythonExtractors();
  const extracted = pythonResult.rows;
  assert.deepEqual(
    extracted.map((row) => row.marketRejection),
    samples.map(({ expectedRejection }) => expectedRejection),
  );
  assert.deepEqual(
    extracted.map((row) => row.mintRejection),
    extracted.map((row) => row.marketRejection),
  );
  assert.deepEqual(
    extracted.map((row) => row.hasMintPayload),
    [true, true, true, true, true, false],
  );
  assert.deepEqual(
    extracted.map((row) => row.mintPayloads.length),
    [1, 1, 1, 1, 1, 0],
  );
  assert.deepEqual(extracted[0].mintPayloads, [mintPayload.toString("hex")]);
  assert.deepEqual(pythonResult.mintReasons, MINT_PAYLOAD_REJECTION_REASONS);
  assert.deepEqual(pythonResult.claimReasons, CLAIM_PAYLOAD_REJECTION_REASONS);
  for (const [index, row] of extracted.entries()) {
    const javascriptPayload = row.mintRejection
      ? payloadFor({ payload_rejection: row.mintRejection, carrierInputIndex: 0 }, carrierPrevouts)
      : payloadFor({});
    assert.equal(javascriptPayload?.invalidReason ?? null, samples[index].expectedRejection);
  }
});

test("Python and JavaScript recognize MINT using the canonical header fields", () => {
  const extracted = runPythonExtractors().rows;
  const candidates = [
    mintPayload,
    Buffer.from([0x5a, 0x53, 0x41, 0x54, 1, 2, 0, 1, 0xaa]),
    Buffer.from([0x5a, 0x53, 0x41, 0x54, 1, 1, 0, 2, 0xaa]),
    Buffer.from([0x5a, 0x53, 0x41, 0x54, 1, 1, 0]),
  ];
  const pythonRecognition = extracted[0].mintRecognized;
  const javascriptRecognition = candidates.map((payload) => isMintPayload(payload));
  assert.deepEqual(pythonRecognition, [true, true, false, false]);
  assert.deepEqual(javascriptRecognition, pythonRecognition);
});

test("JavaScript turns unknown rejection metadata into the fixed error, also when it starts with MINT", () => {
  assert.deepEqual(payloadFor({ payload_rejection: "MINT invented reason", carrierInputIndex: 0 }, carrierPrevouts), {
    type: "CLAIM",
    invalidReason: "CLAIM payload rejection metadata is invalid",
    carrierInputIndex: 0,
  });
});
