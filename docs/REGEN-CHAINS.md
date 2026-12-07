# Regenerated fixture chains (2026-11-02)

## Signet MINT start height freeze (2026-11-12, second reset)

The second signet reset (plan B node assignment, M5 settlement sealing, stakeRecordCount, B1 upgrade guardian) freezes
`mintStartHeight` at **330980** (coordinator, 2026-11-12), with the 144-block window (closing at 330980 + 144 = 331124
unless sold out earlier) and two shares per stage. At the freeze the signet tip was 330476, 504 blocks below the start.
The first-reset start 330580 and the 329281 start before it are void, with every signet note minted under them. The
first voucher settlement period seals at 331988 (snapshot 331983). Signet parameters do not enter the regtest M3/M4
fixtures, so their roots are unaffected.

## 10,000-ZSAT/share regeneration (2026-11-03)

The in-sandbox regeneration was deliberately deferred. Do not reuse fixture
numbers v15 through v19d. This checkout contains partial v19, v19b, v19c and v19d directories; v15–v18 were reported
as partial but are absent from this checkout. Use fresh outputs and a fresh regtest datadir from an environment
allowed to run the long chain jobs. In M3 v19b, the market-trade phase exhausted Node's default 2 GiB heap after about 3.5 minutes;
the reported native stack ended at `Builtins_MapIteratorPrototypeNext` and `Builtins_IterableToList`. M3 v19c traces
showed 25 full-chain replays (about 2,005–2,036 blocks and 2,300 transactions each) while logical ledger sizes stayed
small. Offline repetition isolated the retained allocation: test-configuration replay projected a full consensus
state into every per-block `stateRoots` row, and the fixture helper accumulated those rows. One replay's serialized
per-height states were 169,373,701 bytes. `M3_TRACE_MEMORY=1` logs remain available at snapshot/replay boundaries,
with key collection sizes and trade subphase labels; do not raise the heap limit.

The fixture-only replay now passes `includeStateProjection: false` because its callers consume per-height hashes and
the final state projection only. The final root remains available and equals the last per-height root. It also drops
rollback-only `__marketUndoHistory`, `__marketUndoBase`, and `__marketCurrentUndo` from completed snapshots; these
results are read-only fixture evidence and are never used as incremental rollback checkpoints. The regression test
retains five full replay results and requires post-GC heap growth below 30 MiB. Before the fix, five retained results
grew by 612,239,920 bytes; after the fix, they grew by 13,577,424 bytes. A single replay repeated five times without
retaining prior results grew by 106,304 bytes after GC. Consensus roots are computed from the same state digest and
are not altered by omitting intermediate state projections. The node-api uses `createMarketChainState` and applies
one block at a time; it does not accumulate per-height replay results. Its undo log is capped at
`MARKET_UNDO_WINDOW_BLOCKS`. The owned-chain regression now applies three full undo windows plus one block and
asserts that the retained history stays exactly at that cap before rejecting an out-of-window rollback.

M3 v19d passed the MINT, CLAIM/STAKE and market-trade phases after the replay memory fix, then failed in
`m3_strict_mini_upgrade_reorg.mjs` while constructing the failed-proposal DIGEST. That phase used a 1,000-sat
provisional change output, making the funding remainder look like a fee and exceeding
`MAX_WALLET_CONSTRUCTION_FEE_SATS`. `buildDraftWithFeeChange` now bounds provisional fees by that wallet-only limit,
then derives final change from the built transaction's measured vsize and requested fee rate. The same pattern was
corrected in the activation-phase DIGEST and UNSTAKE builders. The regression test constructs a DIGEST using a 10 BTC
funding UTXO and checks the final fee against the wallet guard. v19d is historical; v19f now completes all M3 phases.

Round 5 audit: both M3 upgrade scripts now call `setWalletNetwork(config.protocol.network)` before transaction
construction. Their change outputs are derived by the shared bounded-fee helper. The H2 M4 runner already selected its
wallet network; its `listunspent` adapters now preserve each coin's confirmation height, calculated from the RPC tip
and inclusive confirmation count, so MINT/BUY start-height guards receive required metadata. An offline unit test locks
the height calculation and rejects malformed RPC values. H2 UNSTAKE's 1,000-sat provisional amount is a bounded fee
budget before measured-vsize change calculation, not a fixed change output. M4 transaction share limit and minimum lot
price now import core parameters. Payout script checks remain in the shared wallet and validator rules; the audited
phase scripts use those builders and do not create a separate payout validation path. The M3/M4 chain run is still
required externally; do not record new roots until those chains and replay checks complete.

Workspace evidence check (2026-11-03): M3 v19f contains all six phase reports. Its final report records height 6,140,
197 accepted events, 4 rejected events, state root
`32e4cb065f8a3d021da66413c06fde42a70728ae65f452ebb5c7090f9f9581ec`, and an accepted activation DIGEST. The process
did not exit after the reports were written and bitcoind was stopped. Static review found the existing `finally` calls
`shutdown`, which sends RPC `stop` and waits up to five seconds for the child; no persistent interval, watcher, or other
definite open handle was found, so no speculative lifecycle change was made. M3 must not be rerun for this round.

