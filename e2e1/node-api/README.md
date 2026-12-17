# Node data API (M5, v0.1)

Read-only JSON over HTTP. Everything served can be recomputed from the chain by any node. The server keeps no
request log and no client address, and never decrypts anything for a wallet. CORS is open (`*`) because the data is
public; no endpoint accepts credentials.

`createChainFollower({ chainState, blockSource, checkpointHash })` applies blocks in place with
`createMarketChainState` and rolls back with `rollbackTo` on a reorg. Readers only ever see the state between two
blocks. If following stops (a bad block from the source, a reorg below the checkpoint), the API keeps serving the last
consistent height and `/status` reports `syncStoppedAtHeight`; the cause goes only to the operator log.

The bitcoind block source extracts blocks in batches (`createBitcoindBlockSource({ rpc, genesisHash, batchSize, batchBytes })`,
default 200 blocks, or fewer once their raw bytes reach 8,000,000, which bounds the memory a batch takes): one extractor
run per batch, the block list passed in a manifest file. A batched block is used only while its hash is still the
chain's hash at that height, so a reorg refetches it.

`createNodeApiServer({ follower, network, relayTransaction, proofKeySha256 })` returns an `http.Server`; the caller
chooses the address and port. `proofKeySha256` is computed from the same loaded, pinned verification-key objects used
by formal replay callbacks.

