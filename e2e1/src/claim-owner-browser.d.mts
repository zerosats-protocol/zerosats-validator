import type { ZsatNetwork } from "./consensus-params.mjs";
import type { ProofArtifactSource } from "./wallet-browser.mjs";

/** Browser-side claim_owner Groth16 proof for one CLAIM owner; the proof is verified locally before it is returned. */
export function createClaimOwnerProofInBrowser(params: {
  readonly ownerId: string | bigint;
  readonly claimPayloadHash: string | bigint;
  readonly spendSecret: string | bigint;
  /** A URL to fetch or the file's bytes; checked against the pinned SHA-256 before use. */
  readonly wasmUrl: ProofArtifactSource;
  readonly zkeyUrl: ProofArtifactSource;
  readonly verificationKey: unknown;
  /** Defaults to the wallet network (setWalletNetwork). */
  readonly network?: ZsatNetwork;
}): Promise<{ readonly proof: Uint8Array; readonly publicSignals: readonly string[] }>;
