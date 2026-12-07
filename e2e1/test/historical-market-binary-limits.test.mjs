import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { decodeClaimPayload } from "../src/claim-payload.mjs";
import { isZsatCarrierInput } from "../../packages/zsat-core/src/encoding/script-validation.mjs";

test("formal extraction rejects annex and witness carriers and malformed inline CLAIM witnesses", () => {
  const python = spawnSync(
    "python3",
    [
      "-c",
      [
        "import json, sys",
        "sys.path.insert(0, 'scripts')",
        "from extract_chain_transactions import extract_transaction_payloads",
        "from taproot_payload_carrier import encode_witness_payload",
        "def push(data):",
        "    if len(data) <= 75: return bytes([len(data)]) + data",
        "    return b'\\x4c' + bytes([len(data)]) + data",
        "def leaf(payload):",
        "    return b'\\x20' + b'\\x11' * 32 + b'\\xac\\x00\\x63' + push(payload) + b'\\x68'",
        "claim = b'ZSAT\\x01\\x01\\x00\\x06payload'",
        "other = b'ZSAT\\x01\\x01\\x00\\x02payload'",
        "control = b'\\xc0' + b'\\x22' * 32",
        "inline_bad_witness = [b'\\x33' * 64, b'\\x44', leaf(claim), control]",
        "inline_bad_shape = extract_transaction_payloads([inline_bad_witness], [b'\\x51\\x02Ns'])",
        "inline_other_witness = [b'\\x33' * 64, b'\\x44', leaf(other), control]",
        "inline_other = extract_transaction_payloads([inline_other_witness], [b'\\x51\\x02Ns'])",
        "annex_formal = extract_transaction_payloads([[b'\\x33' * 64, leaf(other), control, b'\\x50' + claim]], [])",
        "old_leaf = b'\\x75' + b'\\x20' + b'\\x55' * 32 + b'\\xac'",
        "old_witness = [b'\\x33' * 64, *encode_witness_payload(claim, 1), old_leaf, control]",
        "old_formal = extract_transaction_payloads([old_witness], [b'\\x51\\x02Ns'])",
        "print(json.dumps({",
        " 'inline_bad_shape': inline_bad_shape['payload_rejection'],",
        " 'inline_other': [[item.hex() for item in inline_other['payloads']], inline_other['payload_rejection']],",
        " 'annex_formal': annex_formal['payload_rejection'],",
        " 'old_formal': old_formal['payload_rejection'],",
        "}))",
      ].join("\n"),
    ],
    { cwd: resolve(fileURLToPath(new URL("..", import.meta.url))), encoding: "utf8" },
  );
  assert.equal(python.status, 0, python.stderr);
  assert.deepEqual(JSON.parse(python.stdout), {
    inline_bad_shape: "CLAIM inline carrier witness must contain exactly three elements",
    // A non-CLAIM inline payload with the same four-element witness is still extracted and not refused.
    inline_other: [["5a534154010100027061796c6f6164"], null],
    annex_formal: "CLAIM payload must be carried in tapscript leaf",
    old_formal: "CLAIM payload must be carried in tapscript leaf",
  });
});

function claimV2Payload() {
  const body = Buffer.from(
    JSON.stringify({
      type: "CLAIM",
      version: 2,
      records: [{ recordId: "legacy" }],
      proofs: [],
      ticket: { ownerPk: "17", buyerKeyIndex: "0", commitment: "19" },
    }),
  );
  const length = Buffer.alloc(4);
  length.writeUInt32LE(body.length);
  return Buffer.concat([Buffer.from("ZSAT"), Buffer.from([1, 6, 2]), length, body]);
}

test("formal CLAIM decoder rejects the legacy v2 encoding", () => {
  assert.throws(() => decodeClaimPayload(claimV2Payload()), /unsupported payload rule version/);
});

test("formal payer resolution rejects a witness-stack payload carrier", () => {
  const payload = Buffer.from("ZSAT\x01\x01\x00\x01legacy", "binary");
  const encoded = Buffer.alloc(4 + payload.length);
  encoded.writeUInt32LE(payload.length);
  payload.copy(encoded, 4);
  const carrierInput = {
    witness: [
      "33".repeat(64),
      encoded.toString("hex"),
      `75 20${"55".repeat(32)}ac`.replaceAll(" ", ""),
      `c0${"22".repeat(32)}`,
    ],
  };
  assert.equal(isZsatCarrierInput(carrierInput, { scriptHex: `5120${"11".repeat(32)}` }), false);
});