M4 v20 contains only `config-mini.json` from the failed setup and has no completed chain report. Round 6 replaced its
hard-coded 400-share owner-50 seed, 70-transaction/999-share main batch and 471-share cap fill with a 378-share
consensus-derived plan. The first plan reserved 9 shares per node for stake; external M4 v21 then showed that this
covered only 90,000 ZSAT, below the 100,000-ZSAT minimum stake.

Round 7 derives the minimum stake in shares as `ceil(MIN_STAKE_ATOMIC / ATOMIC_PER_SHARE) = 10`, then reserves two
additional shares per node for positive UNSTAKE change. Each node now receives five seed MINTs `[3, 3, 2, 2, 2]`:
the first four form a 10-share note and the fifth a 2-share note. Together they fund the 10-share minimum stake and
leave exactly 2 shares as change. Across four nodes, stake seeding uses 48 shares; 20 distinct minters seed 20 shares;
the referred main batch uses 230 shares in 12 transactions; four cap-fill transactions reserve 80 shares. The total
remains 378 shares and crosses stage boundaries 90, 180, 270 and 360 before selling out. The one-share minimum lot at
the base price is 100,000 sats, meeting the core minimum lot price exactly and exceeding the minimum BUY total. The
M4 runner now imports both minimum market amounts from core and checks each node's claimed note total and positive
change before constructing STAKE proofs. Regtest stage size, all 21 price tiers, and the formal 12,096-block MINT
duration remain core-derived; the schedule's `endBlocks: 2419` remains only the isolated test lock-duration value.

Offline verification after the round 6 changes: `npm test` passed 796/796, `npm run lint` passed, and
`npm run format:check` passed. The full suite initially cancelled the M3 replay-memory regression at its 180-second
per-test timeout under parallel proof-test load; that same test passed alone in 14.8 seconds. Its timeout is now 600
seconds, and it passed in 83.3 seconds during the successful full run. The M4 plan tests verify core-derived cap,
prices, bounds, stage crossings, and early sellout. Follow-up required checks passed: Python carrier tests 13/13,
`check:node-startup` 1/1, `check:frontend-imports` (165 named references), `check:browser-entry`, and
`check:no-network-default`. The new-chain root and incremental-root checks remain pending because the then-planned M4
v22 chain had not been generated; the current external target is v25 below. Do not run legacy root checks against the
old v14/v16 vectors as a substitute. No full-chain roots
were generated or changed by these checks.

Round 7 offline verification: the focused M4/MINT suite passed 27/27. Its stake-plan assertions check that all four
node allocations meet `MIN_STAKE_ATOMIC`, split into two positive input notes, and leave exactly two shares of change;
formal market-policy functions check the one-share minimum lot and BUY boundary. The first post-edit lint/format run
flagged line width and formatting in the new assertions; both were fixed before final verification. The M3 memory test
now uses the extant v19f fixture because v19c's `test-keys.json` is absent; isolated replay passed, and full `npm test`
passed 796/796. A preexisting 10 ms wall-clock assertion for rejecting a u32-max invalid MINT was raised to 100 ms
after a loaded full-suite run measured 17.93 ms; the exact rejection reason remains asserted. The v19f-backed memory
regression passed in 183.5 seconds in the successful full run. Final lint and format checks pass. At that point M4 v22
was the external chain run required for new full-chain evidence; the later v25 instructions below supersede it.

The M4 schedule was regenerated from core parameters with this command, run from `e2e1/`:

```sh
node scripts/generate_fresh_chain.mjs --seed z1-h2-v1 --minters 20 --nodes 4 --operations 100 \
  --totalSharesDivisor 5 --endBlocks 2419 --marketOpenNodeGate 4 \
  --output fixtures/h2/schedule-20-4-100.json
```

## M4 v25 stake seed note coverage (2026-11-03)

M4 v24 showed that the five stake seed MINTs `[3, 3, 2, 2, 2]` were grouped into two CLAIM notes worth 10 and 2
shares. The STAKE builder consumes exactly those two notes, so it could not satisfy the 10-share minimum plus the
two-share change reserve. The plan now creates two seed MINTs of 6 shares each. They become two 6-share CLAIM notes;
STAKE consumes both, locks 10 shares and returns 2 shares of change. The 378-share cap, 20 one-share minter seeds,
230-share main batch, 80-share trade reserve, stage crossings, and MINT schedule boundaries are unchanged.

The M4 plan test now verifies the two actual CLAIM note amounts per node, their exact STAKE principal and change
conservation, an UNSTAKE refund backed by the principal, the one-share minimum LIST lot covered by the two-share
change note, and the four-MINT 80-share trade note funding the bootstrap LIST lots and their cumulative BUYs.
Verification passed `npm test` (796/796), `npm run lint`, `npm run format:check`, and focused
`test/m4-mint-plan.test.mjs` (3/3). The schedule was regenerated with the command above. M4 v25 was the next external
run at that point; round 10 below supersedes it with M4 v26:

```sh
export BITCOIND=/opt/homebrew/bin/bitcoind
export Z1_H2_FIXTURE_DIR=$REPO/e2e1/fixtures/m4-one-fifth-v25
export Z1_H2_DATADIR=/private/tmp/zerosats-m4-share10k-v25
export Z1_H2_SCHEDULE=$REPO/e2e1/fixtures/h2/schedule-20-4-100.json
node scripts/h2_one_fifth_regtest.mjs
```