| Method | Path                                          | Answer                                                                                                                                                                                                                                                                                                                                                                 |
| ------ | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/status`                                     | `network`, `height`, `blockHash` (tip block, `null` before the first), `ruleVersion` (the rule version active at the next block, `height + 1`: payloads built now must carry it), `upgrade` (`runningVersion`, `status` CURRENT / UPGRADE_REQUIRED / OUTDATED for the next block, `requiredUpgrade` `{V, H, ruleHash}` this software does not implement or `null`, `lockedUpgrade` `{V, H}` or `null`, `quietPeriod`: the next block is in `[H - 12, H)`, `proposalCount` and `proposals` (at most 32: every signalling, locked-in or active proposal first, then the newest finished ones) with `id`, `channel`, `V`, `H`, `ruleHash`, `proposerStakeTxid`, `status`, `implemented`, `firstSignalHeight`, `windowEndHeight`, `closedHeight`, `signalCount`, `voteCount`, `requiredVotes`; an OUTDATED node answers 503 `NODE_OUTDATED` to `POST /relay/tx`, `/relay/quote`, `/relay/submit`, `/relay/retry-reveal`, `/listings/presigs` and `/peer/presigs` and to `GET /market/lots`, `/market/price`, `/status-view`, `/mint/stage`, `/state-proof`, `/notes/scan`, `/buy-proof/…`, `/listings/…/presigs`, `/merkle/path/…`, `/nullifiers/…` and `/notes/scan-commitment/…`, while `/status`, `/params`, `/fees`, `/nodes`, the explorer, `/outspend`, `/tx` and `POST /relay/cancel` stay open; the relay answers 422 `RULE_VERSION_MISMATCH` to a payload header (offset 0 of the inline carrier payload in a `/relay/tx` transaction, the `/relay/submit` draft, or the stored reveal of a `/relay/retry-reveal`) whose rule version differs from `ruleVersion`, refuses a `/relay/tx` body it cannot parse as a transaction with 400 `INVALID_TRANSACTION`, and 503 `UPGRADE_QUIET_PERIOD` to LIST, BUY and TRANSFER on those paths and to `/relay/quote` while `quietPeriod` is true), `stateRoot`, `market`, `protocol` (`treasuryScriptHex`, `voucherPayoutScriptHex`, `privacyPayoutScriptHex`, `noReferrerPayoutScriptHex`, `proofKeySha256`), `stats` (`mintStartHeight`, `mintCloseHeight`, `mintSoldAtomic`, `mintedShares`, `validNodeCount`, `marketOpenHeight`, `blocksUntilMarketOpen`), `syncStoppedAtHeight`, `scanAccStoppedAtHeight` (the height from which the node stopped writing scanAcc after an error, `null` normally), `presignForwarding` (M22: `state` enabled or disabled; `peerCount`; `unlistedPeers` (`count`, `delivered`, `queued`, `rejected`, `failing`) for the peers past the first 16; for each of the first 16 peers `stakeId`, `apiUrl`, `delivered`, `queued`, `rejected` (lots the peer refused as invalid), `failures` (consecutive), `backoffUntil`, `olderRelease` (no `/peer/presigs`, sent one by one), `lastError` `{ code, at }` (a peer's code is kept only if it matches `^[A-Z0-9_]{1,64}$`, otherwise `INVALID_PEER_ANSWER`); `dropped` counts (`oldest` past the queue limit, `expired` after 24 h, `notConfirmed` after 12 blocks); `pull` `{ lastHeight, requests, stored }`) |
| GET    | `/params`                                     | Every constant exported by `./consensus/params`, for the frontend to compare with its own copy                                                                                                                                                                                                                                                                         |
| GET    | `/status-view`                                | Public chain state for the wallet's `buildStatusView` (mint, market, listings, nodes, referrers) plus the tip `blockHash`; no config, keys or client data; `null` before the first block. Each listing shows its lots with `status` `open` or `upgrade_expired` (sold and refunded lots are left out); an order book must keep only `open`. `market.priceHistory` holds the newest 144 price records (`market.priceHistoryCount`: the full count) and `nodes.digests` each stake's newest DIGEST (`nodes.digestCount`: the full count); see "Bounded lists" |
| GET    | `/state-proof`                                | Repeated `item=<group>:<canonical JSON key>` (or `<group>:*` for `upgrade`, `scalars`), at most 32: inclusion or exclusion proofs at the tip against state root v2 with `height`, `blockHash`, `stateRoot`, 18 `groupRoots` (ENCODING.md "State proofs"). Errors: `NODE_SYNCING`/`STATE_PROOF_UNAVAILABLE` 503, `STATE_PROOF_TOO_MANY_ITEMS`, `STATE_PROOF_UNKNOWN_GROUP`, `STATE_PROOF_BAD_KEY` 400, `STATE_PROOF_TOO_LARGE` 413 (256 KB), `STATE_PROOF_RATE_LIMITED` 429 (own budget: 60 per connection and 1,200 per node per minute, separate from the explorer's)|
| GET    | `/buy-proof/:listingTxid/:lotIndex`           | `payerScriptHex` required, `referrerPk` optional: one state proof with the listing header and lot, the payer's referral binding, the bound and named referrers, the assigned stake and its deviant-stakes entry, `upgrade` and `scalars`                                                                                                                               |
| GET    | `/fees`                                       | `targets` for 1, 3 and 6 blocks: `{ feeRateSatPerVb (whole, rounded up), exactSatPerVb, estimated }`; without an estimate (common on signet) the larger of the relay minimum and 1 sat/vB with `estimated: false`; capped at `maxFeeRateSatPerVb`                                                                                                                      |
| POST   | `/listings/presigs`                           | Body `{ revealTxid, lotIndex, psbt }`: a seller's SIGHASH_SINGLE\|ANYONECANPAY anchor presignature. Stored only if it verifies against the chain's lot (open or `upgrade_expired`, anchor outpoint, anchor script key, seller amount); one per lot (`duplicate` after that); global rate limit; nothing about the sender is kept; one stored here for the first time is forwarded to the other valid nodes (M22)                                                            |
| GET    | `/listings/:revealTxid/presigs`               | Verified presignatures of the listing's lots that are still open or `upgrade_expired`: `{ revealTxid, presigs: [{ lotIndex, psbt }] }`                                                                                                                                                                                                                                                               |
| POST   | `/peer/presigs`                               | M22, node to node: body `{ items: [{ revealTxid, lotIndex, psbt }] }`, 1 to 32 items (at most 256 KB). Each item is verified like `POST /listings/presigs` and answered in order in `{ results: [...] }` with `{ stored: true }`, `{ stored: false, duplicate: true }` or `{ error: code }`; a budget of its own (6,000 items a minute, past it `RATE_LIMITED`); what arrives here is never forwarded again |
| GET    | `/market/lots?minPrice&maxPrice&offset&limit` | Buyable lots (`open` and `upgrade_expired`, each with its `status`) sorted by unit price, listing txid, lot index; `limit` ≤ 500; `blockHash` of the view and `lotsDigest` (`lotsDigestVersion` 1) over every lot the query matches; see "Wallet scan v2" |
| GET    | `/market/price?historyFrom&historyLimit`      | `getMarketPriceView` at the current height (`null` before the first block), with only the newest `historyLimit` records (default 2016, at most 20,000) of `priceHistory` and of `priceEvents` at or above `historyFrom`; `priceHistoryCount`, `priceEventsCount` (full counts), `priceHistoryTruncated`, `priceEventsTruncated` |
| GET    | `/mint/stage`                                 | `mintSoldAtomic`, `soldShares`, `mintCloseHeight` and the stage table                                                                                                                                                                                                                                                                                                  |
| GET    | `/referrers/:zref`                            | Not yet served: waits for the referral code encoding (08c step 4)                                                                                                                                                                                                                                                                                                      |
| GET    | `/notes/scan?fromHeight&limit`                | Per block: `hash`, `stateRoot`, `stateRootGroupRoots`, `firstLeafIndex`, prior `frontier` and `previousNoteRoot`, `leafCount`, `noteRoot`, raw `payloads`, `newCommitments`, `payloadDecodeFailureCount`, and public `refunds`, `nullifiers`, `mints`, `claims`; `limit` ≤ 144 blocks; `nextHeight`; per block `scanAcc` and per page `scanAccVersion` (see "Wallet scan v2") |
| GET    | `/notes/scan-commitment/:height`              | `{ version, height, hash, stateRoot, noteRoot, scanAcc }` of the block record at `height`; 404 when the node holds no record there or none with a `scanAcc` |

Each `/status-view` listing (`market.listings[]`) and each `/market/lots` item carries `nodePayoutScriptHex` and
`assignedStakeTxid` (64 hex or `null`): the market node replay assigned when the LIST confirmed (ENCODING.md "LIST
node assignment"). Sellers do not choose it. With `assignedStakeTxid: null` no node was valid at assignment and
`nodePayoutScriptHex` is the network no-referrer script. BUY pays the listing's `nodePayoutScriptHex` for its node fee.

`/status-view` lots carry `status`: `open`, or `upgrade_expired` for a lot listed before an upgrade activated (the
seller can CANCEL it for a full refund; consensus still settles a BUY at the listed price, but the rules no longer
offer it for sale, so an order book or price ladder must keep only `open` lots). Sold and refunded lots, and listings
with neither kind, are left out.

Each `/market/lots` item and each `/status-view` lot carries `listedHeight`: the height of the block that confirmed
its LIST (the lot's `confirmedHeight` in chain state, part of the state root lot leaf). It follows the active chain: a
reorg that removes the LIST block removes the lot, and a LIST confirmed again on another branch shows that branch's
height. Lots of one LIST share one height; within a block, order them by `listingTxid` and `lotIndex` (or by the
block's transaction order, which this field does not carry). It is `null` only for lots not created by LIST replay
(test ledgers). Clients that do not know the field can ignore it.

`/market/lots` items and the lots in `/status-view` may carry `anchorSpentInMempool` (boolean) and, when it is
true, `anchorSpendingTxid` (64 hex). They say whether the lot's anchor output is already spent by a transaction in
this node's mempool (a BUY or a CANCEL awaiting confirmation; it may still be replaced or dropped). The node refreshes
them with `gettxspendingprevout` (Bitcoin Core 24 or later) every 30 seconds and at each new tip; requests only read
that cache. When the last successful refresh is older than 60 seconds, a refresh failed, or bitcoind lacks the method,
both fields are omitted, never reported as `false`. These fields are not consensus data: they differ between nodes
and over time, and they are not part of any state root or status-view comparison.

### Bounded lists (M14)

`/market/price` and `/status-view` used to send the whole price history (one record every 6 blocks), the price events
and every DIGEST (one per stake every 144 blocks), so both answers grew with the chain. `/market/price` now sends the
newest 2016 records of each list by default (`historyLimit` up to 20,000, `historyFrom` for a lower height bound) with
the full counts and `…Truncated` flags. `/status-view` keeps the newest 144 price records, which covers the two
checkpoints a LIST needs (`allowedListRefHeights`), and each stake's newest DIGEST, which is all `hasRecentDigest` and
the relay node check read. Both are views of the ledger; the state root and consensus are unchanged. Older clients
that read only the known fields see shorter lists that pass their checks (height order, no record past the answer's
height, the price record count bound from the first record's height).

### Wallet scan v2: scanAcc, scan-commitment and lotsDigest

A wallet downloads its scan from one node. To check that node left nothing out, every `/notes/scan` block carries
`scanAcc`, a running SHA-256 over the block records from the network's MINT start height (`e2e1/docs/ENCODING.md`
"Wallet scan v2 hashes"). The wallet recomputes it from the wire JSON of the pages it read
(`nextScanAcc`/`scanAccOverBlocks` from `zerosats-e2e1/wallet-browser`) and asks each other node for
`/notes/scan-commitment/:height` at its cursor height: the same `hash`, `stateRoot` and `scanAcc` from the other
nodes means they serve the same records. Only a node whose records start at the network's replay height carries the
value; one restored from a checkpoint leaves it out and answers 404. `/market/lots` carries the view's `blockHash`
and `lotsDigest` over every lot the query matches (all pages, before `offset` and `limit`); a wallet recomputes it
(`lotsDigest`) and compares nodes at the same `(height, blockHash)` and price bounds. `anchorSpentInMempool` is not in
the digest. Neither value is in the state root: two nodes agreeing is an API-level check, like the agreed state root.

Note-scan clients query only endpoints from nodes registered by on-chain DIGEST records; the frontend must not use a
hardcoded endpoint list. `fromHeight` includes a read-back block. `fetchAgreedNoteScans` validates complete pages;
the frontend chooses a rollback cursor, filters `blocks` and `agreedNodeScans` with the same rule (retain only blocks
above the cursor height, continuously), then passes `expectedStart: { height, leafCount, noteRoot }` from the cursor to
`scanNotesForViewKeys`. If a reorg exceeds `recentBlocks`, or a legacy cursor has no `lastNoteRoot`, restart from
`initialScanStart(network)` and rescan from the frozen MINT start height. The validator caps a page at
`MAX_SCAN_BLOCKS_PER_PAGE` (144), a response at
`MAX_NOTE_SCAN_RESPONSE_BYTES` (64 MiB), and each per-block records array at `MAX_NOTE_SCAN_RECORDS_PER_BLOCK`
(`floor(MAX_NOTE_SCAN_BLOCK_WEIGHT_UNITS / MIN_NOTE_RECORD_OUTPUT_WEIGHT_UNITS)`, where the constants are 4,000,000
weight units and 36 weight units: every note leaf needs its own minimum 9-byte serialized Bitcoin output). The combined
payload hex per block is capped by `MAX_NOTE_SCAN_PAYLOAD_HEX_LENGTH` (8,000,000 characters, the 4 MB block-weight
maximum expressed as hex). The frontier length is exactly `NOTE_TREE_DEPTH`; ciphertext uses the shared
`NOTE_CIPHERTEXT_HEX_LENGTH` bound (352 lowercase hex characters). State-root group names come from the core
`GROUPS` definition, and each value must be 64 lowercase hex characters. Field elements use canonical decimal
encoding below the BN254 scalar modulus. Hashes and state roots are exactly 64 lowercase hex characters.
The parser also caps nested JSON at `MAX_NOTE_SCAN_JSON_DEPTH` (32); note-tree indexes cannot exceed
`MAX_NOTE_TREE_LEAVES` (`2^NOTE_TREE_DEPTH`).

### 前端第一次扫描

第一次扫描先调用异步 `initialScanStart(network)`，然后按顺序调用
`fetchAgreedNoteScans` → `scanNotesForViewKeys({ expectedStart })`，并保存返回的 `scanEnd` 作为后续游标。
`initialScanStart` 返回 `Promise<{ height, leafCount: 0, noteRoot }>`；空树根由空 frontier 计算，不是硬编码值。
深度重组或旧游标缺少根时，也从 `initialScanStart(network)` 重新扫描。

Across nodes, `hash`, roots, frontiers and leaf indexes are classified as root data. Payloads, commitments, refunds,
nullifiers, mints, claims and decode-failure counts are identification data; a nullifier disagreement is therefore
`NOTE_SCAN_IDENTIFICATION_MISMATCH`. Unknown JSON fields are ignored during both comparison and scanning.
| GET    | `/merkle/path/:commitment`                    | `leafIndex`, `pathElements`, `pathIndices` (1 = right child), `root`. Wallets must not call it: asking reveals which note they hold; they keep the tree from `/notes/scan` leaves                                                                                                                                                                                      |
| GET    | `/nullifiers/:nf`                             | `spent`                                                                                                                                                                                                                                                                                                                                                                |
| GET    | `/digests/:height`                            | DIGEST roots reported for that height, the local root and whether each matches                                                                                                                                                                                                                                                                                         |
| POST   | `/relay/tx`                                   | Body: one raw transaction in hex (≤ 800,000 characters). Answer: `txid`                                                                                                                                                                                                                                                                                                |

## Explorer API

Explorer records are built once from each replay step and kept in that height's block record. Reorg rollback removes
the records above the fork with the existing block-record undo path. Responses do not search by address or owner, and
they do not include mempool transactions. Every response includes `height`, `blockHash`, `stateRoot`,
`confirmations`, and `final`. The top-level metadata on `/explorer/blocks` and `/explorer/series` describes the tip:
`confirmations` is 1 and `final` is false while a tip block exists. Entries returned by `/explorer/blocks` carry
metadata for their own block height. A block is `final: false` while its height is among the newest six blocks
(`tip - blockHeight < 6`).
Per-IP request rate limiting is handled by the reverse proxy.

| Method | Path                                         | Parameters and answer                                                                                                                                        |
| ------ | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| GET    | `/explorer/blocks?cursor=&limit=`            | Descending block summaries. `cursor` is an exclusive canonical height; `limit` defaults to 50 and is capped at 50. `nextCursor` is the last returned height. |
| GET    | `/explorer/block/:height`                    | One block summary and its ordered `transactions` array.                                                                                                      |
| GET    | `/explorer/tx/:txid`                         | One transaction record plus its containing block metadata. `txid` is 32-byte lowercase hex.                                                                  |
| GET    | `/explorer/series?metric=&from=&to=&points=` | One whitelisted metric, sampled at fixed 144-block bucket intervals, with no more than 500 points. `points` defaults to 500.                                 |

Explorer fields and their sources:

- Response `height`, `blockHash`, and `stateRoot` come from the current replay tip and the follower's per-height block
  record. Per-block versions come from the block source's block hash and the state root produced by replay after that
  block. `confirmations` is `tipHeight - height + 1`; `final` is derived from the same heights using the six-block
  rule above.
- Block `timestamp` is the Bitcoin block header time (`block.time`). `counts` counts replay events by type, including
  rejected ZSAT transactions. `stats.issuedAtomic`, `circulatingAtomic`, `burnedAtomic`, `shieldedPoolAtomic`,
  `notesTotal`, and `nullifiersTotal` come from the replay ledger after the block. `priceSatsPerZsat` is the ledger's
  current consensus market price. `tradeVolumeSats` sums public sale amounts in that block's `roundSales` entries.
  `nodes` is the count from `countValidMarketNodes(nodeLedger, height)`.
- MINT `shares`, `stage`, and `paidSats` come from the accepted replay event. `hasReferrer` is a boolean derived from
  whether the MINT payload's public `referral.referrerPk` field is nonzero; under mint referral mode `btc-10pct` it
  says whether the BTC referral was established, and `referralPaidSats` gives the sats paid to the referrer. CLAIM `entitlementCount` is the length of
  the accepted event's claimed entitlement identifiers. CLAIM payload records contain identifiers, not amounts; the
  entitlement amounts are held in replay state and are not public chain bytes, so the Explorer omits amounts, owners,
  and note contents.
- LIST `lots[].amountAtomic` and `lots[].priceSats`, and `burnAtomic`, are the public share table and seller burn from
  the accepted LIST payload as recorded in its replay event. BUY and CANCEL `lots` are looked up from the replayed
  public listing by listing transaction id and lot index. BUY `totalPriceSats` is the BigInt sum of its lot prices.
- BUY `burnAtomic` comes from the accepted market-spend replay event. BUY settlement burns zero atomic units; the
  seller burn was already applied by the earlier LIST transaction. CANCEL `burnAtomic` is zero because canceling
  refunds the lot but does not refund or add to the earlier LIST burn. The cancellation's public lot amount and price
  come from the replayed listing.
- TRANSFER `nullifiers` and `commitments` come from accepted replay proof outputs. `feePayer` is set during replay from
  the public TRANSFER payload field `relayNodePayoutScriptHex` (`node relay` when present, otherwise `self`).
  `feeSats` is the actual raw transaction input value minus output value computed during replay.
- STAKE and UNSTAKE `amountAtomic` and `payoutScriptHex` come from the public replay event and node stake record.
  DIGEST `stateRoot` and `apiUrl` come from the accepted DIGEST payload. VOUCHER_BUY `count` comes from the accepted
  payload. Rejected transactions expose only `type`, `txid`, `valid: false`, and a generic replay rejection reason;
  verifier details are not exposed.
- Series metric names are `issued`, `circulating`, `burned`, `shieldedPool`, `price`, `volume`, and `nodes`. The
  supply, price, pool, and node metrics are snapshot values from the last recorded block in each 144-block bucket;
  `volume` is a flow metric and sums `tradeVolumeSats` across every block in that bucket. Points are keyed by the
  bucket's first height. Numeric amounts are canonical integer strings.
- Rejected records always return the fixed reason `transaction rejected by replay validation`. Replay rejection
  details can contain verifier-specific data that is not public in the transaction, so the public API does not
  forward those internal reasons.

Explorer query errors use 400 `INVALID_PARAMETER` or `INVALID_METRIC`, 404 `NOT_FOUND`, 405
`METHOD_NOT_ALLOWED`, 413 `RESPONSE_TOO_LARGE`, and 429 `RATE_LIMITED`. The response body limit is 2,000,000 bytes.
Explorer requests are limited to 60 per connection and 600 globally per minute using in-memory counters; no IP
address is read or stored for this limiter.

Field elements (`commitment`, `nf`) are canonical decimal strings below the BN254 scalar modulus. Errors answer
`{ "error": { "code", "message" } }` with 400 (bad parameter), 404, 405, 413 (body too large), 422 (the Bitcoin node
rejected the relayed transaction) or 500 (no details).

`newCommitments[].sourceData` carries public facts needed to verify a note when its source transaction is outside the
requested scan page. BUY records include `buyerPk`, `buyerKeyIndex`, and `valueAtomic` alongside `listingTxid` and
`lotIndex`; UNSTAKE_RELEASE records include `unstakeRefundPk` and `stakeAtomic`; REFUND records include `listingTxid`,
`lotIndex`, `sellerRefundPk`, `sellerRefundViewPkHex`, `sellerRecognitionCiphertextHex`, and `shareTableAtomic`.
Wallets derive their keys locally and recompute each commitment before crediting a note.

### Note-scan trust model

When multiple nodes are queried, the wallet compares each block's state root across those nodes; a single dishonest
node that reports a different root is detected and its scan is rejected. With only one node, the state root itself
comes from that node and cannot be independently verified. Running your own node or connecting to more nodes removes
this single-node trust. The wallet UI should show: “单节点结果无法独立验证；运行自己的节点或连接更多节点可以消除这个信任。”

Before initial replay is ready, `GET /status` returns HTTP 200 with `syncing: true` and `progress` containing
Bitcoin Core's `initialblockdownload`, `blocks`, `headers`, and `verificationprogress`, plus `requiredStartHeight`.
Every other API endpoint returns HTTP 503 with error code `NODE_SYNCING`. The node waits and retries while Bitcoin
Core is unavailable, still in IBD, or below the block immediately before the replay start height. It never replays
from a lower height. Once ready, `/status` returns the normal chain fields above.

Each block's `refunds` array contains `{ listingTxid, lotIndex, spendingTxid, commitment }` records appended to the
refunds MMR while that block is applied. Array order is the ledger append order within the block; nodes replaying the
same chain therefore return byte-identical arrays. To verify a record, replay the block and compare it with the
corresponding refunds MMR leaf under that block's state root. No viewing key is sent to the node. Wallets decode LIST
payloads locally, recognize their own refund identity, and derive each refund note locally with `deriveMarketNote`;
they accept it only when the derived numeric commitment equals the returned commitment.

Each block's `nullifiers` are the accepted TRANSFER, LIST, and STAKE nullifiers, in transaction and input order, as canonical decimal
strings. `mints` contains accepted public MINT fields (`txid`, `buyerPk`, `rewardOwnerPk`, `rewardRole`, `rewardValueAtomic`,
`rewardCredits`, `shares`, `stage`, `totalPriceSats`, `allocatedAtomic`, and `entitlementIds`; under `btc-10pct` also
`referralSats`, `referralPaidSats`, `referrerPk`, `referralPayoutScriptHex`, and `referralIgnoredReason`); `claims` contains accepted
claim transaction ids, claimed entitlement ids, and the public CLAIM note fields needed for local recovery. Claims do not repeat
MINT transaction ids; entitlement ids identify the claimed records independently of node history. All three
arrays are captured with the block and removed with it on a reorg, so replaying the same block produces identical JSON.
Wallets compare nullifiers locally and should not call `/nullifiers/:nf`, which would reveal which notes they track.

`scanNotesForViewKeys` returns `{ notes, listings, pendingEntitlements, warnings, spentNullifiers }`; note `spent` is `true`, `false`, or `"unknown"`.
Committed roots are required by default. `NOTE_SCAN_ROOT_MISMATCH` rejects absent or malformed committed roots,
frontiers, leaves, or group roots. `NOTE_SCAN_PAGE_DISCONTINUITY` rejects a page that does not continue its
`expectedStart` cursor; `NOTE_SCAN_IDENTIFICATION_MISMATCH` marks differing public scan records across nodes.
`NOTE_SCAN_RESPONSE_TOO_LARGE` rejects responses above the byte cap.
Only notes with `spent === false` count toward a locally known balance; notes without a matching spend secret remain unknown.
The scanner matches block nullifiers locally and counts only notes with `spent === false` toward wallet balances.
When `seedHex` is supplied, it scans sequential MINT keys with a gap limit of 20 and matches public `mints` by
`buyerPk`; the buyer's entitlement and the referrer's entitlement are tracked separately. For paged scans, pass the returned
`nextMintKeyIndex` (one more than the highest newly matched index, or unchanged when there was no match) and all earlier
claimed ids as `claimedEntitlementIds`. Results of earlier windows are merged by the caller: each result's
`spentNullifiers` lists the window's public nullifiers, merged into earlier notes with
`applySpentNullifiers(notes, spentNullifiers)`, and its `claimedEntitlementIds` clear earlier pending entries with
`applyClaimedEntitlements(pendingEntitlements, claimedEntitlementIds)`, both before calculating balances.
Append each returned window's claims before scanning the next window.
Persist the returned listing metadata in caller-owned
wallet state and pass it back as `knownListings` on later pages, so a LIST and its refund can be found on different
pages. `knownListings` is a cache: seed recovery also scans on-chain LISTs and derives refund identities in the
configured bounded index range. The browser ignores refunds with invalid metadata or mismatched commitments and
returns those entries in `warnings`.

`/status.protocol` and `/status.stats` are recomputed by the node and are for comparison only. Wallets continue to
trust their built-in protocol constants and pinned verification-key hashes.

## Running a node

`node node-api/main.mjs` reads its settings from the environment (template: `deploy/signet/node.env.example`):
`ZSAT_NETWORK`, `ZSAT_CONFIG`, optional `ZSAT_START_HEIGHT` (if set, must equal the replay start height derived from
the consensus parameters; it is not needed for normal operation),
`ZSAT_API_HOST`, `ZSAT_API_PORT`, `ZSAT_BITCOIND_RPC_URL` (must be this machine), `ZSAT_BITCOIND_CREDENTIALS` (a file
holding `user:password` for an rpcauth account, or bitcoind's `.cookie`),
`ZSAT_POLL_SECONDS`. On bitcoind's first answer the node compares its chain name and genesis block with the ones of
`ZSAT_NETWORK` (`bitcoin-chain.mjs`) and exits with `BITCOIN_CHAIN_MISMATCH` when either differs. Blocks come from Bitcoin Core: the raw block goes through the chain extractor, and every
input's previous output comes from `getblock` verbosity 3 (amounts converted from Bitcoin Core's decimal text
exactly). Verifiers are the formal set in `src/formal-replay-callbacks.mjs`, the same one the replay command uses.
Install the Python extractor dependency before starting the service, in a venv whose `bin` comes first on the node's
`PATH` (`python3 -m venv .venv && .venv/bin/python -m pip install -r e2e1/requirements.txt`; system Python on recent
Debian and Ubuntu refuses a plain `pip install`); startup runs an extractor dependency self-check before following.
`deploy/signet/` holds the server setup, systemd units and a connection diagnosis script. Step-by-step instructions
for a node without stake, and for comparing its state roots with public nodes: `docs/OBSERVER-NODE.md`.

To print the frozen replay start height for a network, run
`node node-api/print-mint-start-height.mjs --network <regtest|signet|rehearsal|mainnet>`. It prints only the decimal height;
mainnet, whose MINT start height is not frozen, exits with `MINT_START_HEIGHT_NOT_FROZEN` on stderr. Signet is frozen
at height 330980 (second signet reset, 2026-11-12), the rehearsal at 336130.

Not in v0.1: persistence of the block records (a restart replays from the start height) and `/referrers/:zref`
(after 08c step 4). The replay ledger also keeps every output it has seen, so memory grows with the chain; trimming
that set to protocol-relevant outputs is a consensus-adjacent change and is listed for M5.

## Carrier origin index on disk

`ZSAT_ORIGIN_INDEX_FILE` (an absolute path, required on mainnet and the rehearsal) keeps the carrier origin index in a SQLite database
(`origin-index-store.mjs`, `node:sqlite`) instead of memory: every Taproot output created since the start height,
with the first input script of the transaction that created it. It is not part of the state root. Each block is one
transaction; its undo rows stay on disk for the market undo window (2016 blocks), so rollbacks and failed blocks
revert it exactly, and a crash leaves the last committed block. The metadata records the height, block hash, row
count and a set hash (the sum modulo 2^256 of SHA-256 over every output row and every transaction row with its unspent
count), which the store checks against its rows when it opens and which `verifyIndexMeta` compares with a snapshot
header. The set hash only confirms that this node's own files and backups are intact; it cannot vouch for a snapshot
or database received from anyone else. Keys and origin scripts are stored as the exact text the in-memory index uses,
so the store accepts every input the in-memory index accepts. Disk: the undo rows of the 2016-block window are
estimated at about 1.6 MB per mainnet block (about 3.3 GB for the window with binary keys; the text keys used here
take more), so plan for about 5 GB in addition to the live index. The node recreates the file empty at every start
because it replays from its start height; a snapshot restore can instead copy a backup taken between blocks
(`backupTo`). Without the setting (signet and regtest) the index stays in memory.

## A changed phase two opening height

The opening height is part of the release and is in no state root, so a node cannot see from the chain that it ran with
another one. On mainnet and its rehearsal the node therefore keeps `<ZSAT_ORIGIN_INDEX_FILE>.opening-height.json` with the opening height
it runs with and the highest block it has processed (`opening-height-record.mjs`). A release with another opening height
starts normally as long as neither the old nor the new height has been reached. Once one has, the node refuses to start
with `OPENING_HEIGHT_CHANGED`: it was upgraded too late and judged blocks by the old height.

After checking that this is the right release, the operator sets `ZSAT_REPLAY_FOR_OPENING_HEIGHT` to its opening height;
any other value is refused, and so is the setting on a network without launch phases. The node then deletes its saved
DIGEST state (those DIGESTs carry state roots of the old ledger; one that was already broadcast may still confirm) and
replays from the mint start, as at every start. Until the replay is complete the log and `/status`
(`progress.openingHeightReplay`: `reason`, `from`, `to`) name the reason, every other route answers `NODE_SYNCING`, no
DIGEST is sent, and the record keeps the old height, so a node stopped halfway still needs the setting. Afterwards the
setting has no effect and can be removed.

If such an old DIGEST confirms during or after the replay, every node judges it alike: it is refused when its stake does
not exist, phase two is not open at that block, or the stake has a DIGEST at the same or a higher height. Otherwise it
counts, and where its root differs from the ledger's the stake is DEVIANT: it loses nothing, but it is no valid node and
has no vote in upgrade proposals until its next DIGEST, which the node sends when the DIGEST interval is due.

The record is not a cache: deployment and clean-up scripts must leave it alone. A node without one (a new node, a
deleted file, another index path or machine) starts with this release's opening height, discards any saved DIGEST state
and replays, so its ledger is right, but nothing warns the operator that the height changed. A damaged or incomplete
record stops the node with `OPENING_HEIGHT_RECORD_INVALID`. After checking that this is the right release, delete the
file and start the node. Do not restore an older copy: the highest block it names may be too low to notice a change.

## Node.js release

The node runs only on Node.js v22.23.5 exactly (`REQUIRED_NODE_VERSION` in `node-version.mjs`): it refuses to start on
any other release, both `package.json` files pin it in `engines` with `engine-strict`, `npm run check:node-version`
checks it, and `deploy/signet/setup.sh` requires it. Node 22 prints an `ExperimentalWarning` for `node:sqlite`, which
the node uses for its on-disk indexes; the warning is expected.

## Optional node-funded private relay

The relay is disabled unless `ZSAT_RELAY_ENABLED=true`. On mainnet and the rehearsal the node refuses to start with it enabled, judged by
both `ZSAT_NETWORK` and the genesis block of the connected bitcoind (`RELAY_MAINNET_BLOCKERS` in `relay-quotes.mjs`
lists why). When enabled, configure
`ZSAT_RELAY_NODE_PAYOUT_SCRIPT_HEX` to the node's stable canonical payout script,
`ZSAT_RELAY_CARRIER_KEY_FILE` to a local 0600 key file, and `ZSAT_RELAY_QUOTES_FILE` to a local 0600 quote journal.
`ZSAT_RELAY_CARRIER_SEED_HEX` may supply a 32-byte seed instead of a key file. Both seed sources require
`ZSAT_RELAY_CARRIER_INDEX_FILE` (a local 0600 counter file); configure exactly one of key file or seed environment
variable. When relay or automatic DIGEST is enabled, both `ZSAT_DIGEST_STATE_FILE` and
`ZSAT_RELAY_CARRIER_INDEX_FILE` must be explicitly configured as absolute paths. On first setup, create the v2
key file and index together at index 0; for seedHex mode, provision the index at 0 before first startup. If a v2
key or seedHex configuration has a missing index, startup fails with `RELAY_CARRIER_INDEX_MISSING`; restore the
index from backup before restarting. Legacy
key migration can recover its index from the legacy key file. Run exactly one node process per relay key: systemd
is responsible for ensuring a single process, and the same key file must never be used by multiple node processes
at the same time. The key file
contains only `zsat-relay-carrier-key-v2` and `seed=<64 lowercase hex characters>`. Legacy
`zsat-relay-carrier-v1` files also contain `next_index=<canonical decimal u64>`; on startup, the node writes the
larger of that value and any existing index to the index file first, then atomically replaces the key file with
v2, and logs one migration event. If startup stops between those writes, the next startup repeats the migration
without lowering the index. The node derives a domain-separated Schnorr key at each index and persists the next
index before using the key. The counter file format is `zsat-relay-carrier-index-v1` followed by
`next_index=<canonical decimal u64>`. `ZSAT_RELAY_MAX_QUOTES` is optional (default 20, range 1–1000). The quote
journal stores active plans and local derived carrier keys so startup can relock unexpired inputs; protect it with
0600 permissions. Bitcoin Core's wallet supplies only funding-input signatures; the node signs its carrier tapscript
input in JavaScript. The quote service allows 60 quote requests per connection per minute, locks selected outpoints,
and expires quotes after 120 seconds or the next height.

`POST /relay/quote` accepts `{ operation, outputs, nullifiers, lotCount? }` and returns the exact two-phase funding
plan, node-computed vsize and fee rate, total required vouchers, node payout script, and expiration. TRANSFER may
request only its 240-sat P2A marker. LIST may request only the 240-sat P2A marker and one 330-sat P2TR anchor per
lot. The per-transaction advance cap is `RELAY_MAX_ADVANCE_SATS` (50,000 sats, operational rather than consensus
parameter). The node records each broadcast's satoshi advance and voucher entitlement for reconciliation. Wallet
code must bind the returned reveal outputs into the proof before submitting.

The node quotes only while the chain counts its configured payout script (`ZSAT_RELAY_NODE_PAYOUT_SCRIPT_HEX`) as a
valid staked node's at the next block, by the rule wallets apply before paying a relay node; otherwise
`POST /relay/quote` answers 503 `RELAY_NODE_NOT_STAKED` and nothing is funded or reserved.

Per-client limits (two active quotes, requests per minute) are counted by the peer address. Behind a TLS reverse
proxy on the same host every request has the proxy's loopback address, so set `ZSAT_CLIENT_ADDRESS_HEADER` to the
header the proxy overwrites with the client address (for example `x-real-ip`); the node reads it only from a loopback
peer and uses it as an in-memory key, never logged or stored. Without it all users share one client's limits.

`POST /relay/cancel` accepts `{ quoteId }` and returns `{ cancelled: true }` after an unused active quote's wallet
inputs have been unlocked and its nullifiers released. A quote being submitted, committed, or already absent returns
`QUOTE_NOT_CANCELLABLE`; overlapping cancellations return `QUOTE_IN_PROGRESS`. The request counts against the
client's relay request limit and its body may be at most 1,024 bytes. If unlocking fails, the quote remains
reserved and cancellation can be retried. A wallet selecting new notes after a quote must await successful cancellation
on the same node before requesting a replacement; on failure it must stop rather than issue a conflicting quote.
The node writes the quote to its journal as `cancelling` before it unlocks anything; if that write fails nothing is
unlocked and the quote stays reserved. A node that restarts with a `cancelling` row unlocks that quote's inputs that
are still locked and unspent (inputs already unlocked before the stop need nothing) and does not restore the quote; if
the row's inputs cannot be read or the unlock fails, startup stops and the row stays in the journal. An active quote
that expired while the node was down is released at startup the same way, with or without its carrier key.
A quote the node gives up while running (expired, or its submission failed before anything was broadcast) takes the
same path: `cancelling` is journaled, the inputs are unlocked, and only then is the row dropped; a failed write or
unlock keeps the quote reserved and is retried: after 30 seconds, then at doubling intervals up to 8 minutes. A
wallet's own `/relay/cancel` is not delayed by that wait.
If a quote request fails after the wallet locked its inputs (plan rejected, input conflict, advance limit, height
unavailable, first journal write failed), the inputs are unlocked at once. Should that unlock fail too, the request
still answers with its own error, and the node retries the unlock on every poll until it succeeds; an input that a
later quote has reserved in the meantime is left to that quote.
While the node's payout script is not a valid staked node's, every quote request is refused with
`RELAY_NODE_NOT_STAKED`; the operator log names the cause once when the refusals start, and again only after a quote
has succeeded in between.

`POST /relay/submit` accepts the quote ID, operation, proof-bound output vector, payload and payload hex, and
`creditsSpent`. The node validates the payload and proof, exact outputs and voucher count, expiry, and payout script
before it signs and broadcasts. For TRANSFER and LIST alike the payout script checked is the payload's
`relayNodePayoutScriptHex`, which must equal the quoting node's own script (`PAYOUT_SCRIPT_MISMATCH` otherwise); a LIST
names no market node of its own. Immediately before signing, it confirms the proof root and nullifiers are current,
LIST anchor indexes still bind the quoted 330-sat P2TR outputs, and every reserved funding outpoint remains unspent
according to Bitcoin Core's mempool-aware `gettxout`. A quote reserves its input outpoints and nullifiers; submit is atomic and a broadcast
nullifier stays reserved until chain replay marks it spent. Rejected or expired drafts release only their own inputs.
Each client IP may hold at most two active quotes. After signing and before broadcasting, the node recomputes the
real vsize and fee of the signed commit and reveal from the final raw transactions; if either fee is below the quote
or either vsize exceeds the quoted size, it broadcasts nothing, releases the quote's locks and answers
`RELAY_SIGNED_TX_MISMATCH`. The node writes the signed commit to the journal in state `committing` before it
broadcasts the commit, and changes the state to `committed` after the broadcast. The journal also records the
reveal txid, which is fixed once the reveal is signed. If the commit broadcast fails, the node decides at once as a
restart would: a commit bitcoind knows makes the quote `committed`; an unknown commit releases the quote and its
locks; if the commit's status cannot be read, the quote stays `committing` with its locks until the timeout below.
On restart, a `committing` quote whose commit is confirmed or in the mempool becomes `committed`; otherwise the node
rebroadcasts the saved commit when its inputs are still unspent, and releases all of its input locks when they are
not. A rebroadcast that bitcoind rejects keeps the quote `committing` and does not stop startup. If commit broadcasts but
reveal fails, the quote and carrier key remain in the journal and the node retries the reveal itself on every mempool
poll until it is accepted or the quote times out; an operator can also retry it with `POST /relay/retry-reveal` and
`{ quoteId }`. Retry first checks the commit: if it is neither confirmed nor in the mempool, the node rebroadcasts the
saved commit and then the reveal; if the commit's inputs were spent by another transaction, the quote expires as
below. Before retrying or expiring, the node checks the recorded reveal txid: a reveal bitcoind already knows is
booked in the advance ledger and its nullifiers stay reserved, as after a normal broadcast. A `committed` or
`committing` quote whose reveal is still unknown `RELAY_COMMITTED_TIMEOUT_BLOCKS` (6) blocks after the commit was
prepared becomes `expired_committed`: a confirmed commit returns its change and carrier outputs to the
wallet, and a commit that left the mempool releases all of its input locks. Six blocks (about an hour) leaves time
for an operator retry or CPFP while bounding how long funds stay locked. A commit that is still in the mempool when
the timeout passes also expires. The expiry moves through `expiring` and becomes `expired_committed` only after every
unlock succeeded; a failed unlock is retried on the next poll. An expired quote whose commit confirmed still owns its
carrier output: the node sweeps it back to a fresh wallet address through the carrier leaf, with no P2A output, so the
extractor does not read the payload and replay ignores the sweep. The node sweeps once every nullifier of the quote is
spent (the sweep publishes the payload and proof, which someone could otherwise complete), or after
`RELAY_CARRIER_SWEEP_DELAY_BLOCKS` (1,008) blocks if they stay unspent; a reveal that lands after expiry is booked
instead. When the sweep confirms, the journal entry and its carrier key are deleted. The journal records every state change, so restart sees the same state; an `expired_committed` entry holds
no reservation and never conflicts with a later quote at restart. Mempool
polling releases nullifier reservations after a reveal is evicted or replaced while its nullifiers remain unspent.
For a stuck transaction,
an operator may construct and sign a child spending the transaction's P2A anchor and submit its raw hex through the
existing `POST /relay/tx` endpoint; CPFP is outside the quote/submit path.

### Relay losses

One note can be relayed through two nodes at once. Chain replay accepts one of the two reveals, and the other node has
paid its fees for nothing. A node limits this in two ways.

Before it signs, the node checks every nullifier of the submission against chain replay and against its own bitcoind's
mempool, scanned again for that submission. A transaction counts as a spend only if its payload's proof verifies and
binds that transaction's outputs, so nobody can block a note by writing its nullifier into a worthless payload. A spent
note answers `NULLIFIER_ALREADY_SPENT`; if the check cannot be made (the scan takes over 20 seconds, the RPC fails, or
the node has not applied bitcoind's newest block) the node signs nothing and answers 503 `NODE_SYNCING`. Quotes are
checked against the last scan, and refused with `NODE_SYNCING` until the first scan after a start has finished. A
committed quote's reveal is not sent again once another transaction spends its note: the quote expires and its carrier
is swept. The check cannot see a transaction that has not reached this node's mempool, so two nodes asked within the
propagation delay can still both pay.

The rest is bounded by two limits, in sats:

| Variable                            | Default | Meaning                                                                          |
| ----------------------------------- | ------- | -------------------------------------------------------------------------------- |
| `ZSAT_RELAY_MAX_OUTSTANDING_SATS`   | 200000  | advances in open quotes and in broadcasts not yet confirmed and credited         |
| `ZSAT_RELAY_LOSS_BUDGET_SATS`       | 200000  | advances lost in the last 144 blocks plus the outstanding ones                   |

A quote that would pass either limit is refused with the same 503 `INSUFFICIENT_NODE_FUNDS` a wallet gets from a node
without funds. Quotes already given are still carried out, and `/relay/retry-reveal` and sweeps go on. Vouchers earned
from other relays never offset a loss. `0` stops new quotes. The operator log says when quoting pauses and resumes, with
the amounts; `/status` shows only `paused`. Losses are kept in the quote journal (`advanceLosses`), so a restart does
not refill the budget. An older release reads such a journal but drops the losses when it writes it.

On every poll each broadcast advance is settled against chain replay, by its reveal txid. An advance whose vouchers were
credited leaves the ledger after 6 confirmations. One that was not is booked as a loss, with an `ALERT` line in the
log:

| Reason                   | What happened                                                                        | Amount booked             |
| ------------------------ | ------------------------------------------------------------------------------------ | ------------------------- |
| `REJECTED_BY_REPLAY`     | the reveal confirmed but replay refused it: usually the note was spent first         | the advance               |
| `VOUCHERS_NOT_CREDITED`  | accepted, but the node's stake was not valid in that block, so it earned no vouchers | the advance               |
| `NOT_IN_REPLAY`          | 6 confirmations in bitcoind, and replay of that block found no ZSAT transaction      | the advance               |
| `REVEAL_CONFLICTED`      | the reveal can no longer confirm, usually because the node cancelled it (below)      | commit and cancelling fee |
| `REVEAL_MISSING`         | the reveal vanished from the mempool and the wallet does not have it either          | the advance               |
| `STATUS_UNREADABLE`      | its status could not be read for 6 blocks; corrected once it can be                  | the advance               |
| `REVEAL_NEVER_BROADCAST` | the quote expired with its commit paid; the carrier is swept                         | commit fee and reveal fee |

A block can hold several relays of one node; which of them were credited is worked out from the growth of the stake's
`vouchersOwed` in that block. If that is ambiguous they are all booked as losses and the log says so. A payload that
names the node but spends no voucher is left out of this, so a stranger cannot cause it.

An advance stays outstanding until its reveal is settled or can no longer confirm. A reveal that has left the mempool
can come back, because bitcoind's wallet sends it again by itself and so can anyone who kept it, so the node ends that
itself. Once the reveal has been gone for `RELAY_MISSING_REVEAL_BLOCKS` (6) blocks and its note was spent elsewhere, or
for `RELAY_CANCEL_REVEAL_BLOCKS` (144) blocks in any case, it spends an input of it back to its own wallet: the
50,000-sat carrier output if the commit confirmed, otherwise an input of the commit, which makes both impossible. The
advance stops counting when that transaction has 6 confirmations. It costs the fee of that transaction and, if it was
paid, the commit's. If the node cannot do it (the log says `not cancelled, retrying`), the advance stays outstanding;
send the reveal again with `sendrawtransaction` and the `hex` that `gettransaction` gives for it.

Two costs are accepted. While the mempool cannot be scanned, a committed quote's reveal is not sent again: the node
cannot tell whether the note is spent, and a second spend would cost the whole advance instead of the commit fee and
the sweep. And a mempool transaction the node's parser rejects is logged and ignored; refusing every submission while
one is present would let a single odd transaction stop the relay. The parser reads every version and script Bitcoin Core
relays by default, so this has not been seen.

A row of `advanceLosses` that cannot be read does not stop the node. It is logged with an `ALERT` and counts from the
current block, as the whole budget when its amount is unreadable, so new quotes pause for up to 144 blocks. To correct
it, stop the node, edit or remove that row in `ZSAT_RELAY_QUOTES_FILE`, and start the node again.

**Before the first start of a release with this guard** on a node that has relayed: releases before it never settled
the advance ledger, so the first polls settle every relay since launch. Old ones that replay rejected give one `ALERT`
line each and do not count if they are older than 144 blocks. Those whose reveal vanished count as outstanding until
the node has cancelled them, about 150 blocks, and can pause new quotes that long.
`scripts/check-relay-journal.mjs` shows this beforehand. It only reads the journal and asks bitcoind's wallet; the old release can keep running. With the node's own settings and user:

```
sudo -u zsat bash -c 'set -a; . /etc/zsat/node.env; node scripts/check-relay-journal.mjs'
```

It lists every row with its state (`confirmed`, `mempool`, `missing`, `conflicted`), the sums at the start and once
the missing reveals are settled, and exits with 2 if new quotes would still be paused then. The script needs only itself
and `node-api/bitcoind-rpc.mjs` in the same layout, so it also runs from a copy outside the release directory.

After the start, `/relay/quote` answers `NODE_SYNCING` until the first mempool scan is done, and `/relay/submit` can take
up to 20 seconds while the node catches up with a new block. If `ZSAT_RELAY_NODE_PAYOUT_SCRIPT_HEX` is to change, wait
until the ledger is empty: relays under the old script are not recognised as credited and would be booked as losses.

MINT 窗口包含首尾高度：主网和 regtest 的 12,096-block duration 覆盖 12,097 个高度，signet 的 144-block duration 覆盖 145 个高度。提前提交的 MINT commit 仍花费资金，但推荐绑定不生效；带推荐人的提前 BUY commit 会使 BUY 无效并损失买家提交的 BTC。钱包检查 `statusView.height + 1 >= mintStartHeight`；共识只看 commit 交易本身的上链高度，它所花的 UTXO 可以更早或尚未确认，所以不要求载体 UTXO 带确认高度。

# Automatic DIGEST

Automatic DIGEST is disabled unless `ZSAT_NODE_SIGN_KEY_FILE` points to a file containing exactly 32 bytes of hex.
The file must have mode `0600` or stricter. `ZSAT_DIGEST_SAFETY_MARGIN_BLOCKS` defaults to `24` and accepts values
from `0` through `143`. `ZSAT_DIGEST_MAX_FEE_RATE_SAT_VB` defaults to `50` and accepts values from `1` through
`1000`. `ZSAT_DIGEST_EMERGENCY_MAX_FEE_RATE_SAT_VB` (from the normal cap through `1000`, default equal to the normal cap,
which turns it off) is the cap used once at most `ZSAT_DIGEST_EMERGENCY_BLOCKS` (default `6`, from `0` through `143`)
blocks remain before the DIGEST deadline; before the first accepted DIGEST there is no deadline and the normal cap
applies. The node logs one warning when it switches to the emergency cap. Each bump uses the larger of the node's
two-block fee estimate and the previous rate plus 1 sat/vB, and is refused above the cap in force. Example: if a DIGEST
commit (about 150 vB) and its reveal come to 400 vB together, the default 50 sat/vB cap allows 20,000 sats; with
`ZSAT_DIGEST_EMERGENCY_MAX_FEE_RATE_SAT_VB=200` and `ZSAT_DIGEST_EMERGENCY_BLOCKS=6`, the last six blocks before the
deadline allow up to 80,000 sats. `ZSAT_DIGEST_STATE_FILE` selects the persistent state file and must be an absolute path when DIGEST is enabled.
The file must have mode `0600` or stricter. It contains the carrier commitment private key (not the node signing key),
funding information required to replace an unconfirmed DIGEST, the network and Bitcoin genesis hash, and the last
persisted tip height and hash, so keep it private.
On restart, pending state from a different network/genesis or a tip no longer on the current chain is discarded.
DIGEST signs `ZSAT_PUBLIC_API_URL`, the same value published as `/status.publicApiUrl`.

DIGESTs are paid by the bitcoind wallet named in `ZSAT_BITCOIND_RPC_URL`, the same wallet the relay advances fees from,
and work with the relay on or off. They need a carrier key (`ZSAT_RELAY_CARRIER_KEY_FILE` or
`ZSAT_RELAY_CARRIER_SEED_HEX`, with `ZSAT_RELAY_CARRIER_INDEX_FILE`); without one the node runs, reports
`digest.state: "unavailable"` and sends none. When the wallet cannot pay, the node keeps running and serving, reports
`digest.lastError: "DIGEST_INSUFFICIENT_FUNDS"`, and tries again at every new block; its stake stops counting as valid
144 blocks after its last accepted DIGEST.

## Launch phases

On mainnet and the rehearsal `/status` and `/status-view` carry `launchPhase`: `phase` (1: only MINT and the registration-only CLAIM are
accepted; 2: every type), `phaseTwoOpeningHeight` (`null` while phase two has no opening height) and `openAtNextBlock`
(whether a phase two payload is valid in block `height + 1`). Other networks do not send the field. A node whose release
has another opening height reports another `phaseTwoOpeningHeight`; wallets treat it as outdated.

## Rule documents

A network that starts with rule version 4 is identified by two hashes: the SHA-256 of `docs/rules/zsat-rules-v4.md`,
which names that of the encoding document, and the SHA-256 of the network's parameter document
`docs/rules/zsat-params-v4-<network>.md`. At start the node reads these files and stops when one has an open value
(`RULE_DOCUMENT_UNSET`), does not fit the others or the parameters in the code (`RULE_DOCUMENT_MISMATCH`), or is not
the pinned text (`RULE_DOCUMENT_HASH_MISMATCH`), so `docs/rules` must be installed with the code. `/status` and
`/status-view` report both as `ruleDocuments`: `ruleHash` and `parameterHash`. The test networks have no such documents
and do not send the field.

## Upgrade signal

Every DIGEST reports `running_version` = the highest rule version this software implements on its network (`3` on the
test networks, `4` on mainnet and the rehearsal) and is built with the rule version active at the next block. `ZSAT_DIGEST_UPGRADE_SIGNAL=<lane>:<V>:<rule_hash>`
(optional; lane `normal` or `emergency`) makes the node signal that upgrade in its DIGESTs; it needs
`ZSAT_NODE_SIGN_KEY_FILE`, and startup fails unless `V` is an upgrade this software implements and `rule_hash` is its
implemented hash (rule version 2: `normal:2:ab340f2857215892d8563613ef12e88f242587e9836cd880d20c3e9d9a851bda`). The
node chooses H itself:

- this node's latest vote backs a live, undecided proposal for another (V, rule_hash), or for this setting's own
  (V, rule_hash) while V - 1 is not LOCKED_IN or ACTIVE yet (`holding`, with that proposal's H): every DIGEST replaces
  the node's vote, so the node keeps voting for that proposal until it is decided and only then acts on the setting. Changing the setting while the node's vote is live therefore cannot make that proposal fail (removing the
  setting still sends no signal, which withdraws the vote);
- version V - 1 is not LOCKED_IN or ACTIVE yet (`waiting`): the setting for V waits and the node sends no signal; if
  V - 1 FAILED, no proposal for it is live and the active rules are older than version 3 (so it can never be proposed
  again), the node is `stopped` instead: version V cannot follow it automatically;
- no proposal for (V, rule_hash) yet (`opening`): the node sends a DIGEST at once, with H = next block + 2,016 + 144
  on the normal lane (persisted in the DIGEST state file and reused while it still fits) or exactly next block + 288 on
  the emergency lane;
- a proposal in the configured lane is signalling (`signaling`): every DIGEST votes for its H;
- a proposal in the configured lane is followed only if this node's stake proposed it or, on the normal lane, its H is
  at most 2,304 blocks after its first signal (following another stake's proposal is logged as a warning); a foreign
  proposal with a far H is ignored and the node opens its own;
- a DIGEST carrying the signal was accepted but opened no proposal (`unbacked`, for example an emergency DIGEST that
  confirmed one block late): the node logs a warning and signals again with a new H (at once on the emergency lane, at
  most 6 times in a row, otherwise with the next regular DIGEST);
- the stake cannot open a proposal now (`blocked`: it already proposes another tuple in the lane, is in its failure
  cooldown, the lane already has 8 signalling proposals, or it is unstaking): the node reports why and keeps the
  signal on its regular DIGESTs only, so it does not spend a DIGEST per block;
- the tuple is locked in, active or failed, or this node's own proposal was cancelled or its window ended
  (`stopped`): the node sends no signal; remove the setting. From rule version 3 (`docs/rules/zsat-rules-v3.md`) a
  failed proposal blocks only its own (V, H, rule_hash): the node is not stopped by it, chooses an H that has not
  failed, and after a failure of its own waits out its cooldown (`blocked`) and proposes again; after 3 of its own
  proposals for the tuple in the lane failed in a row it stops (`stopped`, "repeated failures") and asks for the
  setting to be removed.

`/status.digest.upgradeSignal` shows `{ lane, V, state, H, proposalId, reason }`; `H` is `null` while the setting is
`configured` (before the first plan), `waiting`, or `stopped` because V - 1 FAILED, so readers must allow it. The
node logs every change of state; at startup it warns that the signal is not yet backed by a SIGNALING proposal. Once an upgrade this software
does not implement is active at the next block, the node stops sending DIGESTs and `/status.digest.state` is
`outdated`. See `docs/rules/zsat-rules-v2.md` and `docs/UPGRADE-GUARDIAN.md`.

`GET /status` includes `digest` with `state`, `lastError`, `lastRpcMethod`, `lastAttemptHeight`, `lastAcceptedHeight`,
`pendingTxid`, `stakeTxid`, `deadlineHeight`, `blocksUntilDeadline`, `feeCapSatPerVb` (the cap the last broadcast used)
and `emergencyFeeCap` (whether that was the emergency cap). `deadlineHeight` is the last height at which
the node still has a recent DIGEST (`lastAcceptedHeight + 144`); `blocksUntilDeadline` counts down to it and is negative
once the node has lost it. Both are null before the first accepted DIGEST. `lastError` is a stable code (`DIGEST_FEE_CAP_EXCEEDED`, `DIGEST_INSUFFICIENT_FUNDS`,
`DIGEST_INPUTS_SPENT`, `DIGEST_REJECTED_BY_CONSENSUS`, `DIGEST_REPLACEMENT_REJECTED`, `DIGEST_RPC_ERROR`, or
`DIGEST_RELAY_UNAVAILABLE`), never internal error text. `DIGEST_REPLACEMENT_REJECTED` marks a retryable Bitcoin Core
replacement rejection. States include
`disabled` (no signing key), `unavailable` (relay disabled), `no_stake`, `waiting`,
`ready`, `sending`, `pending`, `replacing`, `fee_capped`, `recovering`, and `error`. `fee_capped` (with `lastError`
`DIGEST_FEE_CAP_EXCEEDED`) means the next fee bump would exceed the cap in force (`feeCapSatPerVb`): the pending DIGEST
is only rebroadcast unchanged, and the node writes a warning with the blocks left to stderr at every block. A configured node selects the earliest still-active matching
STAKE and reports its `stakeTxid`. Because anyone can STAKE with this node's public key (and their own payout address),
a node never adds other matching stakes on its own (the M6 design first said it would sign for every matching stake;
changed 2026-12-01 so a stranger cannot keep a stake valid on this node's DIGEST fees): `ZSAT_NODE_STAKE_TXID=<txid>[,<txid>…]` (at most 8) names the
stakes it serves instead, each with its own DIGEST state file (`ZSAT_DIGEST_STATE_FILE` stays with the stake it
already records when that stake is listed, goes to the first listed stake when it records none, and to no stake when it
records an unlisted one; the others get `<name>-<txid>.json` beside it) and the same fee caps and upgrade signal;
`/status` `digest` then adds `servedStakes`. Each listed stake sends its own DIGEST, possibly in the same block, so a
node listing N stakes needs at least 2N confirmed UTXOs in its relay wallet (2 per DIGEST). A listed stake that is not an active stake of this key is logged and
skipped. A state file whose pending or accepted DIGEST belongs to another stake than the one served (a stranger's stake
served before the list was set, a replaced key's stake, an unstaked stake before a restake) has that DIGEST dropped,
never re-issued for the served stake.
`install.sh` keeps a `ZSAT_NODE_STAKE_TXID` line of `node.env` across redeploys, checked by the same rules the node applies
(hex digits, commas and spaces only; one line); a malformed line stops the run before anything changes. Once synchronized, it sends the first checkpoint immediately, then sends again when
the tip is at least `144 - ZSAT_DIGEST_SAFETY_MARGIN_BLOCKS` blocks beyond the latest accepted checkpoint. A pending
checkpoint is rebroadcast or fee-bumped at the next block; a reorg that removes an accepted checkpoint triggers a new
checkpoint. Secret key material is never included in status responses.

Create a signing key and print its public key with `node node-api/node-sign-key.mjs generate --out <file>`. The command
creates the file with mode `0600`, refuses to overwrite an existing path, and prints only the public key. To print the
public key for an existing protected key file, run `node node-api/node-sign-key.mjs pubkey --in <file>`. To create an
UNSTAKE signature, run `node node-api/node-sign-key.mjs unstake --in <file> --stake-txid <64-hex-txid>`. The command
prints only the signature. A browser client should receive that signature, never the private key.

M6: a node key derived from the wallet (ENCODING.md "Wallet-derived node signing keys") arrives as an activation code.
`node node-api/node-sign-key.mjs import --network <mainnet|signet|regtest|rehearsal> --out <file>` reads the code from stdin only
(a code given as an argument is a usage error, a terminal is refused), writes the key file like `generate` and prints
only the public key. `inspect --network <network>` reads a code from stdin and prints `<index> <public key>`. Errors
are printed as codes only (`NODE_ACTIVATION_CODE_INVALID`, `_LINES`, `_NETWORK`, `_VERSION`, `NODE_SIGN_KEY_EXISTS`).
`generate` and `import` never replace a key: the file is written to a temporary name, fsynced, linked into place and
the directory fsynced; a 0-byte target, as a power loss could leave, is removed first.

## 数字字段类型

金额和原子单位（包括 `*Atomic`、总 sats、手续费和燃烧金额），以及可能超过 `2^53 - 1` 的整数，必须使用规范十进制字符串。递增的 `payoutSeq` 也必须使用十进制字符串。新字段遵守相同规则。

有共识上界的小整数使用 JSON number：

- `unitPriceSats`、`price` 是 market price tick，由 `PRICE_TICK_FIXED_INTERVALS`、`PRICE_TICK_SCALE_BASE` 和
  `PRICE_TICK_HIGH_SEGMENT_MULTIPLIER` 约束，定义在 `packages/zsat-core/src/params/consensus.mjs`；BPS 由同文件的
  `MAX_LISTING_BURN_BPS`（上限）和 `MARKET_BPS_DENOMINATOR` 约束。
- `feeRateSatPerVb` 的上界为 `MAX_FEE_RATE_SAT_VB`，定义在 `packages/zsat-core/src/params/wallet.mjs`，由
  `node-api/fee-estimates.mjs` 使用。
- 高度使用 number，并由 chain follower 的安全整数校验约束（共识没有单独的高度上限）；`expiresHeight` 同样使用 number。
  索引和计数使用 number，受各自解析资源上限约束；版本受编码字段宽度约束（例如 DIGEST `runningVersion` 是 uint16）。
- `expiresAt`（毫秒时间戳）使用 number，且必须是安全整数。

新字段如果可能超过 `2^53 - 1` 或表示金额，必须使用十进制字符串。使用 number 的小整数必须在字段文档中写明对应的
共识上界及参数名/定义文件。

### `/notes/scan` sourceData 字段表

`sourceData` 整体可省略；下表列出存在时允许的字段。未列字段不得返回。JSON number 字段是有界 lot 索引。

| record type | 字段 | JSON 类型 | 数组上界 / 共识依据 |
| --- | --- | --- | --- |
| MINT | `role` | string (`buyer` / `referral`) | 无数组 |
| CLAIM | 无 | — | sourceData 不产生 |
| BUY | `listingTxid`, `buyerPk`, `buyerKeyIndex`, `valueAtomic` | string；`lotIndex` number | 无数组；`lotIndex` 范围由 `MAX_BUY_LOTS`（`packages/zsat-core/src/params/consensus.mjs`）约束 |
| UNSTAKE_RELEASE | `unstakeRefundPk`, `stakeAtomic` | string | 无数组 |
| REFUND | `listingTxid`, `sellerRefundPk`, `sellerRefundViewPkHex`, `sellerRecognitionCiphertextHex` | string；`lotIndex` number；`shareTableAtomic` string[] | `shareTableAtomic` 最多 `MAX_LIST_LOTS` 项（同上参数文件） |
| STAKE | 无 | — | sourceData 不产生 |
| LIST | 无 | — | sourceData 不产生 |
| TRANSFER | 无 | — | sourceData 不产生 |
| VOUCHER_BUY | 无 | — | sourceData 不产生 |
| UNKNOWN | 无 | — | sourceData 不产生 |

`/status` carries `relay.state`: `disabled` (no relay), `unknown` (the wallet query failed or has not run yet),
`ready`, `insufficient_funds` (fewer than two confirmed unlocked UTXOs, or the last quote failed for funds and the
wallet has received nothing since), or `paused` (a relay loss limit refuses new quotes, see "Relay losses"). It never publishes the wallet's balance, UTXO count or addresses. A quote the
relay wallet cannot fund answers HTTP 503 `INSUFFICIENT_NODE_FUNDS` with a generic message; the detail goes to stderr.

Set `ZSAT_PRESIGN_STATE_FILE` (an absolute path) to keep sellers' anchor presignatures across restarts. The node
writes a snapshot atomically at most every 5 seconds after a change, and once more at shutdown. On startup the saved
entries are re-verified against the replayed chain's lots: closed or invalid ones are dropped, and ones whose LIST is
not replayed yet are retried for up to 10 synced polls. The file is not rewritten until that restore finishes. A
malformed snapshot stops startup with `PRESIGN_SNAPSHOT_INVALID`; delete it to start empty. Unset, presignatures stay
in memory only.

### Forwarding presignatures between nodes (M22)

A seller's presignature that a node stores for the first time on `POST /listings/presigs` is forwarded to the other
current valid market nodes (stake active, newest DIGEST within the interval, a published `apiUrl`), in batches of up to
32 on `POST /peer/presigs`. What a node receives from a peer is never forwarded again (one hop), so each lot is sent at
most (nodes − 1) times. A peer that answers 405 (or 404) on `/peer/presigs` runs an older release and gets the
presignatures one by one on `POST /listings/presigs`; it is asked on `/peer/presigs` again after 6 hours. Every 6
blocks, and once after start, the node also asks its peers round robin (`GET /listings/:revealTxid/presigs`, at most
50 listings per peer a round) for the open lots it holds no presignature for. From each answer it keeps only the lots
it lacks, each once, and verifies them 8 at a time, yielding between steps; what it fetches is not forwarded. This
covers restarts, nodes that join later and anything a push lost.

A node already holding a lot answers `duplicate` before checking the signature, on both routes, so repeats cost no
verification. `/peer/presigs` has no sender authentication; nginx allows it 1 request a second per address (burst 5),
and the node a budget of 6,000 items a minute, separate from the sellers' 600.

Outbound requests (`node-api/peer-http.mjs`) resolve the peer's hostname through c-ares (`dns.promises.Resolver`, not
the thread pool: 3 s per query, 2 tries, at most 2 lookups at once) and refuse it unless every address is public
(loopback, private, CGNAT, link-local, site-local, Teredo and similar ranges are refused; regtest allows them). Outside
regtest the port must be 443 or 1024 and above. The request connects to that one checked address; TLS certificates
are verified, redirects are not followed, each request has 10 s in all (the DNS lookup included) and each answer 64 KB
(512 KB for a catch-up answer). A peer's address is resolved again after 5 minutes.

Limits are kept per resolved address, so stakes that name the same host share them: 60 requests and 2 MB a minute and
one request at a time. Per stake: a queue of at most 1,000 lots (the oldest is dropped and counted) and a backoff of
30 s, 2 min, 10 min and then 30 min after consecutive failures. Queued lots expire after 24 hours; a lot the peer has
not replayed yet is asked again each block, at most 12 times. With at most 64 peers the queues stay under about 16 MB;
nothing is written to disk. `/status` shows `presignForwarding` (the first 16 peers in full, the rest counted; a
peer's error code is kept only if it is a short code). `ZSAT_PRESIGN_FORWARDING=off` turns forwarding and catch-up off
(default `on`).

Two behaviours are accepted as they are:

- A presignature sent to an older release through the one-by-one fallback arrives there on the sellers' route. If
  that node is upgraded later and still answers 405 until this node asks `/peer/presigs` again (6 hours), a lot can
  be forwarded one hop further than usual; the lot is still deduplicated everywhere and the extra hop is bounded.
- While a catch-up round talks to an address, pushes to that address wait for it (one request at a time per address).

A catch-up whose address is busy (another stake may name the same host) waits in line for it, up to 30 seconds a
round, instead of skipping the round; a stake that is backing off does not take its address at all. So a stake that
points at an honest node's address and fails every request cannot make the honest node skip catch-up.
