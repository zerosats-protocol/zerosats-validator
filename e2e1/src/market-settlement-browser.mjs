import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { deriveRecognizedRefundNote, tryDecryptRefundRecognition } from "./note-scan-primitives.mjs";
import { scanEntry } from "./note-scan-entry.mjs";
import { compareNoteScanBlocks } from "./note-scan-agreement.mjs";
import { encodeZsatAddress } from "../../packages/zsat-core/src/encoding/address.mjs";
import { BUY_RHO_DOMAIN, UNSTAKE_RHO_DOMAIN } from "../../packages/zsat-core/src/params/consensus.mjs";
import { NOTE_CIPHERTEXT_HEX_LENGTH } from "../../packages/zsat-core/src/encoding/note-ciphertext.mjs";
import { deriveMarketNote } from "../../packages/zsat-core/src/rules/market-note.mjs";
import { deriveVoucherBuyRho } from "../../packages/zsat-core/src/rules/voucher-buy.mjs";
import {
  deriveBuyerSpendSecretFromSeed,
  deriveMintSpendSecretFromSeed,
  deriveVoucherBuySpendSecretFromSeed,
  deriveMintViewSecretFromSpendSecret,
  seedHexFromSignature,
} from "./market-key-derivation-browser.mjs";
import {
  BN254_SCALAR_MODULUS,
  MAX_REFUND_KEY_SCAN_RANGE,
  MAX_MINT_KEY_INDEX,
  MAX_BUYER_KEY_INDEX,
  MINT_KEY_SCAN_GAP_LIMIT,
  MAX_VIEW_KEY_SCAN_RANGE,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { CHANGE_VIEW_KEY_PURPOSES, VIEW_KEY_PURPOSES } from "./view-key-purposes.mjs";
export { seedHexFromSignature } from "./market-key-derivation-browser.mjs";

/** Initial committed note-scan cursor, immediately before the frozen MINT start block. */
export async function initialScanStart(network) {
  const { getMintStartHeight, NOTE_TREE_DEPTH } = await import("../../packages/zsat-core/src/params/consensus.mjs");
  const { noteTreeFrontierRoot } = await import("../../packages/zsat-core/src/rules/note-tree.mjs");
  const height = getMintStartHeight(network) - 1;
  const noteRoot = String(await noteTreeFrontierRoot({ leafCount: 0, frontier: Array(NOTE_TREE_DEPTH).fill(null) }));
  return { height, leafCount: 0, noteRoot };
}

export async function computeNullifier(note, spendSecret) {
  if (!note || note.rho === undefined) throw new TypeError("note.rho is required");
  const { deriveTransferNullifier } = await import("../../packages/zsat-core/src/rules/transfer-rho.mjs");
  return deriveTransferNullifier(spendSecret, note.rho);
}

export function applySpentNullifiers(notes, nullifiers) {
  if (!Array.isArray(notes) || !Array.isArray(nullifiers)) {
    throw new TypeError("notes and nullifiers must be arrays");
  }
  const spentNullifierSet = new Set(nullifiers.map(String));
  return notes.map((note) => {
    if (!isPlainObject(note)) throw new TypeError("notes entries must be objects");
    if (note.nullifier === undefined || note.spent === true) return { ...note };
    return spentNullifierSet.has(String(note.nullifier)) ? { ...note, spent: true } : { ...note };
  });
}

/** Drops pending entitlements an earlier scan window returned once a later window shows them claimed. */
export function applyClaimedEntitlements(pendingEntitlements, claimedEntitlementIds) {
  if (!Array.isArray(pendingEntitlements) || !Array.isArray(claimedEntitlementIds)) {
    throw new TypeError("pendingEntitlements and claimedEntitlementIds must be arrays");
  }
  const claimed = new Set(claimedEntitlementIds.map(String));
  return pendingEntitlements.filter(
    (entry) => !(Array.isArray(entry?.entitlementIds) && entry.entitlementIds.some((id) => claimed.has(String(id)))),
  );
}

export async function deriveBuyerOneTimeKeyFromSignature({ signatureBase64, keyIndex }) {
  const seedHex = await seedHexFromSignature(signatureBase64);
  return {
    ...(await deriveBuyerOneTimeKeyFromSeed({ seedHex, keyIndex })),
    seedHex,
  };
}

export async function deriveBuyerOneTimeKeyFromSeed({ seedHex, keyIndex }) {
  const { poseidonHash } = await import("../../packages/zsat-core/src/rules/note-primitives.mjs");
  const { buyerSpendSecret } = await deriveBuyerSpendSecretFromSeed({
    seedHex,
    keyIndex,
  });
  const buyerPk = await poseidonHash([buyerSpendSecret]);
  return {
    buyerKeyIndex: BigInt(keyIndex).toString(),
    buyerSpendSecret,
    buyerPk,
  };
}

export async function deriveMintOneTimeKeyFromSeed({ seedHex, keyIndex }) {
  const { poseidonHash } = await import("../../packages/zsat-core/src/rules/note-primitives.mjs");
  const { buyerSpendSecret } = await deriveMintSpendSecretFromSeed({
    seedHex,
    keyIndex,
  });
  const buyerViewSecretKeyHex = await deriveMintViewSecretFromSpendSecret({
    buyerSpendSecret,
  });
  const buyerPk = await poseidonHash([buyerSpendSecret]);
  return {
    buyerKeyIndex: BigInt(keyIndex).toString(),
    buyerSpendSecret,
    buyerPk,
    buyerViewSecretKeyHex,
  };
}

export async function deriveVoucherBuyOneTimeKeyFromSeed({ seedHex, keyIndex }) {
  const { poseidonHash } = await import("../../packages/zsat-core/src/rules/note-primitives.mjs");
  const { buyerSpendSecret } = await deriveVoucherBuySpendSecretFromSeed({
    seedHex,
    keyIndex,
  });
  const buyerPk = await poseidonHash([buyerSpendSecret]);
  return {
    buyerKeyIndex: BigInt(keyIndex).toString(),
    buyerSpendSecret,
    buyerPk,
  };
}

/** Determines whether a public stake refund identity belongs to a seed-derived wallet. */
export async function isOwnStake(stakeEntry, keys) {
  if (!isPlainObject(stakeEntry) || stakeEntry.unstakeRefundPk === undefined) return false;
  if (!isPlainObject(keys) || typeof keys.seedHex !== "string") {
    throw new TypeError("wallet keys must include seedHex");
  }
  const unstakeRefundPk = String(stakeEntry.unstakeRefundPk);
  if (!/^(0|[1-9][0-9]*)$/.test(unstakeRefundPk)) return false;
  const firstKeyIndex = keys.firstRefundKeyIndex ?? 1;
  const gapBound = firstKeyIndex + MAX_REFUND_KEY_SCAN_RANGE - 1;
  const knownBound = keys.lastRefundKeyIndex ?? firstKeyIndex - 1;
  const lastKeyIndex = knownBound > gapBound ? knownBound : gapBound;
  const { poseidonHash } = await import("../../packages/zsat-core/src/rules/note-primitives.mjs");
  const { deriveRefundSpendSecretFromSeed, validateViewKeyScanRange } = await import(
    "./market-key-derivation-primitives-browser.mjs"
  );
  const refundIdentityTable = await deriveRefundIdentityTable({
    seedHex: keys.seedHex,
    firstKeyIndex,
    lastKeyIndex,
    poseidonHash,
    deriveRefundSpendSecretFromSeed,
    validateViewKeyScanRange,
  });
  return refundIdentityTable.has(unstakeRefundPk);
}

// W8 second step: the identity's ownerPk = Poseidon(spendSecret) and its ZSAT address, after deriveSpendKeys.
export async function deriveSpendKeyIdentity({ spendSecret, viewPk, network }) {
  const { canonicalField, poseidonHash } = await import("../../packages/zsat-core/src/rules/note-primitives.mjs");
  const secret = canonicalField(spendSecret, "spendSecret");
  if (secret === 0n) throw new RangeError("spendSecret must be nonzero");
  const ownerPk = await poseidonHash([secret]);
  return { ownerPk, address: encodeZsatAddress({ network, ownerPk, viewPk }) };
}

// Scans locally projected ciphertext entries; view secrets stay in caller memory and never reach the node API.
/**
 * `unrecognizedCommitmentCount` counts leaves with no available recognition method; it cannot show whether a
 * wallet-owned encrypted note failed recognition and must not be treated as a scan completeness indicator.
 */
export async function scanNotesForViewKeys({
  blocks,
  viewKeys,
  ownerPk,
  refundPublicKeys = [],
  refundRhoDomain,
  knownListings = [],
  seedHex,
  firstRefundKeyIndex = 1,
  changeOwnerPk,
  changeViewKeyIndexes = [],
  spendKeys = [],
  nextMintKeyIndex = 0,
  claimedEntitlementIds: priorClaimedEntitlementIds = [],
  agreedNodeScans = [],
  requireCommittedRoots = true,
  expectedStart,
}) {
  if (!Array.isArray(blocks) || !Array.isArray(viewKeys)) throw new TypeError("blocks and viewKeys must be arrays");
  if (requireCommittedRoots !== true && requireCommittedRoots !== false) {
    throw new TypeError("requireCommittedRoots must be boolean");
  }
  if (blocks.some((block) => !isPlainObject(block))) {
    throw Object.assign(new Error("note scan contains a malformed block record"), {
      code: "NOTE_SCAN_ROOT_MISMATCH",
    });
  }
  if (blocks.some((block) => !Number.isSafeInteger(block.height) || block.height < 0)) {
    throw Object.assign(new Error("note scan contains an invalid block height"), {
      code: "NOTE_SCAN_ROOT_MISMATCH",
    });
  }
  if (
    !Array.isArray(knownListings) ||
    !Array.isArray(refundPublicKeys) ||
    !Array.isArray(changeViewKeyIndexes) ||
    !Array.isArray(spendKeys) ||
    !Array.isArray(priorClaimedEntitlementIds)
  ) {
    throw new TypeError(
      "knownListings, refundPublicKeys, changeViewKeyIndexes, spendKeys, and claimedEntitlementIds " + "must be arrays",
    );
  }
  if (!Number.isSafeInteger(nextMintKeyIndex) || nextMintKeyIndex < 0 || nextMintKeyIndex > MAX_MINT_KEY_INDEX) {
    throw new RangeError("nextMintKeyIndex is outside the supported mint key range");
  }
  const { REFUND_RHO_DOMAIN } = await import("../../packages/zsat-core/src/params/consensus.mjs");
  // The domain is a consensus constant; a caller value is only accepted when it is that constant.
  if (refundRhoDomain !== undefined && String(refundRhoDomain) !== REFUND_RHO_DOMAIN.toString()) {
    throw new RangeError("refundRhoDomain differs from the consensus REFUND_RHO_DOMAIN");
  }
  const effectiveRefundRhoDomain = REFUND_RHO_DOMAIN.toString();
  const { canonicalField, getPoseidon, poseidonHash } = await import(
    "../../packages/zsat-core/src/rules/note-primitives.mjs"
  );
  const { verifyStateRootV2NoteRoot, getStateRootV2GroupNames } = await import(
    "../../packages/zsat-core/src/state/state-root-v2.mjs"
  );
  const { appendNoteTreeLeaves, noteTreeFrontierRoot } = await import(
    "../../packages/zsat-core/src/rules/note-tree.mjs"
  );
  const { NOTE_TREE_DEPTH } = await import("../../packages/zsat-core/src/params/consensus.mjs");
  const { computeNoteCommitment } = await import("../../packages/zsat-core/src/rules/note-commitment.mjs");
  const { deriveOperationalViewSecretFromSeed, deriveRefundSpendSecretFromSeed, validateViewKeyScanRange } =
    await import("./market-key-derivation-primitives-browser.mjs");
  const { decodeZsatPayloadBrowser } = await import("./market-payload-browser.mjs");
  const poseidon = await getPoseidon();
  const notes = [];
  let noteTree = null;
  let lastCommittedNoteRoot = null;
  let lastVerifiedHeight = null;
  const listings = new Map(knownListings.map((listing) => [String(listing.listingTxid).toLowerCase(), listing]));
  const knownRefundPublicKeys = new Set(refundPublicKeys.map(String));
  if (!Array.isArray(agreedNodeScans)) throw new TypeError("agreedNodeScans must be an array");
  if (agreedNodeScans.length > 0) assertAgreedNodeScans(blocks, agreedNodeScans);
  if (requireCommittedRoots && blocks.length > 0 && expectedStart === undefined) {
    throw Object.assign(new Error("note scan page start is not anchored; use initialScanStart(network)"), {
      code: "NOTE_SCAN_PAGE_DISCONTINUITY",
    });
  }
  if (
    requireCommittedRoots &&
    blocks.some(
      (block) =>
        block?.noteRoot === undefined ||
        block?.stateRoot === undefined ||
        block?.hash === undefined ||
        block?.stateRootGroupRoots === undefined ||
        block?.frontier === undefined ||
        block?.previousNoteRoot === undefined,
    )
  ) {
    throw Object.assign(new Error("note scan is missing a block noteRoot"), {
      code: "NOTE_SCAN_ROOT_MISMATCH",
    });
  }
  if (blocks.length > 0 && (requireCommittedRoots || expectedStart !== undefined)) {
    const firstBlock = blocks[0];
    if (
      expectedStart !== undefined &&
      (expectedStart === null ||
        typeof expectedStart !== "object" ||
        Array.isArray(expectedStart) ||
        !Number.isSafeInteger(expectedStart.height) ||
        expectedStart.height < -1 ||
        !Number.isSafeInteger(expectedStart.leafCount) ||
        expectedStart.leafCount < 0 ||
        (expectedStart.height === -1 && expectedStart.leafCount !== 0) ||
        typeof expectedStart.noteRoot !== "string" ||
        !/^(0|[1-9][0-9]*)$/.test(expectedStart.noteRoot) ||
        BigInt(expectedStart.noteRoot) >= BN254_SCALAR_MODULUS)
    ) {
      throw Object.assign(new Error("expectedStart cursor is malformed"), {
        code: "NOTE_SCAN_PAGE_DISCONTINUITY",
      });
    }
    if (
      expectedStart !== undefined &&
      (firstBlock.height !== expectedStart.height + 1 ||
        firstBlock.firstLeafIndex !== expectedStart.leafCount ||
        String(firstBlock.previousNoteRoot) !== String(expectedStart.noteRoot))
    ) {
      throw Object.assign(new Error("note scan page does not continue expected start"), {
        code: "NOTE_SCAN_PAGE_DISCONTINUITY",
      });
    }
  }
  const warnings = [];
  let unrecognizedCommitmentCount = 0;
  const unrecognizedCommitmentLeafIndexes = [];
  let hasCommitmentRecords = false;
  const seenCommitments = new Set();
  const keys = viewKeys.map((key) => ({ ...key, source: "view" }));
  if (changeViewKeyIndexes.length > MAX_VIEW_KEY_SCAN_RANGE) {
    throw new RangeError(`change view key scan exceeds ${MAX_VIEW_KEY_SCAN_RANGE} indexes`);
  }
  const seenViewKeys = new Set(
    keys
      .filter((key) => Number.isSafeInteger(key.index) && typeof key.secretHex === "string")
      .map((key) => `${key.index}:${key.secretHex.toLowerCase()}`),
  );
  const uniqueChangeViewKeyIndexes = new Set(changeViewKeyIndexes);
  for (const keyIndex of uniqueChangeViewKeyIndexes) {
    validateViewKeyScanRange(keyIndex, keyIndex, "change view key scan");
  }
  if (seedHex !== undefined) {
    for (const keyIndex of uniqueChangeViewKeyIndexes) {
      for (const purpose of CHANGE_VIEW_KEY_PURPOSES) {
        const secretHex = deriveOperationalViewSecretFromSeed({
          seedHex,
          keyIndex,
          purpose,
        });
        const keyIdentity = `${keyIndex}:${secretHex.toLowerCase()}`;
        if (seenViewKeys.has(keyIdentity)) continue;
        keys.push({ index: keyIndex, secretHex, source: "change" });
        seenViewKeys.add(keyIdentity);
      }
    }
  }
  const spentNullifiers = blocks.flatMap((block) =>
    Array.isArray(block?.nullifiers) ? block.nullifiers.map(String) : [],
  );
  const spentNullifierSet = new Set(spentNullifiers);
  const mintRecords = blocks.flatMap((block) =>
    Array.isArray(block?.mints)
      ? block.mints.filter((mint) => isPlainObject(mint) && typeof mint.buyerPk === "string")
      : [],
  );
  const claimedEntitlementIds = new Set([
    ...priorClaimedEntitlementIds,
    ...blocks.flatMap((block) =>
      (Array.isArray(block?.claims) ? block.claims : [])
        .filter((claim) => isPlainObject(claim) && Array.isArray(claim.entitlementIds))
        .flatMap((claim) => claim.entitlementIds.filter((id) => typeof id === "string")),
    ),
  ]);
  const spendSecretsByOwner = new Map();
  const mintKeysByIndex = new Map();
  let highestNewMintKeyIndex = null;
  const mintOwnerSet = new Set(mintRecords.map((mint) => String(mint.buyerPk)));
  async function deriveMintKeyAt(keyIndex) {
    if (!mintKeysByIndex.has(keyIndex)) {
      mintKeysByIndex.set(keyIndex, await deriveMintOneTimeKeyFromSeed({ seedHex, keyIndex }));
    }
    return mintKeysByIndex.get(keyIndex);
  }
  if (seedHex !== undefined && mintRecords.length > 0) {
    let misses = 0;
    for (
      let keyIndex = nextMintKeyIndex;
      misses < MINT_KEY_SCAN_GAP_LIMIT && keyIndex <= MAX_MINT_KEY_INDEX;
      keyIndex += 1
    ) {
      const key = await deriveMintKeyAt(keyIndex);
      if (mintOwnerSet.has(String(key.buyerPk))) {
        spendSecretsByOwner.set(String(key.buyerPk), key.buyerSpendSecret);
        highestNewMintKeyIndex =
          highestNewMintKeyIndex === null || keyIndex > highestNewMintKeyIndex ? keyIndex : highestNewMintKeyIndex;
        misses = 0;
      } else {
        misses += 1;
      }
    }
  }
  const matchingMintKeys = [...mintKeysByIndex.entries()]
    .filter(([, key]) => mintOwnerSet.has(String(key.buyerPk)))
    .map(([keyIndex, key]) => ({ keyIndex, ...key }))
    .sort((left, right) => left.keyIndex - right.keyIndex);
  // Seed refund identities are scanned with a gap limit: MAX_REFUND_KEY_SCAN_RANGE indexes past the highest one any
  // listing used. They are kept apart from the caller's view keys, so a caller key at the same index never hides one.
  const refundIdentityIndexByPublicKey = new Map();
  let refundIdentitiesThrough = firstRefundKeyIndex - 1;
  async function deriveRefundIdentitiesThrough(lastIndex) {
    while (seedHex !== undefined && refundIdentitiesThrough < lastIndex) {
      const firstKeyIndex = refundIdentitiesThrough + 1;
      const refundIdentities = await deriveRefundIdentityTable({
        seedHex,
        firstKeyIndex,
        lastKeyIndex: lastIndex,
        poseidonHash,
        deriveRefundSpendSecretFromSeed,
        validateViewKeyScanRange,
      });
      for (const [refundPublicKey, identity] of refundIdentities) {
        spendSecretsByOwner.set(refundPublicKey, identity.refundSpendSecret);
        const viewSecretHex = deriveOperationalViewSecretFromSeed({
          seedHex,
          keyIndex: identity.keyIndex,
          purpose: VIEW_KEY_PURPOSES.refundScan,
        });
        const keyIdentity = `${identity.keyIndex}:${viewSecretHex.toLowerCase()}`;
        if (!seenViewKeys.has(keyIdentity)) {
          keys.push({
            index: identity.keyIndex,
            secretHex: viewSecretHex,
            source: "refund",
          });
          seenViewKeys.add(keyIdentity);
        }
        knownRefundPublicKeys.add(refundPublicKey);
        refundIdentityIndexByPublicKey.set(refundPublicKey, identity.keyIndex);
      }
      refundIdentitiesThrough = lastIndex;
    }
  }
  await deriveRefundIdentitiesThrough(firstRefundKeyIndex + MAX_REFUND_KEY_SCAN_RANGE - 1);
  if (seedHex !== undefined && ownerPk !== undefined) {
    const { deriveWalletIdentitySpendSecret } = await import("./market-key-derivation-primitives-browser.mjs");
    const { spendSecret } = await deriveWalletIdentitySpendSecret({ seedHex });
    const derivedOwnerPk = String(await poseidonHash([spendSecret]));
    if (derivedOwnerPk !== String(ownerPk)) throw new RangeError("ownerPk does not match seed identity");
    spendSecretsByOwner.set(String(ownerPk), spendSecret);
  }
  async function addVerifiedCallerSpendKey(ownerPkValue, spendSecretValue) {
    const ownerPkString = String(ownerPkValue);
    try {
      const derivedOwnerPk = String(await poseidonHash([spendSecretValue]));
      if (derivedOwnerPk !== ownerPkString) {
        warnings.push({ reason: "SPEND_KEY_OWNER_MISMATCH" });
        return;
      }
      // A verified seed or earlier key for this owner is never replaced by a later caller key.
      if (spendSecretsByOwner.has(ownerPkString)) return;
      spendSecretsByOwner.set(ownerPkString, String(spendSecretValue));
    } catch {
      warnings.push({ reason: "SPEND_KEY_INVALID" });
    }
  }
  for (const key of viewKeys) {
    if (key.spendSecret === undefined) continue;
    if (key.ownerPk === undefined) {
      warnings.push({ reason: "SPEND_KEY_OWNER_MISSING" });
      continue;
    }
    await addVerifiedCallerSpendKey(key.ownerPk, key.spendSecret);
  }
  for (const spendKey of spendKeys) {
    if (!isPlainObject(spendKey) || spendKey.spendSecret === undefined) continue;
    if (spendKey.ownerPk === undefined) {
      warnings.push({ reason: "SPEND_KEY_OWNER_MISSING" });
      continue;
    }
    await addVerifiedCallerSpendKey(spendKey.ownerPk, spendKey.spendSecret);
  }
  for (const block of blocks) {
    if (!Number.isSafeInteger(block?.height)) continue;
    // scan-integrity-v2 §A1: verify the prior frontier and each block's leaves against its committed note root.
    if (block.noteRoot !== undefined) {
      try {
        if (!/^[0-9a-f]{64}$/.test(String(block.stateRoot ?? ""))) {
          throw new Error("block stateRoot is missing or malformed");
        }
        if (!/^[0-9a-f]{64}$/.test(String(block.hash ?? ""))) {
          throw new Error("block hash is missing or malformed");
        }
        canonicalField(block.noteRoot, "noteRoot");
        const expectedGroupNames = getStateRootV2GroupNames().sort();
        const actualGroupNames = Object.keys(block.stateRootGroupRoots ?? {}).sort();
        if (
          actualGroupNames.length !== expectedGroupNames.length ||
          actualGroupNames.some((groupName, index) => groupName !== expectedGroupNames[index])
        ) {
          throw new Error("stateRootGroupRoots names are not canonical");
        }
        if (!verifyStateRootV2NoteRoot(block.stateRoot, String(block.noteRoot), block.stateRootGroupRoots)) {
          throw new Error("noteRoot does not match the stateRoot notes group");
        }
        for (const node of block.frontier ?? []) {
          if (node !== null) canonicalField(node, "frontier node");
        }
        if (lastVerifiedHeight !== null && block.height !== lastVerifiedHeight + 1) {
          throw new Error("scan block heights are not contiguous");
        }
        if (noteTree === null) {
          if (
            !Number.isSafeInteger(block.firstLeafIndex) ||
            !Array.isArray(block.frontier) ||
            block.frontier.length !== NOTE_TREE_DEPTH
          ) {
            throw new Error("scan start frontier is missing or malformed");
          }
          const startFrontier = {
            leafCount: block.firstLeafIndex,
            frontier: block.frontier,
          };
          const startRoot = String(await noteTreeFrontierRoot(startFrontier));
          if (startRoot !== String(block.previousNoteRoot)) throw new Error("scan start frontier root differs");
          if (block.firstLeafIndex === 0 && block.frontier.some((node) => node !== null)) {
            throw new Error("empty scan start frontier differs");
          }
          noteTree = startFrontier;
          lastCommittedNoteRoot = startRoot;
        }
        const recordsMatchLeaves =
          Array.isArray(block.newCommitments) &&
          block.newCommitments.length === (block.leaves?.length ?? -1) &&
          block.newCommitments.every(
            (record, offset) =>
              isPlainObject(record) &&
              record.leafIndex === block.firstLeafIndex + offset &&
              String(record.commitment) === String(block.leaves[offset]),
          );
        if (
          block.firstLeafIndex !== noteTree.leafCount ||
          String(block.previousNoteRoot) !== lastCommittedNoteRoot ||
          !Array.isArray(block.leaves) ||
          block.leafCount !== block.leaves.length ||
          !recordsMatchLeaves
        ) {
          throw new Error("leaf indexes or commitment records do not match");
        }
        if (block.leaves.length > 0) {
          noteTree = await appendNoteTreeLeaves(noteTree, block.leaves);
          const rebuiltRoot = String(await noteTreeFrontierRoot(noteTree));
          if (rebuiltRoot !== String(block.noteRoot)) throw new Error("rebuilt note root differs");
        } else if (String(block.noteRoot) !== lastCommittedNoteRoot) {
          throw new Error("empty block changed the note root");
        }
        lastCommittedNoteRoot = String(block.noteRoot);
        lastVerifiedHeight = block.height;
      } catch (error) {
        throw Object.assign(new Error(`note scan integrity failed at height ${block.height}`), {
          code: "NOTE_SCAN_ROOT_MISMATCH",
          cause: error,
        });
      }
    }
    const decoded = decodeBlockPayloads(block, decodeZsatPayloadBrowser);
    const failedPayloadTxids = new Set(decoded.decodeFailures);
    for (const txid of failedPayloadTxids) {
      warnings.push({ txid, reason: "PAYLOAD_DECODE_FAILED" });
    }
    for (const listing of decoded.listings) {
      if (!knownRefundPublicKeys.has(String(listing.sellerRefundPk))) continue;
      const recognitionKey = await findRecognitionKey({ listing, keys });
      if (recognitionKey === null) continue;
      listings.set(listing.listingTxid, {
        ...listing,
        viewKeyIndex: recognitionKey.index,
        viewKeySource: recognitionKey.source,
      });
      const identityIndex = refundIdentityIndexByPublicKey.get(String(listing.sellerRefundPk));
      if (identityIndex !== undefined) await deriveRefundIdentitiesThrough(identityIndex + MAX_REFUND_KEY_SCAN_RANGE);
    }
    // Node data is untrusted: anything that is not an array of objects is skipped, never thrown on.
    const blockNotes = Array.isArray(block.notes) ? block.notes.filter(isPlainObject) : [];
    const payloadEntriesByTxid = new Map();
    for (const payloadEntry of decoded.commitmentEntries) {
      if (!payloadEntriesByTxid.has(payloadEntry.txid)) payloadEntriesByTxid.set(payloadEntry.txid, []);
      payloadEntriesByTxid.get(payloadEntry.txid).push(payloadEntry);
    }
    const newCommitmentEntries = Array.isArray(block.newCommitments)
      ? block.newCommitments.map((record) => {
          const txid = String(record.txid ?? "").toLowerCase();
          const payloadEntries = payloadEntriesByTxid.get(txid) ?? [];
          const payloadEntry =
            payloadEntries.find((entry) => String(entry.commitment) === String(record.commitment)) ??
            payloadEntries.find((entry) => entry.role === record.sourceData?.role) ??
            null;
          return {
            ...payloadEntry,
            ...record,
          };
        })
      : [];
    const stakeRefundKeys = newCommitmentEntries
      .filter((entry) => entry.type === "STAKE" || entry.type === "UNSTAKE_RELEASE")
      .map((entry) => entry.sourceData?.unstakeRefundPk);
    // scan-integrity-v2 §B-b: a used refund identity extends the same gap window as a recognized LIST.
    for (const refundPublicKey of stakeRefundKeys) {
      const identityIndex = refundIdentityIndexByPublicKey.get(String(refundPublicKey));
      if (identityIndex !== undefined) await deriveRefundIdentitiesThrough(identityIndex + MAX_REFUND_KEY_SCAN_RANGE);
    }
    for (const entry of newCommitmentEntries) {
      const sourceData = entry.sourceData;
      if (
        entry.type !== "REFUND" ||
        !isPlainObject(sourceData) ||
        !Array.isArray(sourceData.shareTableAtomic) ||
        sourceData.sellerRefundPk === undefined ||
        typeof sourceData.sellerRecognitionCiphertextHex !== "string"
      ) {
        continue;
      }
      const listingTxid = String(sourceData.listingTxid ?? "").toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(listingTxid)) continue;
      // scan-integrity-v2 §B-a: REFUND metadata can seed a cache miss, never replace a persisted listing entry.
      if (!listings.has(listingTxid)) {
        listings.set(listingTxid, {
          ...sourceData,
          listingTxid,
          sellerRefundPk: String(sourceData.sellerRefundPk),
        });
      }
    }
    hasCommitmentRecords ||= newCommitmentEntries.length > 0 || failedPayloadTxids.size > 0;
    const scanEntries = Array.isArray(block.newCommitments)
      ? newCommitmentEntries
      : [...blockNotes, ...decoded.transferEntries];
    const controlledOwnerPks = new Set([...spendSecretsByOwner.keys(), ...knownRefundPublicKeys]);
    let registeredSpendOwnerCount = spendSecretsByOwner.size;
    for (const entry of scanEntries) {
      if (Array.isArray(block.newCommitments) && !hasCommitmentLeaf(block, entry)) continue;
      const scanned =
        (await scanEntry({
          entry,
          viewKeys: keys,
          ownerPk,
          changeOwnerPk,
          changeViewKeyIndexes,
          controlledOwnerPks,
          poseidon,
          voucherBuyRho: deriveVoucherBuyRho,
        })) ??
        (await scanDerivedEntry({
          entry,
          seedHex,
          ownerPk,
          spendSecretsByOwner,
          poseidon,
        }));
      if (spendSecretsByOwner.size !== registeredSpendOwnerCount) {
        for (const registeredOwnerPk of spendSecretsByOwner.keys()) {
          controlledOwnerPks.add(registeredOwnerPk);
        }
        registeredSpendOwnerCount = spendSecretsByOwner.size;
      }
      if (scanned === null) continue;
      const commitmentKey = BigInt(scanned.commitment).toString();
      if (seenCommitments.has(commitmentKey)) continue;
      seenCommitments.add(commitmentKey);
      notes.push({ ...scanned, height: block.height });
    }
    const blockRefunds = Array.isArray(block.refunds) ? block.refunds.filter(isPlainObject) : [];
    for (const refund of blockRefunds) {
      if (typeof refund.listingTxid !== "string") continue;
      if (!hasRefundCommitmentLeaf(block, refund)) continue;
      const listingTxid = refund.listingTxid.toLowerCase();
      let listing = listings.get(listingTxid);
      if (!listing) continue;
      if (!Number.isSafeInteger(listing.viewKeyIndex)) {
        const recognitionKey = await findRecognitionKey({ listing, keys });
        if (recognitionKey === null) continue;
        listing = {
          ...listing,
          viewKeyIndex: recognitionKey.index,
          viewKeySource: recognitionKey.source,
        };
        listings.set(listingTxid, listing);
      }
      const viewKey = keys.find(
        (key) => key.index === listing.viewKeyIndex && key.source === (listing.viewKeySource ?? key.source),
      );
      if (!viewKey) continue;
      const recognized = await deriveRecognizedRefundNote({
        listing: {
          ...listing,
          listingTxid: listing.listingTxid,
          shareTableAtomic: listing.shareTableAtomic,
        },
        viewSecret: parseViewSecret(viewKey.secretHex),
        lotIndex: refund.lotIndex,
        spendingTxid: refund.spendingTxid,
        commitment: refund.commitment,
        refundRhoDomain: effectiveRefundRhoDomain,
      });
      if (!recognized.ok) {
        if (recognized.reason !== "REFUND_VIEW_KEY_MISMATCH") warnings.push({ ...refund, reason: recognized.reason });
        continue;
      }
      // deriveRecognizedRefundNote already rejected a commitment that differs from the locally derived one.
      const commitmentKey = BigInt(recognized.note.commitment).toString();
      if (seenCommitments.has(commitmentKey)) continue;
      seenCommitments.add(commitmentKey);
      notes.push({
        ...recognized.note,
        viewKeyIndex: viewKey.index,
        height: block.height,
        txid: String(refund.spendingTxid).toLowerCase(),
        change: false,
        refund: true,
        listingTxid: String(refund.listingTxid).toLowerCase(),
        lotIndex: refund.lotIndex,
      });
    }
    if (seedHex !== undefined && Array.isArray(block.claims)) {
      for (const claim of block.claims.filter(isPlainObject)) {
        const claimNote = claim.note;
        if (!isPlainObject(claimNote) || claimNote.buyerKeyIndex === undefined) continue;
        try {
          const claimKey = await deriveBuyerOneTimeKeyFromSeed({
            seedHex,
            keyIndex: claimNote.buyerKeyIndex,
          });
          if (String(claimKey.buyerPk) !== String(claimNote.ownerPk)) continue;
          const expectedCommitment = await computeNoteCommitment(
            {
              assetId: claimNote.assetId,
              value: claimNote.valueAtomic,
              credits: claimNote.credits,
              rho: claimNote.rho,
            },
            claimNote.ownerPk,
            async (fields) => poseidonHash(fields),
          );
          if (expectedCommitment !== String(claimNote.commitment)) {
            warnings.push({
              txid: String(claim.txid ?? "").toLowerCase(),
              reason: "CLAIM_NOTE_COMMITMENT_MISMATCH",
            });
            continue;
          }
          // Like every other note type, a CLAIM note counts only if this block's verified leaves contain it.
          if (
            Array.isArray(block.newCommitments) &&
            !hasCommitmentLeaf(block, {
              type: "CLAIM",
              txid: String(claim.txid ?? "").toLowerCase(),
              commitment: expectedCommitment,
            })
          ) {
            continue;
          }
          if (seenCommitments.has(expectedCommitment)) continue;
          seenCommitments.add(expectedCommitment);
          spendSecretsByOwner.set(String(claimKey.buyerPk), claimKey.buyerSpendSecret);
          notes.push({
            ...claimNote,
            value: String(claimNote.valueAtomic),
            height: block.height,
            txid: String(claim.txid ?? "").toLowerCase(),
            kind: "CLAIM",
            change: false,
            refund: false,
          });
        } catch {
          warnings.push({
            txid: String(claim.txid ?? "").toLowerCase(),
            reason: "CLAIM_NOTE_RECOVERY_FAILED",
          });
        }
      }
    }
    const unrecognizedCommitments = new Set();
    for (const record of newCommitmentEntries) {
      const commitment = String(record.commitment);
      if (!seenCommitments.has(commitment) && !hasCommitmentRecognitionMethod(record, block)) {
        if (!unrecognizedCommitments.has(commitment)) {
          unrecognizedCommitments.add(commitment);
          unrecognizedCommitmentLeafIndexes.push(record.leafIndex);
        }
      }
    }
    unrecognizedCommitmentCount += unrecognizedCommitments.size;
  }
  for (const note of notes) {
    const spendSecret = spendSecretsByOwner.get(String(note.ownerPk));
    if (spendSecret === undefined) {
      note.spent = "unknown";
      warnings.push({
        commitment: String(note.commitment),
        reason: "SPEND_SECRET_UNAVAILABLE",
      });
      continue;
    }
    try {
      note.nullifier = await computeNullifier(note, spendSecret);
      note.spent = spentNullifierSet.has(String(note.nullifier));
    } catch {
      note.spent = "unknown";
      warnings.push({
        commitment: String(note.commitment),
        reason: "NULLIFIER_DERIVATION_FAILED",
      });
    }
  }
  const pendingEntitlements = [];
  for (const mint of mintRecords) {
    const key = matchingMintKeys.find((entry) => String(entry.buyerPk) === String(mint.buyerPk));
    const entitlementIds = Array.isArray(mint.entitlementIds) ? mint.entitlementIds : [];
    const buyerOwns = key && entitlementIds[0] !== undefined && !claimedEntitlementIds.has(String(entitlementIds[0]));
    const rewardOwnerPk = mint.rewardOwnerPk ?? mint.referralPk;
    // The reward is this wallet's when its owner is one whose spend key the scan verified (identity or spendKeys).
    const identityOwnsReward =
      rewardOwnerPk !== undefined &&
      rewardOwnerPk !== null &&
      spendSecretsByOwner.has(String(rewardOwnerPk)) &&
      mint.rewardValueAtomic !== undefined &&
      mint.rewardValueAtomic !== null &&
      entitlementIds[1] !== undefined &&
      !claimedEntitlementIds.has(String(entitlementIds[1]));
    if (buyerOwns) {
      pendingEntitlements.push({
        txid: mint.txid,
        buyerPk: mint.buyerPk,
        ...(mint.allocatedAtomic === undefined ? {} : { allocatedAtomic: mint.allocatedAtomic }),
        shares: mint.shares,
        ...(mint.stage === undefined ? {} : { stage: mint.stage }),
        ...(mint.totalPriceSats === undefined ? {} : { totalPriceSats: mint.totalPriceSats }),
        entitlementIds: [String(entitlementIds[0])],
        mintKeyIndex: key.keyIndex,
      });
    }
    if (identityOwnsReward) {
      pendingEntitlements.push({
        txid: mint.txid,
        rewardRole: mint.rewardRole,
        ownerPk: String(rewardOwnerPk),
        valueAtomic: String(mint.rewardValueAtomic),
        credits: String(mint.rewardCredits ?? "0"),
        entitlementIds: [String(entitlementIds[1])],
      });
    }
  }
  return {
    notes,
    listings: [...listings.values()],
    pendingEntitlements,
    warnings,
    ...(seedHex !== undefined
      ? {
          nextMintKeyIndex: highestNewMintKeyIndex === null ? nextMintKeyIndex : highestNewMintKeyIndex + 1,
        }
      : {}),
    spentNullifiers,
    ...(hasCommitmentRecords ? { unrecognizedCommitmentCount, unrecognizedCommitmentLeafIndexes } : {}),
    ...(blocks.length > 0 &&
    Number.isSafeInteger(blocks[blocks.length - 1]?.leafCount) &&
    blocks[blocks.length - 1]?.noteRoot !== undefined
      ? {
          scanEnd: {
            height: blocks[blocks.length - 1].height,
            leafCount: noteTree?.leafCount ?? blocks[blocks.length - 1].firstLeafIndex,
            noteRoot: lastCommittedNoteRoot ?? String(blocks[blocks.length - 1].noteRoot),
          },
        }
      : {}),
    ...(blocks.length > 0
      ? {
          identificationSource: agreedNodeScans.length > 0 ? "multi-node" : "single-node",
          rootSource: agreedNodeScans.length > 0 ? "agreed" : "single-node",
        }
      : {}),
    ...(seedHex !== undefined ? { lastRefundKeyIndex: refundIdentitiesThrough } : {}),
    ...(mintRecords.length > 0 || claimedEntitlementIds.size > 0
      ? {
          claimedEntitlementIds: [...claimedEntitlementIds].sort((left, right) =>
            left < right ? -1 : left > right ? 1 : 0,
          ),
        }
      : {}),
  };
}

