# Performance baselines

Baseline measured 2026-10-29 on the unmodified M1 replay data. These numbers are a comparison point for later
changes; rerun on the same machine and Node version before attributing a change of 20% or more.

## Environment

- Machine: MacBook Air, model identifier `MacBookAir10,1`
- Chip: Apple M1, 8 CPU cores (4 performance and 4 efficiency cores)
- OS: macOS 26.5.2, arm64
- Node.js: v25.8.1
- Command: `npm run bench`

The machine details were read with `system_profiler SPHardwareDataType`, `sw_vers`, and `node --version`.
The benchmark is an opt-in script and is not part of `npm run check`.

## M1 full replay and block processing

The runner extracts the 1,043-block `fixtures/h2/closeout-e` chain in historical mode, then runs the same replay three
times. Replay duration starts after fixture extraction and includes transaction validation, proof callbacks, and
state-root computation. The benchmark-only block observer measures from the start of each block through its state
root; it receives only scalar metadata and does not alter consensus state. It also records transaction event types
and proof callback durations to help explain slow blocks. Each run produced the expected M1 state root:
`ff1b25935fa29f2bdbfea7f8e9bfdb3b68d0ca4be2167aad9e2ee9037bdf50f2`.

| Measurement | Baseline |
| --- | ---: |
| Complete replay samples | 4,473.98 ms; 3,983.21 ms; 3,997.74 ms |
| Complete replay median | 3,997.74 ms |
| Per-block samples | 3,129 (1,043 blocks × 3 runs) |
| Per-block median | 4.41 ms |
| Per-block p95 | 6.78 ms |
| Per-block maximum | 201.996 ms at height 225 |

The slowest heights by their median across the three runs were:

| Height | Median block time | Work observed | Explanation |
| ---: | ---: | --- | --- |
| 699 | 26.84 ms | 1 STAKE among 2 transactions; STAKE proof callback 20.71 ms | Groth16 verification dominates. |
| 701 | 24.60 ms | 1 STAKE among 2 transactions; STAKE proof callback 17.92 ms | Groth16 verification dominates. |
| 705 | 22.99 ms | 1 STAKE among 2 transactions; STAKE proof callback 16.90 ms | Groth16 verification dominates. |
| 703 | 22.40 ms | 1 STAKE among 2 transactions; STAKE proof callback 16.40 ms | Groth16 verification dominates. |

The maximum sample was height 225: two transactions, including the first MINT in this fixture, which was accepted
for 20 shares. It had no Groth16 callback. MINT note derivation lazily initializes the Poseidon implementation on
first use, so that one-time initialization explains the isolated ~202 ms peak; later MINT blocks are much shorter.

## Single-proof verification

Each verifier had one warm-up followed by nine measured validations of a valid proof; the table reports the median of
those nine. These are complete validator proof paths, including proof decoding and public-statement checks, rather
than pairing-only timings. LIST and STAKE use the checked-in stage-F1 proof and the shared `transfer2x2-referral`
circuit. Its public statement has the LIST mode fields required by the LIST verifier. TRANSFER uses a valid proof
generated locally before timing. CLAIM uses a locally generated `claim_owner` proof. Proof generation is excluded.

| Transaction | Proof sample | Repetitions | Median verification time |
| --- | --- | ---: | ---: |
| LIST | `fixtures/stage-f1-regtest/stake-proof.json`, shared circuit and LIST statement mode | 9 | 14.05 ms |
| STAKE | `fixtures/stage-f1-regtest/stake-proof.json` | 9 | 13.87 ms |
| TRANSFER | Locally generated valid `transfer2x2-referral` proof | 9 | 13.10 ms |
| CLAIM | Locally generated valid `claim_owner` proof | 9 | 12.72 ms |

## Node v22 reference run (2026-10-29, same machine)

The baseline above was measured under Node v25.8.1, which is the `node` on the PATH inside the Codex sandbox.
`npm run check` and `npm run bench` in a normal shell on this machine use Node v22.22.1
(`/opt/homebrew/opt/node@22/bin/node`). A rerun under v22.22.1 measured:

| Measurement | Node v22.22.1 |
| --- | ---: |
| Complete replay samples | 4,506.66 ms; 4,278.71 ms; 4,061.83 ms |
| Complete replay median | 4,278.71 ms |
| Per-block median | 4.45 ms |
| Per-block p95 | 6.95 ms |
| LIST / STAKE / TRANSFER / CLAIM verification median | 13.24 / 12.92 / 12.95 / 14.37 ms |

