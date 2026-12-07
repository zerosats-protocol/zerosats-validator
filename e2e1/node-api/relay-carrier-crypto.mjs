import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";
import { SigHash, Transaction } from "@scure/btc-signer";
import { tapLeafHash } from "@scure/btc-signer/payment.js";

export function deriveRelayCarrierSecret(seed, keyIndex) {
  if (!(seed instanceof Uint8Array) || seed.length !== 32) {
    throw new TypeError("relay carrier seed must be exactly 32 bytes");
  }
  if (typeof keyIndex !== "bigint" || keyIndex < 0n || keyIndex > 0xffffffffffffffffn) {
    throw new RangeError("relay carrier key index must fit u64");
  }
  const domain = new TextEncoder().encode("ZSAT-RELAY-CARRIER-KEY-v1");
  const indexBytes = new Uint8Array(8);
  for (let byteIndex = 0; byteIndex < 8; byteIndex += 1) {
    indexBytes[7 - byteIndex] = Number((keyIndex >> BigInt(byteIndex * 8)) & 0xffn);
  }
  for (let counter = 0; counter < 256; counter += 1) {
    const counterBytes = new Uint8Array([counter]);
    const message = new Uint8Array(domain.length + indexBytes.length + counterBytes.length);
    message.set(domain);
    message.set(indexBytes, domain.length);
    message.set(counterBytes, domain.length + indexBytes.length);
    const secretKey = hmac(sha256, seed, message);
    const scalar = BigInt(`0x${Buffer.from(secretKey).toString("hex")}`);
    if (scalar > 0n && scalar < secp256k1.Point.Fn.ORDER) return secretKey;
  }
  throw new Error("relay carrier key derivation failed after bounded retries");
}

export function signCarrierInput(psbt, secretKey) {
  const transaction = Transaction.fromPSBT(Buffer.from(psbt, "base64"));
  const matchingInputs = [];
  for (let inputIndex = 0; inputIndex < transaction.inputsLength; inputIndex += 1) {
    const input = transaction.getInput(inputIndex);
    if (input.tapLeafScript?.length) matchingInputs.push({ input, inputIndex });
  }
  if (matchingInputs.length !== 1) throw new Error("relay reveal must contain exactly one carrier tapscript input");
  const { input, inputIndex } = matchingInputs[0];
  const [leafControl, scriptWithVersion] = input.tapLeafScript[0];
  const script = scriptWithVersion.subarray(0, -1);
  const leafVersion = scriptWithVersion.at(-1);
  const publicKey = schnorr.getPublicKey(secretKey);
  if (script.length < 34 || !Buffer.from(script.subarray(1, 33)).equals(Buffer.from(publicKey))) {
    throw new Error("relay carrier signing key does not match its committed tapscript leaf");
  }
  if (leafVersion !== (leafControl.version & 0xfe)) {
    throw new Error("relay carrier tapscript leaf version differs from its control block");
  }
  const prevOutScripts = [];
  const amounts = [];
  for (let index = 0; index < transaction.inputsLength; index += 1) {
    const witnessUtxo = transaction.getInput(index).witnessUtxo;
    if (!witnessUtxo) throw new Error(`relay input ${index} lacks witness UTXO data`);
    prevOutScripts.push(witnessUtxo.script);
    amounts.push(witnessUtxo.amount);
  }
  const message = transaction.preimageWitnessV1(
    inputIndex,
    prevOutScripts,
    SigHash.DEFAULT,
    amounts,
    -1,
    script,
    leafVersion,
  );
  const leafHash = tapLeafHash(script, leafVersion);
  const signature = schnorr.sign(message, secretKey);
  transaction.updateInput(inputIndex, { tapScriptSig: [[{ pubKey: publicKey, leafHash }, signature]] });
  return Buffer.from(transaction.toPSBT()).toString("base64");
}
