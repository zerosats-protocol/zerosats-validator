// GET /outspend/:txid/:vout and GET /tx/:txid: read-only, non-consensus helpers for recovering a commit that a wallet
// replaced (RBF or full-RBF). The mempool half asks Bitcoin Core (gettxspendingprevout, getrawtransaction); the
// confirmed half looks in the follower's recent spend index and confirms each candidate with
// getrawtransaction <txid> true <blockhash>, which needs no txindex. Nothing here touches chain state.
import { btcTextToSats } from "./bitcoind-block-source.mjs";

const TXID_PATTERN = /^[0-9a-f]{64}$/;
// bitcoind "No such mempool or blockchain transaction".
const RPC_NOT_FOUND = -5;

export class OutspendRequestError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// Fable O1: the raw transaction travels with the parsed outputs, so a wallet recomputes the txid and outputs itself
// and checks that the carrier output is its own script and amount instead of trusting the node's parsing.
function transactionView(transaction, txid, confirmations, height) {
  const rawTransactionHex = String(transaction.hex ?? "").toLowerCase();
  if (!/^(?:[0-9a-f]{2})+$/.test(rawTransactionHex)) throw new TypeError("bitcoind returned no raw transaction hex");
  return { txid, confirmations, height, outputs: transactionOutputs(transaction), rawTransactionHex };
}

// getrawtransaction is called with exactNumbers (amounts stay exact text), so every JSON number, including input and
// output indexes, arrives as decimal text.
function rpcIndex(value) {
  const index = Number(value);
  if (!Number.isSafeInteger(index) || index < 0) throw new TypeError("bitcoind returned a malformed index");
  return index;
}

function spendsOutpoint(input, txid, vout) {
  return input?.txid === txid && input?.vout !== undefined && rpcIndex(input.vout) === vout;
}

function transactionOutputs(transaction) {
  return transaction.vout.map((output) => ({
    vout: rpcIndex(output.n),
    sats: btcTextToSats(output.value).toString(),
    scriptHex: String(output.scriptPubKey?.hex ?? "").toLowerCase(),
  }));
}

export function createOutspendService({ rpc, follower }) {
  if (!rpc || typeof rpc.call !== "function") throw new TypeError("outspend service requires a bitcoind RPC client");
  if (!follower || typeof follower.read !== "function") throw new TypeError("outspend service requires the follower");

  async function rawTransaction(txid, blockHash = null) {
    try {
      const params = blockHash === null ? [txid, true] : [txid, true, blockHash];
      return await rpc.call("getrawtransaction", params, { exactNumbers: true });
    } catch (error) {
      if (error?.code === RPC_NOT_FOUND) return null;
      throw error;
    }
  }

  // The follower's tip, the block hash at each candidate height and the candidates themselves, read in one step.
  function readIndex(select) {
    return follower.read((snapshot) => {
      if (!snapshot.spendIndex) throw new OutspendRequestError("NODE_SYNCING", "the node keeps no recent spend index");
      const candidates = select(snapshot.spendIndex).map((candidate) => ({
        ...candidate,
        blockHash: String(snapshot.blockRecords.get(candidate.height)?.hash ?? "").toLowerCase(),
      }));
      return { tipHeight: snapshot.height, candidates, oldestHeight: snapshot.spendIndex.oldestHeight() };
    });
  }

  async function txidsOfBlock(blockHash) {
    const block = await rpc.call("getblock", [blockHash, 1]);
    if (!Array.isArray(block?.tx)) throw new TypeError("bitcoind getblock returned no transaction list");
    return block.tx;
  }

  async function outspend(txid, vout) {
    if (!TXID_PATTERN.test(txid) || !Number.isSafeInteger(vout) || vout < 0 || vout > 0xffffffff) {
      throw new OutspendRequestError(
        "OUTSPEND_BAD_OUTPOINT",
        "outpoint must be a 32-byte lowercase txid and a u32 vout",
      );
    }
    const [mempoolRow] = await rpc.call("gettxspendingprevout", [[{ txid, vout }]]);
    if (mempoolRow?.spendingtxid) {
      const spendingTxid = String(mempoolRow.spendingtxid).toLowerCase();
      const spender = await rawTransaction(spendingTxid);
      const vin = spender?.vin?.findIndex((input) => spendsOutpoint(input, txid, vout)) ?? -1;
      if (vin >= 0) return { spent: true, spendingTxid, vin, confirmations: 0, height: null };
    }
    const { tipHeight, candidates } = await readIndex((index) => index.spendCandidates(txid, vout));
    for (const candidate of candidates) {
      const blockTxids = await txidsOfBlock(candidate.blockHash);
      const spendingTxid = blockTxids[candidate.txIndex];
      const spender = spendingTxid ? await rawTransaction(spendingTxid, candidate.blockHash) : null;
      const input = spender?.vin?.[candidate.inputIndex];
      if (spendsOutpoint(input, txid, vout)) {
        return {
          spent: true,
          spendingTxid,
          vin: candidate.inputIndex,
          confirmations: tipHeight - candidate.height + 1,
          height: candidate.height,
        };
      }
    }
    if (await rpc.call("gettxout", [txid, vout, true])) return { spent: false };
    // Spent before the window, or never created: the node cannot tell which.
    throw new OutspendRequestError("OUTSPEND_OUT_OF_WINDOW", "no spend of this outpoint in the node's recent window");
  }

  async function transaction(txid) {
    if (!TXID_PATTERN.test(txid)) throw new OutspendRequestError("OUTSPEND_BAD_OUTPOINT", "txid must be 32-byte hex");
    const mempool = await rawTransaction(txid);
    if (mempool && !mempool.blockhash) {
      return transactionView(mempool, txid, 0, null);
    }
    const { tipHeight, candidates } = await readIndex((index) => index.transactionCandidates(txid));
    for (const candidate of candidates) {
      const confirmed = await rawTransaction(txid, candidate.blockHash);
      if (confirmed?.txid === txid) {
        return transactionView(confirmed, txid, tipHeight - candidate.height + 1, candidate.height);
      }
    }
    throw new OutspendRequestError("TX_NOT_FOUND", "transaction is neither in the mempool nor in the recent window");
  }

  return Object.freeze({ outspend, transaction });
}
