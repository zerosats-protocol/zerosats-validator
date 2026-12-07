import test from "node:test";
import assert from "node:assert/strict";
import { p2tr, SigHash, Transaction } from "@scure/btc-signer";
import { schnorr } from "@noble/curves/secp256k1.js";
import { buildAnchorPresignPsbt } from "../wallet-api/psbt.mjs";
import { lotSellerPresignSats } from "../../packages/zsat-core/src/rules/anchor-presign.mjs";
import {
  ANCHOR_PRESIGN_INVALID,
  LISTING_CLOSED,
  LISTING_NOT_YET_CONFIRMED,
  verifyAnchorPresign,
} from "../src/anchor-presign.mjs";
import { createPresignStore, PRESIGN_STORE_FULL } from "../node-api/presig-store.mjs";
import { createPresignPersistence, parsePresignSnapshot } from "../node-api/presig-persistence.mjs";
import * as fsPromises from "node:fs/promises";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PRESIGN_RETRY_DELAY_MS,
  PRESIGN_RETRY_LIMIT,
  attachAnchorPresigs,
  submitAnchorPresigns,
} from "../wallet-api/anchor-presign-client.mjs";

const sellerSecret = new Uint8Array(32).fill(9);
const sellerKey = schnorr.getPublicKey(sellerSecret);
const anchorScriptHex = Buffer.from(p2tr(sellerKey).script).toString("hex");
const listingTxid = "ab".repeat(32);
const lot = {
  lotIndex: 0,
  valueAtomic: 100_000_000_000_000_000n,
  unitPriceSats: 120,
  status: "open",
  anchorOutpoint: { txid: listingTxid, vout: 0 },
  anchorScriptHex,
};
const snapshot = { ledger: { listings: new Map([[listingTxid, { id: listingTxid, lots: [lot] }]]) } };

function presign({
  sellerSats = lotSellerPresignSats(lot.unitPriceSats, lot.valueAtomic),
  sighash = SigHash.SINGLE_ANYONECANPAY,
  anchorTxid = listingTxid,
} = {}) {
  const built = buildAnchorPresignPsbt(
    {
      txid: anchorTxid,
      index: 0,
      witnessUtxo: { scriptHex: anchorScriptHex, amountSats: "330" },
      tapInternalKey: sellerKey,
      sighashType: sighash,
      estimatedWitnessBytes: 67,
    },
    { scriptHex: anchorScriptHex, amountSats: sellerSats.toString() },
  );
  const tx = Transaction.fromPSBT(Buffer.from(built.psbt, "base64"));
  tx.sign(sellerSecret, [sighash]);
  return Buffer.from(tx.toPSBT()).toString("base64");
}

test("a seller's SINGLE|ANYONECANPAY presignature verifies against the chain's lot, and nothing else does", () => {
  assert.equal(verifyAnchorPresign({ psbtBase64: presign(), lot }).tapKeySigHex.length, 130);
  const cases = [
    [presign({ sellerSats: lotSellerPresignSats(lot.unitPriceSats, lot.valueAtomic) - 1n }), /price share/],
    [presign({ sighash: SigHash.ALL }), /SINGLE\|ANYONECANPAY/],
  ];
  for (const [psbt, reason] of cases) {
    assert.throws(() => verifyAnchorPresign({ psbtBase64: psbt, lot }), {
      code: ANCHOR_PRESIGN_INVALID,
      message: reason,
    });
  }
  assert.throws(() => verifyAnchorPresign({ psbtBase64: presign(), lot: { ...lot, status: "sold" } }), /not open/);
  assert.throws(
    () =>
      verifyAnchorPresign({ psbtBase64: presign(), lot: { ...lot, anchorOutpoint: { txid: listingTxid, vout: 1 } } }),
    /anchor outpoint/,
  );
});

