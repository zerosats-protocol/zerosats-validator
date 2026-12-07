import { writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { REFERRAL_REWARD_ATOMIC_PER_SHARE } from "../../packages/zsat-core/src/params/consensus.mjs";

export async function writeMintEvidenceReport({
  fixtureDir,
  datadir,
  current,
  phaseRows,
  initialMintCount,
  initialMintTxids,
  payer50BindingKey,
  config,
  p2tr58,
  p2wpkh59,
  p2wpkh50,
  p2wpkh60,
  stageShares,
}) {
  const transactionByTxid = new Map(current.replay.transactions.map((transaction) => [transaction.txid, transaction]));
  const entitlementsById = new Map(current.replay.state.pendingEntitlements.map((item) => [item.id, item]));
  const referralBindings = new Map(current.replay.state.referralBindings);
  const referrers = new Map(current.replay.state.referrers);
  const sha256Hex = (value) => createHash("sha256").update(value).digest("hex");
  const rewardFor = (transaction) => {
    const reward = entitlementsById.get(sha256Hex(`${transaction.txid}:referral`));
    return {
      role: reward?.role ?? (reward ? "referral" : null),
      ownerId: reward?.ownerId ?? null,
    };
  };
  const phaseEvidence = [];
  const referrerOwnerPkByKeyId = new Map(
    phaseRows
      .filter((row) => row.label === "qualify-p2tr-referrer-58" || row.label === "qualify-wpkh-referrer-59")
      .map((row) => [row.buyerKeyId, row.buyerOwnerPk]),
  );
  const referrer58OwnerPk = referrerOwnerPkByKeyId.get(58);
  for (const row of phaseRows) {
    const replayed = transactionByTxid.get(row.txid);
    if (!replayed?.accepted) throw new Error(`${row.label} replay rejected or missing`);
    const expectedRequestedReferrer = row.referrerKeyId !== null;
    const requestedReferrerPk = row.referrerKeyId === null ? null : row.referrerOwnerPk;
    const boundReferrer = referralBindings.get(replayed.payer_script_hash);
    const expectedEffectiveReferrer = boundReferrer ?? requestedReferrerPk;
    const requestedReferrer = requestedReferrerPk === null ? null : referrers.get(requestedReferrerPk);
    const referralIgnoredReason =
      requestedReferrerPk !== null &&
      (requestedReferrerPk === row.buyerOwnerPk ||
        requestedReferrer?.qualification?.payerBindingKey === replayed.payer_script_hash)
        ? "SELF"
        : null;
    const actualIgnoredReason =
      replayed.referral_ignored_reason ??
      (replayed.has_referrer === false && requestedReferrerPk === row.buyerOwnerPk ? "SELF" : null);
    if (actualIgnoredReason !== referralIgnoredReason) {
      throw new Error(`${row.label} referral ignored reason mismatch`);
    }
    const expectedEventReferrer =
      referralIgnoredReason === null
        ? (expectedEffectiveReferrer ?? config.referral.no_referrer_reward_owner_id)
        : config.referral.no_referrer_reward_owner_id;
    const expectedRewardOwnerPk =
      referralIgnoredReason !== null || expectedEffectiveReferrer === null
        ? config.referral.no_referrer_reward_owner_id
        : expectedEffectiveReferrer;
    const expectedRewardRole =
      expectedRewardOwnerPk === config.referral.no_referrer_reward_owner_id ? "no_referrer" : "referral";
    const referralEntitlementId = sha256Hex(`${row.txid}:referral`);
    const referralEntitlement = entitlementsById.get(referralEntitlementId);
    if (expectedRewardRole === "referral" && referralEntitlement?.ownerId !== expectedRewardOwnerPk) {
      throw new Error(
        `${row.label} reward owner mismatch: ` +
          JSON.stringify({
            expectedRewardOwnerPk,
            actualRewardOwnerPk: referralEntitlement?.ownerId ?? null,
            referralIgnoredReason: actualIgnoredReason,
            requestedReferrerPk,
            boundReferrer: boundReferrer ?? null,
          }),
      );
    }
    if (expectedRewardRole === "no_referrer" && referralEntitlement?.ownerId !== expectedRewardOwnerPk) {
      throw new Error(`${row.label} no-referrer entitlement owner mismatch`);
    }
    const inferredRewardRole = referralEntitlement?.role ?? (referralEntitlement ? "referral" : null);
    if (inferredRewardRole !== expectedRewardRole) throw new Error(`${row.label} reward role mismatch`);
    const isE5BindingCase = row.label.startsWith("E5-");
    if (replayed.has_referrer !== (expectedRewardRole === "referral")) {
      throw new Error(`${row.label} effective referrer presence mismatch`);
    }
    if (replayed.referrer_pk !== expectedEventReferrer) {
      throw new Error(
        `${row.label} requested referrer key mismatch: ` +
          `expected=${expectedEventReferrer}, actual=${replayed.referrer_pk}, ` +
          `bound=${boundReferrer}, requested=${requestedReferrerPk}`,
      );
    }
    if (isE5BindingCase && boundReferrer !== referrer58OwnerPk) {
      throw new Error(`${row.label} payer binding no longer points to the first referrer`);
    }
    const expectedPayerScript =
      row.payerKeyId === 58
        ? p2tr58.scriptHex
        : row.payerKeyId === 59
          ? p2wpkh59.scriptHex
          : row.payerKeyId === 60
            ? p2wpkh60.scriptHex
            : p2wpkh50.scriptHex;
    if (replayed.payer_script_pubkey !== expectedPayerScript)
      throw new Error(`${row.label} G4 payer identification mismatch`);
    phaseEvidence.push({
      txid: row.txid,
      commitTxid: row.commitTxid,
      label: row.label,
      accepted: replayed.accepted,
      shares: replayed.shares,
      requestedShares: replayed.requested_shares,
      payerScriptType: row.payerScriptType,
      g4PayerMatched: true,
      requestedReferrer: row.referrerKeyId === null ? "omitted" : `test-payer-${row.referrerKeyId}`,
      referralIgnoredReason,
      rewardRole: inferredRewardRole,
      rewardAtomic: replayed.reward_value_atomic,
      rewardOwnerMatchesExpected: referralEntitlement?.ownerId === expectedRewardOwnerPk,
    });
  }
  const currentBindings = new Map(current.replay.state.referralBindings);
  if (currentBindings.get(payer50BindingKey) !== referrer58OwnerPk) {
    throw new Error("E5 payer address is not bound to its first qualified referrer");
  }
  const finalReferrers = new Map(current.replay.state.referrers);
  const finalQualification58 = finalReferrers.get(referrer58OwnerPk)?.qualification;
  const finalQualification59 = finalReferrers.get(referrerOwnerPkByKeyId.get(59))?.qualification;
  const p2trQualificationReplay = transactionByTxid.get(finalQualification58?.txid);
  const p2wpkhQualificationReplay = transactionByTxid.get(finalQualification59?.txid);
  if (
    !p2trQualificationReplay?.accepted ||
    p2trQualificationReplay.payer_script_pubkey !== p2tr58.scriptHex ||
    !p2wpkhQualificationReplay?.accepted ||
    p2wpkhQualificationReplay.payer_script_pubkey !== p2wpkh59.scriptHex
  ) {
    throw new Error("referrer qualification or G4 payer-script evidence did not match replay");
  }
  const p2trQualificationReward = rewardFor(p2trQualificationReplay);
  const p2wpkhQualificationReward = rewardFor(p2wpkhQualificationReplay);
  const allTransactions = current.replay.transactions;
  const rejected = allTransactions.filter((transaction) => !transaction.accepted);
  const rejectionReasons = {};
  for (const transaction of rejected) {
    rejectionReasons[transaction.reason ?? "UNKNOWN"] = (rejectionReasons[transaction.reason ?? "UNKNOWN"] ?? 0) + 1;
  }
  let cumulativeShares = 0;
  const stageCrossings = [];
  const stageTargets = [stageShares, stageShares * 2];
  for (const transaction of allTransactions) {
    if (!transaction.accepted) continue;
    const priorShares = cumulativeShares;
    cumulativeShares += transaction.shares;
    for (const targetShares of stageTargets) {
      if (priorShares < targetShares && cumulativeShares >= targetShares) {
        stageCrossings.push({
          txid: transaction.txid,
          priorMintedShares: priorShares,
          mintedSharesAfter: cumulativeShares,
          formalStageBoundary: targetShares,
        });
      }
    }
  }
  if (stageCrossings.length < 2) {
    throw new Error(
      `minted ${cumulativeShares} shares; formal stage length requires ${stageShares * 2} to cross two stages`,
    );
  }
  const checkpoint = {
    format: "m3-strict-mini-mint-checkpoint-v1",
    network: config.protocol.network,
    height: current.height,
    blockHash: current.blockHash,
    stateRoot: current.replay.stateRoot,
    configPath: "config-mini.json",
    blocks: current.blocks,
    acceptedMintCount: allTransactions.filter((transaction) => transaction.accepted).length,
    rejectedMintCount: rejected.length,
    mintTxids: allTransactions.map((transaction) => transaction.txid),
  };
  await writeFile(resolve(fixtureDir, "mint-checkpoint.json"), JSON.stringify(checkpoint, null, 2) + "\n");
  const report = {
    step: 1,
    network: config.protocol.network,
    datadir,
    checkpointHeight: checkpoint.height,
    checkpointBlockHash: checkpoint.blockHash,
    acceptedMintCount: checkpoint.acceptedMintCount,
    rejectedMintCount: rejected.length,
    rejectionReasons,
    stateRoot: current.replay.stateRoot,
    seed: "见 fixtures/m3-strict-mini-final-v11/test-keys.json",
    mintTxids: allTransactions.map((transaction) => ({
      txid: transaction.txid,
      height: transaction.height,
      accepted: transaction.accepted,
      shares: transaction.shares,
      requestedShares: transaction.requested_shares,
      buyerPk: transaction.buyer_pk,
      mintKeyIndex: transaction.mint_key_index,
      walletSeedKeyId: transaction.wallet_seed_key_id,
      referralIgnoredReason: null,
      rewardRole: rewardFor(transaction).role,
      rewardAtomic: transaction.reward_value_atomic,
    })),
    coverage: {
      newEvidence: phaseEvidence,
      referralQualification: {
        referrer58Txid: finalQualification58.txid,
        referrer59Txid: finalQualification59.txid,
        qualifiedShares: 1,
      },
      e5BindingEstablished: true,
      e5BothRewardsRemainWithFirstReferrer: phaseEvidence
        .filter((item) => item.label.startsWith("E5-"))
        .every(
          (item) =>
            item.rewardOwnerMatchesExpected && item.rewardAtomic === REFERRAL_REWARD_ATOMIC_PER_SHARE.toString(),
        ),
      selfReferralValidNoReferrerReward: phaseEvidence.some(
        (item) =>
          item.label === "SELF-recommend-payer-59" &&
          item.accepted &&
          item.referralIgnoredReason === "SELF" &&
          item.rewardRole === "no_referrer" &&
          item.rewardAtomic === REFERRAL_REWARD_ATOMIC_PER_SHARE.toString(),
      ),
      g4PayerTypes: [
        {
          txid: finalQualification58.txid,
          payerScriptType: "P2TR",
          paymentMode: "direct-p2tr-payer-source",
          payerMatched: true,
          accepted: p2trQualificationReplay.accepted,
          rewardRole: p2trQualificationReward.role,
          rewardAtomic: p2trQualificationReplay.reward_value_atomic,
        },
        {
          txid: finalQualification59.txid,
          payerScriptType: "P2WPKH",
          paymentMode: "commit-reveal-payer-source",
          payerMatched: true,
          accepted: p2wpkhQualificationReplay.accepted,
          rewardRole: p2wpkhQualificationReward.role,
          rewardAtomic: p2wpkhQualificationReplay.reward_value_atomic,
        },
      ],
      formalStageShares: stageShares,
      stageCrossings,
      mintedShares: cumulativeShares,
    },
    expectedAcceptCount: initialMintCount + phaseEvidence.filter((item) => !initialMintTxids.has(item.txid)).length,
    testParameterFile: "e2e1/scripts/m3-strict-mini-test-parameters.mjs",
    testKeyFixture: "e2e1/fixtures/m3-strict-mini-final-v11/test-keys.json",
  };
  await writeFile(resolve(fixtureDir, "step-1-report.json"), JSON.stringify(report, null, 2) + "\n");
  return report;
}
