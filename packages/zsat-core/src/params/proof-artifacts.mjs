// Proving files the wallet downloads for each circuit: the one place their byte sizes and SHA-256 are pinned. A
// browser prover refuses any wasm or zkey whose digest differs.
// Internal testing uses the development zkeys (*-local-test.zkey). For mainnet these are replaced by the ceremony's
// zkeys, and the digests here change with them; the wasm files change only if a circuit changes.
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
