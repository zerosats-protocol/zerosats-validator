import test from "node:test";
import assert from "node:assert/strict";
import { decodeMintPayloadV4 } from "../src/mint-payload-v3.mjs";
import { decodeClaimPayload } from "../src/claim-payload.mjs";
import { decodeMarketPayload } from "../src/market-payload.mjs";
import { decodeClaimPayloadBrowser } from "../src/claim-payload-browser.mjs";
import { decodeMarketPayloadBrowser } from "../src/market-payload-browser.mjs";

function bytes(seed, length) {
  let x = seed >>> 0;
  const out = Buffer.alloc(length);
  for (let i = 0; i < length; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 255;
  }
  return out;
}

const parsers = [
  decodeMintPayloadV4,
  decodeClaimPayload,
  decodeMarketPayload,
  decodeClaimPayloadBrowser,
  decodeMarketPayloadBrowser,
];

test("transaction payload parsers reject deterministic random bytes without crashing", () => {
  for (const parse of parsers)
    for (let i = 0; i < 4000; i++) {
      assert.throws(() => parse(bytes(0x4d320000 ^ (i * 31), i % 512)));
    }
});

test("transaction payload parsers reject every strict truncation of representative headers", () => {
  const prefixes = [
    Buffer.from("5a534154010300", "hex"),
    Buffer.from("5a53415401060200000000", "hex"),
    Buffer.from("5a5341540602", "hex"),
    Buffer.from("5a53415401060200000000", "hex"),
  ];
  for (const parse of parsers)
    for (const prefix of prefixes)
      for (let n = 0; n < prefix.length; n++) {
        assert.throws(() => parse(prefix.subarray(0, n)));
      }
});
