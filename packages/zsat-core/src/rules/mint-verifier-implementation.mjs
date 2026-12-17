import { ENVELOPE_TYPES, parseEnvelope } from "../encoding/envelope.mjs";
import {
  computeMintV4Hbody,
  decodeMintPayloadV4,
  MINT_BODY_VERSIONS,
  mintBodyVersionForReferralMode,
} from "../encoding/mint-payload-v3.mjs";
import { deriveMintNotes } from "./mint-notes.mjs";
import { validateMintTerms } from "./mint-terms.mjs";
import { allocateMintPayment, quoteMintAtomicPayment } from "./mint-pricing.mjs";
import {
  CONSENSUS_MINT_ECONOMICS,
  MAX_MINT_SHARES_PER_TX,
  NETWORK_MINT_PARAMETERS,
  assertSupportedNetwork,
  VOUCHERS_PER_MINT,
  VOUCHER_PRICE_SATS,
} from "../params/consensus.mjs";
import { assertMintConfigMatchesConsensus } from "../params/market-config.mjs";
import { mintEconomicsFor, MINT_REFERRAL_MODES } from "../params/consensus.mjs";
import { judgeMintReferralOutputs } from "./mint-referral-btc.mjs";
import { ReplayContextError } from "./referral-grace.mjs";

function reject(reason, extra = {}) {
  return { ok: false, reason, ...extra };
}

