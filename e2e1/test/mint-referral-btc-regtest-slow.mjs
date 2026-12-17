// "btc-10pct" MINT referral on a real regtest chain: DESIGN-MINT-REFERRAL-BTC-20261207.md section 3, cases 1 to 12,
// plus a btc-mode wallet scan of the chain and a node restart that replays it (review 23). A node replays a
// btc-10pct configuration; valid MINTs come from the wallet builder (with the referral facts confirmed by the node),
// the MINTs consensus must refuse or mark (self-referral, wrong script, wrong amounts, past the sellout) are crafted
// with test/helpers/craft-mint-regtest.mjs. The two orderings inside one block (case 8) are mined with generateblock.
//
// Starts bitcoind: run it only while holding the regtest lock (REGTEST-LOCK.md), for example through
// with-regtest-lock.sh "mint referral btc" npm run -s check:mint-referral-btc-regtest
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
import { ATOMIC_PER_BTC_SHARE, BTC, btcConfig } from "./helpers/mint-referral-btc-fixture.mjs";
import { craftMintDraft, mintProtocolOutputs } from "./helpers/craft-mint-regtest.mjs";
import { buildMint } from "../wallet-api/mint.mjs";
import { buildReferrerRegistration, prepareClaim } from "../wallet-api/claim.mjs";
import { finalize } from "../wallet-api/psbt.mjs";
import { readAgreedMintReferral } from "../wallet-api/node-discovery.mjs";
import { setWalletNetwork } from "../wallet-api/wallet-network.mjs";
import { referralBindingKeyFromScriptHex } from "../wallet-api/shared.mjs";
import { signCarrierInput } from "../node-api/relay-wallet.mjs";
import { createClaimOwnerProof } from "../src/claim-owner-proof.mjs";
import { createRandomBuyerKeyIndex } from "../src/buyer-index-wallet.mjs";
import {
  deriveMintOneTimeKeyFromSeed,
  initialScanStart,
  scanNotesForViewKeys,
} from "../src/market-settlement-browser.mjs";
import { encodeReferralCode } from "../src/consensus.mjs";
import { buildStatusView } from "../../packages/zsat-core/src/status-view-raw.mjs";
import { protocolDestinations } from "../../packages/zsat-core/src/rules/protocol-destinations.mjs";
import { getMintAtomicStageQuote } from "../../packages/zsat-core/src/rules/mint-pricing.mjs";
import {
  MINT_STAGE_UNIT_PRICES_SATS_PER_ZSAT,
  REFERRER_REGISTRATION_GRACE_BLOCKS,
  VERIFICATION_KEY_CANONICAL_SHA256,
  mintReferralSats,
  mintTotalSupplyAtomic,
} from "../../packages/zsat-core/src/params/consensus.mjs";

const bitcoindPath = await findBitcoind();
const RPC_USER = "mintbtc";
const RPC_PASSWORD = "mintbtcsecret";
const WALLET = "mintbtc";
// Mining and funding happen in their own wallet: the parties' wallet only receives and signs, so bitcoind's coin
// selection never spends a party's coins for another party's funding.
const FUNDER = "mintbtc-funder";
const CARRIER_SECRET = Uint8Array.from([...Array(31).fill(0), 23]);
const CARRIER_PUBKEY_HEX = Buffer.from(pubSchnorr(CARRIER_SECRET)).toString("hex");
const sats = (btc) => BigInt(Math.round(Number(btc) * 1e8));
const codeFor = (ownerPk) =>
  encodeReferralCode({ network: "regtest", ownerPk, viewPk: x25519.getPublicKey(new Uint8Array(32).fill(44)) });
// One seed per party. MINT key indexes are unique in one wallet session (wallet-api/mint.mjs), so each party counts
// from its own base; a seed scan then starts at that base and finds the party's keys within the gap limit.
const PARTY_NAMES = ["A", "B", "C", "D", "E", "F", "G", "H", "J", "K", "M", "AP", "S"];
const seedOf = (name) => Buffer.from(`mint-referral-btc-${name}`.padEnd(32, "-")).toString("hex").slice(0, 64);
const keyBaseOf = (name) => PARTY_NAMES.indexOf(name) * 500;
// ZSAT_MINTBTC_SMOKE=1 stops after the qualification MINTs (case 2): a short run that checks the harness itself.
const SMOKE = process.env.ZSAT_MINTBTC_SMOKE === "1";
// One line per section, so the raw output says which case passed and where a failure happened.
const step = (label) => process.stderr.write(`[mintbtc ${new Date().toISOString()}] ${label}\n`);