async function deriveRefundIdentityTable({
  seedHex,
  firstKeyIndex,
  lastKeyIndex,
  poseidonHash,
  deriveRefundSpendSecretFromSeed,
  validateViewKeyScanRange,
}) {
  validateViewKeyScanRange(firstKeyIndex, lastKeyIndex, VIEW_KEY_PURPOSES.refundScan);
  const identityByPublicKey = new Map();
  for (let keyIndex = firstKeyIndex; keyIndex <= lastKeyIndex; keyIndex += 1) {
    const { refundSpendSecret } = await deriveRefundSpendSecretFromSeed({
      seedHex,
      keyIndex,
    });
    const refundPublicKey = String(await poseidonHash([refundSpendSecret]));
    identityByPublicKey.set(refundPublicKey, {
      keyIndex,
      refundSpendSecret: String(refundSpendSecret),
    });
  }
  return identityByPublicKey;
}

function assertAgreedNodeScans(referenceBlocks, peerScans) {
  for (const peerScan of peerScans) {
    const peerBlocks = Array.isArray(peerScan) ? peerScan : peerScan?.blocks;
    compareNoteScanBlocks(referenceBlocks, peerBlocks, (code) => Object.assign(new Error(code), { code }));
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasCommitmentRecognitionMethod(record, block) {
  if (!isPlainObject(record) || typeof record.commitment !== "string") return false;
  if (isValidNoteCiphertextHex(record.ciphertextHex)) return true;
  if (record.type === "BUY" && isValidBuySourceData(record.sourceData)) return true;
  if (record.type === "UNSTAKE_RELEASE" && isValidUnstakeReleaseSourceData(record.sourceData)) return true;
  if (record.type === "CLAIM" && Array.isArray(block.claims)) {
    return block.claims.some(
      (claim) =>
        String(claim?.note?.commitment) === record.commitment &&
        String(claim?.txid ?? "").toLowerCase() === String(record.txid ?? "").toLowerCase(),
    );
  }
  if (record.type === "REFUND" && Array.isArray(block.refunds)) {
    return block.refunds.some(
      (refund) =>
        String(refund?.commitment) === record.commitment &&
        typeof refund?.listingTxid === "string" &&
        hasRefundCommitmentLeaf(block, refund),
    );
  }
  return false;
}

function isValidNoteCiphertextHex(ciphertextHex) {
  if (typeof ciphertextHex !== "string") return false;
  const pattern = new RegExp(`^[0-9a-f]{${NOTE_CIPHERTEXT_HEX_LENGTH}}$`);
  return pattern.test(ciphertextHex);
}

function isCanonicalUnsignedDecimal(value) {
  return /^(0|[1-9][0-9]*)$/.test(String(value));
}

function isValidBuySourceData(sourceData) {
  return (
    isPlainObject(sourceData) &&
    typeof sourceData.buyerPk === "string" &&
    isCanonicalUnsignedDecimal(sourceData.buyerKeyIndex) &&
    BigInt(sourceData.buyerKeyIndex) <= MAX_BUYER_KEY_INDEX &&
    Number.isSafeInteger(sourceData.lotIndex) &&
    typeof sourceData.listingTxid === "string" &&
    isCanonicalUnsignedDecimal(sourceData.valueAtomic)
  );
}

function isValidUnstakeReleaseSourceData(sourceData) {
  return (
    isPlainObject(sourceData) &&
    isCanonicalUnsignedDecimal(sourceData.stakeAtomic) &&
    isCanonicalUnsignedDecimal(sourceData.unstakeRefundPk)
  );
}

function hasRefundCommitmentLeaf(block, refund) {
  if (!Array.isArray(block.newCommitments)) return true;
  return hasCommitmentLeaf(block, {
    commitment: refund.commitment,
    leafIndex: refund.leafIndex,
    txid: refund.spendingTxid,
    type: "REFUND",
  });
}

function hasCommitmentLeaf(block, expectedRecord) {
  if (
    !Array.isArray(block.leaves) ||
    !Number.isSafeInteger(block.firstLeafIndex) ||
    !Number.isSafeInteger(block.leafCount)
  ) {
    return false;
  }
  return block.newCommitments.some((record) => {
    if (
      !isPlainObject(record) ||
      record.type !== expectedRecord.type ||
      String(record.txid ?? "").toLowerCase() !== String(expectedRecord.txid ?? "").toLowerCase() ||
      String(record.commitment) !== String(expectedRecord.commitment) ||
      !Number.isSafeInteger(record.leafIndex)
    ) {
      return false;
    }
    if (Number.isSafeInteger(expectedRecord.leafIndex) && record.leafIndex !== expectedRecord.leafIndex) return false;
    const offset = record.leafIndex - block.firstLeafIndex;
    return (
      offset >= 0 &&
      offset < block.leafCount &&
      offset < block.leaves.length &&
      String(block.leaves[offset]) === String(record.commitment)
    );
  });
}

function parseViewSecret(secretHex) {
  try {
    const bytes = hexToBytes(secretHex);
    return bytes.length === 32 ? bytes : null;
  } catch (error) {
    if (error instanceof RangeError || error instanceof TypeError) return null;
    throw error;
  }
}

async function findRecognitionKey({ listing, keys }) {
  for (const viewKey of keys) {
    if (!Number.isSafeInteger(viewKey?.index) || typeof viewKey.secretHex !== "string") continue;
    const viewSecret = parseViewSecret(viewKey.secretHex);
    if (!viewSecret) continue;
    const recognized = tryDecryptRefundRecognition({
      viewSecret,
      ciphertext: parseViewSecretCiphertext(listing.sellerRecognitionCiphertextHex),
      expectedViewPublicKeyHex: listing.sellerRefundViewPkHex,
    });
    if (recognized !== null) return viewKey;
  }
  return null;
}

function parseViewSecretCiphertext(ciphertextHex) {
  try {
    return typeof ciphertextHex === "string" ? hexToBytes(ciphertextHex) : null;
  } catch (error) {
    if (error instanceof RangeError || error instanceof TypeError) return null;
    throw error;
  }
}

function decodeBlockPayloads(block, decodeZsatPayloadBrowser) {
  const listings = [];
  const transferEntries = [];
  const commitmentEntries = [];
  const payloadsByTxid = new Map();
  const decodeFailures = [];
  for (const payload of block.payloads ?? []) {
    const txid = String(payload?.txid ?? "").toLowerCase();
    if (!isPlainObject(payload) || typeof payload.payloadHex !== "string") {
      decodeFailures.push(txid);
      continue;
    }
    let decoded;
    try {
      decoded = decodeZsatPayloadBrowser(payload.payloadHex);
    } catch {
      decodeFailures.push(txid);
      continue;
    }
    payloadsByTxid.set(txid, decoded);
    if (decoded?.type === "LIST") {
      listings.push({
        ...decoded,
        listingTxid: txid,
      });
    }
    if (decoded?.type === "MINT" || decoded?.encodingVersion === 4) {
      commitmentEntries.push({
        txid,
        type: "MINT",
        role: "buyer",
        ownerPk: decoded.buyerPk,
        ciphertextHex: bytesToHex(decoded.buyerCiphertext),
      });
      // Only body v4 carries a referrer note; a v5 MINT ("btc-10pct") pays its referrer in BTC and names only its key
      // (review 23 H-1: a v5 referral must never stop the scan).
      if (decoded.referral?.referrerCiphertext instanceof Uint8Array && decoded.referral.referrerPk !== "0") {
        commitmentEntries.push({
          txid,
          type: "MINT",
          role: "referral",
          ownerPk: decoded.referral.referrerPk,
          ciphertextHex: bytesToHex(decoded.referral.referrerCiphertext),
        });
      }
      continue;
    }
    const outputCommitments =
      decoded?.outputCommitments ??
      decoded?.listingProof?.outputCommitments ??
      decoded?.stakeProof?.outputCommitments ??
      [];
    const ciphertexts = Array.isArray(decoded?.ciphertextsHex) ? decoded.ciphertextsHex : [];
    const entries = ciphertexts.map((ciphertextHex, outputIndex) => ({
      ciphertextHex,
      commitment: outputCommitments[outputIndex],
      txid,
      type: decoded.type,
    }));
    if (typeof decoded?.changeCiphertextHex === "string") {
      const changeCommitment = outputCommitments.at(-1);
      entries.push({
        ciphertextHex: decoded.changeCiphertextHex,
        commitment: changeCommitment,
        txid,
        type: decoded.type,
      });
    }
    if (typeof decoded?.buyerCiphertextHex === "string") {
      entries.push({
        ciphertextHex: decoded.buyerCiphertextHex,
        commitment: decoded.buyerNoteCommitment,
        ownerPk: decoded.buyerPk,
        txid,
        type: decoded.type,
      });
    }
    commitmentEntries.push(...entries);
    if (decoded?.type === "TRANSFER")
      transferEntries.push(...entries.filter((entry) => typeof entry.commitment === "string"));
  }
  return {
    listings,
    transferEntries,
    commitmentEntries,
    payloadsByTxid,
    decodeFailures,
  };
}

async function scanDerivedEntry({ entry, seedHex, ownerPk, spendSecretsByOwner, poseidon }) {
  if (!isPlainObject(entry) || typeof entry.commitment !== "string") return null;
  if (entry.type === "BUY" && seedHex !== undefined) {
    const sourceData = entry.sourceData;
    if (!isValidBuySourceData(sourceData)) {
      return null;
    }
    const buyerKey = await deriveBuyerOneTimeKeyFromSeed({
      seedHex,
      keyIndex: sourceData.buyerKeyIndex,
    });
    // Frontends up to 019860b sent the wallet identity public key as buyerPk. Such a note belongs to the identity,
    // whose spend secret the scan has already derived from the seed and checked against ownerPk. The node's
    // sourceData only selects the candidate owner; the recomputed commitment below is what recognizes the note.
    let owner = null;
    let ownerKeyIndex = null;
    if (String(buyerKey.buyerPk) === String(sourceData.buyerPk)) {
      owner = { ownerPk: String(buyerKey.buyerPk), spendSecret: buyerKey.buyerSpendSecret };
      ownerKeyIndex = BigInt(sourceData.buyerKeyIndex).toString();
    } else if (
      ownerPk !== undefined &&
      String(sourceData.buyerPk) === String(ownerPk) &&
      spendSecretsByOwner.has(String(ownerPk))
    ) {
      owner = { ownerPk: String(ownerPk), spendSecret: spendSecretsByOwner.get(String(ownerPk)) };
    }
    if (owner === null) return null;
    const note = await deriveMarketNote({
      txid: entry.txid,
      lotIndex: sourceData.lotIndex,
      valueAtomic: sourceData.valueAtomic,
      ownerPk: owner.ownerPk,
      domain: BUY_RHO_DOMAIN,
      listingTxid: sourceData.listingTxid,
    });
    if (String(note.commitment) !== String(entry.commitment)) return null;
    spendSecretsByOwner.set(owner.ownerPk, owner.spendSecret);
    // listingTxid and lotIndex are bound by the recomputed commitment above. unitPriceSats is untrusted display
    // metadata from the node (agreed between nodes when several were scanned); it never affects recognition or
    // spending.
    return {
      ...note,
      value: note.valueAtomic,
      txid: entry.txid,
      kind: "BUY",
      change: false,
      refund: false,
      listingTxid: String(sourceData.listingTxid).toLowerCase(),
      lotIndex: sourceData.lotIndex,
      // The public index of the one-time key that owns the note, so the wallet can derive its spend key again. It
      // is the index this scan derived the owner from, not a second lookup in the node's records. A note owned by
      // the wallet identity key (legacy) has none.
      ...(ownerKeyIndex === null ? {} : { buyerKeyIndex: ownerKeyIndex }),
      ...(typeof sourceData.unitPriceSats === "string" && /^(0|[1-9][0-9]*)$/.test(sourceData.unitPriceSats)
        ? { unitPriceSats: sourceData.unitPriceSats }
        : {}),
    };
  }
  if (entry.type === "UNSTAKE_RELEASE") {
    const sourceData = entry.sourceData;
    if (!isValidUnstakeReleaseSourceData(sourceData)) {
      return null;
    }
    const unstakeOwnerPk = String(sourceData.unstakeRefundPk);
    if (!spendSecretsByOwner.has(unstakeOwnerPk) && unstakeOwnerPk !== String(ownerPk ?? "")) return null;
    const note = await deriveMarketNote({
      txid: entry.txid,
      lotIndex: 0,
      valueAtomic: sourceData.stakeAtomic,
      ownerPk: unstakeOwnerPk,
      domain: UNSTAKE_RHO_DOMAIN,
    });
    if (String(note.commitment) !== String(entry.commitment)) return null;
    return {
      ...note,
      value: note.valueAtomic,
      txid: entry.txid,
      kind: "UNSTAKE",
      change: false,
      refund: false,
    };
  }
  return null;
}
