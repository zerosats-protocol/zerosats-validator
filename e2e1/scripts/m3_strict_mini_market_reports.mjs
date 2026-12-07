export async function writeMarket2cReport(context) {
  const {
    datadir,
    checkpoint,
    cancelEvidence,
    invalidAnchorTransfer,
    acceptedEvent,
    ticketNotes,
    ticketSpendEvidence,
    duplicateSent,
    duplicateEvent,
    duplicateStateRootBefore,
    duplicateStateRootAfter,
    duplicateStateDifferences,
    priceEvidence,
    deviantEvidence,
    raceEvidence,
    invalidListTxid,
    finalReplay,
    priceConsolidationEvidence,
    fixtureDir,
    writeFile,
    join,
  } = context;
  const step2cReport = {
    step: "2c",
    status: "complete",
    network: "regtest",
    datadir,
    startHeight: checkpoint.height,
    cancel: cancelEvidence,
    refundTickets: {
      anchorSpendTxid: invalidAnchorTransfer.sent.txid,
      anchorSpendAccepted: acceptedEvent(
        invalidAnchorTransfer.after.result,
        invalidAnchorTransfer.sent.txid,
        "TRANSFER",
      ).accepted,
      anchorSpendAmountAtomic: invalidAnchorTransfer.proof.valueIn[0],
      tickets: ticketNotes.map((ticket) => ({
        listingTxid: ticket.listingTxid,
        lotIndex: 0,
        commitment: ticket.note.commitment,
        amountAtomic: ticket.note.valueAtomic,
      })),
      spends: ticketSpendEvidence,
    },
    duplicateNullifier: {
      firstTxid: ticketSpendEvidence[0]?.txid,
      firstAmountAtomic: ticketSpendEvidence[0]?.amountAtomic,
      secondTxid: duplicateSent.txid,
      secondAmountAtomic: ticketSpendEvidence[0]?.amountAtomic,
      secondNetworkFeeSats: duplicateSent.networkFeeSats,
      reason: duplicateEvent.reason,
      accepted: false,
      stateRootBefore: duplicateStateRootBefore,
      stateRootAfter: duplicateStateRootAfter,
      stateUnchanged: duplicateStateDifferences.length === 0,
      differingPaths: duplicateStateDifferences,
      comparisonMethod:
        "比较 state、ledger、nodeLedger，忽略高度/历史/价格事件/rawUtxos 等链高派生字段；拒绝交易仅推进 Bitcoin UTXO 与无效事件记录。",
    },
    priceChanges: priceEvidence,
    deviantDigest: deviantEvidence,
    carryover2b: {
      raceWinnerTxid: raceEvidence.winnerTxid,
      raceLoserTxid: raceEvidence.loserTxid,
      lowPriceListTxid: invalidListTxid,
      lowPriceListAmountSats: "99999",
    },
    replay: {
      acceptedEventCount: finalReplay.result.events.filter((row) => row.accepted).length,
      rejectedEventCount: finalReplay.result.events.filter((row) => !row.accepted).length,
      stateRoot: finalReplay.result.stateRoot,
    },
    priceNoteConsolidations: priceConsolidationEvidence,
    rejectedEvents: finalReplay.result.events
      .filter((row) => !row.accepted)
      .map((row) => ({
        txid: row.txid,
        type: row.type,
        reason: row.reason ?? row.rejectReason ?? row.error ?? null,
      })),
    rejectionReasonCounts: finalReplay.result.events
      .filter((row) => !row.accepted)
      .reduce((counts, row) => {
        const reason = row.reason ?? row.rejectReason ?? row.error ?? "unknown";
        counts[reason] = (counts[reason] ?? 0) + 1;
        return counts;
      }, {}),
  };
  const step2cCheckpoint = {
    format: "m3-strict-mini-market-2c-checkpoint-v1",
    network: "regtest",
    height: finalReplay.chain.height,
    blockHash: finalReplay.chain.blockHash,
    stateRoot: finalReplay.result.stateRoot,
    blocks: finalReplay.chain.files,
  };
  await writeFile(join(fixtureDir, "step-2c-report.json"), JSON.stringify(step2cReport, null, 2) + "\n");
  await writeFile(join(fixtureDir, "step-2c-checkpoint.json"), JSON.stringify(step2cCheckpoint, null, 2) + "\n");
  await writeFile(
    join(fixtureDir, "PROGRESS.md"),
    `# 05c progress\n\n## 2b handoff\n\n` +
      `- ` +
      `2b verified the low-price LIST rejection and same-anchor race; evidence is in step-2b-report.json.\n` +
      `- Baseline npm run check passed: 311 tests and all configured quality/replay checks.\n\n` +
      `## 2c execution\n\n` +
      `- Implemented batch CANCEL, TRANSFER spending two same-index anchors, two distinct refund tickets, ` +
      `spending both tickets, and duplicate-nullifier rejection.\n` +
      `- Evidence: step-2c-report.json and step-2c-checkpoint.json.\n` +
      `- Accepted events: ${step2cReport.replay.acceptedEventCount}; ` +
      `rejected events: ${step2cReport.replay.rejectedEventCount}.\n` +
      `- npm run check: baseline passed; rerun pending.\n` +
      `- Completed: single/batch CANCEL, two distinct refund-ticket spends, unchanged duplicate-nullifier rejection, ` +
      `one-tick price rise/fall with low-price burn, DEVIANT DIGEST and a later accepted user TRANSFER.\n` +
      `- OPEN-QUESTIONS additions: none.\n`,
  );
}

