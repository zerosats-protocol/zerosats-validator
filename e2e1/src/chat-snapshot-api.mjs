import { CHAT_SNAPSHOT_API_LEVEL } from "../../packages/zsat-core/src/params/chat-snapshot.mjs";
import { chatSnapshotLevelRow, encodeChatFieldRow } from "../../packages/zsat-core/src/rules/chat-snapshot.mjs";
import {
  buildChatSnapshotForRecord,
  chatSnapshotRecord,
  latestChatSnapshotRecord,
} from "../../packages/zsat-core/src/state/chat-snapshot-index.mjs";

// Read-only node API for chat holder snapshots. It serves whole rows only; there is deliberately no lookup by
// commitment or by nullifier, so the node never learns which note a client is proving.
const ROUTE = /^\/chat\/snapshot\/(latest|[1-9][0-9]{0,8})(?:\/(leaves|level10|nf-leaves|nf-level10))?$/;

function jsonResponse(status, value) {
  return {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify(value),
  };
}

function binaryResponse(bytes) {
  return {
    status: 200,
    headers: { "content-type": "application/octet-stream", "content-length": String(bytes.length) },
    body: bytes,
  };
}

// Each nullifier leaf is 96 bytes: value, nextIndex, nextValue as 32-byte big-endian words.
function nullifierLeafRow(nullifierLeaves) {
  return encodeChatFieldRow(
    nullifierLeaves.flatMap(({ value, nextIndex, nextValue }) => [value, nextIndex, nextValue]),
  );
}

function snapshotView(snapshot, view) {
  if (view === "leaves") return encodeChatFieldRow(chatSnapshotLevelRow(snapshot.notes, 0));
  if (view === "level10") return encodeChatFieldRow(chatSnapshotLevelRow(snapshot.notes, CHAT_SNAPSHOT_API_LEVEL));
  if (view === "nf-leaves") return nullifierLeafRow(snapshot.nullifiers.nullifierLeaves);
  return encodeChatFieldRow(chatSnapshotLevelRow(snapshot.nullifiers, CHAT_SNAPSHOT_API_LEVEL));
}

// getChainView returns the current { index, noteCommitments }; both come from the same replayed tip.
export function createChatSnapshotApi(getChainView) {
  if (typeof getChainView !== "function") throw new TypeError("chat snapshot API needs a chain view getter");
  // Only the most recently requested epoch is kept. The cache key is the index record object: a reorg replaces
  // the record, so a stale tree is never served. The pending build is cached so concurrent requests share it.
  let cached = null;

  function snapshotFor(record, noteCommitments, index) {
    if (cached === null || cached.record !== record) {
      const build = buildChatSnapshotForRecord(record, noteCommitments, index);
      cached = { record, build };
      build.catch(() => {
        if (cached?.build === build) cached = null;
      });
    }
    return cached.build;
  }

  async function handle(method, pathname) {
    if (method !== "GET") return jsonResponse(405, { error: "method not allowed" });
    const match = ROUTE.exec(pathname);
    if (!match) return jsonResponse(404, { error: "unknown chat snapshot route" });
    const [, epochText, view] = match;
    if (epochText === "latest" && view !== undefined)
      return jsonResponse(404, { error: "unknown chat snapshot route" });
    const { index, noteCommitments } = getChainView();
    const record =
      epochText === "latest" ? latestChatSnapshotRecord(index) : chatSnapshotRecord(index, Number(epochText));
    if (record === null) return jsonResponse(404, { error: "chat snapshot is not available" });
    const snapshot = await snapshotFor(record, noteCommitments, index);
    if (view !== undefined) return binaryResponse(snapshotView(snapshot, view));
    return jsonResponse(200, {
      epoch: record.epoch,
      height: record.height,
      root: snapshot.notes.root.toString(),
      leafCount: record.leafCount,
      nfRoot: snapshot.nullifiers.root.toString(),
      nfCount: record.nfCount,
    });
  }

  return { handle };
}

// Adapts the API to a Node http (or Connect middleware) request handler.
export function createChatSnapshotHttpHandler(api) {
  return async (request, response) => {
    let result;
    try {
      const { pathname } = new URL(request.url, "http://localhost");
      result = await api.handle(request.method, pathname);
    } catch (error) {
      result = jsonResponse(500, { error: `chat snapshot failed: ${error.message}` });
    }
    response.writeHead(result.status, result.headers);
    response.end(result.body);
  };
}