test("the node stores only verified presignatures, once per lot, and drops them when the lot closes", () => {
  const store = createPresignStore();
  assert.deepEqual(store.submit(snapshot, { revealTxid: listingTxid, lotIndex: 0, psbt: presign() }), { stored: true });
  assert.deepEqual(store.submit(snapshot, { revealTxid: listingTxid, lotIndex: 0, psbt: presign() }), {
    stored: false,
    duplicate: true,
  });
  // A held lot answers duplicate before its signature is checked (M22, Fable M-2): repeats cost no verification.
  assert.deepEqual(
    store.submit(snapshot, { revealTxid: listingTxid, lotIndex: 0, psbt: presign({ sighash: SigHash.ALL }) }),
    { stored: false, duplicate: true },
  );
  assert.throws(
    () =>
      createPresignStore().submit(snapshot, {
        revealTxid: listingTxid,
        lotIndex: 0,
        psbt: presign({ sighash: SigHash.ALL }),
      }),
    { code: ANCHOR_PRESIGN_INVALID },
  );
  assert.throws(() => store.submit(snapshot, { revealTxid: listingTxid, lotIndex: 5, psbt: presign() }), {
    code: ANCHOR_PRESIGN_INVALID,
    message: "the listing has no lot 5",
  });
  assert.throws(() => store.submit(snapshot, { revealTxid: "cd".repeat(32), lotIndex: 0, psbt: presign() }), {
    code: LISTING_NOT_YET_CONFIRMED,
  });
  assert.equal(store.hasPresign(listingTxid, 0), true);
  assert.equal(store.listingPresigns(snapshot, listingTxid).length, 1);
  const sold = {
    ledger: { listings: new Map([[listingTxid, { id: listingTxid, lots: [{ ...lot, status: "sold" }] }]]) },
  };
  assert.deepEqual(store.listingPresigns(sold, listingTxid), []);
  assert.equal(store.hasPresign(listingTxid, 0), false);
  assert.throws(() => store.submit(sold, { revealTxid: listingTxid, lotIndex: 0, psbt: presign() }), {
    code: LISTING_CLOSED,
    message: "lot 0 is sold",
  });
  // An upgrade_expired lot still sells at its listed price, so its presignature is stored and served.
  const expired = {
    ledger: { listings: new Map([[listingTxid, { id: listingTxid, lots: [{ ...lot, status: "upgrade_expired" }] }]]) },
  };
  assert.deepEqual(store.submit(expired, { revealTxid: listingTxid, lotIndex: 0, psbt: presign() }), { stored: true });
  assert.deepEqual(
    store.listingPresigns(expired, listingTxid).map((entry) => entry.lotIndex),
    [0],
  );
});

test("the node's submission limit is global and keeps no client identity", () => {
  let clock = 0;
  const store = createPresignStore({ now: () => clock });
  const psbt = presign();
  for (let attempt = 0; attempt < 600; attempt += 1)
    store.submit(snapshot, { revealTxid: listingTxid, lotIndex: 0, psbt });
  assert.throws(() => store.submit(snapshot, { revealTxid: listingTxid, lotIndex: 0, psbt }), { code: "RATE_LIMITED" });
  clock = 60_000;
  assert.deepEqual(store.submit(snapshot, { revealTxid: listingTxid, lotIndex: 0, psbt }), {
    stored: false,
    duplicate: true,
  });
});

