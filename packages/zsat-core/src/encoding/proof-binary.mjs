import { BN254_SCALAR_MODULUS, BN254_BASE_MODULUS } from "../params/consensus.mjs";
import { bn254 } from "@noble/curves/bn254.js";
import { groth16 } from "snarkjs";
export { BN254_SCALAR_MODULUS, groth16 };
const BASE_FIELD_MODULUS = BN254_BASE_MODULUS;

// Canonical uncompressed BN254 Groth16 proof: A(G1)=64, B(G2)=128, C(G1)=64 bytes.
// We use uncompressed points because the existing compression helper delegates
// decompression to wasmcurves without checking canonicality or subgroup validity,
// and there is no equivalent browser-side checked decoder.
export function validateGroth16PublicInputs(inputs) {
  if (!Array.isArray(inputs)) throw new TypeError("Groth16 public inputs must be an array");
  return inputs.map((value, index) => {
    let n;
    if (typeof value === "bigint") n = value;
    else if (typeof value === "number" && Number.isSafeInteger(value)) n = BigInt(value);
    else if (typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value)) n = BigInt(value);
    else throw new TypeError(`Groth16 public input ${index} must be a canonical nonnegative integer`);
    if (n < 0n || n >= BN254_SCALAR_MODULUS)
      throw new RangeError(`Groth16 public input ${index} is outside the scalar field`);
    return n.toString();
  });
}
export function verifyGroth16(verificationKey, publicInputs, proof) {
  return groth16.verify(verificationKey, validateGroth16PublicInputs(publicInputs), proof);
}
const assertCanonicalCoordinate = (n) => {
  if (n < 0n || n >= BASE_FIELD_MODULUS)
    throw new RangeError("proof coordinate is not a canonical BN254 field element");
  return n;
};
const read = (b) => {
  let n = 0n;
  for (let i = b.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(b[i]);
  return n;
};
const write = (n) => {
  n = assertCanonicalCoordinate(BigInt(n));
  const b = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    b[i] = Number(n & 255n);
    n >>= 8n;
  }
  return b;
};
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

function g1(point) {
  if (!Array.isArray(point) || point.length !== 3 || String(point[2]) !== "1")
    throw new TypeError("proof G1 point must be affine with canonical z=1");
  const x = assertCanonicalCoordinate(BigInt(point[0])),
    y = assertCanonicalCoordinate(BigInt(point[1]));
  if (x === 0n && y === 0n) throw new TypeError("proof G1 point at infinity is forbidden");
  if ((y * y) % BASE_FIELD_MODULUS !== (((x * x) % BASE_FIELD_MODULUS) * x + 3n) % BASE_FIELD_MODULUS)
    throw new TypeError("proof G1 point is not on BN254");
  return concat(write(x), write(y));
}
function g2(point) {
  if (!Array.isArray(point) || point.length !== 3 || String(point[2]?.[0]) !== "1" || String(point[2]?.[1]) !== "0")
    throw new TypeError("proof G2 point must be affine with canonical z=(1,0)");
  const x = point[0].map((v) => assertCanonicalCoordinate(BigInt(v))),
    y = point[1].map((v) => assertCanonicalCoordinate(BigInt(v)));
  if (x.every((v) => v === 0n) && y.every((v) => v === 0n))
    throw new TypeError("proof G2 point at infinity is forbidden");
  if (!onG2Curve(x, y)) throw new TypeError("proof G2 point is not on the BN254 twist curve");
  const checked = bn254.G2.Point.fromAffine({
    x: { c0: x[0], c1: x[1] },
    y: { c0: y[0], c1: y[1] },
  });
  if (!checked.isTorsionFree()) throw new TypeError("proof G2 point is not in the BN254 prime-order subgroup");
  return concat(...x.map(write), ...y.map(write));
}
const addFp2 = (a, b) => [
  (((a[0] + b[0]) % BASE_FIELD_MODULUS) + BASE_FIELD_MODULUS) % BASE_FIELD_MODULUS,
  (((a[1] + b[1]) % BASE_FIELD_MODULUS) + BASE_FIELD_MODULUS) % BASE_FIELD_MODULUS,
];
const multiplyFp2 = (a, b) => [
  (((a[0] * b[0] - a[1] * b[1]) % BASE_FIELD_MODULUS) + BASE_FIELD_MODULUS) % BASE_FIELD_MODULUS,
  (((a[0] * b[1] + a[1] * b[0]) % BASE_FIELD_MODULUS) + BASE_FIELD_MODULUS) % BASE_FIELD_MODULUS,
];
const fpow = (a, n) => {
  let r = 1n;
  while (n) {
    if (n & 1n) r = (r * a) % BASE_FIELD_MODULUS;
    a = (a * a) % BASE_FIELD_MODULUS;
    n >>= 1n;
  }
  return r;
};
const finv = (a) => {
  const d = (a[0] * a[0] + a[1] * a[1]) % BASE_FIELD_MODULUS;
  if (!d) throw new TypeError("invalid BN254 extension-field denominator");
  const di = fpow(d, BASE_FIELD_MODULUS - 2n);
  return [(a[0] * di) % BASE_FIELD_MODULUS, ((BASE_FIELD_MODULUS - a[1]) * di) % BASE_FIELD_MODULUS];
};
function onG2Curve(x, y) {
  const b = multiplyFp2([3n, 0n], finv([9n, 1n]));
  const rhs = addFp2(multiplyFp2(multiplyFp2(x, x), x), b),
    lhs = multiplyFp2(y, y);
  return lhs[0] === rhs[0] && lhs[1] === rhs[1];
}
export function encodeGroth16Proof(proof) {
  if (!proof || proof.protocol !== "groth16" || proof.curve !== "bn128")
    throw new TypeError("expected an uncompressed BN254 Groth16 proof");
  return concat(g1(proof.pi_a), g2(proof.pi_b), g1(proof.pi_c));
}
export function decodeGroth16Proof(input) {
  const b = new Uint8Array(input);
  if (b.length !== 256) throw new RangeError("BN254 Groth16 proof must be exactly 256 bytes");
  const coord = (offset) => read(b.subarray(offset, offset + 32)).toString();
  const a = [coord(0), coord(32), "1"],
    bp = [
      [coord(64), coord(96)],
      [coord(128), coord(160)],
      ["1", "0"],
    ],
    c = [coord(192), coord(224), "1"];
  // Re-encode to enforce canonical coordinates and G1 curve membership.
  const result = {
    pi_a: a,
    pi_b: bp,
    pi_c: c,
    protocol: "groth16",
    curve: "bn128",
  };
  encodeGroth16Proof(result);
  return result;
}
