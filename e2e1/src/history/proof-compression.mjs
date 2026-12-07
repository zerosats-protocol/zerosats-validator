import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { buildProtoboard } = require("wasmbuilder");
const buildBn128 = require("wasmcurves").buildBn128;
const pb = await buildProtoboard((module) => buildBn128(module), 32);
const write = (address, value) => pb.set(address, BigInt(value), 32);
const read = (address) => pb.get(address, 1, 32).toString();
const toLE = (value, width) => {
  let n = BigInt(value);
  const out = Buffer.alloc(width);
  for (let i = 0; i < width; i++) {
    out[i] = Number(n & 255n);
    n >>= 8n;
  }
  return out;
};
const fromLE = (bytes) => {
  let n = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) n = (n << 8n) + BigInt(bytes[i]);
  return n;
};

function compressG1(point) {
  const affine = pb.alloc(64),
    compressed = pb.alloc(32);
  write(affine, point[0]);
  write(affine + 32, point[1]);
  pb.f1m_toMontgomery(affine, affine);
  pb.f1m_toMontgomery(affine + 32, affine + 32);
  pb.g1m_LEMtoC(affine, compressed);
  return toLE(pb.get(compressed, 1, 32), 32).toString("hex");
}
function decompressG1(hex) {
  const compressed = pb.alloc(32),
    affine = pb.alloc(64);
  write(compressed, fromLE(Buffer.from(hex, "hex")));
  pb.g1m_CtoLEM(compressed, affine);
  pb.f1m_fromMontgomery(affine, affine);
  pb.f1m_fromMontgomery(affine + 32, affine + 32);
  return [read(affine), read(affine + 32), "1"];
}
function compressG2(point) {
  const affine = pb.alloc(128),
    compressed = pb.alloc(64);
  [point[0][0], point[0][1], point[1][0], point[1][1]].forEach((value, index) => write(affine + 32 * index, value));
  for (let index = 0; index < 4; index++) pb.f1m_toMontgomery(affine + 32 * index, affine + 32 * index);
  pb.g2m_LEMtoC(affine, compressed);
  return Buffer.concat([toLE(pb.get(compressed, 1, 32), 32), toLE(pb.get(compressed + 32, 1, 32), 32)]).toString("hex");
}
function decompressG2(hex) {
  const compressed = pb.alloc(64),
    affine = pb.alloc(128),
    bytes = Buffer.from(hex, "hex");
  write(compressed, fromLE(bytes.subarray(0, 32)));
  write(compressed + 32, fromLE(bytes.subarray(32)));
  pb.g2m_CtoLEM(compressed, affine);
  for (let index = 0; index < 4; index++) pb.f1m_fromMontgomery(affine + 32 * index, affine + 32 * index);
  return [
    [read(affine), read(affine + 32)],
    [read(affine + 64), read(affine + 96)],
    ["1", "0"],
  ];
}

export function compressGroth16Proof(proof) {
  if (!proof?.pi_a || !proof?.pi_b || !proof?.pi_c) throw new TypeError("Groth16 proof points are missing");
  return {
    zsatCompressed: true,
    pi_a: compressG1(proof.pi_a),
    pi_b: compressG2(proof.pi_b),
    pi_c: compressG1(proof.pi_c),
  };
}

export function decompressGroth16Proof(proof) {
  if (proof?.zsatCompressed !== true) return proof;
  return {
    pi_a: decompressG1(proof.pi_a),
    pi_b: decompressG2(proof.pi_b),
    pi_c: decompressG1(proof.pi_c),
    protocol: "groth16",
    curve: "bn128",
  };
}
