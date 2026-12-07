const ROOT_FIELDS = [
  "height",
  "hash",
  "stateRoot",
  "stateRootGroupRoots",
  "firstLeafIndex",
  "frontier",
  "previousNoteRoot",
  "leafCount",
  "leaves",
  "noteRoot",
];
const IDENTIFICATION_FIELDS = [
  "payloads",
  "newCommitments",
  "payloadDecodeFailureCount",
  "refunds",
  "nullifiers",
  "mints",
  "claims",
  "notes",
];
const NOTE_SCAN_FIELDS = [...ROOT_FIELDS, ...IDENTIFICATION_FIELDS];
const SOURCE_DATA_FIELDS = [
  "role",
  "listingTxid",
  "lotIndex",
  "buyerPk",
  "buyerKeyIndex",
  "valueAtomic",
  "unstakeRefundPk",
  "stakeAtomic",
  "sellerRefundPk",
  "sellerRefundViewPkHex",
  "sellerRecognitionCiphertextHex",
  "shareTableAtomic",
];

// Display-only sourceData fields: never compared between nodes and never used to recognize a note.
const DISPLAY_SOURCE_DATA_FIELDS = ["unitPriceSats"];
const CANONICAL_DECIMAL = /^(0|[1-9][0-9]*)$/;

/**
 * Copies display-only sourceData fields onto the agreed (normalized) blocks. A value is kept only when every scanned
 * node reports the same canonical decimal string for that record; a disagreement or a node without the field (an older
 * node) leaves it out. With one node, that node's value is kept. The values remain untrusted display metadata.
 */
export function attachAgreedDisplaySourceData(agreedBlocks, scannedBlocksByNode) {
  return agreedBlocks.map((block, blockIndex) => {
    if (!Array.isArray(block.newCommitments)) return block;
    const newCommitments = block.newCommitments.map((record, recordIndex) => {
      if (record.sourceData === undefined) return record;
      const display = {};
      for (const field of DISPLAY_SOURCE_DATA_FIELDS) {
        const values = scannedBlocksByNode.map(
          (blocks) => blocks[blockIndex]?.newCommitments?.[recordIndex]?.sourceData?.[field],
        );
        const first = values[0];
        if (typeof first === "string" && CANONICAL_DECIMAL.test(first) && values.every((value) => value === first)) {
          display[field] = first;
        }
      }
      return Object.keys(display).length === 0
        ? record
        : { ...record, sourceData: { ...record.sourceData, ...display } };
    });
    return { ...block, newCommitments };
  });
}

// scan-integrity-v2 M-S2: all public scan facts share this root/identification classification in wallet and node API.
export function compareNoteScanBlocks(referenceBlocks, peerBlocks, makeError) {
  if (!Array.isArray(referenceBlocks) || !Array.isArray(peerBlocks) || referenceBlocks.length !== peerBlocks.length) {
    throw makeError("NOTE_SCAN_ROOT_MISMATCH");
  }
  for (let index = 0; index < referenceBlocks.length; index += 1) {
    const reference = referenceBlocks[index];
    const peer = peerBlocks[index];
    if (canonicalFields(reference, ROOT_FIELDS) !== canonicalFields(peer, ROOT_FIELDS)) {
      throw makeError("NOTE_SCAN_ROOT_MISMATCH");
    }
    if (canonicalFields(reference, IDENTIFICATION_FIELDS) !== canonicalFields(peer, IDENTIFICATION_FIELDS)) {
      throw makeError("NOTE_SCAN_IDENTIFICATION_MISMATCH");
    }
  }
}

export function normalizeNoteScanBlocks(blocks) {
  if (!Array.isArray(blocks)) return blocks;
  return blocks.map((block) => {
    const normalized = {};
    for (const field of NOTE_SCAN_FIELDS) {
      if (Object.hasOwn(block ?? {}, field)) normalized[field] = normalizeField(field, block[field]);
    }
    return normalized;
  });
}

function canonicalFields(value, fields) {
  const knownFields = {};
  for (const field of fields) knownFields[field] = normalizeField(field, value?.[field]);
  return JSON.stringify(knownFields);
}

function normalizeField(field, value) {
  if (field === "stateRootGroupRoots") return canonicalValue(value);
  if (field === "payloads") return normalizeRecords(value, ["txid", "txIndex", "payloadHex"]);
  if (field === "newCommitments") {
    return Array.isArray(value)
      ? value.map((record) => ({
          ...selectFields(record, [
            "leafIndex",
            "commitment",
            "txid",
            "type",
            "ciphertextHex",
            "payloadDecodeFailure",
            "txIndex",
          ]),
          ...(record?.sourceData === undefined
            ? {}
            : { sourceData: selectFields(record.sourceData, SOURCE_DATA_FIELDS) }),
        }))
      : canonicalValue(value);
  }
  if (field === "refunds") return normalizeRecords(value, ["listingTxid", "lotIndex", "spendingTxid", "commitment"]);
  if (field === "mints") {
    return normalizeRecords(value, [
      "txid",
      "buyerPk",
      "rewardOwnerPk",
      "rewardRole",
      "rewardValueAtomic",
      "rewardCredits",
      "shares",
      "stage",
      "totalPriceSats",
      "allocatedAtomic",
      "entitlementIds",
    ]);
  }
  if (field === "claims") {
    return Array.isArray(value)
      ? value.map((record) => ({
          ...selectFields(record, ["txid", "entitlementIds"]),
          ...(record?.note === undefined
            ? {}
            : {
                note: selectFields(record.note, [
                  "assetId",
                  "ownerPk",
                  "buyerKeyIndex",
                  "commitment",
                  "rho",
                  "valueAtomic",
                  "credits",
                ]),
              }),
        }))
      : canonicalValue(value);
  }
  if (field === "notes") {
    return normalizeRecords(value, ["ciphertextHex", "commitment", "ownerPk", "assetId", "kind", "txid"]);
  }
  return canonicalValue(value);
}

function normalizeRecords(value, fields) {
  return Array.isArray(value) ? value.map((record) => selectFields(record, fields)) : canonicalValue(value);
}

function selectFields(value, fields) {
  const selected = {};
  for (const field of fields) {
    if (Object.hasOwn(value ?? {}, field)) selected[field] = canonicalValue(value[field]);
  }
  return selected;
}

function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (!value || typeof value !== "object") return value ?? null;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonicalValue(value[key])]),
  );
}