test("a buyer re-verifies fetched presignatures and attaches only those that verify", async () => {
  const statusView = {
    market: {
      listings: [
        {
          id: listingTxid,
          lots: [{ ...lot }, { ...lot, lotIndex: 1, anchorOutpoint: { txid: listingTxid, vout: 1 } }],
        },
      ],
    },
  };
  const fetchImpl = async (url) => {
    assert.equal(url, `https://node.example/listings/${listingTxid}/presigs`);
    return {
      ok: true,
      json: async () => ({
        presigs: [
          { lotIndex: 0, psbt: presign() },
          { lotIndex: 1, psbt: presign() },
        ],
      }),
    };
  };
  const attached = await attachAnchorPresigs({ nodeUrl: "https://node.example", statusView, listingTxid, fetchImpl });
  // Lot 1's presignature signs lot 0's outpoint, so it does not verify and is not attached.
  assert.deepEqual(attached, [0]);
  const anchorInput = statusView.market.listings[0].lots[0].anchorInput;
  assert.equal(anchorInput.witnessUtxo.scriptHex, anchorScriptHex);
  assert.equal(anchorInput.witnessUtxo.amountSats, "330");
  assert.equal(anchorInput.tapKeySig.length, 65);
  assert.equal(statusView.market.listings[0].lots[0].anchorInput.sighashType, SigHash.SINGLE_ANYONECANPAY);
  assert.equal(statusView.market.listings[0].lots[1].anchorInput, undefined);
});

test("a seller retries LISTING_NOT_YET_CONFIRMED once per block interval, at most six times", async () => {
  const answers = { "https://a.example": [], "https://b.example": [] };
  const notYet = { ok: false, json: async () => ({ error: { code: LISTING_NOT_YET_CONFIRMED } }) };
  const fetchImpl = async (url, request) => {
    const node = new URL(url).origin;
    assert.equal(url, `${node}/listings/presigs`);
    assert.deepEqual(JSON.parse(request.body), { revealTxid: listingTxid, lotIndex: 0, psbt: "cHNidP8=" });
    answers[node].push(answers[node].length);
    // Node a confirms the LIST on its third answer; node b is rate limited once and never confirms it.
    if (node === "https://a.example" && answers[node].length === 3) {
      return { ok: true, json: async () => ({ stored: true }) };
    }
    if (node === "https://b.example" && answers[node].length === 1) {
      return { ok: false, json: async () => ({ error: { code: "RATE_LIMITED" } }) };
    }
    return notYet;
  };
  const waits = [];
  const results = await submitAnchorPresigns({
    nodeUrls: ["https://a.example", "https://b.example"],
    revealTxid: listingTxid,
    presigns: [{ lotIndex: 0, psbt: "cHNidP8=" }],
    fetchImpl,
    wait: async (milliseconds) => {
      waits.push(milliseconds);
    },
  });
  assert.deepEqual(results, [
    { nodeUrl: "https://a.example", lotIndex: 0, stored: true },
    { nodeUrl: "https://b.example", lotIndex: 0, error: LISTING_NOT_YET_CONFIRMED },
  ]);
  assert.equal(PRESIGN_RETRY_LIMIT, 6);
  assert.equal(answers["https://a.example"].length, 3);
  assert.equal(answers["https://b.example"].length, 7);
  assert.deepEqual(waits, Array(6).fill(PRESIGN_RETRY_DELAY_MS));
  assert.equal(PRESIGN_RETRY_DELAY_MS, 600_000);
});

test("a seller does not retry a presignature the node refuses for another reason", async () => {
  let calls = 0;
  const results = await submitAnchorPresigns({
    nodeUrls: ["https://a.example"],
    revealTxid: listingTxid,
    presigns: [{ lotIndex: 0, psbt: "cHNidP8=" }],
    fetchImpl: async () => {
      calls += 1;
      return { ok: false, json: async () => ({ error: { code: LISTING_CLOSED } }) };
    },
    wait: async () => assert.fail("must not wait"),
  });
  assert.deepEqual(results, [{ nodeUrl: "https://a.example", lotIndex: 0, error: LISTING_CLOSED }]);
  assert.equal(calls, 1);
});

test("maxRounds 1 returns LISTING_NOT_YET_CONFIRMED without waiting", async () => {
  let calls = 0;
  let waits = 0;
  const results = await submitAnchorPresigns({
    nodeUrls: ["https://a.example"],
    revealTxid: listingTxid,
    presigns: [{ lotIndex: 0, psbt: "cHNidP8=" }],
    maxRounds: 1,
    fetchImpl: async () => {
      calls += 1;
      return { ok: false, json: async () => ({ error: { code: LISTING_NOT_YET_CONFIRMED } }) };
    },
    wait: async () => {
      waits += 1;
    },
  });
  assert.deepEqual(results, [{ nodeUrl: "https://a.example", lotIndex: 0, error: LISTING_NOT_YET_CONFIRMED }]);
  assert.equal(calls, 1);
  assert.equal(waits, 0);
});

