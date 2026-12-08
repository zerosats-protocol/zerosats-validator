// Upgrade halfway on regtest under the original MINT referral rule ("zsat-note-v1", the signet rule): one node runs an
// older release (ZSAT_TEST_OLD_RELEASE_DIR, a tree with node_modules and build, for example c10d5a6dd) and one runs
// this release, on the same bitcoind. After each step (wallet MINTs with body v4, with and without a referrer; crafted
// body v5 MINTs, which this release reads only under "btc-10pct"; a reorg) both nodes must serve the same state root,
// block records (payloads, decode failures, scanAcc, mints), DIGEST lists, explorer verdicts and mint stage. The only
// difference allowed is the field this release adds to the mint status (mint.referralMode).
//
// Starts bitcoind: run it only while holding the regtest lock (REGTEST-LOCK.md), for example through
// with-regtest-lock.sh "mixed node versions" npm run -s check:mixed-node-versions-regtest
import { assertRegtestLockHeld } from "../scripts/helpers/regtest-lock-guard.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pubSchnorr } from "@scure/btc-signer/utils.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { findBitcoind, freePort, startRegtestBitcoind, stopChild, waitForApi } from "./helpers/regtest-processes.mjs";
import { craftMintDraft, mintProtocolOutputs } from "./helpers/craft-mint-regtest.mjs";
import { buildMint } from "../wallet-api/mint.mjs";
import { finalize } from "../wallet-api/psbt.mjs";
import { setWalletNetwork } from "../wallet-api/wallet-network.mjs";
import { signCarrierInput } from "../node-api/relay-wallet.mjs";
import { deriveMintOneTimeKeyFromSeed } from "../src/market-settlement-browser.mjs";
import { encodeReferralCode } from "../src/consensus.mjs";
import { buildStatusView } from "../../packages/zsat-core/src/status-view-raw.mjs";
import { protocolDestinations } from "../../packages/zsat-core/src/rules/protocol-destinations.mjs";
import { VERIFICATION_KEY_CANONICAL_SHA256, mintReferralSats } from "../../packages/zsat-core/src/params/consensus.mjs";

const bitcoindPath = await findBitcoind();
const oldReleaseDir = process.env.ZSAT_TEST_OLD_RELEASE_DIR ?? "";
const RPC_USER = "mixedversions";
const RPC_PASSWORD = "mixedversionssecret";
const WALLET = "mixed";
const FUNDER = "mixed-funder";
const CARRIER_SECRET = Uint8Array.from([...Array(31).fill(0), 29]);
const CARRIER_PUBKEY_HEX = Buffer.from(pubSchnorr(CARRIER_SECRET)).toString("hex");
const sats = (btc) => BigInt(Math.round(Number(btc) * 1e8));
const codeFor = (ownerPk) =>
  encodeReferralCode({ network: "regtest", ownerPk, viewPk: x25519.getPublicKey(new Uint8Array(32).fill(45)) });
const PARTIES = ["A", "B", "C"];
const seedOf = (name) => Buffer.from(`mixed-node-versions-${name}`.padEnd(32, "-")).toString("hex").slice(0, 64);
const keyBaseOf = (name) => PARTIES.indexOf(name) * 500;
const step = (label) => process.stderr.write(`[mixed ${new Date().toISOString()}] ${label}\n`);

// The one field this release adds to an original-rule node's mint status (review 23 M-2); removed before comparing.
function withoutNewMintFields(value) {
  if (Array.isArray(value)) return value.map(withoutNewMintFields);
  if (value === null || typeof value !== "object") return value;
  const copy = {};
  for (const [key, field] of Object.entries(value)) {
    if (key === "referralMode") continue;
    copy[key] = withoutNewMintFields(field);
  }
  return copy;
}