The following v22 command is retained as historical context only; it was superseded by v25.

```sh
export BITCOIND=/opt/homebrew/bin/bitcoind
export Z1_H2_FIXTURE_DIR=$REPO/e2e1/fixtures/m4-one-fifth-v22
export Z1_H2_DATADIR=/private/tmp/zerosats-m4-share10k-v22
export Z1_H2_SCHEDULE=$REPO/e2e1/fixtures/h2/schedule-20-4-100.json
node scripts/h2_one_fifth_regtest.mjs
```

After successful generation, run replay, incremental-root and rollback checks on M4 v25, then update
`e2e1/scripts/replay-root-vectors.mjs`, the replay fixture paths and this document. Do not rerun M3.

## M4 v26 E1 entitlement and note coverage (2026-11-03)

- (B) When regenerating M4, change the generator's default STAKE `unstakeRefundPk` to the seed-derived refund key, as required by the post-H-W1 formal constructor.

The v25 failure was not an entitlement-ID mismatch: core and the harness both derive buyer IDs as SHA-256 of
`<reveal-txid>:buyer`. The plan had only four cap-fill MINTs, and the trade-reserve CLAIM consumed all four records;
E1 correctly found zero remaining records. The plan now keeps the original 26 independent E1 lots and emits 56
one-share cap-fill MINTs: the first four are claimed for a four-share trade note, and the next 52 stay unclaimed for
26 two-record E1 CLAIM notes. The remaining 24 cap-fill shares are emitted as 20 and 4 shares. The cap-fill total
stays 80 shares, so the full MINT plan remains 378 shares and still crosses 90, 180, 270 and 360 before sellout.

The E1 price reserve is derived from the actual terminal MINT stage price of 14 sats/ZSAT, the bootstrap's next tick
of 15, and seven permitted downward ticks to a conservative floor of 8. At that floor, the shared price-test helper
requires 1,500,000,000,000 atomic per lot and 39,000,000,000,000 atomic for all 26 lots. The 52 selected records
provide 52,000,000,000,000 atomic; each two-record CLAIM note carries 2,000,000,000,000 atomic. Twenty-four notes
fund the seven downshift rounds and one recovery round; the final two fund referral-grace BUY coverage.

Offline M4 precondition audit, locked in `test/m4-mint-plan.test.mjs`:

| Phase | Planned notes/records | Coverage assertion |
| --- | --- | --- |
| Seed MINT and referral | 8 stake-seed MINTs, 20 distinct-minter MINTs | Four two-note stake groups; qualifying referrer seed exists; no-referrer seed records exist. |
| Main MINT and CLAIM | 12 buyer records, grouped 4/4/4 into 80/80/70-share notes | Four-owner proof limit; two 80-share notes cover TRANSFER and seller LIST/CANCEL. |
| Cap-fill trade reserve | First four one-share records | 4-share CLAIM note funds the three-lot bootstrap LIST and BUYs. |
| E1 reserve | 52 unclaimed one-share records, paired into 26 notes | 52,000,000,000,000 atomic covers 39,000,000,000,000; every note covers one lot. |
| E1 rounds and grace | 24 round lots plus 2 grace notes | Every round has three notes; two final notes remain for inside/outside grace BUYs and cross-node listings. |
| STAKE and UNSTAKE | Two 6-share CLAIM notes per node | 10-share minimum principal and two-share change are covered; UNSTAKE refund equals the principal. |
| Main seller, TRANSFER and CANCEL | Two 80-share main CLAIM notes; the seller note splits 40/40 | 91 full-note TRANSFER successors stay at 80 shares; each CANCEL refund stays 40; the refund TRANSFER funds the second-seller BUY. |
| E1 BUY and grace BUY | 26 two-record CLAIM notes, each 2 shares; each E1 LIST leaves a 0.5-share change note | Core BUY quote returns a 1.5-share buyer note; 24 round notes are consumed first, then two notes fund inside/outside grace BUYs and cross-node listings. |
| Later multi-seller and cross-node BUY | Grace BUY output notes each equal the listed 1.5-share lot | Distinct node groups are available; BUY note output is covered by each LIST lot. |

VOUCHER_BUY and BUY funding inputs are Bitcoin UTXOs rather than shielded notes. The runner still verifies their
transaction-level amounts and outputs; the plan test covers the shielded notes consumed or produced by those phases.
The single post-sellout MINT attempt is counted in the 99-transaction MINT window bound. `M4_ONE_FIFTH_TEST_PARAMETERS`
now owns the scenario record counts, claim grouping and 91-transfer test size; no consensus or economic parameter
changed. E1 round slicing, stake claim slicing, and the two later grace-note indexes use those parameters.

The offline plan test checks note values and claim timing through STAKE/UNSTAKE, main CLAIM batches, trade reserve,
all 91 TRANSFER successors, seller LIST/CANCEL refunds, E1 lot reservations and BUY outputs, and both referral-grace
notes. Verification passed focused `test/m4-mint-plan.test.mjs` (3/3), full `npm test` (796/796), `npm run lint`,
`npm run format:check`, `node --check scripts/h2_one_fifth_regtest.mjs`, and `git diff --check`. Do not run the full
chain here. Claude should run M4 v26 externally:

