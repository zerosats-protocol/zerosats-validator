# Canonical state-root format

State roots hash the canonical snapshot returned by the replay engine. This specification is version 1.

## Hash input

The SHA-256 input is the UTF-8 byte sequence `ZSAT-STATE-v1`, one zero byte, then the serialized state value. The domain
tag prevents state snapshots from being confused with other SHA-256 uses.

All lengths and collection counts are unsigned 32-bit little-endian values. Text is UTF-8. Arrays preserve element
order. Object keys must contain only ASCII characters; non-ASCII keys are rejected. Keys are sorted in byte order
(ASCII). No locale collation is used. Each object key is
serialized as a string value followed by its value.

|  Tag | Type                | Encoding after tag                                                  |
| ---: | ------------------- | ------------------------------------------------------------------- |
| `00` | null                | none                                                                |
| `01` | false               | none                                                                |
| `02` | true                | none                                                                |
| `03` | safe integer Number | u32 byte length, canonical base-10 ASCII                            |
| `04` | BigInt              | u32 byte length, signed base-10 ASCII without `+` or leading zeroes |
| `05` | string              | u32 UTF-8 byte length, UTF-8 bytes                                  |
| `06` | Uint8Array          | u32 byte length, raw bytes                                          |
| `07` | array               | u32 element count, then each element                                |
| `08` | plain object        | u32 key count, then sorted key/value pairs                          |

Numbers must be safe integers. Negative zero is serialized as `0`. BigInts use their canonical decimal spelling. Undefined,
symbols, functions, cyclic values, non-plain objects, and nesting beyond 64 levels are rejected; they are never silently
omitted. The status-state projection must therefore explicitly choose `null` or omit a field before serialization.

## Golden vector

Input state (the second object has a different insertion order but identical values):

```js
{ z: 2, a: 1n, flag: true, none: null }
{ none: null, flag: true, a: 1n, z: 2 }
```

Canonical serialized bytes:

```text
08040000000501000000610401000000310504000000666c61670205040000006e6f6e650005010000007a030100000032
```

SHA-256 of `ZSAT-STATE-v1\0` followed by those bytes:

```text
118104bd09b500c17f78556caf481049fd39757d7038626d349dbb93c062537d
```

## Chain roots

The old JSON-based state-root format was in use through baseline commit `3061e2cb`. The canonical v1 serializer in the
M3 review fix is the first format change after that baseline. The change is intentional: it removes object insertion order,
locale collation, and JSON's omission of undefined fields from consensus hashing.

| Replay                                                      | Old JSON root                                                      | Canonical v1 root                                                  |
| ----------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------ |
| M1 `fixtures/h2/closeout-e` (1,043 blocks, historical mode) | `6820df065ef4fd782af3c07e4f59932d10a29cc43351f75191e47448d6b725e5` | `b98d22ac3675eb2cec87e6a12153da2b3115d8b1afc638bd8f41cc11ac2846f8` |
| M2 final mini-chain (589 blocks, strict mode)               | `27729e6b61bb8c3c535a437df850230d1157a3bb1fa63909e5361adc595d7373` | `8a66a488b83e708fab8cb0962433b10909a4bdfaa5de0513efb8382e3442b7e7` |

The state projection also commits the ordered known note-root history, retaining roots for 2,016 blocks. This window
matches the unstake-delay horizon and ensures proof-validity roots roll back with chain state. Adding this field
intentionally revised both canonical v1 roots:

| Replay                      | Before root-history revision                                       | After root-history revision                                        |
| --------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------ |
| M1 `fixtures/h2/closeout-e` | `b98d22ac3675eb2cec87e6a12153da2b3115d8b1afc638bd8f41cc11ac2846f8` | `baf53d431505c51a5852622cfc33582dc638503757b74bdb20e6edde660642e4` |
| M2 final mini-chain         | `8a66a488b83e708fab8cb0962433b10909a4bdfaa5de0513efb8382e3442b7e7` | `b24ecb97b7aa7e34b726b70f7904242e4358182e6406dadd55f5936ee32a9a2a` |

`npm run check:replay-roots` runs each replay in three fresh Node processes and checks every result against the current
expectation.

## Supply-accounting revision

The market state now commits `lockedAtomic`. LIST burns move value from circulating to burned, STAKE moves value from
circulating to locked, and matured UNSTAKE moves it back. Each completed block enforces
`mintedAtomic = pendingClaimAtomic + circulatingAtomic + burnedAtomic + lockedAtomic`. Adding the locked balance and
applying these transitions intentionally revised the roots again:

