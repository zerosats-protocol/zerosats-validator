import { allocateViewKeyIndexes } from "../wallet-api/view-key-index.mjs";
import { regtestRuleState } from "./lib/regtest-rule-state.mjs";
export function createClaimListingBuilders(dependencies) {
  const {
    readFile,
    writeFile,
    join,
    pubSchnorr,
    buildClaim,
    prepareClaim,
    prepareList,
    createListingSpendProof,
    createClaimOwnerProof,
    deriveClaimNote,
    deriveBuyerOneTimeKey,
    createRefundRecognition,
    lotAmountSats,
    chooseUnusedBuyerKeyIndex,
    Transaction,
    SigHash,
    config,
    keyFixture,
    walletScript,
    fundingCoins,
    secret,
    rpc,
    fieldHash,
    claimVkPath,
    marketView,
    datadir,
    configPath,
    fixtureDir,
    wasmPath,
    zkeyPath,
    listingVkPath,
    anchorInputs,
    buildList,
    broadcast,
    currentReplay,
    acceptedEvent,
  } = dependencies;
  const testViewSeedHex = "08e2c6".padEnd(64, "0");
  // Viewing-key indexes for this phase's change and refund notes, from the wallet's allocator.
  const usedViewKeyIndexes = [];
  // A CLAIM of up to maxRecords rows of the test owner holding the most. The step-2c price tests instead name the
  // owner whose rows were reserved for them before market open and claim only as many rows as reach minimumAtomic.
  async function claimNote(result, index, maxRecords = 25, { minimumAtomic = null, ownerKeyId = null } = {}) {
    const pending = [...result.ledger.pendingEntitlements.values()];
    const ownerKeyIds = ownerKeyId === null ? [50, 51, 52, 53, 54, 57, 58, 59] : [ownerKeyId];
    const candidates = ownerKeyIds
      .map((ownerKeyId) => ({
        ownerKeyId,
        ownerPk: fieldHash(ownerKeyId),
        rows: pending.filter((item) => item.ownerId === fieldHash(ownerKeyId) && !item.claimed),
      }))
      .sort((left, right) => right.rows.length - left.rows.length || left.ownerKeyId - right.ownerKeyId);
    const selected = candidates[0];
    let rows = selected.rows.slice(0, maxRecords);
    if (minimumAtomic !== null) {
      let claimedAtomic = 0n;
      const needed = [];
      for (const row of rows) {
        if (claimedAtomic >= BigInt(minimumAtomic)) break;
        needed.push(row);
        claimedAtomic += BigInt(row.valueAtomic);
      }
      if (claimedAtomic < BigInt(minimumAtomic))
        throw new Error(`the unclaimed rows hold ${claimedAtomic} atomic; ${minimumAtomic} is needed`);
      rows = needed;
    }
    if (rows.length === 0)
      throw new Error("no unclaimed test-owner entitlements are available for another seller note");
    const ownerWallet = await walletScript(19);
    const [carrierFundingUtxo] = await fundingCoins(ownerWallet.scriptHex, 1);
    const buyerKeyIndex = chooseUnusedBuyerKeyIndex(() => 8100n + BigInt(index));
    const recipient = await deriveBuyerOneTimeKey({
      seedHex: keyFixture.regtestSeedHex,
      keyIndex: buyerKeyIndex,
    });
    const claimArgs = {
      recordIds: rows.map((row) => row.id),
      recipient: { ownerPk: recipient.buyerPk, buyerKeyIndex },
      carrierFundingUtxo,
      carrierSigningPubKeyHex: Buffer.from(pubSchnorr(secret(37))).toString("hex"),
      feeRateSatVb: 1,
      statusView: {
        ...regtestRuleState(),
        config,
        height: await rpc("getblockcount"),
        mint: {
          closeHeight: result.state.mintCloseHeight,
          entitlements: pending,
        },
        proofKeys: {
          claimOwner: JSON.parse(await readFile(claimVkPath, "utf8")),
        },
      },
    };
    const prepared = await prepareClaim(claimArgs);
    const proof = await createClaimOwnerProof({
      network: "regtest",
      ownerId: selected.ownerPk,
      claimPayloadHash: prepared.claimPayloadHash,
      spendSecret: String(selected.ownerKeyId),
    });
    const draft = await buildClaim({
      ...claimArgs,
      proofResults: [{ ownerId: selected.ownerPk, proof }],
    });
    const mined = await broadcast(draft, "2b seller CLAIM " + index);
    const note = await deriveClaimNote({
      txid: mined.txid,
      sequence: 0,
      row: {
        oneTimeOwnerPk: recipient.buyerPk,
        valueAtomic: draft.valueAtomic,
        credits: draft.credits,
      },
      config,
    });
    return {
      txid: mined.txid,
      note: {
        assetId: "0",
        value: String(draft.valueAtomic),
        credits: String(draft.credits),
        ownerPk: recipient.buyerPk,
        rho: note.rho,
        s: "0",
        commitment: draft.commitment,
      },
      spendSecret: recipient.buyerSpendSecret,
    };
  }
  async function listNote(noteRow, sellerKey, label, result, lotCount = 1, unitPriceSats = 225, lotShareBps = 5000) {
    const height = await rpc("getblockcount");
    const view = marketView(result, height);
    const refHeight = view.market.currentRefHeight;
    const wallet = await walletScript(19);
    const [fundingUtxo, carrierFundingUtxo] = await fundingCoins(wallet.scriptHex, 2);
    const anchorSecret = secret(sellerKey);
    const anchorPubkey = Buffer.from(pubSchnorr(anchorSecret)).toString("hex");
    const { change: changeViewKeyIndex, refund: refundViewKeyIndex } = allocateViewKeyIndexes(["change", "refund"], {
      usedViewKeyIndexes,
    });
    usedViewKeyIndexes.push(changeViewKeyIndex, refundViewKeyIndex);
    const refund = await createRefundRecognition({
      seedHex: testViewSeedHex,
      viewKeyIndex: refundViewKeyIndex,
    });
    // Floor the test fixture's chosen share fraction; the wallet API validates the resulting exact value.
    const lotValue = (BigInt(noteRow.note.value) * BigInt(lotShareBps)) / (10000n * BigInt(lotCount));
    if (lotValue <= 0n) throw new Error("LIST lot value division produced an empty lot");
    const grossSats = lotAmountSats(unitPriceSats, lotValue);
    if (grossSats < BigInt(config.market.min_lot_price_sats)) {
      throw new Error(
        `${label} gross ${grossSats} sats is below the configured LIST minimum; ` +
          `unitPriceSats=${unitPriceSats}, lotValueAtomic=${lotValue}`,
      );
    }
    const lots = Array.from({ length: lotCount }, () => ({
      valueAtomic: lotValue.toString(),
      unitPriceSats,
    }));
    const args = {
      lots,
      noteRoot: "1",
      changeCiphertextHex: "11".repeat(176),
      sellerRefundPk: refund.sellerRefundPk,
      sellerRefundViewPkHex: refund.sellerRefundViewPkHex,
      sellerRecognitionCiphertextHex: refund.ciphertextHex,
      fundingUtxos: [fundingUtxo],
      carrierFundingUtxo,
      carrierSigningPubKeyHex: Buffer.from(pubSchnorr(secret(37))).toString("hex"),
      anchorSigningPubKeyHex: anchorPubkey,
      feeRateSatVb: 1,
      feeMode: "self",
      statusView: view,
      refHeight,
    };
    const prepared = await prepareList(args);
    const outputs = prepared.outputs.map((item) => ({
      sats: Number(item.amountSats),
      scriptHex: item.scriptHex,
    }));
    const leafIndex = result.state.noteCommitments.indexOf(String(noteRow.note.commitment));
    if (leafIndex < 0) throw new Error("seller CLAIM note is absent from replay note tree");
    const request = {
      operation: "LIST",
      shareTableAtomic: lots.map((lot) => lot.valueAtomic),
      sharePricesSats: lots.map((lot) => lot.unitPriceSats),
      currentPrice: view.market.currentPrice,
      refHeight,
      nodePayoutScriptHex: view.nodes.stakes.map((row) => row.nodePayoutScriptHex.toLowerCase()).sort()[0],
      outputs,
      spendNoteOverride: noteRow.note,
      spendOwnerPkOverride: noteRow.note.ownerPk,
      spendSecretOverride: noteRow.spendSecret,
      spendAdditionalIndex: leafIndex,
      seedHex: testViewSeedHex,
      changeViewKeyIndex,
      refundViewKeyIndex,
    };
    await writeFile(join(datadir, "2b-empty-mint-report.json"), JSON.stringify({ cases: [] }));
    await writeFile(
      join(datadir, "2b-empty-mint-keys.json"),
      JSON.stringify({ buyerSpendSecret: noteRow.spendSecret }),
    );
    let proof;
    let draft;
    for (let attempt = 0; attempt < 8; attempt++) {
      proof = await createListingSpendProof({
        request,
        configPath,
        chainReportPath: join(datadir, "2b-empty-mint-report.json"),
        fixtureDir,
        sourceMintKeysPath: join(datadir, "2b-empty-mint-keys.json"),
        priorTransferPaths: [],
        spendTransferPath: "",
        additionalPriorCommitments: result.state.noteCommitments,
        wasmPath,
        zkeyPath,
        verificationKeyPath: listingVkPath,
      });
      try {
        draft = await buildList({
          ...args,
          noteRoot: proof.root,
          changeCiphertextHex: proof.payload.changeCiphertextHex,
          sellerRefundPk: proof.payload.sellerRefundPk,
          sellerRefundViewPkHex: proof.payload.sellerRefundViewPkHex,
          sellerRecognitionCiphertextHex: proof.payload.sellerRecognitionCiphertextHex,
          listingProof: proof.payload.listingProof,
        });
        break;
      } catch (error) {
        const match = error.message.match(/do not bind assembled payload: (\{.*\})$/);
        if (!match || attempt === 7) throw error;
        outputs.at(-1).sats = Number(JSON.parse(match[1]).changeSats);
      }
    }
    const mined = await broadcast(draft, label);
    const after = await currentReplay();
    const event = acceptedEvent(after.result, mined.txid, "LIST");
    const listing = after.result.ledger.listings.get(mined.txid);
    for (let lotIndex = 0; lotIndex < lotCount; lotIndex++) {
      const presign = Transaction.fromPSBT(Buffer.from(draft.anchorPresignPsbts[lotIndex], "base64"));
      presign.sign(anchorSecret, [SigHash.SINGLE_ANYONECANPAY]);
      const input = presign.getInput(0);
      anchorInputs.set(mined.txid + ":" + lotIndex, {
        tapKeySig: Uint8Array.from(input.tapKeySig),
        tapInternalKey: Uint8Array.from(input.tapInternalKey),
        sighashType: SigHash.SINGLE_ANYONECANPAY,
        witnessUtxo: {
          scriptHex: listing.lots[lotIndex].anchorScriptHex,
          amountSats: String(config.market.anchor_refund_sats_per_share),
        },
        estimatedWitnessBytes: 67,
      });
    }
    return {
      txid: mined.txid,
      grossSats: draft.payload.lotGrossPricesSats.map(String),
      event,
      listing: after.result.ledger.listings.get(mined.txid),
      anchorSecret,
      changeNote: {
        ...proof.changeNote,
        assetId: "0",
        ownerPk: noteRow.note.ownerPk,
        commitment: proof.outputCommitments[0],
      },
      sellerBurnAtomic: String(proof.vPubOutAtomic),
      spendSecret: noteRow.spendSecret,
      refundTerms: {
        spendSecret: proof.sellerRefundTerms.spendSecret,
        viewSecretHex: proof.sellerRefundTerms.viewSecretHex,
        sellerRefundPk: proof.sellerRefundTerms.sellerRefundPk,
      },
      replay: after.result,
    };
  }

  return { claimNote, listNote };
}