The v22.22.1 replay median is about 7% slower than the v25.8.1 median. Compare later results against the row
for the same Node version.

## Reproducing and comparing

Run `npm run bench` from the repository root. The command prints replay durations, block-time distribution, slowest
blocks, verifier medians, machine architecture, and the checked M1 root. Keep the command and fixture unchanged when
comparing revisions. A median increase of 20% or more should be explained with the affected block or proof work.

Browser-side proof generation is not measured here; it is deferred to M7, when the browser proving flow is in scope.

## Replay growth trend (2026-10-29)

Measured on the same MacBook Air M1 / Node.js v25.8.1 environment above. Each length was replayed three times and
the median is reported. The 1,043-block input is the real historical `closeout-e` chain. For 2,086 and 4,172
blocks, that same real chain was followed by respectively 1,043 and 3,129 synthetic empty blocks with consecutive
heights. All transaction and proof work therefore remains the same as M1; the added blocks measure per-height replay
and state-root growth. Each replay used the historical decoder and the same verifier callbacks as
`e2e1/scripts/replay_h2_closeout_e.mjs`. Command: a one-off Node.js ESM script loading `extractMarketBlocks` and
`replayMarketBlocks`, then appending empty blocks and timing three full replays per length.

| Blocks | Samples (ms) | Median (ms) | Relative to 1,043 |
| ---: | --- | ---: | ---: |
| 1,043 | 4,414.11; 3,894.61; 3,904.21 | 3,904.21 | 1.00× |
| 2,086 | 10,106.57; 10,110.82; 10,190.87 | 10,110.82 | 2.59× |
| 4,172 | 23,471.90; 23,574.31; 23,747.44 | 23,574.31 | 6.04× |

The synthetic extension contains no transactions, so this isolates height/state-root overhead rather than scaling the
transaction workload. Runtime grows faster than chain length: retaining and serializing the growing replay state
causes superlinear work. An incremental state-root commitment for append-only collections (MMR or incremental
hashing) is an M4 prerequisite; the target is linear full-replay growth before signet.

## State-root v2 comparison (2026-10-30)

Same-machine serial replays were timed with Node.js v25.8.1. The v1 measurement used the previous canonical
`hashState` at the market `stateDigest` call; v2 used the new incremental group-root path. M1 has 1,043 blocks and
serves as the roughly one-fifth chain; M3 has 5,043 blocks. Commands used the corresponding replay scripts under
`e2e1/scripts/` with stdout discarded. Replay counts and final roots match the values recorded in `STATE-ROOT.md`.

| Chain | Blocks | v1 full replay | v2 full replay | Change |
| --- | ---: | ---: | ---: | ---: |
| M1 historical | 1,043 | 5.27 s | 8.10 s | +54% |
| M3 strict mini-chain | 5,043 | 33.87 s | 49.83 s | +47% |

These full replays are slower with v2. Each changed SMT leaf requires a 256-level path update, and v2 also computes
the fixed set of group roots at every block; on these relatively small historical states that work outweighed the
v1 snapshot serialization saved. This is a performance regression above 20%, recorded for review rather than hidden.

The standalone `npm run bench:state-root-v2` measures root-only append growth with the same MMR update path at 1x,
2x, and 4x (5,043, 10,086, and 20,172 appends). It excludes transaction validation, state-map changes, and Bitcoin
block decoding, so it checks MMR scaling rather than full replay scaling.

| Total appends | Interval measured | Time |
| ---: | ---: | ---: |
| 5,043 | 1x | 533.58 ms |
| 10,086 | next 1x interval | 527.67 ms |
| 20,172 | next 2x interval | 1,044.52 ms |

The cumulative times are 533.58 ms, 1,061.25 ms, and 2,105.77 ms (1.00x, 1.99x, and 3.95x), which is near-linear
for append-only root work. It does not resolve the full replay slowdown; that remains a documented limitation.

## M4 one-fifth full replay growth (2026-10-31)

Measured serially on the same MacBook Air M1 / Node.js v22.22.1 environment. Each length replayed a prefix of the same
6,051-block regtest fixture with the v2 test-configuration replay path. The 1x and 2x prefixes contain 1,513 and
3,026 blocks; 4x is the full 6,051-block chain. There was one excluded warm-up replay per length, followed by three
measured replays. `performance.now()` measured replay duration. A 10 ms Node timer sampled
`process.memoryUsage()` throughout each child process. The table lists each run, median duration, and the maximum
sampled peak memory among the three measured runs. Command: `node e2e1/scripts/bench-scale-chain.mjs`.