| Replay                      | Before supply-accounting revision                                  | After supply-accounting revision                                   |
| --------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------ |
| M1 `fixtures/h2/closeout-e` | `baf53d431505c51a5852622cfc33582dc638503757b74bdb20e6edde660642e4` | `eba9b2a17ab298a2982131ee96c82d237300efaa6372710022343c000b2d145a` |
| M2 final mini-chain         | `b24ecb97b7aa7e34b726b70f7904242e4358182e6406dadd55f5936ee32a9a2a` | `70f771baebc8c17757a5e3761ae191dc8e50975c05d74c72b5465069bc0a96a3` |

This revision is recorded before v1 public-network launch. `npm run check:replay-roots` validates each current root in
three fresh Node processes per chain.

## Current note-root expiry correction

An unchanged current note-tree root remains valid indefinitely. When a different root becomes current, the old root's
last-current block height is recorded and its 2,016-block expiry window begins. This fixes the liveness case where a
quiet chain could otherwise expire its only valid root. The history projection changes at note-root transitions, so
M1's root changed while M2 (which does not exercise an aged unchanged root) remained stable:

| Replay                      | Before correction                                         | After correction                                          |
| --------------------------- | --------------------------------------------------------- | --------------------------------------------------------- |
| M1 `fixtures/h2/closeout-e` | `eba9b2a17ab298a2982131ee96c82d237300efaa6372710022343c000b2d145a` | `9ee18915ba5ca55f332104bb31d4dfdf975ad252ae592305e5752d38c03c4a98` |
| M2 final mini-chain         | `70f771baebc8c17757a5e3761ae191dc8e50975c05d74c72b5465069bc0a96a3` | `70f771baebc8c17757a5e3761ae191dc8e50975c05d74c72b5465069bc0a96a3` |

The expiry boundary is defined inclusively: a replaced root is valid through the 2,016th block and is first invalid
on the 2,017th block. Keeping the 2,016th block valid changes the M1 state root from
`9ee18915ba5ca55f332104bb31d4dfdf975ad252ae592305e5752d38c03c4a98` to
`ff1b25935fa29f2bdbfea7f8e9bfdb3b68d0ca4be2167aad9e2ee9037bdf50f2`; the M2 root remains
`70f771baebc8c17757a5e3761ae191dc8e50975c05d74c72b5465069bc0a96a3`.

## M3 closeout E: invalid MINT referral revision

Invalid MINT referrals now use the no-referrer reward derivation and do not create payer bindings. This changes MINT
entitlements in both archived replay fixtures and revises their roots:

| Replay | Before invalid-referral revision | After invalid-referral revision |
| --- | --- | --- |
| M1 `fixtures/h2/closeout-e` | `40764b3b7e08a12452dad9cc07ed3ac29804655054df23a38f3161f83a09267a` | `5af6872ad3e4cea2ec3e6ced8171a12865c81ebb3a79e319e907de5b3a3dae64` |
| M2 final mini-chain | `bd29e41827c7a65a026e48b61227a5cef9c9673f9804aab9740290a8b8bf65e7` | `b61aecf4878a1108f6bc91ca3ec4d281b560ba62c87b4923fe76f2b859ea7811` |

`referralIgnoredReason` is replay-event metadata and is not included in the canonical state projection; the root changes
come from the corrected reward entitlements and bindings. Both fixtures remain HOLLOW chains generated under older
rules and encodings. Their updated roots demonstrate deterministic replay only, not full validity; `check:replay-roots`
continues to require three independent processes to match both roots and their accepted/rejected event counts.

## M3 closeout state and empty-tree revision

Before signet, the market state projection was extended to commit each listing's node payout script and each lot's
confirmation height and transaction index. Stake state now commits the most recently reported `running_version`, which
is also used per stake to exclude outdated nodes from opening quorum after an upgrade height. The empty note-tree root
now uses the standard depth-32 zero subtree (`z_depth`) instead of the leaf zero. These changes intentionally revise
both replay roots:

