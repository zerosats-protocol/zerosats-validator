# Groth16 proof wire encoding (M2 section 2)

Proof bytes use the uncompressed BN254 affine form, with 32-byte little-endian field coordinates:

| Offset | Size | Value |
|---:|---:|---|
| 0 | 32 | A.x |
| 32 | 32 | A.y |
| 64 | 32 | B.x.c0 |
| 96 | 32 | B.x.c1 |
| 128 | 32 | B.y.c0 |
| 160 | 32 | B.y.c1 |
| 192 | 32 | C.x |
| 224 | 32 | C.y |

The proof is exactly 256 bytes. Every coordinate in A, B, and C must be a canonical base-field element in `[0,p)`, where `p = 21888242871839275222246405745257275088696311157297823662689037894645226208583`. A and C must be finite affine G1 points satisfying `y² = x³ + 3 (mod p)`; `(0,0)` is explicitly rejected as the point at infinity. B must be a finite affine point on the BN254 twist over Fp²; the all-zero four-coordinate encoding is explicitly rejected as infinity. It must also lie in the prime-order G2 subgroup, checked by the BN254 library's torsion-free predicate (equivalent to `r·B = 0`).

Every public input supplied to Groth16 verification is validated by the shared `validateGroth16PublicInputs` function before calling the verifier. Each input must have a canonical nonnegative decimal representation and be in `[0,r)`, where `r = 21888242871839275222246405745257275088548364400416034343698204186575808495617`. The upper boundary `r-1` is accepted; `r` is rejected. Validator and browser proof verification entry points use the shared `verifyGroth16` wrapper, including CLAIM owner, LIST, STAKE, and TRANSFER verification. MINT currently has no Groth16 verification entry point.

Truncation, trailing bytes, noncanonical coordinates, infinity encodings, invalid G1/G2 points, G2 points outside the prime-order subgroup, malformed proof-field types, noncanonical/out-of-range public inputs, and failed verification reject the containing transaction.

We chose uncompressed encoding because the existing `wasmcurves` compression helper does not provide strict canonicality and subgroup checks, and no equivalent checked browser decoder exists. Both browser and validator serializers now share `src/groth16-proof-binary.mjs`.

Only irreducible public statement values are serialized beside the proof: the two nullifiers and two output commitments. Each validator reconstructs remaining Groth16 public signals from transaction fields and fixed operation rules. CLAIM derives its three signals from owner ID, aggregate claim hash, and its square. JSON proof objects are accepted only by proof-generation internals before conversion; binary payload serializers and formal verifiers reject them.