```sh
export BITCOIND=/opt/homebrew/bin/bitcoind
export Z1_H2_FIXTURE_DIR=$REPO/e2e1/fixtures/m4-one-fifth-v26
export Z1_H2_DATADIR=/private/tmp/zerosats-m4-share10k-v26
export Z1_H2_SCHEDULE=$REPO/e2e1/fixtures/h2/schedule-20-4-100.json
node scripts/h2_one_fifth_regtest.mjs
```

M4 v26 and M3 v19f are now the active fixtures. The replay vectors and checks below target these versions; rerun root,
incremental-root, rollback, and undo validation before recording any later regenerated fixture. Do not rerun M3 v19f
when only M4 changes.

## Active regenerated roots: M3 v21 and M4 v28 (second signet reset rules, 2026-11-12)

Regenerated after plan B (LIST node assignment at confirmation, n = 0 fallback to the no-referrer script, LIST/TRANSFER
voucher spending must name a relay node), M5 sealing (voucher-settlements group, stake voucher counters) and
stakeRecordCount. Event counts and block heights equal v20/v27; every root changes. The M4 generator no longer names a
node for LISTs, and its cross-node BUY coverage follows the assigned nodes.

| Chain | Blocks | Final v2 root | v1 root on v2 chain | Per-height v2 hash | Sampled-root hash (count) |
|---|---:|---|---|---|---|
| M3 v21 | 6,141 | `b8c6f8364a621baff658f91fc921c69577d18bc25c1aee9444545a04a28c538f` | `d48b6a7068341824ad9b96f53fdf37486a066831c86bd25d79639591ef1aed13` | `0a43a5c5d6cd61bd3dc9f489ce4448979670793a89db8cc3db1aaa141ef504b5` | `d53d29d60b4c24288e4ec68b4adbe258494ec95b8fb1df5b8ccc272c9ff6f4a7` (65) |
| M4 v28 | 3,412 | `1d9a3be63d89d216531dd13008e640fab2201c3573b681b699c9b0050fcd27f4` | `752cddb0fefb5618a0440168697d9e9102828c32aaaf24b2b3e404771ea6280c` | `f4f530e26e786a10f9a0ee6d0273fca2150d2ae1e63077b6dbc4a453168225c2` | `4aac06ce121948f888c195d2c3b8530161d42ba9537dd60ca065efb9ff4bd1eb` (37) |

Per-height v1 hashes: M3 v21 `56c64e341a09d6198683cbaf1990900ea7a1799aa6e041817723d7e24c55873f`; M4 v28 `7f1f72dd7175ae90a61b9cc4927aeb14b86ca3ea72a55d185a14ca284b129699`.

## Former active regenerated roots: M3 v20 and M4 v27 (Plan X, 2026-11-11)

Plan X (9,000-ZSAT shares, exactly 1,000 ZSAT referral reward per share, 100 shares per regtest stage, cumulative-floor
fractional rewards) changes every MINT note value, so both active chains were regenerated on isolated regtest. The
generators also had to catch up with changes made after v19f/v26: seed-derived BUY buyer keys (M3 2c), the UNSTAKE
signature check in `buildUnstake` (M3 activation), seed-derived UNSTAKE refund keys (M4) and the exact MINT sold
position in test replay callbacks. The M4 schedule was regenerated for 100 shares per stage; its cap is 420 shares
(2,100 / 5) and each node stakes 14 shares (minimum stake 12 shares plus 2 for change).

| Chain | Blocks | Final v2 root | v1 root on v2 chain | Per-height v2 hash | Sampled-root hash (count) |
|---|---:|---|---|---|---|
| M3 v20 | 6,141 (0–6,140) | `eadf0426364efbae7e3a48a91629eafc9380231249fea94403048af536eff36d` | `e4b40dd77b49d106d95f06b091448986c65f2940e07b0a3ff5e4c27de91865ad` | `db8650631cc2a7475bcacb5c3e67592fd37ab5dbc766de79b8c352ca671421d5` | `aa5bc6e85f1554d6e8db4c01b69154c7db9815c7945845951bca032b65d19cd2` (65) |
| M4 v27 | 3,412 (0–3,411) | `92ab755e25e3b83b469238bee940837f245be1dfa700de08b2cfb732fe666f50` | `c8ff51be59751efb00e43c16a365b1ffcb80372d9a51da82c025ab35c951317d` | `601b6f10f553359be6d1e6d437b2b111f2d2004f5df174faf23ae2ea8995c723` | `1fccea534ec327a15cf1d2f362646e3f2e502cd80aef2326e3c73768b51c79b6` (37) |

Per-height v1 hashes: M3 v20 `55548b23ef84c083273c452a2f4ffe817abc7707294220c84655dba91dfbcdb8`; M4 v27
`376416adae7ab13f867cb355d062696cc90c4e1a2131f615ee6993ac37da69d2`. M3 v20 accepts MINT 101, CLAIM 15, TRANSFER 13,
LIST 12, BUY 32, CANCEL 5, STAKE 3, DIGEST 15 and UNSTAKE 1, with the same four rejections as v19f. M4 v27 accepts
MINT 100, CLAIM 43, TRANSFER 95, LIST 34, BUY 34, CANCEL 3, STAKE 4, DIGEST 32, UNSTAKE 1 and VOUCHER_BUY 2; its four
rejections are the post-sellout MINT (mint cutoff), the early referrer payout change, the stale payoutSeq CLAIM and
the duplicate UNSTAKE. Market opening: M3 v20 at 2,002, M4 v27 at 500. `e2e1/scripts/replay-root-vectors.mjs` holds the
full vectors and chat snapshots. M3 v19f and M4 v26 below are historical; their MINT values follow the old 10,000-ZSAT
rules and they are no longer replayed by the checks.