| Replay                      | Before this revision                                         | After this revision                                          |
| --------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------ |
| M1 `fixtures/h2/closeout-e` | `ff1b25935fa29f2bdbfea7f8e9bfdb3b68d0ca4be2167aad9e2ee9037bdf50f2` | `583559ca503906fb8f4847de42dc43df17e5056bec1016bba2b70fc8b0abb1d4` |
| M2 final mini-chain         | `70f771baebc8c17757a5e3761ae191dc8e50975c05d74c72b5465069bc0a96a3` | `f9e86f416e93cd6afe34929222d077a88d300a2d98f928f210e7c3e5a4161fc4` |

`npm run check:replay-roots` checks the updated M1 and M2 roots in three fresh Node processes each.

## Caveat: roots recorded while the replay chains were mostly rejected (found 2026-10-29)

The M1 and M2 replay fixtures were generated under earlier rules and encodings. Under the current rules most of
their transactions are rejected:

- M2 strict mini-chain: since `206d261a`, all non-MINT transactions fail the payload field whitelist or integer-width
  checks; since `1b7fe8cb`, 71 MINTs are also rejected as self-referrals (142 of 167 events rejected).
- M1 closeout-e: since `201e35b1`, every CLAIM fails and STAKE, DIGEST, TRANSFER and LIST fail in turn, so no BUY or
  CANCEL is replayed; since `1b7fe8cb`, 190 of 230 MINTs are also rejected.

The root revisions recorded above from `206d261a` (M2) and `201e35b1` (M1) onward were computed over these mostly
rejected chains. They show deterministic replay, but they are not evidence that the market, stake, digest or transfer
rules are correct. `check:replay-roots` now also compares accepted counts per type and rejection reasons. A new
strict mini-chain covering every transaction type replaces M2 in M3. M1 is regenerated after the M4 prerequisite
state-root restructuring.

### H6 upgrade proposal concurrency (v1 pre-launch, 2026-10-29)

The upgrade voting projection now commits each proposal's proposer, per-proposal latest signals, global latest
signals, statuses, and proposer failure cooldown records. Proposal ids include the first signal height so a
cancelled proposal can be recreated without reusing its id. This changes the state-root projection when upgrade
signaling is present. The M1 and M2 replay chains contain no upgrade proposals, so their roots are unchanged:

- M1 before and after: `5af6872ad3e4cea2ec3e6ced8171a12865c81ebb3a79e319e907de5b3a3dae64`.
- M2 before and after: `b61aecf4878a1108f6bc91ca3ec4d281b560ba62c87b4923fe76f2b859ea7811`.

### M3 strict mini-chain (2026-10-30)

The genesis replay fixture `e2e1/fixtures/m3-strict-mini-final-v8` contains 5,043 blocks
(heights 0–5,042). Its final state root is
`cef784950e32ab71481c66413fea68279c98adc0ea06bba192ef60701f2c4aa6`.
The replay accepts all nine formal transaction types (BUY 28, CANCEL 5, CLAIM 11, DIGEST 17,
LIST 12, MINT 121, STAKE 3, TRANSFER 13, UNSTAKE 1). Its five rejection events are the
minimum-price LIST, duplicate-nullifier TRANSFER, outdated rule-version DIGEST, and two
per-anchor “no valid BUY envelope” settlement records from one otherwise accepted TRANSFER.
The fixture report records txids and before/after roots; `check-replay-roots.mjs` replays this
chain in three fresh Node processes.

## State-root v2 (pre-signet format revision, `rule_version = 1`)

The market replay root now uses `ZSAT-STATE-v2`. The v1 serializer and chain roots above remain available as
historical vectors and test cross-checks. The top-level input is the fixed format label followed by the group labels
and their 32-byte roots in the order `lots`, `entitlements`, `price`, `notes`, `note-roots`, `referral-bindings`,
`referrers`, `refunds`, `invalid-sales`, `nullifiers`, `stakes`, `digests`, `digest-consensus`, `deviant-stakes`,
`upgrade`, `upgrade-voting`, `scalars`. Each group name is UTF-8, length-prefixed by u32 little-endian; the root is
32 bytes. The version marker is the UTF-8 domain `ZSAT-STATE-v2/root` followed by a zero byte.

MMR leaf inputs are the list index as u32 little-endian followed by `serializeState(leaf)`. Leaves, merge nodes,
peak bags, and empty MMRs have group-specific `ZSAT-STATE-v2/<group>/...` labels. The MMR merge node includes the
child height. The groups are round sales, price history, price events, refunds, invalid sales, and node digests.
Round sales may be replaced when a price evaluation closes a round; its current ordered list is then committed as a
fresh MMR. `priceEvents`, `refundLedger`, `invalidSaleLedger`, and `nodes.digests` are append-only in the current
implementation.

