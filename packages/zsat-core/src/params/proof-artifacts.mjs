// Proving files the wallet downloads for each circuit: the one place their byte sizes and SHA-256 are pinned. A
// browser prover refuses any wasm or zkey whose digest differs.
// Regtest and signet use the development zkeys (*-local-test.zkey) in PROOF_ARTIFACTS; mainnet has its own table for
// the ceremony's zkeys, and the rehearsal one for its own (*-rehearsal-only.zkey). The wasm files do not depend on the
// keys and change only if a circuit changes.
import { assertSupportedNetwork, NETWORK_PROOF_KEY_SET } from "./consensus.mjs";

export const PROOF_ARTIFACTS = Object.freeze({
  transfer2x2Referral: Object.freeze({
    wasm: Object.freeze({
      file: "transfer2x2-referral.wasm",
      bytes: 4_819_016,
      sha256: "d7766f64495306fe5b92c65018ffba3f4d9e481259247ddf10609f41f4ea1be3",
    }),
    zkey: Object.freeze({
      file: "transfer2x2-referral-local-test.zkey",
      bytes: 15_073_316,
      sha256: "c8a85fcfffb94e1f9d26fc03a2252964a92a8a0d8d3852cecde1bf7d17d2cc4f",
    }),
  }),
  claimOwner: Object.freeze({
    wasm: Object.freeze({
      file: "claim_owner.wasm",
      bytes: 1_633_194,
      sha256: "dd43fc7e499d8c2f7ab03928d2b06a6dc3afb245bea163d8dd9b472e15f35edc",
    }),
    zkey: Object.freeze({
      file: "claim_owner-local-test.zkey",
      bytes: 115_976,
      sha256: "06ae4746bdb5ecac70c7f6a3aaccc37994c2f0e51d048f8c4e78a3b819ad0bf2",
    }),
  }),
  // Depth-32 hold circuit from main 92e2952a2. The hold key is not a consensus key, so its content hash is pinned
  // here rather than in VERIFICATION_KEY_CANONICAL_SHA256 (which node status responses must echo).
  hold: Object.freeze({
    verificationKeyCanonicalSha256: "c3d55202592642dea7fadd0a99f227290c37b5f4f1cbcef247812438cb6a6c40",
    wasm: Object.freeze({
      file: "hold.wasm",
      bytes: 4_459_004,
      sha256: "cddf79d3f598df562afe29b02c483fc27a9f2d62d1b5be00d2701c7b06c439ce",
    }),
    zkey: Object.freeze({
      file: "hold-local-test.zkey",
      bytes: 52_581_726,
      sha256: "e540eb15f0c2b64302fc5deccce49f67d973842d28f34a6b62d24ecb9987388b",
    }),
  }),
});

const unsetArtifact = Object.freeze({ file: "", bytes: 0, sha256: "" });

// Empty until the launch ceremony; a mainnet node, replay or wallet refuses to run before that
// (mainnet-launch-guard.mjs). hold is not in the launch ceremony and stays empty.
export const MAINNET_PROOF_ARTIFACTS = Object.freeze({
  transfer2x2Referral: Object.freeze({ wasm: unsetArtifact, zkey: unsetArtifact }),
  claimOwner: Object.freeze({ wasm: unsetArtifact, zkey: unsetArtifact }),
  hold: Object.freeze({ verificationKeyCanonicalSha256: "", wasm: unsetArtifact, zkey: unsetArtifact }),
});

// The rehearsal's own keys, which the project made alone. Never for mainnet. docs/REHEARSAL-NODE.md
// says how to check them against the circuits.
export const REHEARSAL_PROOF_ARTIFACTS = Object.freeze({
  transfer2x2Referral: Object.freeze({
    wasm: Object.freeze({
      file: "transfer2x2-referral.wasm",
      bytes: 4_819_099,
      sha256: "00ecd49773cb677d4977a8b438199aa71417d76704e12dd9ac9bc370f5a1fbf7",
    }),
    zkey: Object.freeze({
      file: "transfer2x2-referral-rehearsal-only.zkey",
      bytes: 15_073_397,
      sha256: "d04e9bfc42c497d570ef27df87334c9d22f6a02d46dfb45ae38eeda9d6ee05b2",
    }),
  }),
  claimOwner: Object.freeze({
    wasm: Object.freeze({
      file: "claim_owner.wasm",
      bytes: 1_633_194,
      sha256: "dd43fc7e499d8c2f7ab03928d2b06a6dc3afb245bea163d8dd9b472e15f35edc",
    }),
    zkey: Object.freeze({
      file: "claim_owner-rehearsal-only.zkey",
      bytes: 115_937,
      sha256: "333d88b8bdb0fa5bcfa184214790dd0cd810d340ea8a345788bba6e3cceeae72",
    }),
  }),
  hold: Object.freeze({ verificationKeyCanonicalSha256: "", wasm: unsetArtifact, zkey: unsetArtifact }),
});

const PROOF_ARTIFACTS_BY_SET = Object.freeze({
  development: PROOF_ARTIFACTS,
  rehearsal: REHEARSAL_PROOF_ARTIFACTS,
  mainnet: MAINNET_PROOF_ARTIFACTS,
});

/** Proving files of one network. */
export function proofArtifactsFor(network) {
  return PROOF_ARTIFACTS_BY_SET[NETWORK_PROOF_KEY_SET[assertSupportedNetwork(network)]];
}
