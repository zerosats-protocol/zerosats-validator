import { writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function writeMintCheckpoint({
  fixtureDir,
  mintReplay,
  mintRows,
  blocks,
  height,
  blockHash,
  configPath,
  datadir,
}) {
  const mintTxids = mintRows.map((row) => row.revealTxid);
  const replayTransactions = mintReplay.transactions.filter((row) => mintTxids.includes(row.txid));
  if (replayTransactions.length !== mintTxids.length) {
    throw new Error(`mint replay found ${replayTransactions.length} transactions; expected ${mintTxids.length}`);
  }
  const rejectedMints = replayTransactions.filter((row) => row.accepted !== true);
  if (rejectedMints.length !== 0) {
    throw new Error(`strict mint replay rejected intended mints: ${JSON.stringify(rejectedMints)}`);
  }
  const checkpoint = {
    format: "m3-strict-mini-mint-checkpoint-v1",
    network: "regtest",
    height,
    blockHash,
    stateRoot: mintReplay.stateRoot,
    configPath,
    blocks,
    acceptedMintCount: replayTransactions.length,
    mintTxids,
  };
  await writeFile(join(fixtureDir, "mint-checkpoint.json"), JSON.stringify(checkpoint, null, 2) + "\n");
  const report = {
    step: 1,
    network: "regtest",
    datadir,
    checkpointHeight: height,
    checkpointBlockHash: blockHash,
    acceptedMintCount: replayTransactions.length,
    rejectedMintCount: 0,
    stateRoot: mintReplay.stateRoot,
    mintTxids: mintRows.map((row) => ({
      txid: row.revealTxid,
      commitTxid: row.commitTxid,
      revealHeight: row.revealHeight,
      commitHeight: row.commitHeight,
      requestedShares: String(row.requestedShares),
      phase: row.case,
      buyerPk: row.buyerPk,
      mintKeyIndex: row.mintKeyIndex,
      walletSeedKeyId: row.walletSeedKeyId,
    })),
    testParameterFile: "e2e1/scripts/m3-strict-mini-test-parameters.mjs",
    seed: "见 fixtures/m3-strict-mini-final-v11/test-keys.json",
    testKeyFixture: "e2e1/fixtures/m3-strict-mini-final-v11/test-keys.json",
  };
  await writeFile(join(fixtureDir, "step-1-report.json"), JSON.stringify(report, null, 2) + "\n");
  return report;
}