SMT paths are SHA-256 of a group-specific path label and the canonical `serializeState(key)` bytes. Each leaf hashes
its group-specific leaf label, canonical key bytes, and canonical value bytes; empty subtrees are the recursively
derived zero hashes from a group-specific empty label. Nodes hash their group-specific node label and the fixed
32-byte left and right children. The tree is the full 256-level SHA-256 path tree, so insertion order cannot affect
its shape. Lots use separate `["listing", listingId]` and `["lot", listingId, lotIndex]` keys, so empty listings
remain committed. Repeated canonical keys and distinct keys with the same path are fatal errors. Note-root history
uses root as key; digest consensus uses height as key.
`digestConsensusByHeight` is replaceable for repeated DIGESTs at one height, while `deviantStakeTxids`, stake records,
referrers, nullifiers, entitlements, and upgrade-voting records can change or be removed; these groups use SMTs.
`digestConsensusByHeight` and digests remain separately committed: same-height adjudication updates depend on the
transaction sequence and prior deviant set, so the final digest list alone is not a proven derivation of every record.

The `notes` group commits the existing incremental note-tree root. `knownNoteRootHistory` is a bounded map, not an
append-only list. `rawUtxos` is deliberately excluded: prevout values come from the synchronized Bitcoin chain, and
missing values fail with `CHAIN_SYNC_ERROR`. Historical MINT txid seeds are accepted only by the separate
historical replay entry point; the formal replay entry rejects historical switches and seed fields.

| Chain | v1 root | v2 root |
| --- | --- | --- |
| M1 `fixtures/h2/closeout-e` (1,043 blocks, historical mode) | `5af6872ad3e4cea2ec3e6ced8171a12865c81ebb3a79e319e907de5b3a3dae64` | `b27b36a818388c05ab937b61ca08bca92b962e86f40791132083292a35353688` |
| M3 strict mini-chain v9 (5,043 blocks) | `cef784950e32ab71481c66413fea68279c98adc0ea06bba192ef60701f2c4aa6` | `55325ec78c80777ae347c00818f655f1597f2494a9543912dc938db87f79edee` |

Accepted and rejected transaction counts are unchanged. The root checker retains these v2 roots and compares each
chain in three independent processes. See ENCODING.md's v2 revision entry for the change record.

For M3, the v1 value in the table is the preserved historical root from the v8 v1 replay (`cef784...`). The v9
cross-check computes the v1 projection over the regenerated v2 chain as
`9779724f66f8a9457b6a22c25bc4305a2b0308d9257f94fbfb9bd612b1eaddec`. The projection differs because v9 DIGEST
transactions commit v2 roots and have new transaction IDs; the old v1 value remains preserved as a historical vector.

The M3 root first changed from `d8ce494dd97b866022ba7c82e14c5dc324f4e29409d2172374aa5e05c1cf5759` to
`f472c6964c48d6da6f4ad8bd10207dc91ec463fb79260175b51b04faa534ac8d` when listing metadata gained its own SMT
entry, including listings with no lots. It then changed to `55325ec78c80777ae347c00818f655f1597f2494a9543912dc938db87f79edee`
after the regtest chain was regenerated so honest DIGEST transactions report their computed v2 roots. The v9 chain
retains the required accepted counts and rejection reasons. Its first intentional DIGEST divergence is at height 996;
stake `1f35a3319bee51d234636c5fd737982fbee2ce01f52120706f1c761d5c5d0ec6` is the only deviant stake.
The v9 regtest evidence is in `e2e1/fixtures/m3-strict-mini-final-v9`; it was generated with `m3_strict_mini_regtest.mjs`,
`m3_strict_mini_claim_stake_phase.mjs`, `m3_strict_mini_market_trade_phase.mjs`, `m3_strict_mini_upgrade_reorg.mjs`,
and `m3_strict_mini_upgrade_activation.mjs`, all using the same fresh regtest datadir. Each invocation supplied
`M3_EVIDENCE_DIR` and `M3_DATADIR`; the latter was `/tmp/zerosats-m3-v2-regenerated-full` and all Bitcoin Core
processes used `-regtest -datadir=...`. The full replay report and step reports are checked in beside the 5,043 raw blocks.

### Same-machine replay timing (2026-10-30, after R2 dirty keys and R4 undo)

