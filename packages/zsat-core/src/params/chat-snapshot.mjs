// Chat holder snapshot parameters (chat-01). These are node-API rules, not consensus state:
// the snapshot is derived from the note tree and never enters the state root.

// One snapshot per 1008 blocks (one week); epoch e is the state after block e * 1008 - 1.
export const CHAT_SNAPSHOT_EPOCH_BLOCKS = 1_008;
export const CHAT_SNAPSHOT_TREE_DEPTH = 32;
// The web client hashes its own 1,024-leaf chunk and combines it with this published node row.
export const CHAT_SNAPSHOT_API_LEVEL = 10;
// ASCII "ZSAT_CHAT_GNF_V1" as a big-endian integer; hold.circom uses the same literal.
export const CHAT_GROUP_NULLIFIER_DOMAIN = 120062805301173122989739330562204587569n;
// Hold proofs cover up to four notes.
export const CHAT_HOLD_MAX_NOTES = 4;