test("maxRounds 2 retries once and waits exactly once", async () => {
  let calls = 0;
  const waits = [];
  const results = await submitAnchorPresigns({
    nodeUrls: ["https://a.example"],
    revealTxid: listingTxid,
    presigns: [{ lotIndex: 0, psbt: "cHNidP8=" }],
    maxRounds: 2,
    fetchImpl: async () => {
      calls += 1;
      return { ok: false, json: async () => ({ error: { code: LISTING_NOT_YET_CONFIRMED } }) };
    },
    wait: async (milliseconds) => {
      waits.push(milliseconds);
    },
  });
  assert.deepEqual(results, [{ nodeUrl: "https://a.example", lotIndex: 0, error: LISTING_NOT_YET_CONFIRMED }]);
  assert.equal(calls, 2);
  assert.deepEqual(waits, [PRESIGN_RETRY_DELAY_MS]);
});

test("maxRounds rejects nonpositive and nonsafe integer values", async () => {
  for (const maxRounds of [0, -1, 1.5, "1", Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(submitAnchorPresigns({ nodeUrls: [], revealTxid: listingTxid, presigns: [], maxRounds }), {
      name: "TypeError",
      message: "maxRounds must be a positive safe integer",
    });
  }
});

test("a full store sweeps closed lots first and otherwise refuses with PRESIGN_STORE_FULL", () => {
  const otherTxid = "cd".repeat(32);
  const otherLot = { ...lot, anchorOutpoint: { txid: otherTxid, vout: 0 } };
  const listingsWith = (firstStatus) =>
    new Map([
      [listingTxid, { id: listingTxid, lots: [{ ...lot, status: firstStatus }] }],
      [otherTxid, { id: otherTxid, lots: [otherLot] }],
    ]);
  const bothOpen = { ledger: { listings: listingsWith("open") } };
  const store = createPresignStore({ maxStoredPresigns: 1 });
  assert.deepEqual(store.submit(bothOpen, { revealTxid: listingTxid, lotIndex: 0, psbt: presign() }), {
    stored: true,
  });
  const other = presign({ anchorTxid: otherTxid });
  assert.throws(() => store.submit(bothOpen, { revealTxid: otherTxid, lotIndex: 0, psbt: other }), {
    code: PRESIGN_STORE_FULL,
  });
  assert.equal(store.hasPresign(otherTxid, 0), false);
  const firstSold = { ledger: { listings: listingsWith("sold") } };
  assert.deepEqual(store.submit(firstSold, { revealTxid: otherTxid, lotIndex: 0, psbt: other }), { stored: true });
  assert.equal(store.hasPresign(listingTxid, 0), false);
  assert.equal(store.hasPresign(otherTxid, 0), true);
});

test("saved presignatures survive a restart and are re-verified against the chain's lots", async () => {
  const directory = await mkdtemp(join(tmpdir(), "zsat-presigs-"));
  const filePath = join(directory, "presigs.json");
  try {
    let changes = 0;
    const store = createPresignStore({ onChange: () => changes++ });
    const persistence = createPresignPersistence({
      filePath,
      network: "regtest",
      readEntries: store.entries,
      fs: fsPromises,
    });
    const psbt = presign();
    store.submit(snapshot, { revealTxid: listingTxid, lotIndex: 0, psbt });
    assert.equal(changes, 1);
    // Writes are held until the saved entries are restored, then the snapshot is written.
    persistence.markDirty();
    await persistence.flush();
    await assert.rejects(readFile(filePath, "utf8"), { code: "ENOENT" });
    await persistence.enableWrites();
    assert.deepEqual(JSON.parse(await readFile(filePath, "utf8")), {
      version: 1,
      network: "regtest",
      presigs: [{ revealTxid: listingTxid, lotIndex: 0, psbt }],
    });

    // A restarted node loads the file and restores the entry after re-verifying it.
    const restarted = createPresignStore();
    const saved = await createPresignPersistence({
      filePath,
      network: "regtest",
      readEntries: restarted.entries,
      fs: fsPromises,
    }).load();
    assert.deepEqual(restarted.restore(snapshot, saved), { restored: 1, dropped: {}, retry: [] });
    assert.equal(restarted.hasPresign(listingTxid, 0), true);

    // A closed lot is dropped; a LIST this node has not replayed yet is returned for a retry.
    const closedSnapshot = {
      ledger: { listings: new Map([[listingTxid, { id: listingTxid, lots: [{ ...lot, status: "sold" }] }]]) },
    };
    assert.deepEqual(createPresignStore().restore(closedSnapshot, saved), {
      restored: 0,
      dropped: { LISTING_CLOSED: 1 },
      retry: [],
    });
    const emptySnapshot = { ledger: { listings: new Map() } };
    assert.deepEqual(createPresignStore().restore(emptySnapshot, saved), { restored: 0, dropped: {}, retry: saved });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a missing snapshot loads empty; a malformed or foreign one is refused", async () => {
  const directory = await mkdtemp(join(tmpdir(), "zsat-presigs-"));
  const filePath = join(directory, "presigs.json");
  try {
    const persistence = createPresignPersistence({
      filePath,
      network: "regtest",
      readEntries: () => [],
      fs: fsPromises,
    });
    assert.deepEqual(await persistence.load(), []);
    await writeFile(filePath, "{not json");
    await assert.rejects(persistence.load(), { code: "PRESIGN_SNAPSHOT_INVALID" });
    assert.throws(
      () =>
        parsePresignSnapshot(JSON.stringify({ version: 1, network: "signet", presigs: [] }), { network: "regtest" }),
      {
        code: "PRESIGN_SNAPSHOT_INVALID",
      },
    );
    assert.throws(
      () =>
        parsePresignSnapshot(
          JSON.stringify({ version: 1, network: "regtest", presigs: [{ revealTxid: "zz", lotIndex: 0, psbt: "x" }] }),
          {
            network: "regtest",
          },
        ),
      { code: "PRESIGN_SNAPSHOT_INVALID" },
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("changes are written at most once per interval and a failed write is logged and retried", async () => {
  const timers = [];
  const logs = [];
  let failNext = true;
  const writes = [];
  const fakeFs = {
    async open(path) {
      return {
        async writeFile(contents) {
          if (path.endsWith(".tmp") && failNext) {
            failNext = false;
            throw new Error("ENOSPC: no space left on device");
          }
          writes.push(String(contents));
        },
        async sync() {},
        async close() {},
      };
    },
    async rename() {},
  };
  const persistence = createPresignPersistence({
    filePath: "/data/presigs.json",
    network: "regtest",
    readEntries: () => [],
    fs: fakeFs,
    setTimer: (callback, milliseconds) => {
      timers.push({ callback, milliseconds });
      return { unref() {} };
    },
    clearTimer: () => {},
    log: (message) => logs.push(message),
  });
  await persistence.enableWrites();
  persistence.markDirty();
  persistence.markDirty();
  assert.equal(timers.length, 1);
  assert.equal(timers[0].milliseconds, 5_000);
  await persistence.flush();
  assert.deepEqual(logs, ["zerosats node: presignature snapshot failed: ENOSPC: no space left on device"]);
  // Still dirty after the failure, so the next flush (for example at shutdown) writes it.
  await persistence.flush();
  assert.equal(writes.length, 1);
  assert.deepEqual(JSON.parse(writes[0]), { version: 1, network: "regtest", presigs: [] });
});