test(
  SMOKE
    ? "SMOKE ONLY (ZSAT_MINTBTC_SMOKE=1): btc-10pct MINT referral, qualification (case 2); not the full run"
    : "slow regtest: btc-10pct MINT referral, design section 3 cases 1-12, wallet scan and node restart",
  { skip: bitcoindPath ? false : "skipped: bitcoind was not found in PATH or /opt/homebrew/bin", timeout: 3_600_000 },
  async () => {
    assertRegtestLockHeld();
    setWalletNetwork("regtest");
    const workspace = await mkdtemp(join(tmpdir(), "zsat-mint-referral-btc-regtest-"));
    const datadir = join(workspace, "bitcoin");
    const credentialsPath = join(workspace, "rpc.credentials");
    const configPath = join(workspace, "config-btc-10pct.json");
    await mkdir(datadir);
    await writeFile(credentialsPath, `${RPC_USER}:${RPC_PASSWORD}\n`, { mode: 0o600 });
    const config = await btcConfig();
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
    const pricingConfig = { ...config.mint, zsat_atomic_per_share: Number(ATOMIC_PER_BTC_SHARE) };
    const destinations = protocolDestinations("regtest");
    const proofKeys = {
      claimOwner: JSON.parse(
        await readFile(new URL("../build/claim-owner/verification_key.json", import.meta.url), "utf8"),
      ),
    };
    const rpcPort = await freePort();
    const apiPort = await freePort();
    let bitcoind;
    let nodeProcess;
    let nodeStderr = "";
    try {
      bitcoind = await startRegtestBitcoind({ bitcoindPath, datadir, rpcPort, user: RPC_USER, password: RPC_PASSWORD });
      const rpc = bitcoind.rpc;
      await rpc("createwallet", [WALLET]);
      await rpc("createwallet", [FUNDER]);
      const minerAddress = await rpc("getnewaddress", [], FUNDER);
      await rpc("generatetoaddress", [130, minerAddress]);
      const mine = async (count = 1) => (count > 0 ? rpc("generatetoaddress", [count, minerAddress]) : []);
      const tip = async () => rpc("getblockcount");

      // Parties: each pays from its own address, so no MINT here is a self-referral by payment address unless a case
      // says so. A, D, G and J become referrers; AP is A's payout address, whose coins pay "from the payout script".
      const parties = {};
      const scriptOf = async (address) => (await rpc("getaddressinfo", [address], WALLET)).scriptPubKey;
      const newScript = async () => scriptOf(await rpc("getnewaddress", ["", "bech32"], WALLET));
      let sendsSinceBlock = 0;
      const fund = async (name, count, btc) => {
        const address = await rpc("getnewaddress", ["", "bech32"], WALLET);
        parties[name] = { address, scriptHex: await scriptOf(address), spent: new Set(), keys: 0 };
        for (let index = 0; index < count; index += 1) {
          await rpc("sendtoaddress", [address, btc], FUNDER);
          // Unconfirmed chains stay under the mempool's 25-descendant limit.
          if (++sendsSinceBlock >= 20) {
            await mine();
            sendsSinceBlock = 0;
          }
        }
      };
      for (const name of PARTY_NAMES.filter((party) => party !== "S")) await fund(name, 16, 0.2);
      await fund("S", 240, 0.1);
      await mine();
      const A_PAYOUT = parties.AP.scriptHex;
      const A_PAYOUT_2 = await newScript();
      const D_PAYOUT = await newScript();
      const G_PAYOUT = await newScript();
      const J_PAYOUT = await newScript();

      const nodeEnv = {
        ...process.env,
        ZSAT_NETWORK: "regtest",
        ZSAT_CONFIG: configPath,
        ZSAT_START_HEIGHT: "",
        ZSAT_POLL_SECONDS: "1",
        ZSAT_API_PORT: String(apiPort),
        ZSAT_API_HOST: "127.0.0.1",
        ZSAT_BITCOIND_RPC_URL: `http://127.0.0.1:${rpcPort}`,
        ZSAT_BITCOIND_CREDENTIALS: credentialsPath,
        ZSAT_RELAY_ENABLED: "false",
        ZSAT_ORIGIN_INDEX_FILE: join(workspace, "origin-index.sqlite"),
      };
      const startNode = () => {
        nodeStderr = "";
        nodeProcess = spawn(process.execPath, [new URL("../node-api/main.mjs", import.meta.url).pathname], {
          cwd: new URL("..", import.meta.url).pathname,
          env: nodeEnv,
          stdio: ["ignore", "ignore", "pipe"],
        });
        nodeProcess.stderr.setEncoding("utf8");
        nodeProcess.stderr.on("data", (chunk) => {
          nodeStderr += chunk;
        });
      };
      startNode();
      const apiOptions = () => ({ child: nodeProcess, stderr: () => nodeStderr, timeoutMs: 300_000 });
      const get = async (path, accept = (status) => status === 200) =>
        (await waitForApi(apiPort, path, accept, apiOptions())).body;
      const rawViewWhere = (accept) => get("/status-view", (status, body) => status === 200 && accept(body));
      const statusViewAt = async (height) => {
        const raw = await rawViewWhere((body) => body.height >= height);
        return {
          ...buildStatusView(raw, { network: "regtest", config, proofKeys }),
          protocol: {
            ...destinations,
            refundRhoDomain: "6508617716810206805",
            proofKeySha256: { ...VERIFICATION_KEY_CANONICAL_SHA256 },
          },
        };
      };
      const currentView = async () => statusViewAt(await tip());
      const explorerTx = (txid) => get(`/explorer/tx/${txid}`);
      // The /notes/scan mints row of a confirmed MINT (null when consensus did not accept it).
      const mintRow = async (txid, height) => {
        await statusViewAt(height);
        const page = await get(
          `/notes/scan?fromHeight=${height}&limit=1`,
          (status, body) => status === 200 && body.blocks.length === 1,
        );
        return page.blocks[0].mints.find((row) => row.txid === txid) ?? null;
      };
      const bindingOf = (view, party) =>
        view.referralBindings.get(referralBindingKeyFromScriptHex(parties[party].scriptHex));

      // Fill MINTs: each is valid and allocated something (the totals alone would hide one that was refused).
      const assertFilled = async (txids, height) => {
        await statusViewAt(height);
        const page = await get(
          `/notes/scan?fromHeight=${height}&limit=1`,
          (status, body) => status === 200 && body.blocks.length === 1,
        );
        for (const txid of txids) {
          assert.equal((await explorerTx(txid)).valid, true, txid);
          const row = page.blocks[0].mints.find((candidate) => candidate.txid === txid);
          assert.ok(row && BigInt(row.allocatedAtomic) > 0n, `fill MINT ${txid} allocated nothing`);
        }
      };
      // Coins, largest first, never handed out twice.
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
      // Signs a draft: funding inputs by bitcoind's wallet, the carrier with the test carrier key.
      const sign = async (draft) => {
        const commit = finalize(
          (await rpc("walletprocesspsbt", [draft.commitPsbt, true, "DEFAULT", true], WALLET)).psbt,
        );
        const revealSigned = (await rpc("walletprocesspsbt", [draft.revealPsbt, true, "DEFAULT", true], WALLET)).psbt;
        const reveal = finalize(signCarrierInput(revealSigned, CARRIER_SECRET));
        return { commitHex: commit.rawTransactionHex, revealHex: reveal.rawTransactionHex };
      };
      const send = async (draft) => {
        const signed = await sign(draft);
        await rpc("sendrawtransaction", [signed.commitHex]);
        return rpc("sendrawtransaction", [signed.revealHex]);
      };
      // Sends, mines one block, and returns the reveal txid and its height.
      const confirm = async (draft) => {
        const txid = await send(draft);
        await mine();
        return { txid, height: await tip() };
      };
      // Mines exactly these signed drafts, in this order, in one block.
      const mineInOrder = async (signedDrafts) => {
        await rpc("generateblock", [
          minerAddress,
          signedDrafts.flatMap((signed) => [signed.commitHex, signed.revealHex]),
        ]);
        return tip();
      };
      const txidOf = async (hex) => (await rpc("decoderawtransaction", [hex])).txid;

      const nextKey = async (party) => {
        const keyIndex = keyBaseOf(party) + parties[party].keys++;
        return { keyIndex, ...(await deriveMintOneTimeKeyFromSeed({ seedHex: seedOf(party), keyIndex })) };
      };
      // A wallet MINT draft; its referral facts are confirmed with the node first (review 23 M-1).
      const walletMint = async ({ party, statusView, referrerPk = null, requestedShares = 1, buffer = false }) => {
        const [funding, carrier] = await coins(party, 2);
        const confirmedMintReferral = await readAgreedMintReferral({
          endpoints: [{ stakeId: "node", apiUrl: `http://127.0.0.1:${apiPort}/`, lastDigestHeight: 0 }],
          payerScriptHex: carrier.scriptHex,
          referrerPk,
        });
        const { keyIndex } = await nextKey(party);
        const draft = await buildMint({
          requestedShares,
          fundingUtxos: [funding],
          carrierFundingUtxo: { ...carrier, confirmedHeight: statusView.height },
          carrierSigningPubKeyHex: CARRIER_PUBKEY_HEX,
          feeRateSatVb: 1,
          statusView,
          walletSeedHex: seedOf(party),
          mintKeyIndex: keyIndex,
          referrerAddress: referrerPk === null ? null : codeFor(referrerPk),
          useNextStageBuffer: buffer,
          confirmedMintReferral,
        });
        return draft;
      };
      const mint = async (options) => {
        const draft = await walletMint(options);
        return { draft, ...(await confirm(draft)) };
      };
      // The exact price of `shares` at the view's sold position.
      const priceAt = (view, shares = 1) =>
        getMintAtomicStageQuote(BigInt(shares) * ATOMIC_PER_BTC_SHARE, BigInt(view.mint.mintSoldAtomic), pricingConfig)
          .currentPaymentSats;
      // A crafted MINT: payment P (by default the exact price), treasury and extra outputs as the case needs.
      const craftedMint = async ({
        payer,
        statusView,
        referrerPk = "0",
        requestedShares = 1,
        paymentSats = null,
        treasurySats = null,
        extraOutputs = [],
        buyerSpendSecret = null,
        changeScriptHex = null,
      }) => {
        const P = paymentSats ?? priceAt(statusView, requestedShares);
        const [funding, carrier] = await coins(payer, 2);
        return craftMintDraft({
          config,
          requestedShares,
          paymentSats: P,
          referrerPk,
          buyerSpendSecret: buyerSpendSecret ?? (await nextKey(payer)).buyerSpendSecret,
          payOutputs: [
            ...mintProtocolOutputs(config, treasurySats ?? P),
            ...extraOutputs.map(([scriptHex, value]) => ({ sats: Number(value), scriptHex })),
          ],
          fundingUtxos: [funding],
          carrierFundingUtxo: carrier,
          carrierSigningPubKeyHex: CARRIER_PUBKEY_HEX,
          changeScriptHex,
        });
      };
      // A crafted MINT that pays `script` r = 10% of the exact price P and the treasury P - r.
      const craftedReferredMint = async ({ payer, statusView, referrerPk, script, ...rest }) => {
        const P = priceAt(statusView);
        const { referralSats: r } = mintReferralSats(P);
        const draft = await craftedMint({
          payer,
          statusView,
          referrerPk,
          paymentSats: P,
          treasurySats: P - r,
          extraOutputs: script === null ? [] : [[script, r]],
          ...rest,
        });
        return { draft, P, r };
      };
      // A registration-only CLAIM draft for a qualified owner.
      const registrationDraft = async ({ party, owner, script, statusView, payoutSeq = "0" }) => {
        const [carrier] = await coins(party, 1);
        const intent = {
          recordIds: [],
          registrationOwnerId: owner.pk,
          carrierFundingUtxo: { ...carrier, confirmedHeight: statusView.height },
          carrierSigningPubKeyHex: CARRIER_PUBKEY_HEX,
          feeRateSatVb: 1,
          statusView,
          referrerPayoutScriptHex: script,
          confirmedPayoutSeq: payoutSeq,
        };
        const prepared = await prepareClaim(intent);
        const proof = await createClaimOwnerProof({
          network: "regtest",
          ownerId: owner.pk,
          claimPayloadHash: prepared.claimPayloadHash,
          spendSecret: owner.secret,
        });
        return buildReferrerRegistration({ ...intent, proofResults: [{ ownerId: owner.pk, proof }] });
      };
      // One share's price in stage 1, without the referrer's part for the treasury and without an established referral:
      // it buys what the treasury received.
      const SHORT = { shares: 0, allocatedAtomic: "900000000000" };
      // The node's verdict on a confirmed MINT: valid or not, shares allocated, referral paid or the reason not.
      const assertMint = async (txid, height, expected) => {
        const record = await explorerTx(txid);
        assert.equal(record.valid, expected.valid ?? true, JSON.stringify(record));
        const row = await mintRow(txid, height);
        if (expected.valid === false) {
          assert.equal(row, null);
          return null;
        }
        assert.equal(row.shares, String(expected.shares ?? 1), JSON.stringify(row));
        if (expected.allocatedAtomic !== undefined) assert.equal(row.allocatedAtomic, expected.allocatedAtomic);
        assert.equal(row.referralIgnoredReason, expected.reason ?? null, JSON.stringify(row));
        assert.equal(row.referralPaidSats, String(expected.paidSats ?? "0"), JSON.stringify(row));
        if (expected.referrerPk !== undefined) assert.equal(row.referrerPk, expected.referrerPk);
        return row;
      };
      // Case 12: invalidate the block at `height`; the node must be back on the state before it (state root,
      // registrations, previous scripts, bindings, mintSold); reconsidered, it must hold the state after it again.
      const assertRollback = async (height, before) => {
        const after = await rawViewWhere((body) => body.height === height);
        const hash = await rpc("getblockhash", [height]);
        await rpc("invalidateblock", [hash]);
        const rolledBack = await rawViewWhere((body) => body.height === height - 1);
        for (const field of ["stateRoot", "referrers", "referralBindings"]) {
          assert.deepEqual(rolledBack[field], before[field], field);
        }
        assert.equal(rolledBack.mint.mintSoldAtomic, before.mint.mintSoldAtomic);
        await rpc("reconsiderblock", [hash]);
        const restored = await rawViewWhere((body) => body.height === height);
        assert.equal(restored.stateRoot, after.stateRoot);
        assert.deepEqual(restored.referrers, after.referrers);
        assert.deepEqual(restored.referralBindings, after.referralBindings);
      };

      // ---- Qualification. Case 2: an unreferred MINT pays the treasury P and binds nothing. ----
      step("Qualification. Case 2");
      let view = await currentView();
      assert.equal(view.mint.referralMode, BTC);
      const owners = {};
      for (const party of ["A", "D", "G", "J"]) {
        const minted = await mint({ party, statusView: view });
        const key = await deriveMintOneTimeKeyFromSeed({ seedHex: seedOf(party), keyIndex: minted.draft.mintKeyIndex });
        owners[party] = { pk: String(key.buyerPk), secret: key.buyerSpendSecret };
        assert.equal(String(minted.draft.decodedPayload.buyerPk), owners[party].pk);
        await assertMint(minted.txid, minted.height, {});
        view = await statusViewAt(minted.height);
        assert.equal(view.referrers.get(owners[party].pk)?.eligible, true);
        assert.equal(bindingOf(view, party), undefined);
      }
      const A = owners.A;
      step("qualification (case 2) passed");
      if (SMOKE) {
        step("SMOKE ONLY: stopped after case 2; cases 1 and 3-12 did not run");
        return;
      }

      // ---- Case 11: registration-only CLAIMs during the MINT. ----
      step("Case 11");
      await assert.rejects(
        registrationDraft({ party: "K", owner: { pk: "4242", secret: "1" }, script: A_PAYOUT, statusView: view }),
        { code: "REFERRER_NOT_QUALIFIED" },
      );
      await assert.rejects(
        registrationDraft({ party: "A", owner: A, script: destinations.treasuryScriptHex, statusView: view }),
        /protocol script|standard Bitcoin script/,
      );
      const registerA = await confirm(
        await registrationDraft({ party: "A", owner: A, script: A_PAYOUT, statusView: view }),
      );
      assert.equal((await explorerTx(registerA.txid)).valid, true);
      const registerD = await confirm(
        await registrationDraft({ party: "D", owner: owners.D, script: D_PAYOUT, statusView: view }),
      );
      assert.equal((await explorerTx(registerD.txid)).valid, true);
      view = await statusViewAt(registerD.height);
      assert.equal(view.referrers.get(A.pk)?.payoutScriptHex, A_PAYOUT);
      // R3: no change within REFERRER_REGISTRATION_GRACE_BLOCKS of the registration.
      await assert.rejects(
        registrationDraft({ party: "A", owner: A, script: A_PAYOUT_2, statusView: view, payoutSeq: "1" }),
        { code: "REFERRER_PAYOUT_CHANGE_TOO_SOON" },
      );
      // A CLAIM with records still waits for the MINT close under btc-10pct.
      await assert.rejects(
        prepareClaim({
          recordIds: ["11".repeat(32)],
          registrationOwnerId: null,
          recipient: { ownerPk: "5", buyerKeyIndex: createRandomBuyerKeyIndex() },
          carrierFundingUtxo: (await coins("K", 1))[0],
          carrierSigningPubKeyHex: CARRIER_PUBKEY_HEX,
          feeRateSatVb: 1,
          statusView: view,
        }),
        /CLAIM is not available before the mint close height/,
      );

      // ---- Case 1 (buffered P split 90/10, payer bound), with the case 12 rollback of that block. ----
      step("Case 1");
      const beforeReferral = await rawViewWhere((body) => body.height === registerD.height);
      const referred = await mint({ party: "B", statusView: view, referrerPk: A.pk, buffer: true });
      assert.equal(referred.height, registerD.height + 1);
      const P1 = BigInt(referred.draft.decodedPayload.paymentSats);
      const r1 = mintReferralSats(P1).referralSats;
      const referredTx = await rpc("getrawtransaction", [
        referred.txid,
        true,
        await rpc("getblockhash", [referred.height]),
      ]);
      const paidTo = (script) =>
        referredTx.vout.filter((output) => output.scriptPubKey.hex === script).map((output) => sats(output.value));
      assert.deepEqual(paidTo(A_PAYOUT), [r1]);
      assert.deepEqual(paidTo(destinations.treasuryScriptHex), [P1 - r1]);
      await assertMint(referred.txid, referred.height, { paidSats: r1, referrerPk: A.pk });
      view = await statusViewAt(referred.height);
      assert.equal(bindingOf(view, "B"), A.pk);
      await assertRollback(referred.height, beforeReferral);

      // B again without a code: the bound referrer A is paid.
      const bound = await mint({ party: "B", statusView: view });
      assert.equal(bound.draft.mintReferral.referrerPk, A.pk);
      await assertMint(bound.txid, bound.height, {
        paidSats: bound.draft.mintReferral.referralPaidSats,
        referrerPk: A.pk,
      });

      // ---- Case 5: an unknown code; the wallet pays the treasury P. ----
      step("Case 5");
      view = await statusViewAt(bound.height);
      const unknown = await mint({ party: "C", statusView: view, referrerPk: "5555" });
      assert.equal(unknown.draft.mintReferral.ignoredReason, "UNKNOWN");
      // The wallet leaves an ignored referral out of the payload (referrerPk 0): consensus sees an unreferred MINT.
      assert.equal(String(unknown.draft.decodedPayload.referral.referrerPk), "0");
      await assertMint(unknown.txid, unknown.height, {});
      // A MINT that does name the unknown key (treasury P) is valid and consensus records the reason.
      const namedUnknown = await confirm(await craftedMint({ payer: "C", statusView: view, referrerPk: "5555" }));
      await assertMint(namedUnknown.txid, namedUnknown.height, { reason: "UNKNOWN" });
      view = await statusViewAt(namedUnknown.height);
      assert.equal(bindingOf(view, "C"), undefined);

      // ---- Case 4: a qualified referrer without a payout script; the treasury takes P, nothing is bound. ----
      step("Case 4");
      const noScript = await mint({ party: "E", statusView: view, referrerPk: owners.G.pk });
      assert.equal(noScript.draft.mintReferral.ignoredReason, "NO_PAYOUT_SCRIPT");
      await assertMint(noScript.txid, noScript.height, {});
      const namedNoScript = await confirm(
        await craftedMint({ payer: "E", statusView: await statusViewAt(noScript.height), referrerPk: owners.G.pk }),
      );
      await assertMint(namedNoScript.txid, namedNoScript.height, { reason: "NO_PAYOUT_SCRIPT" });
      view = await statusViewAt(namedNoScript.height);
      assert.equal(bindingOf(view, "E"), undefined);

      // ---- Case 3: self-referral by key, by payment address, by paying from the payout script (treasury P - r). ----
      step("Case 3");
      for (const selfCase of [
        { payer: "K", buyerSpendSecret: A.secret },
        { payer: "A" },
        { payer: "AP", changeScriptHex: parties.K.scriptHex },
      ]) {
        const { draft } = await craftedReferredMint({
          ...selfCase,
          statusView: view,
          referrerPk: A.pk,
          script: A_PAYOUT,
        });
        const sent = await confirm(draft);
        await assertMint(sent.txid, sent.height, { ...SHORT, reason: "SELF" });
        view = await statusViewAt(sent.height);
        assert.equal(bindingOf(view, selfCase.payer), undefined);
      }

      // ---- Case 6: B is bound to A and the payload names D: paying D or nobody is a mismatch, paying A counts. ----
      step("Case 6");
      for (const [script, expected] of [
        [D_PAYOUT, "PAYOUT_OUTPUT_MISMATCH"],
        [null, "PAYOUT_OUTPUT_MISMATCH"],
        [A_PAYOUT, null],
      ]) {
        const { draft, r } = await craftedReferredMint({
          payer: "B",
          statusView: view,
          referrerPk: owners.D.pk,
          script,
        });
        const sent = await confirm(draft);
        await assertMint(sent.txid, sent.height, {
          reason: expected,
          paidSats: expected === null ? r : "0",
          ...(expected === null ? { referrerPk: A.pk } : SHORT),
        });
        view = await statusViewAt(sent.height);
        assert.equal(bindingOf(view, "B"), A.pk);
      }

      // ---- Case 9: amount boundaries (payer K, code A). ----
      step("Case 9");
      // r < MINT_REFERRAL_MIN_SATS would need P below 5,460 sats, under the price of one share at every stage here;
      // the unit and replay tests cover it.
      {
        const P = priceAt(view);
        const { referralSats: r } = mintReferralSats(P);
        for (const [outputs, expected] of [
          [{ treasurySats: P - r + 1n, extraOutputs: [[A_PAYOUT, r]] }, { valid: false }],
          [{ treasurySats: P - r - 1n, extraOutputs: [[A_PAYOUT, r]] }, { valid: false }],
          [
            { treasurySats: P - r, extraOutputs: [[A_PAYOUT, r - 1n]] },
            { ...SHORT, reason: "PAYOUT_OUTPUT_MISMATCH" },
          ],
          [
            {
              treasurySats: P - r,
              extraOutputs: [
                [A_PAYOUT, r],
                [A_PAYOUT, r],
              ],
            },
            { ...SHORT, reason: "PAYOUT_OUTPUT_MISMATCH" },
          ],
        ]) {
          const draft = await craftedMint({
            payer: "K",
            statusView: view,
            referrerPk: A.pk,
            paymentSats: P,
            ...outputs,
          });
          const sent = await confirm(draft);
          await assertMint(sent.txid, sent.height, expected);
          view = await statusViewAt(sent.height);
          assert.equal(bindingOf(view, "K"), undefined);
        }
      }

      // ---- Case 8: in one block, a registration before the MINT establishes it; the MINT first is
      // NO_PAYOUT_SCRIPT. ----
      step("Case 8");
      {
        const registerG = await sign(
          await registrationDraft({ party: "G", owner: owners.G, script: G_PAYOUT, statusView: view }),
        );
        const mintH = await craftedReferredMint({
          payer: "H",
          statusView: view,
          referrerPk: owners.G.pk,
          script: G_PAYOUT,
        });
        const signedH = await sign(mintH.draft);
        const registeredFirst = await mineInOrder([registerG, signedH]);
        await assertMint(await txidOf(signedH.revealHex), registeredFirst, {
          paidSats: mintH.r,
          referrerPk: owners.G.pk,
        });
        view = await statusViewAt(registeredFirst);
        assert.equal(bindingOf(view, "H"), owners.G.pk);

        const mintM = await craftedReferredMint({
          payer: "M",
          statusView: view,
          referrerPk: owners.J.pk,
          script: J_PAYOUT,
        });
        const signedM = await sign(mintM.draft);
        const registerJ = await sign(
          await registrationDraft({ party: "J", owner: owners.J, script: J_PAYOUT, statusView: view }),
        );
        const mintedFirst = await mineInOrder([signedM, registerJ]);
        await assertMint(await txidOf(signedM.revealHex), mintedFirst, { ...SHORT, reason: "NO_PAYOUT_SCRIPT" });
        assert.equal((await explorerTx(await txidOf(registerJ.revealHex))).valid, true);
        view = await statusViewAt(mintedFirst);
        assert.equal(bindingOf(view, "M"), undefined);
        assert.equal(view.referrers.get(owners.J.pk)?.payoutScriptHex, J_PAYOUT);
      }

      // ---- Case 7: A changes its script; the old one is payable for 143 blocks, a mismatch from the 144th. With the
      // case 12 rollback of the block holding the change. ----
      step("Case 7");
      const earliestChange = registerA.height + REFERRER_REGISTRATION_GRACE_BLOCKS;
      await mine(earliestChange - 1 - (await tip()));
      view = await currentView();
      const beforeChange = await rawViewWhere((body) => body.height === view.height);
      const change = await confirm(
        await registrationDraft({
          party: "A",
          owner: A,
          script: A_PAYOUT_2,
          statusView: view,
          payoutSeq: view.referrers.get(A.pk).payoutSeq,
        }),
      );
      assert.equal((await explorerTx(change.txid)).valid, true);
      view = await statusViewAt(change.height);
      assert.equal(view.referrers.get(A.pk).payoutScriptHex, A_PAYOUT_2);
      assert.equal(view.referrers.get(A.pk).previousPayoutScriptHex, A_PAYOUT);
      await assertRollback(change.height, beforeChange);
      const payOldScript = async () => {
        const { draft, r } = await craftedReferredMint({
          payer: "F",
          statusView: view,
          referrerPk: A.pk,
          script: A_PAYOUT,
        });
        const sent = await confirm(draft);
        view = await statusViewAt(sent.height);
        return { ...sent, r };
      };
      const insideGrace = await payOldScript();
      assert.equal(insideGrace.height, change.height + 1);
      await assertMint(insideGrace.txid, insideGrace.height, { paidSats: insideGrace.r, referrerPk: A.pk });
      await mine(change.height + REFERRER_REGISTRATION_GRACE_BLOCKS - 2 - (await tip()));
      view = await currentView();
      const lastGraceBlock = await payOldScript();
      assert.equal(lastGraceBlock.height, change.height + REFERRER_REGISTRATION_GRACE_BLOCKS - 1);
      await assertMint(lastGraceBlock.txid, lastGraceBlock.height, { paidSats: lastGraceBlock.r, referrerPk: A.pk });
      const afterGrace = await payOldScript();
      assert.equal(afterGrace.height, change.height + REFERRER_REGISTRATION_GRACE_BLOCKS);
      await assertMint(afterGrace.txid, afterGrace.height, { ...SHORT, reason: "PAYOUT_OUTPUT_MISMATCH" });

      // ---- Case 10: stage crossings with the buffer (one referred), an overpaid partial sellout, then sold out. ----
      step("Case 10");
      const total = mintTotalSupplyAtomic(config);
      assert.equal(total, 2_100_000_000_000_000n);
      const totalShares = Number(total / ATOMIC_PER_BTC_SHARE);
      const soldShares = () => Number(BigInt(view.mint.mintSoldAtomic) / ATOMIC_PER_BTC_SHARE);
      // A referred MINT across a stage boundary: the buffered P splits 90/10 and all 20 shares are allocated.
      while (soldShares() % 100 < 90) {
        const filled = await mint({
          party: "S",
          statusView: view,
          requestedShares: Math.min(20, 90 - (soldShares() % 100)),
        });
        await assertFilled([filled.txid], filled.height);
        view = await statusViewAt(filled.height);
      }
      const crossing = await mint({ party: "B", statusView: view, requestedShares: 20, buffer: true });
      const crossingP = BigInt(crossing.draft.decodedPayload.paymentSats);
      assert.ok(crossingP > priceAt(view, 20), "the buffered P exceeds the exact price across the boundary");
      await assertMint(crossing.txid, crossing.height, {
        shares: 20,
        paidSats: mintReferralSats(crossingP).referralSats,
        referrerPk: A.pk,
      });
      view = await statusViewAt(crossing.height);
      // Fill to 10 shares short of the end, five buffered MINTs per block.
      while (totalShares - soldShares() > 10) {
        let planned = soldShares();
        const sent = [];
        for (let index = 0; index < 5 && totalShares - planned > 10; index += 1) {
          const requestedShares = Math.min(20, totalShares - planned - 10);
          sent.push(await send(await walletMint({ party: "S", statusView: view, requestedShares, buffer: true })));
          planned += requestedShares;
        }
        await mine();
        await assertFilled(sent, await tip());
        view = await currentView();
      }
      // Buffered MINTs are allocated by P, so what remains need not be whole shares.
      const remainingAtomic = total - BigInt(view.mint.mintSoldAtomic);
      const remaining = Number((remainingAtomic + ATOMIC_PER_BTC_SHARE - 1n) / ATOMIC_PER_BTC_SHARE);
      assert.ok(remaining >= 1 && remaining <= 11, `remaining ${remaining}`);
      // The last MINT asks for 5 shares more than remain and pays for all of them at the top price: it is accepted,
      // allocated the remaining shares, and the rest is an overpayment.
      const topPricePerShare = BigInt(MINT_STAGE_UNIT_PRICES_SATS_PER_ZSAT.at(-1)) * 10_000n;
      const requested = remaining + 5;
      const sellout = await confirm(
        await craftedMint({
          payer: "S",
          statusView: view,
          requestedShares: requested,
          paymentSats: BigInt(requested) * topPricePerShare,
        }),
      );
      const selloutRow = await assertMint(sellout.txid, sellout.height, {
        shares: Number(remainingAtomic / ATOMIC_PER_BTC_SHARE),
      });
      assert.equal(selloutRow.allocatedAtomic, remainingAtomic.toString());
      view = await statusViewAt(sellout.height);
      assert.equal(BigInt(view.mint.mintSoldAtomic), total);
      const late = await confirm(await craftedMint({ payer: "C", statusView: view, paymentSats: topPricePerShare }));
      await assertMint(late.txid, late.height, { valid: false });

      // ---- The wallet scan of this btc-10pct chain: B's referred MINTs are found and nothing stops the scan. ----
      step("The wallet scan of this btc-10pct chain");
      const scanBlocks = [];
      for (let fromHeight = 0; fromHeight !== null; ) {
        const page = await get(`/notes/scan?fromHeight=${fromHeight}&limit=144`);
        scanBlocks.push(...page.blocks);
        fromHeight = page.nextHeight;
      }
      const scan = await scanNotesForViewKeys({
        blocks: scanBlocks,
        viewKeys: [],
        seedHex: seedOf("B"),
        nextMintKeyIndex: keyBaseOf("B"),
        requireCommittedRoots: true,
        expectedStart: await initialScanStart("regtest"),
      });
      const recognized = new Set(scan.pendingEntitlements.map((entry) => entry.txid));
      for (const txid of [referred.txid, bound.txid, crossing.txid]) assert.ok(recognized.has(txid), txid);
      assert.deepEqual(
        scan.warnings.filter((warning) => warning.reason === "PAYLOAD_DECODE_FAILED"),
        [],
      );

      // ---- Node restart: a fresh replay of the chain reaches the same state, referrers, bindings and scanAcc. ----
      step("Node restart");
      const tipHeight = await tip();
      const beforeRestart = await rawViewWhere((body) => body.height === tipHeight);
      const scanAccBefore = scanBlocks.find((block) => block.height === tipHeight).scanAcc;
      await stopChild(nodeProcess);
      startNode();
      const afterRestart = await rawViewWhere((body) => body.height === tipHeight);
      for (const field of ["stateRoot", "referrers", "referralBindings", "mint"]) {
        assert.deepEqual(afterRestart[field], beforeRestart[field], field);
      }
      const tipPage = await get(
        `/notes/scan?fromHeight=${tipHeight}&limit=1`,
        (status, body) => status === 200 && body.blocks.length === 1,
      );
      assert.equal(tipPage.blocks[0].scanAcc, scanAccBefore);
      step("all sections passed");
    } catch (error) {
      step(`FAILED: ${error?.stack ?? error}`);
      process.stderr.write(`[mintbtc] node stderr tail:\n${nodeStderr.slice(-8000)}\n`);
      throw error;
    } finally {
      await stopChild(nodeProcess);
      await stopChild(bitcoind?.process);
      await rm(workspace, { recursive: true, force: true });
    }
  },
);
