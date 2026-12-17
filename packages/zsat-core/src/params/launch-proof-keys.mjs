// Which proof keys a network with mainnet's rules may launch with. The launch guard asks this, and so does the server's
// installer before it has installed any package, so nothing here may import one.
import {
  MAINNET_VERIFICATION_KEY_CANONICAL_SHA256,
  REHEARSAL_VERIFICATION_KEY_CANONICAL_SHA256,
  verificationKeyCanonicalSha256For,
} from "./consensus.mjs";
import { MAINNET_PROOF_ARTIFACTS, proofArtifactsFor, REHEARSAL_PROOF_ARTIFACTS } from "./proof-artifacts.mjs";
import { REFUSED_DEVELOPMENT_KEY_DIGESTS, REFUSED_REHEARSAL_KEY_DIGESTS } from "./refused-proof-keys.mjs";
import {
  MAINNET_VERIFICATION_KEY_SHA256,
  REHEARSAL_VERIFICATION_KEY_SHA256,
  verificationKeySha256For,
} from "./verification-key-files.mjs";

const TEST_NETWORKS = Object.freeze(["regtest", "signet"]);

function normalized(value) {
  return value === null || value === undefined ? "" : String(value).trim().toLowerCase();
}

const LAUNCH_CIRCUITS = Object.freeze(["claimOwner", "transfer2x2Referral"]);
const digestsOf = ({ verificationKeySha256, verificationKeyCanonicalSha256, artifacts }) =>
  [
    ...Object.values(verificationKeySha256),
    ...Object.values(verificationKeyCanonicalSha256),
    ...Object.values(artifacts).flatMap((circuit) => [circuit.zkey.sha256, circuit.verificationKeyCanonicalSha256]),
  ]
    .map(normalized)
    .filter(Boolean);

const MAINNET_KEYS = Object.freeze({
  verificationKeySha256: MAINNET_VERIFICATION_KEY_SHA256,
  verificationKeyCanonicalSha256: MAINNET_VERIFICATION_KEY_CANONICAL_SHA256,
  artifacts: MAINNET_PROOF_ARTIFACTS,
});
const REHEARSAL_KEYS = Object.freeze({
  verificationKeySha256: REHEARSAL_VERIFICATION_KEY_SHA256,
  verificationKeyCanonicalSha256: REHEARSAL_VERIFICATION_KEY_CANONICAL_SHA256,
  artifacts: REHEARSAL_PROOF_ARTIFACTS,
});
// Every development key, past and present: its file, its canonical JSON and its zkey. The wasm digests are left out,
// because a circuit's wasm is the same file whichever key is used.
const DEVELOPMENT_KEY_DIGESTS = [
  ...REFUSED_DEVELOPMENT_KEY_DIGESTS,
  ...TEST_NETWORKS.flatMap((network) =>
    digestsOf({
      verificationKeySha256: verificationKeySha256For(network),
      verificationKeyCanonicalSha256: verificationKeyCanonicalSha256For(network),
      artifacts: proofArtifactsFor(network),
    }),
  ),
];
const REHEARSAL_KEY_DIGESTS = [...REFUSED_REHEARSAL_KEY_DIGESTS, ...digestsOf(REHEARSAL_KEYS)];
// What each set of launch keys must not contain. Whoever knows the secrets behind a key can forge proofs with it: those
// of the development keys are known, and the project alone made the rehearsal's, which mainnet's set
// never takes.
const LAUNCH_KEY_SETS = Object.freeze({
  mainnet: Object.freeze({
    keys: MAINNET_KEYS,
    refusedDigests: new Set([...DEVELOPMENT_KEY_DIGESTS, ...REHEARSAL_KEY_DIGESTS]),
    refusedFile: /local-test|rehearsal/i,
  }),
  rehearsal: Object.freeze({
    keys: REHEARSAL_KEYS,
    refusedDigests: new Set(DEVELOPMENT_KEY_DIGESTS),
    refusedFile: /local-test/i,
  }),
});

/**
 * Refuse a network with mainnet's rules while a launch circuit's key or proving file is not pinned, or while a pinned
 * one must not be in its set (NETWORK_PROOF_KEY_SET). Only tests pass other `keys`.
 */
export function assertMainnetProofKeys(keys, keySet = "mainnet") {
  const { keys: pinnedKeys, refusedDigests, refusedFile } = LAUNCH_KEY_SETS[keySet];
  const { verificationKeySha256, verificationKeyCanonicalSha256, artifacts } = keys ?? pinnedKeys;
  const entries = [...LAUNCH_CIRCUITS, "hold"].flatMap((circuit) => [
    [circuit, `verificationKeySha256.${circuit}`, { sha256: verificationKeySha256[circuit] }],
    // hold is not a consensus key, so its canonical digest is kept with its proving files.
    circuit === "hold"
      ? [
          circuit,
          "artifacts.hold.verificationKeyCanonicalSha256",
          { sha256: artifacts.hold.verificationKeyCanonicalSha256 },
        ]
      : [circuit, `verificationKeyCanonicalSha256.${circuit}`, { sha256: verificationKeyCanonicalSha256[circuit] }],
    ...["wasm", "zkey"].map((kind) => [circuit, `artifacts.${circuit}.${kind}`, artifacts[circuit][kind], true]),
  ]);
  for (const [circuit, field, pin, isFile = false] of entries) {
    const digest = normalized(pin.sha256);
    // hold is not in the launch ceremony (private chat stays off), so it may be empty but never a refused key.
    if (!digest && circuit === "hold") continue;
    if (!digest || (isFile && (!pin.file || !pin.bytes))) {
      throw new TypeError(`MAINNET_LAUNCH_PARAMETER_UNSET: ${field}`);
    }
    if (refusedDigests.has(digest) || refusedFile.test(pin.file ?? "")) {
      throw new RangeError(`MAINNET_TEST_PARAMETER_REJECTED: ${field}`);
    }
    // Compared byte for byte with a lowercase digest later, so any other spelling could never match.
    if (!/^[0-9a-f]{64}$/.test(pin.sha256)) throw new TypeError(`MAINNET_PARAMETER_FORMAT_INVALID: ${field}`);
  }
  return true;
}