export async function verifyMintTransactionInternal(
  {
    payload,
    outputs,
    config,
    mintedShares,
    mintSoldAtomic,
    txid,
    allocatedShares = null,
    decodedPayload = null,
    referralRewardOwnerPk = undefined,
    // "btc-10pct" only: the referrer the replay resolved before this MINT, { referral, ignoredReason }, where
    // referral is { ownerPk, acceptedScripts } or null (state/market-replay-mint.mjs).
    mintReferral = undefined,
  },
  testMintConfiguration,
) {
  if (!testMintConfiguration) assertMintConfigMatchesConsensus(config, { strict: true });
  let record;
  const networkParameters = NETWORK_MINT_PARAMETERS[assertSupportedNetwork(config?.protocol?.network)];
  try {
    record = decodedPayload ?? decodeMintPayloadV4(payload);
  } catch (error) {
    return reject(`invalid mint payload: ${error.message}`);
  }
  if (record?.invalidReason) return reject(`invalid mint payload: ${record.invalidReason}`);
  if (record.assetId !== config.protocol.asset_id) return reject("mint uses unsupported asset id");
  const economics = mintEconomicsFor(config);
  const btcReferral = economics.mode === MINT_REFERRAL_MODES.BTC_10PCT;
  if (btcReferral && mintReferral === undefined) {
    // A wiring error, not a property of the MINT: it must stop the node, never mark the MINT invalid (review 22 M-2).
    throw new ReplayContextError("a btc-10pct MINT needs the referrer resolved by the replay");
  }
  // Each referral mode accepts exactly one body: v4 (referrer note) under the original rule, v5 (referrerPk only)
  // under "btc-10pct".
  const bodyVersion = record.encodingVersion ?? MINT_BODY_VERSIONS.NOTE_REFERRAL;
  const expectedBodyVersion = mintBodyVersionForReferralMode(economics.mode);
  if (bodyVersion !== expectedBodyVersion)
    return reject(`MINT body v${bodyVersion} is not accepted under mint referral mode ${economics.mode}`);
  const atomicPerShare = btcReferral ? economics.atomicPerShare : BigInt(config.mint.zsat_atomic_per_share);
  const mintLimit = MAX_MINT_SHARES_PER_TX;
  const treasuryOutput = outputs.find(
    (output) => output.scriptHex.toLowerCase() === config.mint.treasury_script.toLowerCase(),
  );
  // "btc-10pct" judges the treasury output against P and P - rEff after the terms (judgeMintReferralOutputs).
  if (!treasuryOutput || (!btcReferral && BigInt(record.paymentSats) !== BigInt(treasuryOutput.sats)))
    return reject("declared mint payment does not match treasury output");
  // The referral reward depends on the exact sold position before this MINT, so a caller must always supply it.
  if (mintSoldAtomic === undefined || mintSoldAtomic === null) {
    throw new TypeError("mintSoldAtomic before this MINT is required");
  }
  const soldAtomic = BigInt(mintSoldAtomic);
  const requestedAtomic = BigInt(record.requestedShares) * atomicPerShare;
  const maxPerTxAtomic = BigInt(mintLimit) * atomicPerShare;
  const boundedRequestAtomic = requestedAtomic < maxPerTxAtomic ? requestedAtomic : maxPerTxAtomic;
  const consensusMintConfig = {
    ...config.mint,
    stage_shares: networkParameters.stageShares,
    stage_unit_prices: CONSENSUS_MINT_ECONOMICS.stageUnitPricesSatsPerZsat,
    max_shares: testMintConfiguration?.maxShares ?? networkParameters.totalShares,
    zsat_atomic_per_share: atomicPerShare,
  };
  const referralVerdict = btcReferral
    ? judgeMintReferralOutputs({
        paymentSats: record.paymentSats,
        outputs,
        treasuryScriptHex: config.mint.treasury_script,
        referral: mintReferral.referral ?? null,
        ignoredReason: mintReferral.ignoredReason ?? null,
      })
    : null;
  // "btc-10pct" without an established referral buys only what the treasury received. The other checks come first, so
  // a refused verdict is reported after them.
  const allocationSats = referralVerdict?.ok ? referralVerdict.allocationSats : record.paymentSats;
  const allocation = allocateMintPayment(allocationSats, boundedRequestAtomic, soldAtomic, consensusMintConfig);
  let allocatedAtomic =
    allocatedShares === null ? allocation.allocatedAtomic : BigInt(allocatedShares) * atomicPerShare;
  // bigint-division: floor to the compatibility whole-share display field.
  const allocated = Number(allocatedAtomic / atomicPerShare);
  const terms = validateMintTerms(
    consensusMintConfig,
    record.requestedShares,
    mintedShares,
    outputs,
    allocated,
    btcReferral ? { paymentSats: allocationSats } : {},
  );
  if (!terms.ok) return terms;
  if (btcReferral && !referralVerdict.ok) return reject(referralVerdict.reason);
  const voucherCount = VOUCHERS_PER_MINT;
  const voucherPrice = VOUCHER_PRICE_SATS;
  if (BigInt(record.voucherSats) !== BigInt(voucherCount) * voucherPrice)
    return reject("declared voucher payment is incorrect");
  const voucherScript = config.mint.voucher_payout_script ?? config.mint.voucher_pool_script;
  const voucherOutput = outputs.find((output) => output.scriptHex.toLowerCase() === voucherScript.toLowerCase());
  if (!voucherOutput || BigInt(voucherOutput.sats) !== BigInt(record.voucherSats))
    return reject("voucher payout wallet output does not match declared voucher payment");
  const envelope = parseEnvelope(record.envelope);
  if (
    envelope.kind !== "active" ||
    envelope.type !== ENVELOPE_TYPES.MINT ||
    envelope.assetId !== config.protocol.asset_id
  )
    return reject("mint envelope has wrong kind, version, or asset id");
  let hbody;
  try {
    hbody = computeMintV4Hbody({ record, outputs });
  } catch (error) {
    return reject(`cannot recompute transaction hbody: ${error.message}`);
  }
  if (hbody !== BigInt(record.hbody))
    return reject("mint hbody does not match raw transaction outputs and note ciphertext");
  if (!txid) return reject("MINT v3 validation requires the confirmed transaction id");
  let notes;
  try {
    // Bound payer addresses always receive the referral reward through their original referrer.
    const notesRecord =
      btcReferral || referralRewardOwnerPk === undefined
        ? record
        : {
            ...record,
            referral: {
              ...record.referral,
              referrerPk: String(referralRewardOwnerPk),
            },
          };
    notes = await deriveMintNotes({
      record: notesRecord,
      txid,
      allocatedShares: allocated,
      allocatedAtomic,
      mintSoldAtomic: soldAtomic,
      config,
    });
  } catch (error) {
    return reject(`cannot derive MINT v3 notes: ${error.message}`);
  }
  const chargedSats =
    allocatedShares === null
      ? allocation.chargedSats
      : quoteMintAtomicPayment(allocatedAtomic, soldAtomic, consensusMintConfig);
  const overpaymentSats = Number(BigInt(allocationSats) - chargedSats);
  if (allocatedAtomic === 0n)
    return reject("mint exceeds remaining supply", {
      requestedShares: record.requestedShares,
      shares: 0,
      overpaymentSats: Number(BigInt(allocationSats) + BigInt(record.voucherSats)),
      notes,
    });
  return {
    ok: true,
    requestedShares: record.requestedShares,
    shares: allocated,
    allocatedAtomic: allocatedAtomic.toString(),
    chargedSats: chargedSats.toString(),
    mintSoldAtomic: (soldAtomic + allocatedAtomic).toString(),
    noteValueAtomic: notes.buyer.value,
    credits: voucherCount,
    commitment: notes.buyer.commitment,
    hbody: record.hbody,
    rewardCommitment: notes.referral?.commitment ?? null,
    rewardValueAtomic: notes.referral?.value ?? null,
    rewardOwnerPk: notes.referral?.ownerPk ?? null,
    publicBurnAtomic: notes.publicBurnAtomic,
    referrerPk: btcReferral
      ? String(mintReferral.referral?.ownerPk ?? record.referral.referrerPk)
      : (notes.referral?.ownerPk ?? record.referral.referrerPk),
    hasReferrer: btcReferral ? referralVerdict.referralEstablished : notes.rewardRole === "referral",
    referralVerdict,
    buyerPk: record.buyerPk,
    notes,
    overpaymentSats,
  };
}
