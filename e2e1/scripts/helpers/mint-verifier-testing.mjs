import * as testMintVerifier from "../../../packages/zsat-core/src/testing/mint-verifier.mjs";

const { verifyMintTransactionForTesting: verifyMintTransactionForTestingCore } = testMintVerifier;

export function verifyMintTransactionForTesting(options, testConfiguration) {
  return verifyMintTransactionForTestingCore(options, testConfiguration);
}
