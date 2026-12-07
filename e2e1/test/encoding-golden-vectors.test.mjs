import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  encodeCanonicalBinaryPayload,
  decodeCanonicalBinaryPayload,
  decodeMarketPayload,
} from "../src/market-payload.mjs";
import {
  encodeCanonicalBinaryPayloadBrowser,
  decodeCanonicalBinaryPayloadBrowser,
  decodeMarketPayloadBrowser,
} from "../src/market-payload-browser.mjs";
import { encodeMintPayloadV4, decodeMintPayloadV4 } from "../src/mint-payload-v3.mjs";
import { encodeMintPayloadV4Browser, decodeMintPayloadV4Browser } from "../src/mint-payload-browser.mjs";

const vectors = JSON.parse(
  await readFile(new URL("../fixtures/encoding-v1/golden-vectors.json", import.meta.url), "utf8"),
);

function hydrateProofs(value, key = "") {
  if (key === "proof" && typeof value === "string") return Buffer.from(value, "hex");
  if (Array.isArray(value)) return value.map((item) => hydrateProofs(item));
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, hydrateProofs(item, name)]));
  return value;
}

function normalizeBinary(value) {
  if (value instanceof Uint8Array) return Buffer.from(value).toString("hex");
  if (Array.isArray(value)) return value.map(normalizeBinary);
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalizeBinary(item)]));
  return value;
}

test("golden transaction vectors match validator and browser encoders and parsers", () => {
  for (const vector of vectors) {
    if (vector.type === "MINT") {
      const input = {
        ...vector.input,
        buyerViewPk: Buffer.from(vector.input.buyerViewPk, "hex"),
        buyerCiphertext: Buffer.from(vector.input.buyerCiphertext, "hex"),
        envelope: Buffer.from(vector.input.envelope, "hex"),
        referral: vector.input.referral
          ? {
              ...vector.input.referral,
              ...(vector.input.referral.referrerViewPk
                ? {
                    referrerViewPk: Buffer.from(vector.input.referral.referrerViewPk, "hex"),
                  }
                : {}),
              ...(vector.input.referral.referrerCiphertext
                ? {
                    referrerCiphertext: Buffer.from(vector.input.referral.referrerCiphertext, "hex"),
                  }
                : {}),
            }
          : undefined,
      };
      const nodeBytes = encodeMintPayloadV4(input),
        browserBytes = Buffer.from(encodeMintPayloadV4Browser(input));
      assert.equal(nodeBytes.toString("hex"), vector.hex, vector.type);
      assert.deepEqual(Array.from(browserBytes), Array.from(nodeBytes), vector.type);
      const normalize = (parsed) => ({
        kind: parsed.kind,
        version: parsed.version,
        assetId: parsed.assetId,
        requestedShares: parsed.requestedShares,
        paymentSats: parsed.paymentSats,
        voucherSats: parsed.voucherSats,
        buyerPk: parsed.buyerPk,
        hbody: parsed.hbody,
        envelope: Buffer.from(parsed.envelope).toString("hex"),
      });
      assert.deepEqual(normalize(decodeMintPayloadV4(nodeBytes)), vector.parsed);
      assert.deepEqual(normalize(decodeMintPayloadV4Browser(browserBytes)), vector.parsed);
    } else {
      const input = hydrateProofs(vector.input);
      const encodingOptions = vector.type === "BUY" ? { compactRecord: true, bodyEncodingVersion: 3 } : {};
      const nodeBytes = encodeCanonicalBinaryPayload(vector.type, input, encodingOptions);
      const browserBytes = Buffer.from(encodeCanonicalBinaryPayloadBrowser(vector.type, input, encodingOptions));
      assert.equal(nodeBytes.toString("hex"), vector.hex, vector.type);
      assert.deepEqual(Array.from(browserBytes), Array.from(nodeBytes), vector.type);
      const decode = vector.type === "BUY" ? decodeMarketPayload : decodeCanonicalBinaryPayload;
      const decodeBrowser = vector.type === "BUY" ? decodeMarketPayloadBrowser : decodeCanonicalBinaryPayloadBrowser;
      assert.deepEqual(normalizeBinary(decode(nodeBytes, vector.type)), vector.parsed);
      assert.deepEqual(normalizeBinary(decodeBrowser(browserBytes, vector.type)), vector.parsed);
    }
  }
});
