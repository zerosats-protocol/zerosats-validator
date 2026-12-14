// Whether another transaction already spends a note the relay is about to pay for (FIX-NODE-API-20261211 H-2): one that
// chain replay has accepted, or one waiting in this node's own mempool. Node policy, not consensus. It cannot see a
// transaction that has not reached this node's mempool, so two nodes asked at the same moment can still both pay; the
// loss guard (relay-loss-guard.mjs) bounds that.
import { Transaction } from "@scure/btc-signer";
import { fieldBytes } from "../../packages/zsat-core/src/encoding/field-bytes.mjs";
import { MARKET_PAYLOAD_MAX_BYTES } from "../../packages/zsat-core/src/encoding/market-payload-types.mjs";
import { inlineCarrierPayloadOfWitness } from "../../packages/zsat-core/src/encoding/script-validation.mjs";
import { decodeZsatPayload } from "../../packages/zsat-core/src/encoding/zsat-payload.mjs";
import { payloadHbodyMatches } from "../../packages/zsat-core/src/state/market-payload-validation.mjs";
import { relayError } from "../wallet-api/relay-rules.mjs";

// The fixed bytes of an inline carrier leaf after its key: OP_CHECKSIG OP_0 OP_IF. The payload's own first bytes may be
// split over several pushes, so they are no safe filter.
const CARRIER_LEAF_HEX = "ac0063";
const FETCH_CONCURRENCY = 16;
const RPC_INVALID_ADDRESS_OR_KEY = -5;
export const RELAY_SPEND_CHECK_TIMEOUT_MILLISECONDS = 20_000;
const TIP_POLL_MILLISECONDS = 250;

// The ZSAT payloads a raw transaction carries and its outputs, or null when it has none.
export function carrierPayloadsOf(rawTxHex) {
  if (!rawTxHex.includes(CARRIER_LEAF_HEX)) return null;
  const transaction = Transaction.fromRaw(Buffer.from(rawTxHex, "hex"), {
    allowUnknownInputs: true,
    allowUnknownOutputs: true,
    disableScriptCheck: true,
  });
  const payloads = [];
  for (let index = 0; index < transaction.inputsLength; index += 1) {
    const witness = (transaction.getInput(index).finalScriptWitness ?? []).map((item) => Uint8Array.from(item));
    const payload = inlineCarrierPayloadOfWitness(witness);
    if (payload && payload.length <= MARKET_PAYLOAD_MAX_BYTES) payloads.push(Buffer.from(payload));
  }
  if (payloads.length === 0) return null;
  const outputs = Array.from({ length: transaction.outputsLength }, (unused, index) => {
    const output = transaction.getOutput(index);
    return { sats: output.amount, scriptHex: Buffer.from(output.script).toString("hex") };
  });
  return { payloads, outputs, proven: [] };
}

function claimedNullifiers(payload) {
  const proof = { TRANSFER: payload, LIST: payload.listingProof, STAKE: payload.stakeProof }[payload.type];
  return (proof?.nullifiers ?? []).map(String);
}

/**
 * verifiers: { TRANSFER, LIST, STAKE } => async (payload) => { valid, nullifiers }. A payload counts as a spend only if
 * its proof verifies and binds the transaction's outputs: anyone can write a seen nullifier into a worthless payload,
 * and that must not stop the note's owner from relaying.
 */
