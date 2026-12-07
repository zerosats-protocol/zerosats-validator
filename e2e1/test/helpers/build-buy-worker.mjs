// Builds one BUY in a fresh module graph so two builds can use the same issued buyer key index (the wallet issues
// each index once per process). Used by state-proof.test.mjs to compare a statusView BUY with a proof-built BUY.
import { parentPort, workerData } from "node:worker_threads";
import { buildBuy, setWalletNetwork } from "../../wallet-api/index.mjs";
import { chooseUnusedBuyerKeyIndex } from "../../src/buyer-index-wallet.mjs";

setWalletNetwork(workerData.network);
const buyerKeyIndex = chooseUnusedBuyerKeyIndex(() => BigInt(workerData.buyerKeyIndex));
const built = await buildBuy({ ...workerData.buyArgs, buyerKeyIndex, statusView: workerData.statusView });
parentPort.postMessage({
  psbt: built.psbt,
  commitPsbt: built.commitPsbt,
  payloadHex: built.payloadHex,
  outputCheck: built.outputCheck,
});
