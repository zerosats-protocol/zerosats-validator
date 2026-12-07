import * as fs from "node:fs/promises";
import { writeFileAtomically } from "./atomic-file-write.mjs";

// fsOperations defaults to node:fs/promises; it is a parameter so the write order can be observed.
export function createRelayQuoteJournal(filePath, { fsOperations = fs } = {}) {
  if (typeof filePath !== "string" || filePath.length === 0) {
    throw new TypeError("relay quote journal path is required");
  }
  return Object.freeze({
    async load() {
      let contents;
      try {
        contents = await fs.readFile(filePath, "utf8");
      } catch (error) {
        if (error?.code === "ENOENT") {
          return { version: 1, quotes: [], pendingNullifiers: [], advanceLedger: [] };
        }
        throw error;
      }
      const fileInfo = await fs.stat(filePath);
      if ((fileInfo.mode & 0o077) !== 0) throw new Error("relay quote journal permissions must be 0600");
      const value = JSON.parse(contents);
      if (
        value?.version !== 1 ||
        !Array.isArray(value.quotes) ||
        !Array.isArray(value.pendingNullifiers) ||
        !Array.isArray(value.advanceLedger)
      ) {
        throw new TypeError("relay quote journal has an invalid version or quote list");
      }
      return value;
    },
    // The journal is the write-ahead record of quote reservations and cancellations (cancelQuote writes "cancelling"
    // before it unlocks anything), so a save must be on disk before the caller acts on it: the new contents are
    // synced before the rename and the directory after it.
    async save(value) {
      const contents = `${JSON.stringify({ version: 1, ...value })}\n`;
      await writeFileAtomically(fsOperations, filePath, contents);
    },
  });
}