| Length | Blocks | Three replay durations | Median | Median per block | Peak RSS | Peak heap | Median vs 1x |
| ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 1x | 1,513 | 4,831.72 / 4,767.62 / 5,091.03 ms | 4,831.72 ms | 3.1935 ms | 366,018,560 B | 125,009,368 B | 1.00x |
| 2x | 3,026 | 14,480.20 / 15,006.45 / 14,224.25 ms | 14,480.20 ms | 4.7853 ms | 380,633,088 B | 178,163,664 B | 3.00x |
| 4x | 6,051 | 61,190.82 / 61,712.36 / 60,264.56 ms | 61,190.82 ms | 10.1125 ms | 401,047,552 B | 209,331,440 B | 12.66x |

Both ratios exceed the required ceilings (2x ≤ 2.4x; 4x ≤ 4.8x). This fixture's longer prefixes include later market
and upgrade activity and substantially larger state maps; replay applies the v2 sparse-Merkle updates and group roots
to that growing state at each block. The results are consistent across the three runs, so runtime scheduling does
not explain the scaling gap. Memory is the peak sampled within each replay process, not a system-wide measurement.

## M4 replay restart cost follow-up (2026-10-31)

Follow-up measurement used `node e2e1/scripts/bench-scale-chain.mjs`, after one excluded warm-up per length and mode,
then three measured runs. The one-shot 4x row was supplemented with a fresh four-run sample because the original
matrix output was truncated by the command runner; its warm-up was also excluded. Replays used the same 6,051-block
fixture prefixes and v2 test-configuration path. Times below are the replay's `performance.now()` duration; the
default chunk size was 200 blocks.

| Mode | Length | Blocks | Three measured durations | Median | Median per block | Ratio vs 1x |
| --- | ---: | ---: | --- | ---: | ---: | ---: |
| one-shot | 1x | 1,513 | 1,583.36 / 1,534.50 / 1,699.23 ms | 1,583.36 ms | 1.0465 ms | 1.000x |
| one-shot | 2x | 3,026 | 3,787.89 / 3,749.30 / 3,812.06 ms | 3,787.89 ms | 1.2518 ms | 2.392x |
| one-shot | 4x | 6,051 | 8,899.95 / 8,848.92 / 9,414.76 ms | 8,899.95 ms | 1.4708 ms | 5.621x |
| default chunks | 1x | 1,513 | not preserved | 4,039.59 ms | 2.6699 ms | 1.000x |
| default chunks | 2x | 3,026 | 11,598.26 / 12,073.41 / 11,723.37 ms | 11,723.37 ms | 3.8742 ms | 2.902x |
| default chunks | 4x | 6,051 | 23,095.89 / 23,964.34 / 64,402.11 ms | 23,964.34 ms | 3.9604 ms | 5.932x |

The default-chunk 1x measured durations were not preserved in the truncated command output; its median is retained from
that output. The sampled peak RSS / heap for default chunks was 361,938,944 / 169,093,416 B (1x),
384,024,576 / 218,482,144 B (2x), and 400,211,968 / 218,763,024 B (4x). The one-shot peak-memory rows were also
lost with the truncated output. All reported roots matched across runs at each length: 1x
`85b0fcf09762bcca807bd2e56b9e4fd249d733d54bc7c0d37b8d6f2e8678e352`, 2x
`53368f37e80382bc205fd16c8139fd442b80c0cf89003fa0f32ae5a1d2ff338a`, and 4x
`f148c84412d051f29b4dfb8bd45a176ccc5e3d83bd1b50818acbcde96ea641b9`.

The default-chunk ratios exceed the 2.4x and 4.8x limits. The one-shot 4x/1x ratio also exceeds 4.8x in this sample.

## M4 cache inheritance and per-block continuation (2026-10-31)

The restart path was instrumented with `performance.now()` before cache inheritance. Across 6,051 blocks and 31
default-sized replay calls, startup work was about 0.70 s per call: `initializeMarketLedger` 0.46 s,
`initializeNoteTreeCache` 0.23 s, `structuredClone(initialNodeLedger)` 0.01 s, with `associateNodeLedgerRootCache` and
`establishMarketUndoBase` negligible. The first block's `stateDigest` calls took 47.7 s total (about 1.5 s per call),
while later blocks took 6.1 s total. The cold sparse-tree rebuild was the dominant repeated cost.

