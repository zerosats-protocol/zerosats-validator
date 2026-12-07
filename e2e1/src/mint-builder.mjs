import {
  BN254_SCALAR_MODULUS,
  MIN_MINT_SHARES_PER_TX,
  MAX_MINT_SHARES_PER_TX,
  VOUCHERS_PER_MINT,
  VOUCHER_PRICE_SATS,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { assertMintConfigMatchesConsensus } from "../../packages/zsat-core/src/params/market-config.mjs";
const FIELD = BN254_SCALAR_MODULUS;
import { getRandomBytes, getRandomBytesHex } from "./random-bytes.mjs";
import { encodeEnvelope, ENVELOPE_TYPES } from "./exp2/envelope.mjs";
import { encryptNote, deriveViewPublicKey } from "./exp2/note-encryption.mjs";
import { encodeMintPayloadV4, computeMintV4Hbody } from "./mint-payload-v3.mjs";

import { poseidonHash } from "../../packages/zsat-core/src/rules/note-primitives.mjs";
import { quoteMintPayment } from "./mint-pricing.mjs";
import { deriveMintViewSecretFromSpendSecret } from "./market-key-derivation-browser.mjs";
import { CONSENSUS_MINT_ECONOMICS } from "../../packages/zsat-core/src/params/consensus.mjs";
const randomField = () => ((BigInt(`0x${getRandomBytesHex(30)}`) % (FIELD - 1n)) + 1n).toString();
const P = poseidonHash;

export async function createMintPayloadV4({
  requestedShares,
  outputs,
  config,
  mintedShares = 0,
  referrerSpendSecret = null,
  referrerViewSecret = null,
  buyerSpendSecret = null,
}) {
  assertMintConfigMatchesConsensus(config, { strict: true });
  if (
    !Number.isSafeInteger(requestedShares) ||
    requestedShares < MIN_MINT_SHARES_PER_TX ||
    requestedShares >
      (MAX_MINT_SHARES_PER_TX < Number(config?.mint?.max_shares)
        ? MAX_MINT_SHARES_PER_TX
        : Number(config?.mint?.max_shares))
  )
    throw new RangeError("wallet mint request exceeds the 20-share transaction maximum or configured supply");
  if (buyerSpendSecret === null || buyerSpendSecret === undefined) {
    throw new TypeError("buyerSpendSecret must be derived from the wallet seed and MINT key index");
  }
  const buyerSk = BigInt(buyerSpendSecret).toString();
  const buyerPk = await P([buyerSk]);
  const buyerViewSecretKeyHex = await deriveMintViewSecretFromSpendSecret({
    buyerSpendSecret: buyerSk,
  });
  const buyerViewSecret = Buffer.from(buyerViewSecretKeyHex, "hex");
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
  const buyerCiphertext = Buffer.from(encryptNote(buyerViewPk, recognition));
  let referrerPk,
    referrerViewPk,
    referrerKeySecret = null,
    hasReferrer = referrerSpendSecret !== null;
  if (hasReferrer) {
    referrerPk = await P([BigInt(referrerSpendSecret)]);
    referrerKeySecret = Buffer.from(referrerViewSecret ?? "", "hex");
    if (referrerKeySecret.length !== 32) throw new RangeError("referrer view secret must be 32 bytes");
    referrerViewPk = deriveViewPublicKey(referrerKeySecret);
  } else {
    referrerPk = "0";
    referrerKeySecret = null;
    referrerViewPk = null;
  }
  const referrerCiphertext = hasReferrer
    ? Buffer.from(
        encryptNote(referrerViewPk, {
          ...recognition,
          rho: randomField(),
          s: randomField(),
          memoHash: getRandomBytes(32),
        }),
      )
    : null;
  const referral = hasReferrer ? { referrerPk, referrerViewPk, referrerCiphertext } : { referrerPk };
  const envelope = Buffer.from(
    encodeEnvelope({
      type: ENVELOPE_TYPES.MINT,
      version: 1,
      assetId: config.protocol.asset_id,
      memoHash,
    }),
  );
  const treasuryOutput = outputs.find(
    (output) => output.scriptHex.toLowerCase() === config.mint.treasury_script.toLowerCase(),
  );
  const paymentSats = treasuryOutput
    ? String(treasuryOutput.sats)
    : quoteMintPayment(requestedShares, mintedShares, {
        ...config.mint,
        stage_shares: config.mint.stage_shares,
        stage_unit_prices: CONSENSUS_MINT_ECONOMICS.stageUnitPricesSatsPerZsat,
      }).toString();
  const record = {
    assetId: config.protocol.asset_id,
    requestedShares,
    paymentSats,
    voucherSats: (BigInt(VOUCHERS_PER_MINT) * VOUCHER_PRICE_SATS).toString(),
    buyerPk,
    buyerViewPk,
    buyerCiphertext,
    referral,
    envelope,
    hbody: "0",
  };
  record.hbody = computeMintV4Hbody({ record, outputs }).toString();
  const payload = encodeMintPayloadV4(record);
  return {
    payload,
    payloadHex: payload.toString("hex"),
    requestedShares,
    paymentSats: record.paymentSats,
    voucherSats: record.voucherSats,
    buyerPk,
    buyerViewPkHex: Buffer.from(buyerViewPk).toString("hex"),
    buyerCiphertextHex: buyerCiphertext.toString("hex"),
    hasReferrer,
    referrerPk,
    ...(hasReferrer
      ? {
          referrerViewPkHex: Buffer.from(referrerViewPk).toString("hex"),
          referrerCiphertextHex: referrerCiphertext.toString("hex"),
        }
      : {}),
    hbody: record.hbody,
    envelopeHex: envelope.toString("hex"),
    ciphertextBytes: buyerCiphertext.length + (referrerCiphertext?.length ?? 0),
    keys: {
      buyerSpendSecret: buyerSk,
      buyerViewSecretKeyHex,
      ...(hasReferrer
        ? {
            spendSecret: BigInt(referrerSpendSecret).toString(),
            viewSecretKeyHex: referrerKeySecret.toString("hex"),
          }
        : {}),
    },
  };
}
