// Saves the presignature store so a node restart does not lose sellers' anchor presignatures (ROADMAP "must finish
// before mainnet", coordinator 2026-11-10). A change marks the store dirty; a snapshot is written at most every
// PRESIGN_SNAPSHOT_INTERVAL_MILLISECONDS, atomically, and once more at shutdown. On startup the saved entries are only
// candidates: the store re-verifies each against the chain's lots and drops closed or invalid ones.
import { writeFileAtomically } from "./atomic-file-write.mjs";

export const PRESIGN_SNAPSHOT_INTERVAL_MILLISECONDS = 5_000;
export const PRESIGN_SNAPSHOT_VERSION = 1;

const TXID_PATTERN = /^[0-9a-f]{64}$/;

/** The saved entries of a snapshot file, or [] when it is absent. A malformed file is an error, never ignored. */
export function parsePresignSnapshot(text, { network }) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw Object.assign(new TypeError("presignature snapshot is not valid JSON"), { code: "PRESIGN_SNAPSHOT_INVALID" });
  }
  if (parsed?.version !== PRESIGN_SNAPSHOT_VERSION || parsed?.network !== network || !Array.isArray(parsed.presigs)) {
    throw Object.assign(new TypeError("presignature snapshot has another version or network"), {
      code: "PRESIGN_SNAPSHOT_INVALID",
    });
  }
  for (const entry of parsed.presigs) {
    if (
      !TXID_PATTERN.test(String(entry?.revealTxid)) ||
      !Number.isSafeInteger(entry?.lotIndex) ||
      entry.lotIndex < 0 ||
      typeof entry?.psbt !== "string"
    ) {
      throw Object.assign(new TypeError("presignature snapshot has a malformed entry"), {
        code: "PRESIGN_SNAPSHOT_INVALID",
      });
    }
  }
  return parsed.presigs;
}

/**
 * readEntries() returns the store's current entries. markDirty() schedules a snapshot; flush() writes one now if the
 * store changed since the last write. load() reads the saved entries (or [] when there is no file yet).
 */
export function createPresignPersistence({
  filePath,
  network,
  readEntries,
  fs,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  intervalMilliseconds = PRESIGN_SNAPSHOT_INTERVAL_MILLISECONDS,
  log = () => {},
}) {
  let dirty = false;
  let timer = null;
  // Writes wait until the saved entries are restored, so a new upload before then cannot overwrite them on disk.
  let writesEnabled = false;
  let writing = Promise.resolve();

  async function writeSnapshot() {
    dirty = false;
    const contents = `${JSON.stringify({ version: PRESIGN_SNAPSHOT_VERSION, network, presigs: readEntries() })}\n`;
    try {
      await writeFileAtomically(fs, filePath, contents);
    } catch (error) {
      // The store is still correct in memory; the next change or the shutdown flush tries again.
      dirty = true;
      log(`zerosats node: presignature snapshot failed: ${error?.message ?? error}`);
    }
  }

  function flush() {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
    writing = writing.then(() => (dirty && writesEnabled ? writeSnapshot() : undefined));
    return writing;
  }

  return {
    markDirty() {
      dirty = true;
      if (timer !== null || !writesEnabled) return;
      timer = setTimer(() => {
        timer = null;
        flush();
      }, intervalMilliseconds);
      timer?.unref?.();
    },
    flush,
    /** Called once the saved entries are restored (or given up on): from then on changes are written. */
    enableWrites() {
      writesEnabled = true;
      return flush();
    },
    async load() {
      let text;
      try {
        text = await fs.readFile(filePath, "utf8");
      } catch (error) {
        if (error?.code === "ENOENT") return [];
        throw error;
      }
      return parsePresignSnapshot(text, { network });
    },
  };
}