export function createRelaySpendGuard({
  rpc,
  follower,
  verifiers,
  timeoutMilliseconds = RELAY_SPEND_CHECK_TIMEOUT_MILLISECONDS,
  log = (message) => process.stderr.write(`${message}\n`),
}) {
  if (typeof rpc?.call !== "function" || typeof follower?.read !== "function") {
    throw new TypeError("relay spend guard requires a bitcoind RPC client and a chain follower");
  }
  // Every mempool transaction seen: txid -> null, or { payloads, outputs, proven } when it carries ZSAT payloads;
  // proven[i] is the promise of the nullifiers payload i spends, once something asked for it.
  const seen = new Map();
  let completedScans = 0;
  let running = null;
  let queued = null;
  let failureLogged = false;

  async function fetchTransaction(txid) {
    let rawTxHex;
    try {
      rawTxHex = await rpc.call("getrawtransaction", [txid]);
    } catch (error) {
      // It left the mempool after the listing. If a block took it, the tip check after the scan covers it.
      if (error?.code === RPC_INVALID_ADDRESS_OR_KEY) return;
      throw error;
    }
    let entry = null;
    try {
      entry = carrierPayloadsOf(rawTxHex);
    } catch (error) {
      log(`zerosats relay: mempool transaction ${txid} not readable, ignored: ${error.message}`);
    }
    seen.set(txid, entry);
  }

  async function scan() {
    const txids = await rpc.call("getrawmempool", []);
    if (!Array.isArray(txids)) throw new TypeError("getrawmempool did not return a list");
    const present = new Set(txids);
    for (const txid of seen.keys()) if (!present.has(txid)) seen.delete(txid);
    const unseen = txids.filter((txid) => !seen.has(txid));
    const worker = async () => {
      while (unseen.length > 0) await fetchTransaction(unseen.pop());
    };
    await Promise.all(Array.from({ length: FETCH_CONCURRENCY }, worker));
    completedScans += 1;
  }

  function startScan() {
    running = scan().finally(() => {
      running = null;
    });
    return running;
  }

  // A scan that starts after this call. Callers arriving during one scan share the next.
  function freshScan() {
    if (!running) return startScan();
    queued ??= running
      .catch(() => {})
      .then(() => {
        queued = null;
        return startScan();
      });
    return queued;
  }

  async function followerAtTip() {
    const bestHash = await rpc.call("getbestblockhash", []);
    const local = await follower.read(({ height, blockRecords }) => blockRecords.get(height)?.hash ?? null);
    return local === bestHash;
  }

  // Waits for the node's own poll to apply the block bitcoind already has: a transaction that left the mempool for that
  // block is in neither list until then.
  async function reachTip(deadline) {
    while (!(await followerAtTip())) {
      if (Date.now() >= deadline) throw new Error("the node has not applied bitcoind's newest block");
      await new Promise((resolve) => setTimeout(resolve, TIP_POLL_MILLISECONDS));
    }
  }

  // The nullifiers a payload provably spends, worked out once per mempool transaction: decoding a payload made to be
  // expensive must not be repeatable by asking for quotes.
  async function provenNullifiers(payloadBytes, outputs) {
    let payload;
    try {
      payload = decodeZsatPayload(payloadBytes);
    } catch {
      // Replay rejects an undecodable payload too, so it spends nothing.
      return [];
    }
    const claimed = claimedNullifiers(payload);
    if (claimed.length === 0 || !payloadHbodyMatches(payload, outputs)) return [];
    const verdict = await verifiers[payload.type](payload);
    return verdict?.valid === true ? claimed : [];
  }

  async function mempoolSpender(nullifiers, ownRevealTxid) {
    const patterns = nullifiers.map((nullifier) => Buffer.from(fieldBytes(nullifier)));
    for (const [txid, entry] of seen) {
      if (entry === null || txid === ownRevealTxid) continue;
      for (const [index, payloadBytes] of entry.payloads.entries()) {
        // The 32 canonical bytes are in every payload that spends the note; only such a payload is decoded and verified.
        if (!patterns.some((pattern) => payloadBytes.includes(pattern))) continue;
        entry.proven[index] ??= provenNullifiers(payloadBytes, entry.outputs);
        const proven = await entry.proven[index];
        if (proven.some((nullifier) => nullifiers.includes(nullifier))) return txid;
      }
    }
    return null;
  }

  async function findSpend({ nullifiers, ownRevealTxid }) {
    const spentOnChain = await follower.read(({ ledger }) =>
      nullifiers.some((nullifier) => ledger.spentNullifiers.has(String(nullifier))),
    );
    if (spentOnChain)
      return { code: "NULLIFIER_ALREADY_SPENT", message: "a note of this transaction is already spent" };
    const txid = await mempoolSpender(nullifiers, ownRevealTxid);
    if (txid === null) return null;
    return {
      code: "NULLIFIER_ALREADY_SPENT",
      message: `a note of this transaction is already spent by unconfirmed transaction ${txid}`,
    };
  }

  async function freshCheck(query, deadline) {
    await freshScan();
    // The order matters: a spend that was in the mempool before the scan is either listed by it or in a block by now.
    await reachTip(deadline);
    return findSpend(query);
  }

  async function withTimeout(promise) {
    let timer;
    const timeout = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("the mempool scan did not finish in time")), timeoutMilliseconds);
    });
    try {
      return await Promise.race([promise, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  return Object.freeze({
    /** The node's poll keeps the list current, so a submission only fetches the newest transactions. Never rejects. */
    async refresh() {
      if (running) return;
      try {
        await startScan();
        if (failureLogged) log("zerosats relay: mempool scan recovered");
        failureLogged = false;
      } catch (error) {
        if (!failureLogged) log(`zerosats relay: mempool scan failed, retrying: ${error.message}`);
        failureLogged = true;
      }
    },
    /**
     * { code, message } when another transaction spends one of the nullifiers, otherwise null. Throws NODE_SYNCING (the
     * wallet then knows nothing was signed) when the answer cannot be given: no check means no payment. waitForTip:
     * false is for callers inside the node's own poll, which is what applies the newest block.
     */
    async findSpendConflict({ nullifiers, fresh, ownRevealTxid = null, waitForTip = true }) {
      const query = { nullifiers: nullifiers.map(String), ownRevealTxid };
      if (!fresh) {
        if (completedScans === 0) throw relayError("NODE_SYNCING", "the relay is still reading this node's mempool");
        return findSpend(query);
      }
      try {
        return await withTimeout(freshCheck(query, waitForTip ? Date.now() + timeoutMilliseconds : 0));
      } catch (error) {
        log(`zerosats relay: note check before signing failed: ${error.message}`);
        throw relayError("NODE_SYNCING", "the relay cannot check this transaction's notes right now");
      }
    },
  });
}
