import test from "node:test";
import assert from "node:assert/strict";
import { findArchiveReferences } from "../scripts/check-archive-imports.mjs";

test("the archive check finds quoted paths into archive/ and nothing else", () => {
  const source = [
    'import { decodeHistoricalPayload } from "../archive/src/history/decode-payload.mjs";',
    "const fixture = resolve(root, 'archive/fixtures/stage-c-referral-oversell');",
    'import { replayMarketBlocks } from "../src/market-chain-replay.mjs";',
    "// the archive/ directory holds the rules before 08d",
    'const label = "archived";',
  ].join("\n");
  assert.deepEqual(findArchiveReferences(source), [
    { line: 1, text: '"../archive/src/history/decode-payload.mjs"' },
    { line: 2, text: "'archive/fixtures/stage-c-referral-oversell'" },
  ]);
});

test("the archive check finds a path built from an archive segment and an old path of a moved file", () => {
  const source = [
    'const moved = resolve(root, "archive", "src/history/decode-payload.mjs");',
    "spec = spec_from_file_location('h1', ROOT / 'scripts/stage_h1_protocol_reorg_regtest.py')",
    'const current = resolve(root, "scripts/stage_h1_protocol_reorg_regtest_v2.py");',
    'import { x } from "../scripts/helpers/replay-metadata.mjs";',
  ].join("\n");
  const moved = ["scripts/stage_h1_protocol_reorg_regtest.py", "scripts/helpers/replay-metadata.mjs"];
  assert.deepEqual(findArchiveReferences(source, moved), [
    { line: 1, text: '"archive"' },
    { line: 2, text: "moved file scripts/stage_h1_protocol_reorg_regtest.py" },
    { line: 4, text: "moved file scripts/helpers/replay-metadata.mjs" },
  ]);
});
