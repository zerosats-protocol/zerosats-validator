import { sha256 } from "@noble/hashes/sha2.js";
import { BN254_SCALAR_MODULUS, VOUCHER_BUY_RHO_DOMAIN } from "../params/consensus.mjs";
import { deriveMintRho } from "./mint-notes.mjs";

const DOMAIN_BYTES = new TextEncoder().encode(VOUCHER_BUY_RHO_DOMAIN);
const DOMAIN_DIGEST = sha256(DOMAIN_BYTES);
let domainField = 0n;
for (let index = DOMAIN_DIGEST.length - 1; index >= 0; index -= 1) {
  domainField = (domainField << 8n) | BigInt(DOMAIN_DIGEST[index]);
}
domainField %= BN254_SCALAR_MODULUS;

export function deriveVoucherBuyRho(txid, outputIndex = 0) {
  return deriveMintRho(txid, outputIndex, domainField);
}
