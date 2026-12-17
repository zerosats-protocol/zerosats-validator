// On a staged network, which phase two opening height this node last followed the chain with, and how far. The height
// is in no state root, so a node whose release brings another one could not see that its ledger differs from the other
// nodes': blocks it has already processed were judged by the old height. Such a node refuses to start. The operator of
// a node that was upgraded late sets ZSAT_REPLAY_FOR_OPENING_HEIGHT to the new height. A node keeps no ledger between
// runs and always replays from the mint start, so the release then is that replay: until it is complete the record
// keeps the old height, and the node serves nothing but /status and signs nothing.
import { readFile } from "node:fs/promises";
import { writeFileAtomically } from "./atomic-file-write.mjs";

const RECORD_VERSION = 1;
const RECORD_FIELDS = ["highestProcessedHeight", "network", "openingHeight", "version"];

export const OPENING_HEIGHT_REPLAY_REASON =
  "replaying from the mint start because the phase two opening height changed";

const isHeight = (value, minimum) => Number.isSafeInteger(value) && value >= minimum;
const named = (openingHeight) => (openingHeight === null ? "none" : String(openingHeight));

function refusal(code, message) {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

function parseRecord(text, { filePath, network }) {
  const damaged = (reason) =>
    refusal(
      "OPENING_HEIGHT_RECORD_INVALID",
      `${filePath} ${reason}. The node does not start as if it were new. Check that this is the ` +
        "right release, then delete the file: the node discards its saved DIGEST state and replays, as without a " +
        "record. An older copy of the file may name too low a block; do not restore one",
    );
  let record;
  try {
    record = JSON.parse(text);
  } catch {
    throw damaged("is not valid JSON");
  }
  const fields = record !== null && typeof record === "object" ? Object.keys(record).sort() : [];
  if (fields.join() !== RECORD_FIELDS.join()) throw damaged(`must have exactly the fields ${RECORD_FIELDS.join(", ")}`);
  if (record.version !== RECORD_VERSION) throw damaged(`has version ${record.version}, not ${RECORD_VERSION}`);
  if (record.network !== network) throw damaged(`is for ${record.network}, not ${network}`);
  if (record.openingHeight !== null && !isHeight(record.openingHeight, 1))
    throw damaged("has a malformed openingHeight");
  if (!isHeight(record.highestProcessedHeight, 0)) throw damaged("has a malformed highestProcessedHeight");
  return record;
}

async function readRecord(options) {
  let text;
  try {
    text = await readFile(options.filePath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  return parseRecord(text, options);
}

/** ZSAT_REPLAY_FOR_OPENING_HEIGHT: null when unset or empty. */
export function parseReplayForOpeningHeight(value) {
  if (value === undefined || value === "") return null;
  if (!/^[1-9][0-9]{0,14}$/.test(value)) {
    throw new TypeError("ZSAT_REPLAY_FOR_OPENING_HEIGHT must be the phase two opening height this release has");
  }
  return Number(value);
}

/**
 * Checks this release's `openingHeight` against the record, before anything else of the node's state is opened.
 * Returns `isNew`, whether there was no record: a new node, or one whose record was deleted or left behind;
 * `replaying`, the { from, to } heights while a released replay is not complete (else null); and
 * `recordProcessed(height)`, which is called when the startup replay has reached `height` and before every later block.
 */
export async function openOpeningHeightRecord({ filePath, network, openingHeight, replayFor = null, fs, log }) {
  if (replayFor !== null && replayFor !== openingHeight) {
    throw refusal(
      "OPENING_HEIGHT_REPLAY_REFUSED",
      `ZSAT_REPLAY_FOR_OPENING_HEIGHT is ${replayFor}, but this release opens phase two at ${named(openingHeight)}`,
    );
  }
  let record = await readRecord({ filePath, network });
  const isChanged = record !== null && record.openingHeight !== openingHeight;
  const firstAffected = isChanged ? Math.min(record.openingHeight ?? Infinity, openingHeight ?? Infinity) : Infinity;
  const isReached = record !== null && firstAffected <= record.highestProcessedHeight;
  if (isReached && replayFor === null) {
    throw refusal(
      "OPENING_HEIGHT_CHANGED",
      `this node processed blocks up to ${record.highestProcessedHeight} with phase two opening at ` +
        `${named(record.openingHeight)}, and this release opens it at ${named(openingHeight)}: from block ` +
        `${firstAffected} on its results may differ from the other nodes'. ` +
        (openingHeight === null
          ? "A height that has been reached cannot be taken back; check that this is the right release"
          : `Check that this is the right release, then set ZSAT_REPLAY_FOR_OPENING_HEIGHT=${openingHeight} to replay`),
    );
  }
  let replaying = isReached ? { from: record.openingHeight, to: openingHeight } : null;
  if (replaying) log(`${OPENING_HEIGHT_REPLAY_REASON} from ${named(replaying.from)} to ${named(replaying.to)}`);
  return {
    isNew: record === null,
    get replaying() {
      return replaying;
    },
    async recordProcessed(height) {
      // After a released replay the old highest block says nothing about blocks processed with the new height.
      const before = replaying ? 0 : (record?.highestProcessedHeight ?? 0);
      const next = {
        version: RECORD_VERSION,
        network,
        openingHeight,
        highestProcessedHeight: Math.max(before, height),
      };
      if (JSON.stringify(next) === JSON.stringify(record)) return;
      await writeFileAtomically(fs, filePath, `${JSON.stringify(next)}\n`);
      record = next;
      if (replaying) log(`replay for the phase two opening height ${named(openingHeight)} is complete`);
      replaying = null;
    },
  };
}