## Former active roots: M3 v19f and M4 v26 (2026-11-03, historical)

The active fixtures are M3 v19f and M4 v26. The roots and hashes below were calculated from full fixture replay; the
root-check scripts then compare independent process runs, segmented replay, one-shot replay, sampled roots, and chat
snapshots against these vectors. M3 v19f has 6,141 blocks (heights 0–6,140), 197 accepted events and 4 rejected
events. M4 v26 has 3,406 blocks (heights 0–3,405), 345 accepted events and 4 rejected events. The brief's “3,407”
M4 block count was off by one; the fixture file count and replay both report 3,406.

| Chain | Market open | Final v2 root | v1 root on v2 chain | Per-height v2 hash | Sampled-root hash (count) |
|---|---:|---|---|---|---|
| M3 v19f | 2,002 | `32e4cb065f8a3d021da66413c06fde42a70728ae65f452ebb5c7090f9f9581ec` | `110b35a5f1955ec7825c41755c386fc40bbce546b0c700820d061d6449d73197` | `d5290fc247516717f801749965e24dc30edf93fbe5b2b890f52ea44f4fbfdc0a` | `2f566caff7d8b11a3c6846554fff8c3f27b1dab39be2b4326497baf448d37d2c` (65) |
| M4 v26 | 494 | `a425db863a09ce866136e3e5f9713c920318f259767cb155af6c3cdec83f4fc8` | `ea639adaf94aae41af3b8de1b9ef1fca922a837484a936358aca3b20410bdba7` | `e93197113e94f86bcdfc463081d912d581476398a75707bc02357cde472ec275` | `31a32b28dadaff7a8619b2d71750aed9a5c28e1033ebb5c90d1e1ce603c112a5` (37) |

Per-height v1 hashes: M3 v19f `4632178bb2653b5a4b0ceee7b07138d2129f68c3dc4828cff82421db1d7ed2e0`; M4 v26
`2e0860cea7678cd7c285c41ac8789a3c5c225537892ed675476943d4ab256c80`. M3 accepts MINT 101, CLAIM 15, TRANSFER
13, LIST 12, BUY 32, CANCEL 5, STAKE 3, DIGEST 15 and UNSTAKE 1; its only formal-coverage gap is VOUCHER_BUY.
Its rejections are one duplicate-nullifier TRANSFER, one below-minimum LIST, and two missing-BUY-envelope anchor
spends. M4 accepts all ten formal transaction types: MINT 98, CLAIM 42, TRANSFER 95, LIST 34, BUY 34, CANCEL 3,
STAKE 4, DIGEST 32, UNSTAKE 1 and VOUCHER_BUY 2. Its four expected rejections are the post-sellout MINT, early
referrer payout change, stale payoutSeq CLAIM, and duplicate UNSTAKE.

M3 generation order is `m3_strict_mini_regtest.mjs` (this already includes the referral phase),
`m3_strict_mini_claim_stake_support.mjs`, `m3_strict_mini_market_trade_phase.mjs`,
`m3_strict_mini_upgrade_reorg.mjs`, then `m3_strict_mini_upgrade_activation.mjs`. Do not run a separate referral
phase. Both upgrade scripts write their reports and stop bitcoind, but their Node processes remain alive afterward;
this is a known harness shutdown issue and must be handled by the external runner. M4 generation uses
`h2_one_fifth_regtest.mjs`. The root-check commands target the active v19f/v26 fixtures; v14/v16 remain only as
historical fixtures for tests that explicitly exercise those older chain contents.

The earlier M3 v14 and M4 v16 chains were generated after 08c–08f, 08d (V2–V5, C5), 08h, 3a, 08w and P1/R3, on
isolated regtest only. They are retained as historical vectors. `check:replay-roots` now targets v19f and v26 in three
independent processes (chunked,
one-shot and a third run) and requires the same final root, v1 root, per-height root hash and sampled-root hash every
time; `check:incremental-roots`, `check:market-undo` and `check:owned-chain-state` run on them too.

| Historical chain | Fixture | Blocks | Market open | Final state root (v2) | v1 root on the v2 chain |
|---|---|---|---|---|---|
| M3 v14 | `e2e1/fixtures/m3-strict-mini-final-v14` | 2,313 (0–2312) | 2212 | `3ed8290fd0b628af51ca476b2e8218fb1ccc9d2bd0bd4ae14a5b7e6fa22aabc7` | `1a73eebc904ad40b4a4a74871885c9ac357e2896c24e8f75cf97b40bb5a2b187` |
| M4 v16 | `e2e1/fixtures/m4-one-fifth-v16` | 3,700 (0–3699) | 788 | `faeab97789f26613cacaf3e19a73edaf835861d50caada16183c27f3d5e69dc6` | `ce7c52f3fb090174a170c789705c7786745aeb4d4d71ff4842877a45ac8ead84` |