Measured on 2026-10-30 by `e2e1/scripts/bench-state-root-v2-real-replay.mjs` for M3 and two direct runs of
`replay_h2_closeout_e.mjs` (with and without `--v1-only-benchmark`) for M1. These are full replays, including proof
verification, undo recording and state-root updates; v1 mode is exposed only by the test replay wrapper. The 1×, 2×,
and 4× points use 1,261, 2,522, and 5,043 blocks. Another Codex process was running on the same machine during the
measurement, so single runs vary by roughly ±20%.

| Chain length | v1 ms | v2 ms | v2/v1 | v1 scale ratio | v2 scale ratio |
| ---: | ---: | ---: | ---: | ---: | ---: |
| M1 1,043 blocks (two runs) | 4,609 / 4,435 | 1,781 / 2,079 | 0.39–0.47× | — | — |
| M3 v9 1,261 blocks (1×) | 6,081 | 6,150 | 1.01× | — | — |
| M3 v9 2,522 blocks (2×) | 15,854 | 12,242 | 0.77× | 2.61× | 1.99× |
| M3 v9 5,043 blocks (4×) | 43,027 | 27,887 | 0.65× | 2.71× | 2.28× |

v2 is now faster than v1 on M1 and on the full M3 chain, and its time grows close to linearly with chain length
(1.99× and 2.28× per doubling), while v1 grows superlinearly (2.61× and 2.71×) because it serializes the full state
every block. At 1× the two are equal within measurement noise (two extra runs gave v1 6,104–7,444 ms and v2
6,025–7,957 ms): the state is still small, per-block cost is dominated by proof verification common to both modes, and
v2 pays a fixed per-block cost for group roots and undo records. The 2×→4× v2 ratio of 2.28 is not yet explained: the later
half of M3 carries the DIGEST, upgrade-voting and market phases, so blocks are not uniform, but this has not been
separated from root cost (open item for the M4 benchmark step).
`node --cpu-prof` did not finish on this replay (the process stalled with no output twice), so no new profile is
attached; the earlier profile above R2 named byte serialization and hashing as the hot path, which R2 removed from the
per-block full-state scan.

## 08a interim replay roots

The 08a referral and digest rules produce these single-process roots from the existing fixtures. They are interim:
the M3 fixture's old DIGEST records must be regenerated in 06c after all 08 fixes are complete.

| Replay | v1 root | v2 root | Accepted counts |
| --- | --- | --- | --- |
| M1 historical, 1,043 blocks | `e1e4ccbb7f359b05d64ac6802d83f46c3127f98d9e3781651c30e0d9fb75c903` | `b1ca103ff586a8e0332fa051ec216d6f87013a3e055eb08ef36b939b94857e69` | MINT 229 |
| M3 v9, 5,043 blocks | `3865d4a1ef10d9ad3169816e2ddcacd2a4bebbcb270746d468ffd819f176c379` | `7ae483cf9614a12a8f21bb62694813967d130d7bb5b61f32a32182b82f756e75` | CLAIM 10, DIGEST 17, MINT 121, STAKE 3, UNSTAKE 1 |

M3's BUY 28, CANCEL 5, LIST 12, and TRANSFER 13 are no longer accepted on this old fixture. The change follows
the referral registrations removed by A1 and the resulting local roots that the fixture's historical DIGESTs do
not match. Subsequent market transactions then fail the DEVIANT-node opening threshold; this is why 06c must
regenerate the digest chain before treating these interim counts as final-chain behavior.

## 08a2: unknown-upgrade behavior and shielded pool

Adding `shieldedPoolAtomic` to the scalar state commitment and allowing v1 processing after an unknown upgrade changes
the 08a replay roots and M3 digest classifications. These are current single-process outputs on the retained fixtures;
M3's market transactions still need the planned 06c regeneration.

| Replay | Previous 08a v2 root | 08a2 v1 root | 08a2 v2 root | Accepted counts |
| --- | --- | --- | --- | --- |
| M1 historical, 1,043 blocks | `8db9e177610889d5396817dda9e88a0e1bcfcdb17206f0269863976c755a154f` | `8a99cbdded56c0fcb2826c4d33acf24a286be7e6607718c21035cc17b20500d7` | `578197e40f52514399886bab1339061aa42c880f2f35714167b5b20315d485b0` | MINT 229 |
| M3 v9, 5,043 blocks | `9f89d2ebc0da947b13688d5a25da0375579df87aead2b01e499803bac6ae1e4a` | `e48899733ab75e7db57a1c468329b8a0edd4a22a84e2e61527951dc5b5f158d3` | `8cbbe123077eed00d095dcf929c6a14dd8829de004be9223af680dcee62ee5f6` | CLAIM 11, DIGEST 18, MINT 121, STAKE 3, UNSTAKE 1 |

