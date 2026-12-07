import { validateListAnchorOutputs } from "../wallet-api/relay-rules.mjs";

export function createRelayCurrentStateValidator({ follower, rpc } = {}) {
  if (typeof follower?.read !== "function" || typeof rpc?.call !== "function") {
    throw new TypeError("relay state validation requires a follower and Bitcoin RPC client");
  }

  return async function validateRelayCurrentState({ payload, quote }) {
    const noteRoot = payload.noteRoot ?? payload.root;
    const state = await follower.read(({ ledger }) => ({
      knownNoteRoot: ledger.knownNoteRoots.has(String(noteRoot)),
      hasSpentNullifier: (payload.nullifiers ?? []).some((nullifier) => ledger.spentNullifiers.has(String(nullifier))),
    }));
    if (!state.knownNoteRoot) return { valid: false, code: "UNKNOWN_NOTE_ROOT" };
    if (state.hasSpentNullifier) return { valid: false, code: "NULLIFIER_ALREADY_SPENT" };
    if (
      quote.operation === "LIST" &&
      !validateListAnchorOutputs(quote.reveal.outputs, quote.lotCount, payload.anchorOutputIndexes)
    ) {
      return { valid: false, code: "LIST_ANCHORS_INVALID" };
    }

    const fundingInputs = [...quote.commit.inputs, ...quote.reveal.inputs];
    for (const input of fundingInputs) {
      const unspentOutput = await rpc.call("gettxout", [input.txid, input.vout, true]);
      if (!unspentOutput) return { valid: false, code: "RELAY_FUNDING_INPUT_SPENT" };
    }
    return { valid: true };
  };
}
