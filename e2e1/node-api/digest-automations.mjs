// M6 (design 4.3, CTO decision 2026-12-01): which stakes a node signs DIGESTs for.
// A STAKE names any nodeSignPk its sender likes, so a stranger can stake with this node's public key and his own
// payout address: if the node signed for every matching stake, it would keep his stake valid and pay his DIGEST fees.
// So by default the node serves only the earliest active stake with its key, exactly as before (one automation, one
// state file). ZSAT_NODE_STAKE_TXID lists the stakes to serve instead, at most MAX_SERVED_STAKES: one automation and
// one state file per listed stake. A listed stake that is not an active stake of this key is logged and skipped.
// Every listed stake carries the configured upgrade signal, and each pays fees under the same caps.
import { readFile, readdir, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

export const MAX_SERVED_STAKES = 8;
const TXID_PATTERN = /^[0-9a-f]{64}$/;

/** ZSAT_NODE_STAKE_TXID: null when unset or empty, else the listed txids (comma separated, lowercase, unique). */
export function parseServedStakeTxids(value) {
  if (value === undefined || value === null || String(value).trim() === "") return null;
  const txids = String(value)
    .split(",")
    .map((entry) => entry.trim().toLowerCase());
  if (txids.some((txid) => !TXID_PATTERN.test(txid))) {
    throw new TypeError("ZSAT_NODE_STAKE_TXID must be comma-separated 64-hex stake txids");
  }
  if (new Set(txids).size !== txids.length) throw new TypeError("ZSAT_NODE_STAKE_TXID lists a stake twice");
  if (txids.length > MAX_SERVED_STAKES) {
    throw new TypeError(`ZSAT_NODE_STAKE_TXID lists more than ${MAX_SERVED_STAKES} stakes`);
  }
  return txids;
}

/** The state file of a listed stake other than the one that keeps the configured file: <name>-<txid>.json beside it. */
export function stakeStateFile(baseStateFile, stakeTxid) {
  const name = basename(baseStateFile);
  const stem = name.endsWith(".json") ? name.slice(0, -".json".length) : name;
  return join(dirname(baseStateFile), `${stem}-${stakeTxid}.json`);
}

/**
 * Removes the configured state file and every listed stake's: a saved DIGEST carries a state root of the ledger it was
 * signed with. One that was broadcast may still confirm.
 */
export async function discardDigestStateFiles(baseStateFile) {
  const directory = dirname(baseStateFile);
  const prefix = basename(stakeStateFile(baseStateFile, "")).slice(0, -".json".length);
  const isStateFile = (name) =>
    name === basename(baseStateFile) ||
    (name.startsWith(prefix) && /^[0-9a-f]{64}\.json$/.test(name.slice(prefix.length)));
  let names;
  try {
    names = await readdir(directory);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  for (const name of names.filter(isStateFile)) await rm(join(directory, name));
}

// The stake the existing state file belongs to: the one its pending or accepted DIGEST names, if any.
async function stateFileStake(baseStateFile, read) {
  try {
    const stored = JSON.parse(await read(baseStateFile, "utf8"));
    const txid = stored?.pending?.stakeTxid ?? stored?.accepted?.stakeTxid ?? null;
    return typeof txid === "string" && TXID_PATTERN.test(txid) ? txid : null;
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Map stakeTxid -> state file (or null without a configured file). The configured file stays with the stake it
 * already records when that stake is listed; when it records no stake (absent, empty) it goes to the first listed
 * stake. When it records a stake that is not listed (a stranger's stake the node served before the list was set),
 * no listed stake gets it (Fable review 18 H-1): it is left as it is and every listed stake gets its own file.
 */
export async function assignStakeStateFiles(baseStateFile, stakeTxids, { read = readFile } = {}) {
  const files = new Map();
  if (!baseStateFile) {
    for (const txid of stakeTxids) files.set(txid, null);
    return files;
  }
  const recorded = await stateFileStake(baseStateFile, read);
  const owner = recorded === null ? stakeTxids[0] : stakeTxids.includes(recorded) ? recorded : null;
  for (const txid of stakeTxids) files.set(txid, txid === owner ? baseStateFile : stakeStateFile(baseStateFile, txid));
  return files;
}

/**
 * One automation per listed stake behind the single-automation interface main.mjs uses. Polls run one after another
 * (one relay wallet), and one stake's failure is recorded on it without stopping the others. `status` is the primary
 * stake's (the one with the configured state file) plus `servedStakes`, every listed stake's status.
 */
export function combineDigestAutomations(entries, { primaryStakeTxid, log = () => {} }) {
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > MAX_SERVED_STAKES) {
    throw new RangeError(`a node serves 1 to ${MAX_SERVED_STAKES} listed stakes`);
  }
  const primary = entries.find((entry) => entry.stakeTxid === primaryStakeTxid) ?? entries[0];
  return {
    async restore(options) {
      for (const { automation } of entries) await automation.restore(options);
    },
    async poll() {
      for (const { stakeTxid, automation } of entries) {
        try {
          await automation.poll();
        } catch (error) {
          automation.recordFailure(error);
          const code = typeof error?.code === "string" ? error.code : "DIGEST_RPC_ERROR";
          log(`poll failed for listed STAKE ${stakeTxid} code=${code}; retrying next poll`);
        }
      }
    },
    recordFailure(error) {
      primary.automation.recordFailure(error);
    },
    setUnavailable(reason) {
      for (const { automation } of entries) automation.setUnavailable(reason);
    },
    get status() {
      return {
        ...primary.automation.status,
        servedStakes: entries.map(({ stakeTxid, automation }) => ({
          ...automation.status,
          listedStakeTxid: stakeTxid,
        })),
      };
    },
  };
}