M1's accepted counts are unchanged. M3 now accepts the v1 DIGEST previously rejected at the unknown v3 activation;
accepted DIGEST changes 17 → 18, and the corresponding version rejection changes 1 → 0. First divergence remains at
height 744 but its computed root changes from `666446e6d05a8b25b02245bbf4e3d1656b2de922e7d3aea3f47e6acc6072f1fa` to
`f36bd417e45e4a59d9118451f24eb52138371cdbb370ebe7ff50053ccc85c7cb`. The deviant set changes from three stakes to
`1f35a3319bee51d234636c5fd737982fbee2ce01f52120706f1c761d5c5d0ec6` and
`84f9f96cc6acd5e39b63cb816ca13f9582feb4fd464db0f3d8c5bae398323014`.

## 08a3: compact stake leaves and repricing

Single-process replay after 08a3 preserves M1 and changes M3 due to compact stake leaves. Price-round sale entries now
also commit rounded-up satoshi lot amounts for weighted price evaluation; the retained M3 fixture contains no accepted market sales,
so that field does not affect its root.

| Replay | v1 root | v2 root | Accepted counts |
| --- | --- | --- | --- |
| M1 historical, 1,043 blocks | `8a99cbdded56c0fcb2826c4d33acf24a286be7e6607718c21035cc17b20500d7` | `578197e40f52514399886bab1339061aa42c880f2f35714167b5b20315d485b0` | MINT 229 |
| M3 v9, 5,043 blocks | `a620f3564a1ddd20a610a3a982b37946c563771d544afa16477a137fcd4dc9b8` | `5daf913b74de57401224775df5b3242c446a1c5f4fbf4152ca86f65d3d5ae430` | CLAIM 11, DIGEST 18, MINT 121, STAKE 3, UNSTAKE 1 |

M3's first digest divergence remains at height 744, with computed root
`4553653a46a3d181eba1f450fca5246685cb6bdc2d0222d20f6601d7782a5c99`. The v2 root sequence hash is
`054186df8c6cbb3300e3102e64fbcbf2294ab58235af38197a7bf159f3ba4a8c`; the 53-root sampled fresh-replay hash is
`632df219e2b22d8863534ac3a3e40d001b7b670f8c48c42de5e0de8ada86b43d`.

## 06c: regenerated strict mini-chain v10

The current regtest evidence is `e2e1/fixtures/m3-strict-mini-final-v10` (5,043 blocks). It uses the current proof
verification keys and current replay rules; v9 remains retained as historical evidence. Three independent replays
produce v2 root `c140e9de0e57d3cc29269d06beddfaffa267154d0d87806d1324f1a9bf8cca29`, with v1 cross-check root
`189a6f6ef79334c6d91d10886d30930c63684d2e14bb7bf58e6a59e2d384568b`. Accepted counts are BUY 32, CANCEL 5,
CLAIM 13, DIGEST 18, LIST 12, MINT 121, STAKE 3, TRANSFER 13, and UNSTAKE 1. Rejections are: unknown note root
(TRANSFER) 3, unknown note-root proof window (LIST) 1, below-minimum lot price (LIST) 1, invalid BUY envelope 2,
and reused TRANSFER nullifier 1. The full txid and rejection evidence is in the fixture's `report.json`.
The regtest upgrade phase reaches activation height 5,038 for rule version 3 and reports `OUTDATED`; the current
validator still accepts supported v1 payloads after that unknown future upgrade, as specified in ENCODING.md 08a2.
The post-activation DIGEST evidence is `146b471f6bec869e97e6027049f11a98369859df68f6f083d3053f39cf9add4d`.
The earlier `m3_strict_mini_upgrade_activation.mjs` expectation that a v1 DIGEST must be rejected with
`DIGEST rule_version 1 is below required version 3` was a historical script assertion written for old rules and is no
longer applicable under ENCODING.md 08a2. The script now checks the current `OUTDATED` status and accepted supported
v1 payload behavior; this evidence does not change consensus rules.