The fix copies the derived V2 root cache along with the isolated checkpoint clone when the cache has no pending dirty
keys. It deep-copies mutable sparse-tree/MMR structures and rebinds MMR frontiers to the cloned ledger arrays. Missing
or dirty source caches are not copied and use the normal rebuild path. Cache data remains outside consensus state and
roots. `initializeNoteTreeCache` already validates the copied frontier against the cloned ledger's note root.

After one excluded warm-up per length and mode, three serial measurements were taken using
`node e2e1/scripts/bench-scale-chain.mjs`. Each row uses the three `performance.now()` durations, their median, and the
maximum sampled RSS / heap across the three child processes. Chunked mode uses 200-block chunks. Roots matched the
existing 1x/2x/4x vectors.

| Mode | Length | Three durations (ms) | Median (ms) | Median ms/block | Peak RSS | Peak heap | Ratio vs 1x |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| one-shot | 1x / 1,513 | 3,190.29 / 2,764.41 / 2,449.89 | 2,764.41 | 1.8271 | 345,964,544 B | 125,392,200 B | 1.000x |
| one-shot | 2x / 3,026 | 6,680.87 / 7,145.49 / 7,517.74 | 7,145.49 | 2.3614 | 368,181,248 B | 164,859,064 B | 2.585x |
| one-shot | 4x / 6,051 | 8,982.70 / 8,297.14 / 7,348.76 | 8,297.14 | 1.3712 | 381,304,832 B | 199,090,408 B | 3.001x |
| default chunks | 1x / 1,513 | 2,684.02 / 2,523.27 / 2,556.06 | 2,556.06 | 1.6894 | 363,479,040 B | 153,431,352 B | 1.000x |
| default chunks | 2x / 3,026 | 6,085.67 / 5,870.90 / 6,033.90 | 6,033.90 | 1.9940 | 400,064,512 B | 177,420,536 B | 2.361x |
| default chunks | 4x / 6,051 | 7,743.95 / 8,128.08 / 8,049.64 | 8,049.64 | 1.3303 | 436,043,776 B | 201,770,080 B | 3.149x |

Default-chunk scaling meets the 2.4x and 4.8x ceilings. The separate per-block continuation measurement used
`node e2e1/scripts/bench-replay-apply-range.mjs`: one excluded warm-up and three runs per range, each applying 50
blocks individually after replaying its prefix. The median for each block position was taken across the three runs;
the reported range median is the median of those 50 per-position medians.

| Range | Median of each run's 50 block times (ms) | Median per block (ms) |
| --- | --- | ---: |
| Start at height 1,500 | 10.2060 / 9.5282 / 7.2602 | 9.3569 |
| Start at height 6,000 | 45.4615 / 32.7638 / 92.1479 | 40.5611 |

The height-6,000 to height-1,500 per-block ratio was 4.335x, above the required 2x. This showed that the remaining
state-sized work was the defensive `structuredClone(initialLedger)` plus deep-copying the sparse-tree cache at every
continuation. The owned chain-state API below removes that repeated copy and meets the per-block scaling target.

## M4 owned chain-state apply (2026-10-31)

The formal `createMarketChainState` API now owns its ledger and node ledger, and applies blocks through the same
internal block replay function used by `replayMarketBlocks`. The M4 fixture uses explicitly validated test-scale
parameters, so the benchmark adapter runs only from the `packages/zsat-core/src/testing/` entry point. The benchmark
used `node e2e1/scripts/bench-replay-apply-range.mjs` on `fixtures/m4-one-fifth`; each range had one excluded warm-up
and three measured runs of 50 individually applied blocks. Each per-block latency is measured with
`performance.now()`; the reported range value is the median of the three per-position medians.

| Range | Blocks | Median per block | Tail / start |
| --- | ---: | ---: | ---: |
| Heights 1,500–1,549 | 50 | 3.7460 ms | 1.000x |
| Heights 6,000–6,049 | 50 | 4.9103 ms | 1.311x |

The 1.311x ratio meets the ≤2x requirement. Ledger ownership removes the repeated structured clone of the full
market ledger, the deep clone of the sparse-tree cache, and the repeated rebuild of the derived DIGEST height index.
The root at the final measured height was
`7287d832b387c5deaf57462910a8d906ab33ecdceee622849192bc4224d17d49`.