test(
  "slow regtest: an older release and this release on one chain (original MINT rule) serve the same state",
  {
    skip: !bitcoindPath
      ? "skipped: bitcoind was not found in PATH or /opt/homebrew/bin"
      : oldReleaseDir === ""
        ? "skipped: set ZSAT_TEST_OLD_RELEASE_DIR to an older release tree (node_modules and build in place)"
        : false,
    timeout: 1_800_000,
  },
  async (t) => {
    assertRegtestLockHeld();
    setWalletNetwork("regtest");
    const workspace = await mkdtemp(join(tmpdir(), "zsat-mixed-node-versions-regtest-"));
    const datadir = join(workspace, "bitcoin");
    const credentialsPath = join(workspace, "rpc.credentials");
    await mkdir(datadir);
    await writeFile(credentialsPath, `${RPC_USER}:${RPC_PASSWORD}\n`, { mode: 0o600 });
    const configPath = new URL("../config.json", import.meta.url).pathname;
    const config = JSON.parse(await readFile(configPath, "utf8"));
    const destinations = protocolDestinations("regtest");
    const proofKeys = {
      claimOwner: JSON.parse(
        await readFile(new URL("../build/claim-owner/verification_key.json", import.meta.url), "utf8"),
      ),
    };
    const rpcPort = await freePort();
    const nodes = [
      { name: "older", root: join(oldReleaseDir, "e2e1"), port: await freePort() },
      { name: "this", root: new URL("..", import.meta.url).pathname, port: await freePort() },
    ];
    let bitcoind;
    try {
      bitcoind = await startRegtestBitcoind({ bitcoindPath, datadir, rpcPort, user: RPC_USER, password: RPC_PASSWORD });
      const rpc = bitcoind.rpc;
      await rpc("createwallet", [WALLET]);
      await rpc("createwallet", [FUNDER]);
      const minerAddress = await rpc("getnewaddress", [], FUNDER);
      await rpc("generatetoaddress", [130, minerAddress]);
      const mine = async (count = 1) => rpc("generatetoaddress", [count, minerAddress]);
      const tip = async () => rpc("getblockcount");
      const parties = {};
      for (const name of PARTIES) {
        const address = await rpc("getnewaddress", ["", "bech32"], WALLET);
        parties[name] = { address, spent: new Set(), keys: 0 };
        for (let index = 0; index < 8; index += 1) await rpc("sendtoaddress", [address, 0.2], FUNDER);
      }
      await mine();

      for (const [index, node] of nodes.entries()) {
        node.env = {
          ...process.env,
          ZSAT_NETWORK: "regtest",
          ZSAT_CONFIG: configPath,
          ZSAT_START_HEIGHT: "",
          ZSAT_POLL_SECONDS: "1",
          ZSAT_API_PORT: String(node.port),
          ZSAT_API_HOST: "127.0.0.1",
          ZSAT_BITCOIND_RPC_URL: `http://127.0.0.1:${rpcPort}`,
          ZSAT_BITCOIND_CREDENTIALS: credentialsPath,
          ZSAT_RELAY_ENABLED: "false",
          ZSAT_ORIGIN_INDEX_FILE: join(workspace, `origin-index-${index}.sqlite`),
        };
        node.stderr = "";
        node.process = spawn(process.execPath, [join(node.root, "node-api", "main.mjs")], {
          cwd: node.root,
          env: node.env,
          stdio: ["ignore", "ignore", "pipe"],
        });
        node.process.stderr.setEncoding("utf8");
        node.process.stderr.on("data", (chunk) => {
          node.stderr = `${node.stderr}${chunk}`.slice(-20_000);
        });
      }
      const get = async (node, path, accept = (status) => status === 200) =>
        (
          await waitForApi(node.port, path, accept, {
            child: node.process,
            stderr: () => node.stderr,
            timeoutMs: 300_000,
          })
        ).body;
      const viewAt = (node, height) =>
        get(node, "/status-view", (status, body) => status === 200 && body?.height === height);

      // The older node really runs the older release: its /params has no MINT referral modes.
      const [older, current] = nodes;
      assert.equal(Object.hasOwn(await get(older, "/params"), "MINT_REFERRAL_MODES"), false);
      assert.equal(Object.hasOwn(await get(current, "/params"), "MINT_REFERRAL_MODES"), true);

      // Every block record from the replay start, page by page.
      const scanAll = async (node, height) => {
        const blocks = [];
        let from = 0;
        while (from <= height) {
          const page = await get(node, `/notes/scan?fromHeight=${from}&limit=100`);
          if (page.blocks.length === 0) break;
          blocks.push(...page.blocks.filter((block) => block.height <= height));
          from = page.blocks.at(-1).height + 1;
        }
        return blocks;
      };
      const txids = [];
      const comparisons = [];
      // Both nodes at `height`: the same state, block records, DIGEST list, explorer verdicts and mint stage.
      const assertSame = async (label, height) => {
        const [oldView, newView] = await Promise.all(nodes.map((node) => viewAt(node, height)));
        assert.equal(newView.mint?.referralMode, "zsat-note-v1", label);
        assert.equal(oldView.mint?.referralMode, undefined, label);
        assert.deepEqual(withoutNewMintFields(newView), oldView, `${label}: /status-view`);
        const [oldBlocks, newBlocks] = await Promise.all(nodes.map((node) => scanAll(node, height)));
        assert.equal(newBlocks.at(-1).height, height);
        assert.deepEqual(newBlocks, oldBlocks, `${label}: /notes/scan block records`);
        for (const path of [`/digests/${height}`, "/mint/stage", ...txids.map((txid) => `/explorer/tx/${txid}`)]) {
          // Any answer but a rate limit counts: an unknown transaction must be unknown to both.
          const answers = await Promise.all(
            nodes.map((node) =>
              waitForApi(node.port, path, (status) => status !== 429 && status < 500, {
                child: node.process,
                stderr: () => node.stderr,
                timeoutMs: 120_000,
              }),
            ),
          );
          assert.deepEqual(withoutNewMintFields(answers[1]), answers[0], `${label}: ${path}`);
        }
        comparisons.push(
          `${label} @${height} root ${newView.stateRoot.slice(0, 12)} scanAcc ${newBlocks.at(-1).scanAcc.slice(0, 12)}`,
        );
        step(`${label}: same at height ${height}`);
        return newView;
      };

      const coins = async (party, count) => {
        const rows = await rpc("listunspent", [1, 9_999_999, [parties[party].address]], WALLET);
        const unused = rows
          .filter((row) => !parties[party].spent.has(`${row.txid}:${row.vout}`))
          .sort((left, right) => Number(right.amount) - Number(left.amount));
        if (unused.length < count) throw new Error(`party ${party} needs ${count} coins, has ${unused.length}`);
        return unused.slice(0, count).map((row) => {
          parties[party].spent.add(`${row.txid}:${row.vout}`);
          return {
            txid: row.txid,
            index: row.vout,
            scriptHex: row.scriptPubKey,
            amountSats: sats(row.amount).toString(),
          };
        });
      };
      const send = async (draft) => {
        const commit = finalize(
          (await rpc("walletprocesspsbt", [draft.commitPsbt, true, "DEFAULT", true], WALLET)).psbt,
        );
        const revealSigned = (await rpc("walletprocesspsbt", [draft.revealPsbt, true, "DEFAULT", true], WALLET)).psbt;
        const reveal = finalize(signCarrierInput(revealSigned, CARRIER_SECRET));
        await rpc("sendrawtransaction", [commit.rawTransactionHex]);
        const txid = await rpc("sendrawtransaction", [reveal.rawTransactionHex]);
        txids.push(txid);
        return txid;
      };
      const nextKey = async (party) => {
        const keyIndex = keyBaseOf(party) + parties[party].keys++;
        return { keyIndex, ...(await deriveMintOneTimeKeyFromSeed({ seedHex: seedOf(party), keyIndex })) };
      };
      const statusViewOf = (raw) => ({
        ...buildStatusView(raw, { network: "regtest", config, proofKeys }),
        protocol: {
          ...destinations,
          refundRhoDomain: "6508617716810206805",
          proofKeySha256: { ...VERIFICATION_KEY_CANONICAL_SHA256 },
        },
      });
      // A body v4 MINT from the wallet builder, built on the older node's view (what a wallet sees mid-upgrade).
      const walletMint = async (party, raw, referrerPk = null) => {
        const [funding, carrier] = await coins(party, 2);
        const statusView = statusViewOf(raw);
        const { keyIndex } = await nextKey(party);
        const draft = await buildMint({
          requestedShares: 1,
          fundingUtxos: [funding],
          carrierFundingUtxo: { ...carrier, confirmedHeight: statusView.height },
          carrierSigningPubKeyHex: CARRIER_PUBKEY_HEX,
          feeRateSatVb: 1,
          statusView,
          walletSeedHex: seedOf(party),
          mintKeyIndex: keyIndex,
          referrerAddress: referrerPk === null ? null : codeFor(referrerPk),
        });
        return { txid: await send(draft), buyerPk: String(draft.decodedPayload.buyerPk) };
      };
      // A body v5 MINT ("btc-10pct" shape), crafted; paymentSats is what a btc-10pct MINT would pay.
      const v5Mint = async (party, referrerPk, referralScriptHex) => {
        const [funding, carrier] = await coins(party, 2);
        const P = 90_000n;
        const { referralSats: r } = mintReferralSats(P);
        const draft = await craftMintDraft({
          config,
          requestedShares: 1,
          paymentSats: P,
          referrerPk,
          buyerSpendSecret: (await nextKey(party)).buyerSpendSecret,
          payOutputs: [
            ...mintProtocolOutputs(config, referralScriptHex === null ? P : P - r),
            ...(referralScriptHex === null ? [] : [{ sats: Number(r), scriptHex: referralScriptHex }]),
          ],
          fundingUtxos: [funding],
          carrierFundingUtxo: carrier,
          carrierSigningPubKeyHex: CARRIER_PUBKEY_HEX,
        });
        return send(draft);
      };

      let height = await tip();
      let raw = await assertSame("start", height);

      step("body v4 MINTs from the wallet: A unreferred, then B referred by A");
      const a = await walletMint("A", raw);
      await mine();
      height = await tip();
      raw = await assertSame("v4 MINT unreferred", height);
      await walletMint("B", raw, a.buyerPk);
      await mine();
      height = await tip();
      raw = await assertSame("v4 MINT referred", height);

      step("crafted body v5 MINTs: no referrer paying the treasury P, and naming A with a 10% output");
      const aScript = (await rpc("getaddressinfo", [parties.A.address], WALLET)).scriptPubKey;
      await v5Mint("C", "0", null);
      await v5Mint("C", a.buyerPk, aScript);
      await mine();
      height = await tip();
      raw = await assertSame("v5 MINTs", height);

      step("v4 and v5 MINTs in one block, then the block is reorganized away and back");
      await walletMint("C", raw, a.buyerPk);
      await v5Mint("B", "0", null);
      await mine();
      height = await tip();
      const before = await assertSame("mixed block", height);
      const hash = await rpc("getblockhash", [height]);
      await rpc("invalidateblock", [hash]);
      await assertSame("after invalidateblock", height - 1);
      await rpc("reconsiderblock", [hash]);
      const restored = await assertSame("after reconsiderblock", height);
      assert.equal(restored.stateRoot, before.stateRoot);
      await mine(2);
      await assertSame("two more blocks", await tip());
      t.diagnostic(`older release ${oldReleaseDir}; ${comparisons.join("; ")}`);
      step("all sections passed");
    } finally {
      for (const node of nodes) await stopChild(node.process);
      if (bitcoind) await stopChild(bitcoind.process);
      await rm(workspace, { recursive: true, force: true });
    }
  },
);
