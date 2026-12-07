import { verifyMintTransactionInternal } from "./mint-verifier-implementation.mjs";

export function verifyMintTransaction(options) {
  if (Object.hasOwn(options ?? {}, "testScaleParameters"))
    throw new TypeError("verifyMintTransaction does not accept test scale parameters");
  return verifyMintTransactionInternal(options, null);
}