Per-height v2 root hashes: M3 v14 `b91476c5…f69c6`, M4 v16 `f4870f3b…a39622`; sampled roots: M3 v14 25
roots `13546d1f…8fa13c`, M4 v16 40 roots `e72ec38e…ee0dc7` (full values in `e2e1/scripts/replay-root-vectors.mjs`).

M4 v16 (2026-11-02) is the v15 chain layout (blocks 0–1037: the same MINT, STAKE, DIGEST, TRANSFER, LIST, BUY and
reorg heights) followed by the coverage phases in `h2_one_fifth_regtest.mjs`. It replaced M4 v15 (`ebd11fe9…09f0`,
1,038 blocks), which moved to `e2e1/archive/fixtures/m4-one-fifth-v15`.

## Authorised parameter changes

signet 专用参数（mint 144 块，每阶段 9 份；MIN_STAKE 1,000 ZSAT，fallback 144，warmup 36）是项目决定；mainnet 和 regtest 保持不变，并有测试锁定。

Historical replay paths were removed before signet (coordinator 2026-11-02, M1 option A). M1 closeout-e and
the older M3/M4 chains are retained as archive evidence only; current code does not replay them.

## Old and new chains, by transaction type

Accepted transactions (rejections below). Old chains: M3 v10 (`882413ff…989303`, 5,043 blocks) and the earlier M4
one-fifth chain (`9e042672…c103be`). They were generated under the rules before 08d and no longer replay to those
roots (V2 and V3 change them), so their fixtures and figures are kept as an archive only: no check replays them, and
`replay-root-vectors.mjs` keeps their roots and counts marked as pre-08d. The pre-V2 BUY split that existed only to
replay them (`allocateMarketBuyPayoutsBeforeV2`) is removed. M1 closeout-e is also archive-only and is not replayed.

| Type | M3 v10 → v14 | M4 old → v15 → v16 |
|---|---|---|
| MINT | 121 → 211 | 121 → 229 → 229 |
| CLAIM | 13 → 15 (1 registration-only) | 15 → 30 → 58 |
| TRANSFER | 12 → 13 | 12 → 94 → 95 |
| LIST | 11 → 12 | 13 → 6 → 34 |
| BUY | 29 → 32 | 30 → 6 → 34 |
| CANCEL | 5 → 5 | 5 → 3 → 3 |
| STAKE | 3 → 3 | 3 → 4 → 4 |
| DIGEST | 18 → 9 | 19 → 12 → 32 |
| UNSTAKE | 1 → 0 | 1 → 0 → 1 |
| VOUCHER_BUY | 0 → 0 | 0 → 0 → 2 |

| Rejection reason | M3 v10 → v14 | M4 old → v15 (v16) |
|---|---|---|
| TRANSFER reuses a spent note nullifier (duplicate-nullifier test) | 1 → 1 | 1 → 0 |
| lot 0 is below the minimum lot price (below-minimum LIST test) | 1 → 1 | 1 → 0 |
| no valid BUY envelope on anchor spend (anchor-spend tests) | 2 → 2 | 2 → 0 |
| TRANSFER uses an unknown note root | 4 → 0 | 1 → 0 |
| LIST vPub does not equal lot principal plus seller burn | 1 → 0 | 1 → 0 |
| LIST proof root is not in the known note-root window | 1 → 0 | — |
| mint cutoff reached (post-sellout overpay test) | — | 0 → 1 (1) |
| CLAIM changes the referrer payout script within 144 blocks of the last change (v16 payout change) | — | (1) |
| CLAIM payoutSeq does not match the current referrer sequence (v16 stale payoutSeq replay) | — | (1) |
| stake already has an UNSTAKE request (v16 duplicate UNSTAKE) | — | (1) |

DEVIANT nodes: M3 v14 has exactly one, the step-2c test node that reports a wrong root on purpose (stake
`4248abe1…`, height 2304); no honest node is judged DEVIANT. M4 v16 has none. The old chains' temporary DEVIANT entries
belong to those historical chains only.

## Consensus changes after mainnet

Before mainnet a consensus change may change the roots of test chains; nothing has to stay compatible with them
(coordinator 2026-11-02). From the v1 freeze on, every consensus change carries an activation height, and every block
before it keeps exactly the root it had.

Root changes: every root changed, because the rules changed (V2 per-lot BUY split, V3 DIGEST block hash, C5 CLAIM
network, P1 payoutSeq, R3 inline-leaf carriers, the two-input STAKE, the price-test reservation and the new chain
contents). The old chains are not replayed any more (above).

## 08d commits (for Fable's second-stage review)

The `codex-08d` branch was merged into the regeneration branch as-is (merge `27be60ddf`), so each commit keeps its hash
and reaches `main` through the regeneration merge.

