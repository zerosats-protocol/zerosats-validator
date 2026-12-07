import { Transaction } from "@scure/btc-signer";

export function signPsbtWithKeys(psbt, signingKeys) {
  const transaction = Transaction.fromPSBT(Uint8Array.from(Buffer.from(psbt, "base64")));
  for (const signingKey of signingKeys) transaction.sign(signingKey);
  return Buffer.from(transaction.toPSBT()).toString("base64");
}
