import { requireCommitAfterMintStart } from "../mint-start-funding.mjs";

/** Test-only entry for exercising a positive MINT start height without changing network parameters. */
export function requireCommitAfterMintStartForTesting(currentHeight, label, mintStartHeight) {
  requireCommitAfterMintStart(currentHeight, mintStartHeight, label);
}
