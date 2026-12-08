import { Bytes } from "../encoding/bytes.mjs";
import { sha, scriptHash, mintPayerScript, rememberNoteRoot } from "./market-state.mjs";
import { appendNoteCommitments } from "./note-tree-state.mjs";
import { computeMintCloseHeight } from "../rules/mint-claim.mjs";
import {
  MINT_REFERRAL_MODES,
  NETWORK_MINT_PARAMETERS,
  assertSupportedNetwork,
  mintEconomicsFor,
} from "../params/consensus.mjs";
import { getMintStageView, quoteMintAtomicPayment } from "../rules/mint-pricing.mjs";
import { markLedgerStateKeyDirty } from "./state-root-v2-cache.mjs";
import { recordReferrerQualification } from "./market-referrer-qualification.mjs";
import { isSelfReferral } from "../rules/referral-self.mjs";
import { isMintClosedAfterHeight } from "../rules/mint-height.mjs";
import { ReplayContextError } from "../rules/referral-grace.mjs";
import { resolveBtcMintReferral } from "../rules/mint-referral-btc.mjs";

export async function processMintTransaction(context) {
  const {
    tx,
    payload,
    block,
    txIndex,
    config,
    ledger,
    verifyMint,
    claimAware,
    testMintConfiguration,
    resolved,
    events,
  } = context;
  const network = assertSupportedNetwork(config?.protocol?.network);
  const networkParameters = NETWORK_MINT_PARAMETERS[network];
  if (payload?.type === "MINT") {
    const economics = mintEconomicsFor(config);
    const btcReferral = economics.mode === MINT_REFERRAL_MODES.BTC_10PCT;
    const atomicPerShare = economics.atomicPerShare;
    const soldBeforeMintAtomic = BigInt(ledger.mintSoldAtomic ?? BigInt(ledger.mintedShares ?? 0) * atomicPerShare);
    // Resolved once per replay (fixed start and lock duration, test values only through the testing entry).
    const { mintDurationBlocks } = context;
    const totalMintShares = testMintConfiguration?.maxShares ?? networkParameters.totalShares;
    if (claimAware && (!Number.isSafeInteger(mintDurationBlocks) || mintDurationBlocks <= 0))
      throw new TypeError("MINT replay requires a positive lock duration");
    if (claimAware && (!Number.isSafeInteger(totalMintShares) || totalMintShares <= 0))
      throw new TypeError("MINT replay requires a positive supply");
    if (payload.invalidReason) {
      events.push({
        type: "MINT",
        txid: tx.txid,
        height: block.height,
        txIndex,
        accepted: false,
        mintSoldBeforeAtomic: soldBeforeMintAtomic.toString(),
        reason: payload.invalidReason,
      });
      return true;
    }
    const mintPayer = mintPayerScript(resolved, payload.carrierInputIndex);
    const mintBindingKey = mintPayer ? scriptHash(mintPayer) : null;
    const mintReferrerPk = String(payload.referral?.referrerPk ?? "0");
    const hasMintReferrer = BigInt(mintReferrerPk) !== 0n;
    const priorMintBinding = mintBindingKey ? ledger.referralBindings.get(mintBindingKey) : undefined;
    let referralIgnoredReason = null;
    let referralRewardOwnerPk = priorMintBinding;
    if (priorMintBinding !== undefined) {
      const priorReferrer = ledger.referrers.get(String(priorMintBinding));
      if (
        isSelfReferral({
          referrerPk: priorMintBinding,
          buyerPk: payload.buyerPk,
          payerBindingKey: mintBindingKey,
          payerScriptHex: mintPayer,
          referrer: priorReferrer,
        })
      ) {
        referralIgnoredReason = "SELF";
        referralRewardOwnerPk = "0";
      }
    }
    if (hasMintReferrer && priorMintBinding === undefined) {
      const referrer = ledger.referrers.get(mintReferrerPk);
      if (!mintPayer) referralIgnoredReason = "PAYER_UNRESOLVED";
      else if (!referrer) referralIgnoredReason = "UNKNOWN";
      else if (!referrer.eligible) referralIgnoredReason = "INELIGIBLE";
      // SELF applies the same owner, qualifying address, and payout-script checks to MINT and BUY.
      else if (
        isSelfReferral({
          referrerPk: mintReferrerPk,
          buyerPk: payload.buyerPk,
          payerBindingKey: mintBindingKey,
          payerScriptHex: mintPayer,
          referrer,
        })
      )
        referralIgnoredReason = "SELF";
      else referralRewardOwnerPk = mintReferrerPk;
      if (referralIgnoredReason !== null) referralRewardOwnerPk = "0";
    }
    // The referrer this MINT is judged against: the payer's bound referrer, else the payload's (events report it).
    const candidateReferrerPk = priorMintBinding ?? (hasMintReferrer ? mintReferrerPk : null);
    const mintReferral = btcReferral
      ? resolveBtcMintReferral({
          referrerFor: (ownerPk) => ledger.referrers.get(String(ownerPk)),
          boundReferrerPk: priorMintBinding,
          payloadReferrerPk: hasMintReferrer ? mintReferrerPk : null,
          buyerPk: payload.buyerPk,
          payerBindingKey: mintBindingKey,
          payerScriptHex: mintPayer,
          height: block.height,
          network,
        })
      : undefined;
    if (btcReferral) referralIgnoredReason = mintReferral.ignoredReason;
    let validation = {
      ok: false,
      reason: "proofless MINT verifier is not configured",
    };
    if (claimAware && isMintClosedAfterHeight(block.height, ledger.mintCloseHeight)) {
      validation = { ok: false, reason: "mint cutoff reached" };
    } else if (verifyMint) {
      try {
        validation = await verifyMint({
          tx,
          payload,
          block,
          txIndex,
          config,
          mintedShares: ledger.mintedShares ?? 0,
          mintSoldAtomic: ledger.mintSoldAtomic ?? BigInt(ledger.mintedShares ?? 0) * atomicPerShare,
          referralRewardOwnerPk,
          mintReferral,
        });
      } catch (error) {
        // Replay wiring errors stop the replay; judging the MINT invalid would fork this node from the others.
        if (error instanceof ReplayContextError) throw error;
        validation = {
          ok: false,
          reason: `MINT verification failed: ${error.message}`,
        };
      }
    }
    if (validation.ok !== true) {
      events.push({
        type: "MINT",
        txid: tx.txid,
        height: block.height,
        txIndex,
        accepted: false,
        mintSoldBeforeAtomic: soldBeforeMintAtomic.toString(),
        reason: validation.reason ?? "MINT is invalid",
        requestedShares: payload.requestedShares ?? payload.shares ?? 0,
        hasReferrer: hasMintReferrer,
        referrerPk: btcReferral ? candidateReferrerPk : hasMintReferrer ? mintReferrerPk : null,
        referralIgnoredReason,
        payerScriptHex: mintPayer,
        payerScriptHash: mintBindingKey,
        overpaymentSats: validation.overpaymentSats ?? 0,
      });
      return true;
    }
    const allocatedAtomic = BigInt(validation.allocatedAtomic ?? BigInt(validation.shares) * atomicPerShare);
    const nextMintSoldAtomic =
      BigInt(ledger.mintSoldAtomic ?? BigInt(ledger.mintedShares ?? 0) * atomicPerShare) + allocatedAtomic;
    // ENCODING.md fractional mint allocation: enforce the atomic supply cap before any state mutation.
    if (allocatedAtomic <= 0n || nextMintSoldAtomic > BigInt(totalMintShares) * atomicPerShare) {
      events.push({
        type: "MINT",
        txid: tx.txid,
        height: block.height,
        txIndex,
        accepted: false,
        mintSoldBeforeAtomic: soldBeforeMintAtomic.toString(),
        code: "MINT_SUPPLY_EXCEEDED",
        reason: "MINT allocation must be positive and within remaining atomic supply",
      });
      return true;
    }
    const notes = validation.notes ?? {};
    if (!notes.buyer?.commitment) {
      events.push({
        type: "MINT",
        txid: tx.txid,
        height: block.height,
        txIndex,
        accepted: false,
        mintSoldBeforeAtomic: soldBeforeMintAtomic.toString(),
        reason: "MINT verifier did not derive buyer note commitment",
      });
      return true;
    }
    // Referral eligibility comes from having minted (project decision). It carries no payout script: a BTC payout
    // script is registered only by the proven owner at CLAIM (audit H1), so a public ownerPk cannot be squatted.
    // A MINT reward note is owned by referrerPk itself, so only the real key holder can ever spend it.
    if (notes.buyer.ownerPk !== undefined && validation.shares >= 1) {
      const buyerOwnerPk = String(notes.buyer.ownerPk);
      recordReferrerQualification({
        ledger,
        ownerPk: buyerOwnerPk,
        qualification: {
          type: "MINT",
          txid: String(tx.txid).toLowerCase(),
          shares: validation.shares,
          payerBindingKey: mintBindingKey,
        },
      });
    }
    // "btc-10pct": the referral is decided by the outputs too (judgeMintReferralOutputs), and only an established one
    // binds the payer address.
    if (btcReferral) referralIgnoredReason = validation.referralVerdict.referralIgnoredReason;
    const establishesBinding = btcReferral
      ? validation.referralVerdict.referralEstablished
      : hasMintReferrer && referralIgnoredReason === null;
    if (
      mintPayer &&
      notes.buyer.ownerPk !== undefined &&
      establishesBinding &&
      mintBindingKey &&
      priorMintBinding === undefined
    ) {
      markLedgerStateKeyDirty(ledger, "referral-bindings", mintBindingKey);
      ledger.referralBindings.set(mintBindingKey, btcReferral ? mintReferral.referral.ownerPk : mintReferrerPk);
    }
    const mintStage = getMintStageView(ledger.mintedShares ?? 0, {
      ...config.mint,
      zsat_atomic_per_share: atomicPerShare,
    }).currentStage;
    const totalPriceSats = String(
      validation.chargedSats ??
        quoteMintAtomicPayment(
          BigInt(validation.allocatedAtomic ?? BigInt(validation.shares) * atomicPerShare),
          soldBeforeMintAtomic,
          { ...config.mint, zsat_atomic_per_share: atomicPerShare },
        ),
    );
    let buyerId = null;
    let referralId = null;
    ledger.mintSoldAtomic = nextMintSoldAtomic;
    // bigint-division: mintedShares is the required floored compatibility projection.
    ledger.mintedShares = Number(ledger.mintSoldAtomic / atomicPerShare);
    const buyerValueAtomic = BigInt(
      validation.noteValueAtomic ?? notes.buyer.value ?? atomicPerShare * BigInt(validation.shares),
    );
    const referralValueAtomic = BigInt(validation.rewardValueAtomic ?? notes.referral?.value ?? 0);
    const burn = BigInt(validation.publicBurnAtomic ?? 0);
    ledger.mintedAtomic += buyerValueAtomic + referralValueAtomic + burn;
    ledger.burnedAtomic += burn;
    if (claimAware) {
      buyerId = sha(Bytes.from(`${tx.txid}:buyer`));
      markLedgerStateKeyDirty(ledger, "entitlements", buyerId);
      ledger.pendingEntitlements.set(buyerId, {
        id: buyerId,
        ownerId: String(notes.buyer.ownerPk),
        valueAtomic: String(notes.buyer.value),
        credits: Number(notes.buyer.credits),
        claimed: false,
      });
      ledger.pendingClaimAtomic += BigInt(notes.buyer.value);
      if (notes.referral) {
        referralId = sha(Bytes.from(`${tx.txid}:referral`));
        markLedgerStateKeyDirty(ledger, "entitlements", referralId);
        ledger.pendingEntitlements.set(referralId, {
          id: referralId,
          role: notes.rewardRole ?? "referral",
          ownerId: String(notes.referral.ownerPk),
          valueAtomic: String(notes.referral.value),
          credits: Number(notes.referral.credits),
          claimed: false,
        });
        ledger.pendingClaimAtomic += BigInt(notes.referral.value);
      }
      if (ledger.mintSoldAtomic === BigInt(totalMintShares) * atomicPerShare)
        ledger.mintCloseHeight = computeMintCloseHeight({
          startHeight: ledger.mintStartHeight,
          soldOutHeight: block.height,
          durationBlocks: mintDurationBlocks,
        });
    } else {
      ledger.circulatingAtomic += buyerValueAtomic + referralValueAtomic;
      ledger.shieldedPoolAtomic = BigInt(ledger.shieldedPoolAtomic ?? 0n) + buyerValueAtomic + referralValueAtomic;
      await appendNoteCommitments(
        ledger,
        [notes.buyer.commitment, ...(notes.referral?.commitment ? [notes.referral.commitment] : [])].map(String),
      );
      rememberNoteRoot(ledger, block.height);
    }
    events.push({
      type: "MINT",
      txid: tx.txid,
      height: block.height,
      txIndex,
      accepted: true,
      mintedShares: validation.shares,
      stage: mintStage,
      allocatedAtomic: String(validation.allocatedAtomic ?? BigInt(validation.shares) * atomicPerShare),
      mintSoldBeforeAtomic: soldBeforeMintAtomic.toString(),
      requestedShares: validation.requestedShares ?? payload.requestedShares ?? payload.shares ?? validation.shares,
      hasReferrer: validation.hasReferrer ?? hasMintReferrer,
      referrerPk: btcReferral
        ? candidateReferrerPk
        : (validation.referrerPk ?? (hasMintReferrer ? mintReferrerPk : null)),
      referralIgnoredReason,
      payerScriptHex: mintPayer,
      payerScriptHash: mintBindingKey,
      buyerNoteCommitment: notes.buyer.commitment,
      referralNoteCommitment: notes.referral?.commitment ?? null,
      rewardRole: notes.referral ? (notes.rewardRole ?? "referral") : null,
      rewardOwnerPk: notes.referral?.ownerPk ?? null,
      publicBurnAtomic: validation.publicBurnAtomic ?? "0",
      rewardCommitment: validation.rewardCommitment ?? null,
      rewardValueAtomic: validation.rewardValueAtomic ?? null,
      rewardCredits: notes.referral?.credits ?? null,
      ...(btcReferral
        ? {
            referralSats: validation.referralVerdict.referralSats,
            referralPaidSats: validation.referralVerdict.referralPaidSats,
            referralOutputIndex: validation.referralVerdict.referralOutputIndex,
            referralPayoutScriptHex: validation.referralVerdict.referralPayoutScriptHex ?? null,
          }
        : {}),
      overpaymentSats: validation.overpaymentSats ?? 0,
      buyerPk: String(payload.buyerPk),
      stage: mintStage,
      totalPriceSats,
      entitlementIds: claimAware ? [buyerId, ...(referralId === null ? [] : [referralId])] : [],
    });
    return true;
  }
  return false;
}