| Item | Commits |
|---|---|
| V2 per-lot BUY split | `9a7828682`, `c309971d9` (LIST presign uses the split; its historical pre-V2 split is removed in this step) |
| V3 DIGEST signs the block hash | `3dd13e153`, `553e99f27` |
| V4 rollback property test | `e00be9346` |
| V5 / W7a claim_owner signals by position | `e9e836890`, `2167f1a82` |
| C5 CLAIM v3 names its network | `d648ddd10`, `5adb42dd7` |
| Low item (unused import) | `73f0645de` |
| V2 presignature on main's 08w path | regeneration merge `a9a2caf86` (`lotSellerPresignSats` now returns `splitLotGross`) |
| P1 payoutSeq | already on `main` before this step; test `audit-regression.test.mjs` "P1 registration-only CLAIM proofs cannot replay across payout sequence changes" |
| R3 inline-leaf carriers only | already on `main` (carrier rule in `1b7fe8cbf` and later); tests below |

## Where each listed item is covered

| Item | Test |
|---|---|
| signet parameters (MINT window, stage shares, stake, open delays) | `consensus-parameters.test.mjs` "network mint and market parameters preserve mainnet and regtest while shortening signet"; `mint-pricing.test.mjs` "signet mint quote and close height golden vector" |
| payoutScriptConflict index (referrer and active-stake scripts) | `node-chain-replay.test.mjs` "raw replay rejects bad STAKE proof, duplicate payout scripts, and invalid DIGEST signature", "a STAKE on a payout script a referrer already receives on is invalid (one script, one role)"; index rollback with market undo in `node-ledger.test.mjs` and `audit-regression.test.mjs` |
| E2BIG / maxBuffer (manifest file, batched extraction) | `long-chain-extraction.test.mjs` (13,001 blocks through the manifest; manifest output byte-identical to per-block arguments) |
| `/nodes` and DIGEST `apiUrl` | `node-api.test.mjs` "GET /nodes lists the node endpoints …"; `node-endpoints.test.mjs` "DIGEST apiUrl accepts …", "DIGEST apiUrl rejects …"; `wallet-api-node-discovery.test.mjs` |
| R3 witness / annex carriers rejected | `test_taproot_payload_carrier.py` formal extractor rejection tests; `historical-market-binary-limits.test.mjs` formal carrier and witness-shape rejection test |
| P1 payoutSeq | `audit-regression.test.mjs` (above); `market-claim-aware.test.mjs` |
| V2 presignature equals the per-lot split | `buy-per-lot-payout.test.mjs` |

## On-chain coverage of the active chains

| Item | M3 v19f | M4 v26 |
|---|---|---|
| Every formal type accepted at least once | missing VOUCHER_BUY | yes (`requireFullCoverage: true`) |
| UNSTAKE | yes (1) | yes (request, unlock and refund) |
| Registration-only CLAIM (⑧) | yes | yes (payout registration and change, payoutSeq 0→1→2) |
| Multi-lot BUY across two node payout scripts (⑦) | no (all listings name one node) | yes (fixed fee in the first node group) |
| One-tick price rise and fall, with burn | yes (13→14→13) | rise 14→15; E1: six falls, the seventh round held at the floor, one more fall after the 144-block window |
| VOUCHER_BUY cold and hot | no | yes |
| Referrer grace period | no | BUYs inside (old script) and outside (new script) the 144 blocks |
| UNSTAKE | no | request, refund note absent one block before unlock and present at unlock, refund spent, duplicate request rejected at only its fee |
| DEVIANT DIGEST | yes (test node) | no |
| Reorgs | — | depth 9 and 10 |
| Node-relayed full-private TRANSFER / LIST (③) | covered by `relay-regtest` on a real bitcoind, not on these chains | same |

M3 v19f keeps `requireFullCoverage: REGENERATED_CHAIN_TYPES` and reports its one gap, VOUCHER_BUY. M4 v26 requires
every formal type.

MINT 窗口含两端：主网和 regtest 配置 duration 12,096，对应 12,097 个高度；signet duration 144，对应 145 个高度。提前提交的 MINT 仍花费资金但不建立推荐绑定；带推荐人的提前 BUY 无效且买家 BTC 损失。

## M4 v16 to v26 coverage and size evidence

The chain is 294 blocks shorter (3,700 to 3,406). The old v16 report has a 3,780-share plan, 230 MINT attempts,
30 CLAIM batches, and opens the market at height 788. The v26 report has a 378-share plan, 99 MINT attempts (98
accepted and one deliberate post-sellout rejection), 14 CLAIM batches, and opens the market at height 494. Thus the
MINT seed/main/cap-fill schedule was reduced by 131 attempts and its fewer records require 16 fewer CLAIM batches;
the post-market schedule retains the same 129 actions and 132 operations, and the final tip shifts earlier by the
same 294 blocks as market opening. The v26 plan allocates 8 stake-seed MINTs, 20 distinct-minter seed MINTs, 12
main-batch MINTs, and 58 cap-fill MINTs. It preserves four stake nodes, referral registration and reward, stage
crossings at 90/180/270/360, early sellout, all 26 separate E1 lots, and all formal transaction types. Full replay
shows no coverage phase was dropped. M4 still sets `requireFullCoverage: true`.

The v26 fixture report identifies the referred MINT as txid
`40a30b0cfdc6ae69b62b640bd61996de03cd5282a46c657476fe92bdbd656441` at height 253. This is recorded in
`mini-chain-report.json` under `referrerMint`; full fixture replay accepts the corresponding MINT and its report
totals match the replay. The referral payout BUY is independently recorded and replay-accepted at height 1,379.

