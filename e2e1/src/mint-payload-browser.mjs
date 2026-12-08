import { getPoseidon } from "../../packages/zsat-core/src/rules/note-primitives.mjs";
import { encodeEnvelope, ENVELOPE_TYPES } from "./exp2/envelope.mjs";
import { deriveViewPublicKey, encryptNote } from "./exp2/note-encryption.mjs";
import { quoteMintPayment } from "./mint-pricing.mjs";
import { deriveMintViewSecretFromSpendSecret } from "./market-key-derivation-browser.mjs";
import {
  ZSAT_MINT_MAGIC,
  MINT_BODY_VERSIONS,
  encodeMintPayloadV4,
  encodeMintPayloadV5,
  decodeMintPayloadV4,
  computeMintV4Hbody,
} from "../../packages/zsat-core/src/encoding/mint-payload-v3.mjs";
import {
  BN254_SCALAR_MODULUS,
  MAX_MINT_SHARES_PER_TX,
  MIN_MINT_SHARES_PER_TX,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { bytesHex as bytesToHex, hexBytes } from "./market-payload-browser.mjs";
import { getRandomBytes } from "./random-bytes.mjs";

const FIELD = BN254_SCALAR_MODULUS;
export const ZSAT_MINT_MAGIC_BROWSER = Uint8Array.from(ZSAT_MINT_MAGIC);
export const encodeMintPayloadV4Browser = encodeMintPayloadV4;
export const encodeMintPayloadV5Browser = encodeMintPayloadV5;
export const computeMintV4HbodyBrowser = computeMintV4Hbody;

export function decodeMintPayloadV4Browser(input, options) {
  const bytes = typeof input === "string" ? hexBytes(input, "MINT payload") : input;
  return decodeMintPayloadV4(bytes, options);
}

function randomField() {
  const bytes = getRandomBytes(30);
  const value = BigInt(`0x${bytesToHex(bytes)}`);
  return ((value % (FIELD - 1n)) + 1n).toString();
}

async function poseidon1(value) {
  const poseidon = await getPoseidon();
  return poseidon.F.toObject(poseidon([BigInt(value)])).toString();
}

export async function createMintPayloadV4Browser({
  requestedShares,
  outputs,
  config,
  mintedShares = 0,
  referrer = null,
  buyerSpendSecret = null,
}) {
  if (buyerSpendSecret === null || buyerSpendSecret === undefined) {
    throw new TypeError("buyerSpendSecret must be derived from the wallet seed and MINT key index");
  }
  const maxShares = MAX_MINT_SHARES_PER_TX < config.mint.max_shares ? MAX_MINT_SHARES_PER_TX : config.mint.max_shares;
  if (
    !Number.isSafeInteger(requestedShares) ||
    requestedShares < MIN_MINT_SHARES_PER_TX ||
    requestedShares > maxShares
  ) {
    throw new RangeError("wallet mint request exceeds the 20-share transaction maximum or configured supply");
  }

  const buyerSpend = BigInt(buyerSpendSecret).toString();
  const buyerPk = await poseidon1(buyerSpend);
  const buyerViewSecretKeyHex = await deriveMintViewSecretFromSpendSecret({
    buyerSpendSecret: buyerSpend,
  });
  const buyerViewSecret = hexBytes(buyerViewSecretKeyHex, "buyer view secret key");
  const buyerViewPk = deriveViewPublicKey(buyerViewSecret);
  const memoHash = getRandomBytes(32);
  const recognition = {
    assetId: config.protocol.asset_id,
    value: "0",
    credits: "0",
    rho: randomField(),
    s: randomField(),
    memoHash,
  };
  const buyerCiphertext = encryptNote(buyerViewPk, recognition);
  // The referrer is paid from the public keys of its ZSAT address; the payer never sees its secrets.
  const hasReferrer = referrer !== null;
  let referrerPk = "0";
  let referrerViewPk = null;
  if (hasReferrer) {
    if (typeof referrer.ownerPk !== "string" || !/^[1-9][0-9]*$/.test(referrer.ownerPk)) {
      throw new TypeError("referrer ownerPk must be a non-zero decimal field element");
    }
    if (BigInt(referrer.ownerPk) >= FIELD) throw new RangeError("referrer ownerPk is not a canonical field element");
    referrerPk = referrer.ownerPk;
    referrerViewPk = Uint8Array.from(referrer.viewPk);
    if (referrerViewPk.length !== 32) throw new RangeError("referrer view public key must be 32 bytes");
  }
  const referrerCiphertext = hasReferrer
    ? encryptNote(referrerViewPk, {
        ...recognition,
        rho: randomField(),
        s: randomField(),
        memoHash: getRandomBytes(32),
      })
    : null;
  const envelope = encodeEnvelope({
    type: ENVELOPE_TYPES.MINT,
    version: 1,
    assetId: config.protocol.asset_id,
    memoHash,
  });
  const paymentSats = config.mint.stage_unit_prices
    ? quoteMintPayment(requestedShares, mintedShares, config.mint)
    : BigInt(requestedShares) * BigInt(config.mint.sats_per_share);
  const voucherSats = BigInt(config.mint.voucher_count_per_mint) * BigInt(config.mint.voucher_price_sats);
  const record = {
    assetId: config.protocol.asset_id,
    requestedShares,
    paymentSats: paymentSats.toString(),
    voucherSats: voucherSats.toString(),
    buyerPk,
    buyerViewPk,
    buyerCiphertext,
    referral: hasReferrer ? { referrerPk, referrerViewPk, referrerCiphertext } : { referrerPk },
    envelope,
    hbody: "0",
  };
  record.hbody = String(await computeMintV4HbodyBrowser({ record, outputs }));
  const payload = encodeMintPayloadV4Browser(record);
  const referralFields = hasReferrer
    ? {
        referrerViewPkHex: bytesToHex(referrerViewPk),
        referrerCiphertextHex: bytesToHex(referrerCiphertext),
      }
    : {};

  return {
    payload,
    payloadHex: bytesToHex(payload),
    requestedShares,
    paymentSats: record.paymentSats,
    voucherSats: record.voucherSats,
    buyerPk,
    buyerViewPkHex: bytesToHex(buyerViewPk),
    buyerCiphertextHex: bytesToHex(buyerCiphertext),
    hasReferrer,
    referrerPk,
    ...referralFields,
    hbody: record.hbody,
    envelopeHex: bytesToHex(envelope),
    ciphertextBytes: buyerCiphertext.length + (referrerCiphertext?.length ?? 0),
    keys: {
      buyerSpendSecret: buyerSpend,
      buyerViewSecretKeyHex,
    },
  };
}

/**
 * MINT body v5 (mint referral mode "btc-10pct"): the referrer is paid in BTC by an output of this transaction, so the
 * payload names only referrerPk. paymentSats is the whole declared payment P, overpayment buffer included; the caller
 * builds the treasury (P - r, or P) and referrer (r) outputs from this same P (wallet-api/mint.mjs).
 */
export async function createMintPayloadV5Browser({
  requestedShares,
  outputs,
  config,
  paymentSats,
  referrerPk = "0",
  buyerSpendSecret = null,
}) {
  if (buyerSpendSecret === null || buyerSpendSecret === undefined) {
    throw new TypeError("buyerSpendSecret must be derived from the wallet seed and MINT key index");
  }
  const maxShares = MAX_MINT_SHARES_PER_TX < config.mint.max_shares ? MAX_MINT_SHARES_PER_TX : config.mint.max_shares;
  if (
    !Number.isSafeInteger(requestedShares) ||
    requestedShares < MIN_MINT_SHARES_PER_TX ||
    requestedShares > maxShares
  ) {
    throw new RangeError("wallet mint request exceeds the 20-share transaction maximum or configured supply");
  }
  const payment = BigInt(paymentSats);
  if (payment <= 0n) throw new RangeError("MINT paymentSats must be positive");
  const referrer = String(referrerPk);
  if (!/^(0|[1-9][0-9]*)$/.test(referrer) || BigInt(referrer) >= FIELD) {
    throw new TypeError("referrerPk must be 0 or a canonical field element");
  }
  const buyerSpend = BigInt(buyerSpendSecret).toString();
  const buyerPk = await poseidon1(buyerSpend);
  const buyerViewSecretKeyHex = await deriveMintViewSecretFromSpendSecret({ buyerSpendSecret: buyerSpend });
  const buyerViewPk = deriveViewPublicKey(hexBytes(buyerViewSecretKeyHex, "buyer view secret key"));
  const memoHash = getRandomBytes(32);
  const buyerCiphertext = encryptNote(buyerViewPk, {
    assetId: config.protocol.asset_id,
    value: "0",
    credits: "0",
    rho: randomField(),
    s: randomField(),
    memoHash,
  });
  const envelope = encodeEnvelope({
    type: ENVELOPE_TYPES.MINT,
    version: 1,
    assetId: config.protocol.asset_id,
    memoHash,
  });
  const voucherSats = BigInt(config.mint.voucher_count_per_mint) * BigInt(config.mint.voucher_price_sats);
  const record = {
    assetId: config.protocol.asset_id,
    requestedShares,
    paymentSats: payment.toString(),
    voucherSats: voucherSats.toString(),
    buyerPk,
    buyerViewPk,
    buyerCiphertext,
    referral: { referrerPk: referrer },
    encodingVersion: MINT_BODY_VERSIONS.BTC_REFERRAL,
    envelope,
    hbody: "0",
  };
  record.hbody = String(await computeMintV4HbodyBrowser({ record, outputs }));
  const payload = encodeMintPayloadV5Browser(record);
  return {
    payload,
    payloadHex: bytesToHex(payload),
    encodingVersion: MINT_BODY_VERSIONS.BTC_REFERRAL,
    requestedShares,
    paymentSats: record.paymentSats,
    voucherSats: record.voucherSats,
    buyerPk,
    buyerViewPkHex: bytesToHex(buyerViewPk),
    buyerCiphertextHex: bytesToHex(buyerCiphertext),
    hasReferrer: BigInt(referrer) !== 0n,
    referrerPk: referrer,
    hbody: record.hbody,
    envelopeHex: bytesToHex(envelope),
    ciphertextBytes: buyerCiphertext.length,
    keys: {
      buyerSpendSecret: buyerSpend,
      buyerViewSecretKeyHex,
    },
  };
}