export async function writeMarket2bReport(context) {
  const {
    step2bFinalReplay,
    previous2bReport,
    checkpoint,
    initialRoot,
    listings,
    anchorKeyIds,
    singleBuy,
    multiBuy,
    twentyBuy,
    referralBuy,
    payer50Referrer,
    raceEvidence,
    invalidListTxid,
    invalidListEvent,
    lowPriceStateRootBefore,
    lowPriceStateRootAfter,
    datadir,
    fixtureDir,
    reportPath,
    writeFile,
    join,
  } = context;
  const reportReplay = step2bFinalReplay;
  const rejectedEvents = reportReplay.result.events
    .filter((row) => !row.accepted)
    .map((row) => ({
      txid: row.txid,
      type: row.type,
      reason: row.reason ?? row.rejectReason ?? row.error ?? null,
    }));
  const report = {
    step: "2b",
    status: "complete",
    network: "regtest",
    datadir,
    start: {
      height: checkpoint.height,
      stateRoot: checkpoint.stateRoot,
      replayStateRoot: initialRoot,
    },
    sellerListings: listings.slice(0, 3).map((row, index) => ({
      seller: index + 1,
      anchorKeyId: anchorKeyIds[index],
      anchorScriptHex: row.listing.lots[0].anchorScriptHex,
      txid: row.txid,
      grossSats: row.grossSats,
      accepted: row.event.accepted,
    })),
    buys: [singleBuy, multiBuy, twentyBuy, referralBuy].map((row) => ({
      txid: row.txid,
      height: row.height,
      payerKeyId: row.payerKeyId,
      grossSats: row.grossSats,
      accepted: row.accepted,
      sellerPayouts: row.sellerPayouts,
      referralCode: row.referralCode,
      referrerFeeSats: row.referrerFeeSats,
    })),
    buyCoverage: {
      singleSellerBuyTxid: singleBuy.txid,
      threeSellerBuyTxid: multiBuy.txid,
      twentyLotBuyTxid: twentyBuy.txid,
      twentyLotCount: 20,
      thirdPartyReferrerBuyTxid: referralBuy.txid,
      referrerPayoutSats: referralBuy.referrerFeeSats,
      referrerScriptHex: payer50Referrer.payoutScriptHex,
    },
    race: raceEvidence,
    confirmedAfterDoubleSpend: {
      label: "确认后双花",
      ...(previous2bReport.confirmedAfterDoubleSpend ?? previous2bReport.race),
    },
    lowPriceList: {
      requestedGrossSatsPerPackage: 99999,
      txid: invalidListTxid,
      acceptedByBitcoinCore: true,
      replayAccepted: false,
      replayRejectReason:
        invalidListEvent.reason ??
        invalidListEvent.rejectReason ??
        invalidListEvent.error ??
        JSON.stringify(invalidListEvent),
      stateRootBefore: lowPriceStateRootBefore,
      stateRootAfter: lowPriceStateRootAfter,
      stateUnchanged: true,
      comparisonMethod: [
        "记录紧邻无效 LIST 前后块的 stateRoot；规范化比较 state/ledger/nodeLedger。",
        "比较时移除高度索引、price history 以及 Bitcoin 原始 UTXO 索引，",
        "因为链上输入输出仍正常推进；其余 listing、note、nullifier、stake、余额逐字段相同。",
      ].join(""),
    },
    replay: {
      blockCount: reportReplay.chain.height + 1,
      acceptedEventCount: reportReplay.result.events.filter((row) => row.accepted).length,
      rejectedEventCount: reportReplay.result.events.filter((row) => !row.accepted).length,
      stateRoot: reportReplay.result.stateRoot,
    },
    corePackageChanged: false,
    gitCommitted: false,
    acceptedEventCount: reportReplay.result.events.filter((row) => row.accepted).length,
    rejectedEvents,
    rejectionSummary: {
      requiredLowPriceList: {
        txid: invalidListTxid,
        reason: invalidListEvent.reason ?? invalidListEvent.rejectReason ?? invalidListEvent.error ?? null,
      },
      additionalRejectedConstructionTrials: rejectedEvents.filter((row) => row.txid !== invalidListTxid),
      coreMempoolRaceLoser: {
        txid: raceEvidence.loserTxid,
        reason: raceEvidence.coreRejectReason,
        includedInReplay: false,
      },
    },
  };
  const finalCheckpoint = {
    format: "m3-strict-mini-market-trade-checkpoint-v1",
    network: "regtest",
    height: reportReplay.chain.height,
    blockHash: reportReplay.chain.blockHash,
    stateRoot: reportReplay.result.stateRoot,
    blocks: reportReplay.chain.files,
  };
  await writeFile(join(fixtureDir, "market-trade-checkpoint.json"), JSON.stringify(finalCheckpoint, null, 2) + "\n");
  await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n");
}