## 9,000-ZSAT share literal audit (2026-11-08)

`packages/zsat-core/src/params/consensus.mjs` defines 9,000 ZSAT per share, 100 shares per mainnet/regtest stage,
and an exact one-ninth referral reward. The 21 stages issue 2,100 shares. Buyer issuance is
1,890,000,000,000,000 atomic; rewards are 210,000,000,000,000 atomic; total supply is exactly
2,100,000,000,000,000 atomic (21,000,000 ZSAT). Signet keeps two shares per stage and 42 total shares. The separate
M4 test cap is derived from the formal regtest cap; old fixed-chain reports remain historical until step 3 regenerates
them. Fractional reward notes use the difference of cumulative floors, preserving the exact sold-out total.

Literal review of share-related matches (`1000`, `1_000`, `111.11`, `111111111`, `11_111_111_111`,
`100_000_000_000`, and fixed share counts):

| Location | Meaning | Handling |
|---|---|---|
| `packages/zsat-core/src/params/consensus.mjs:119-125` | Share size, atomic conversion, exact reward, total supply | Sole definitions; BigInt-derived. |
| `packages/zsat-core/src/params/consensus.mjs:21,41,66` | 100 shares/stage, total shares, network schedule | Core derivation; signet's 2-share stage is separately authorized. |
| `packages/zsat-core/src/params/consensus.mjs:255` | Signet 100,000-ZSAT MIN_STAKE atomic value | Authorized signet-only setting; mainnet/regtest unchanged. |
| `e2e1/test/consensus-parameters.test.mjs:167-184,203-204,222,265-278,348` | Golden size, reward, supply, caps, and network values | Keep as explicit expected values that lock the derived parameters. |
| `e2e1/test/market-price-units.test.mjs:20` | 100 shares equal 900,000 ZSAT | Keep; correct unit conversion. |
| `e2e1/docs/ENCODING.md:763-789` | Issuance, reward, supply, maximum 20-share MINT | Keep as updated explanatory derived values. |
| `e2e1/scripts/price-regtest-payload.mjs:22,36,56` | Legacy manual price payload share table and lot amounts | No in-repo callers; isolated helper, outside consensus and active chain path. Audit before reuse. |
| `e2e1/scripts/h2_one_fifth_regtest.mjs:3203` | 1,000-sat provisional UNSTAKE fee budget | Sats fee budget, bounded by shared fee/change helper; not a share amount. |
| `e2e1/scripts/m3_strict_mini_referral_phase.mjs:42` | Starting fixture key index 1,000 | Key index, unrelated to amount/share units. |
| `e2e1/scripts/lib/bitcoin-blocks.mjs:8` | RPC block-generation batch size 1,000 | Operational count, unrelated to share amounts. |
| `e2e1/scripts/mint_regtest.py:65,86`; `e2e1/scripts/probe-claim-capacity.mjs:79` | Regtest transaction fees | Sats fees, unrelated to share quantities. |
| `e2e1/wallet-api/relay-rules.mjs:113` | Placeholder carrier output | Transaction-construction amount, not share size. |
| `e2e1/scripts/fresh-chain-schedule.mjs:28` | 32-bit word-size constant | Encoding size, unrelated to economics. |
| `e2e1/scripts/h2_stage_race_regtest.mjs:33` | Port-range base | Test infrastructure, unrelated to economics. |
| `packages/zsat-core/src/params/wallet.mjs:5`; `consensus.mjs:116,126` | Fee-rate and price-tick scales | Fee/price constants, not share-size constants. |
| `scripts/check-core-constants.mjs:59,67,78` | Static scanner patterns | Guard implementation, not protocol values. |

No other share-count literal is active in the M3 v19f or M4 v26 plan: M4 allocations are parameter-derived in
`e2e1/scripts/m4-mint-plan.mjs`; scenario-only counts live in `e2e1/scripts/m4-one-fifth-test-parameters.mjs`.

## Wallet scan follow-up

- **B (internal follow-up):** The next time M4 is regenerated for another reason, have the chain generator record each
  newly created note's owner, amount, spend secret, and rho in test-only report data. Add a full-chain assertion that
  compares each test owner's scanner result with the independently recorded unspent-note set. Do not regenerate M4
  solely for this follow-up.

## LIST refHeight regtest follow-up (2026-11-03)

- **Known to-do:** `test/relay-regtest-slow.mjs` proves through real bitcoind that a LIST built from the node
  `/status-view` with `listRefHeight` is accepted by replay at market opening (refHeight 0). A second LIST after the
  first price evaluation (refHeight 6) still needs its own source note carried through the same replay; two attempts
  failed on note-tree state, so that case is covered only by the node-api unit tests of `allowedListRefHeights` and the
  status view fields for now.

## Node startup retry logging follow-up (2026-11-03)

- **Known to-do (non-blocking, Fable §20):** every failure of a bitcoind RPC call is now a retryable `BitcoindRpcError`,
  so a deterministic error (wrong credentials, a missing RPC method) keeps startup retrying. Startup already logs a
  retry reason only when it changes, so such an error is logged once rather than flooding the log; it is not yet
  escalated. Escalate the log level once the same code has repeated N times.
