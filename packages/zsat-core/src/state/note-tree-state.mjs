import { appendNoteTreeLeaves, buildNoteTreeFrontier, noteTreeFrontierRoot } from "../rules/note-tree.mjs";

const validatedLedgerCaches = new WeakSet();

export async function appendNoteCommitments(ledger, commitments) {
  if (!Array.isArray(commitments)) throw new TypeError("note commitments must be an array");
  if (commitments.length === 0) return ledger.noteTreeRoot;
  const existing = ledger.noteCommitments ?? [];
  let frontierState;
  if (ledger.noteTreeFrontier && ledger.noteTreeLeafCount === existing.length) {
    frontierState = {
      leafCount: ledger.noteTreeLeafCount,
      frontier: ledger.noteTreeFrontier,
    };
    if (!validatedLedgerCaches.has(ledger)) {
      const cachedRoot = await noteTreeFrontierRoot(frontierState);
      if (ledger.noteTreeRoot !== undefined && ledger.noteTreeRoot !== cachedRoot)
        throw new Error("note tree frontier cache does not match noteTreeRoot");
      validatedLedgerCaches.add(ledger);
    }
  } else {
    frontierState = await buildNoteTreeFrontier(existing.map(String));
    if (ledger.noteTreeRoot !== undefined) {
      const rebuiltRoot = await noteTreeFrontierRoot(frontierState);
      if (ledger.noteTreeRoot !== rebuiltRoot) throw new Error("note tree frontier does not match noteTreeRoot");
    }
  }
  ledger.noteCommitments ??= [];
  ledger.noteCommitments.push(...commitments.map(String));
  const updated = await appendNoteTreeLeaves(frontierState, commitments.map(String));
  ledger.noteTreeFrontier = updated.frontier;
  ledger.noteTreeLeafCount = updated.leafCount;
  validatedLedgerCaches.add(ledger);
  ledger.noteTreeRoot = await noteTreeFrontierRoot(updated);
  return ledger.noteTreeRoot;
}

export async function initializeNoteTreeCache(ledger) {
  if (ledger.noteTreeFrontier && ledger.noteTreeLeafCount === (ledger.noteCommitments ?? []).length) {
    const root = await noteTreeFrontierRoot({
      leafCount: ledger.noteTreeLeafCount,
      frontier: ledger.noteTreeFrontier,
    });
    if (ledger.noteTreeRoot !== undefined && ledger.noteTreeRoot !== root)
      throw new Error("note tree frontier cache does not match noteTreeRoot");
    ledger.noteTreeRoot = root;
    validatedLedgerCaches.add(ledger);
    return root;
  }
  const frontierState = await buildNoteTreeFrontier((ledger.noteCommitments ?? []).map(String));
  const root = await noteTreeFrontierRoot(frontierState);
  if (ledger.noteTreeRoot !== undefined && ledger.noteTreeRoot !== root)
    throw new Error("note tree frontier does not match noteTreeRoot");
  ledger.noteTreeFrontier = frontierState.frontier;
  ledger.noteTreeLeafCount = frontierState.leafCount;
  ledger.noteTreeRoot = root;
  validatedLedgerCaches.add(ledger);
  return root;
}
