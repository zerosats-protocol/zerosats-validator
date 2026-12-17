import test from "node:test";
import assert from "node:assert/strict";
import { createBitcoindRelayWallet, deriveRelayCarrierSecret, signCarrierInput } from "../node-api/relay-wallet.mjs";
import { schnorr } from "@noble/curves/secp256k1.js";
import { TaprootControlBlock, Transaction, p2tr } from "@scure/btc-signer";
import { buildPsbt, finalize } from "../wallet-api/psbt.mjs";
import { payloadCarrier } from "../wallet-api/shared.mjs";

function createFakeRpc({ utxoCount = 4, utxoAmount = "0.00100000" } = {}) {
  const calls = [];
  let addressNumber = 0;
  const scripts = new Map();
  const locked = new Set();
  const rpc = {
    calls,
    locked,
    async call(method, params, options) {
      calls.push([method, params, options]);
      if (method === "estimatesmartfee") return { feerate: "0.0000125" };
      if (method === "listunspent") {
        return Array.from({ length: utxoCount }, (_, index) => ({
          txid: `${String(index + 1)
            .padStart(2, "0")
            .repeat(32)}`,
          vout: String(index),
          amount: utxoAmount,
          scriptPubKey: `0014${String(index + 1)
            .padStart(2, "0")
            .repeat(20)}`,
          spendable: true,
          solvable: true,
        }));
      }
      if (method === "getrawchangeaddress") {
        addressNumber += 1;
        const address = `change-${addressNumber}`;
        scripts.set(
          address,
          `0014${String(addressNumber + 10)
            .padStart(2, "0")
            .repeat(20)}`,
        );
        return address;
      }
      if (method === "getaddressinfo") {
        return { scriptPubKey: scripts.get(params[0]) };
      }
      if (method === "lockunspent") return applyLockUnspent(locked, params);
      if (method === "listlockunspent") {
        return [...locked].map((key) => {
          const [txid, vout] = key.split(":");
          return { txid, vout: Number(vout) };
        });
      }
      if (method === "gettxout") return { value: 0.0001 };
      throw new Error(`unexpected RPC method ${method}`);
    },
  };
  return rpc;
}

const outpointKey = ({ txid, vout }) => `${txid}:${Number(vout)}`;

// Bitcoin Core's lockunspent, as checked on regtest with bitcoind 32.1: unlocking an output that is not locked fails
// with "expected locked output" and locking one twice with "output already locked" (both RPC -8), and nothing changes.
function applyLockUnspent(locked, [unlock, outpoints]) {
  for (const outpoint of outpoints) {
    const isLocked = locked.has(outpointKey(outpoint));
    if (unlock && !isLocked) throw new Error("Invalid parameter, expected locked output");
    if (!unlock && isLocked) throw new Error("Invalid parameter, output already locked");
  }
  for (const outpoint of outpoints) {
    if (unlock) {
      locked.delete(outpointKey(outpoint));
    } else {
      locked.add(outpointKey(outpoint));
    }
  }
  return true;
}

test("relay wallet quotes deterministic locked inputs, fee rate, and fresh change scripts", async () => {
  const rpc = createFakeRpc();
  const carrierSecretKey = new Uint8Array(32);
  carrierSecretKey[31] = 1;
  const wallet = createBitcoindRelayWallet({ rpc, getCarrierKey: async () => ({ secretKey: carrierSecretKey }) });
  const quote = await wallet.createFundingQuote({
    operation: "TRANSFER",
    outputs: [{ scriptHex: "51024e73", amountSats: "1000" }],
    estimatedCommitVsize: 1,
    estimatedRevealVsize: 400_000,
  });

  assert.equal(quote.feeRateSatPerVb, "1.25");
  assert.equal(quote.commit.vsize, 153);
  assert.equal(quote.commit.feeSats, "192");
  assert.equal(quote.reveal.vsize, 676);
  assert.equal(quote.reveal.feeSats, "845");
  assert.equal(quote.carrierSigningPubKeyHex, Buffer.from(schnorr.getPublicKey(carrierSecretKey)).toString("hex"));
  assert.notEqual(quote.commit.changeOutput.scriptHex, quote.reveal.changeOutput.scriptHex);
  assert.equal(
    new Set([...quote.commit.inputs, ...quote.reveal.inputs].map((row) => `${row.txid}:${row.vout}`)).size,
    quote.commit.inputs.length + quote.reveal.inputs.length,
  );
  const lockCall = rpc.calls.find(([method, params]) => method === "lockunspent" && params[0] === false);
  assert.equal(lockCall[1][1].length, quote.commit.inputs.length + quote.reveal.inputs.length);
});

test("a reveal needing several small wallet UTXOs is quoted instead of failing as a negative fee", async () => {
  // Four 100,000-sat UTXOs: the commit takes one, and the 150,000-sat reveal outputs need two more. Estimating the
  // reveal's size from the first UTXO alone used to throw "negative fee" (HTTP 500 INTERNAL_ERROR).
  const carrierSecretKey = new Uint8Array(32);
  carrierSecretKey[31] = 1;
  const wallet = createBitcoindRelayWallet({
    rpc: createFakeRpc(),
    getCarrierKey: async () => ({ secretKey: carrierSecretKey }),
  });
  const quote = await wallet.createFundingQuote({
    operation: "TRANSFER",
    outputs: [{ scriptHex: "51024e73", amountSats: "150000" }],
  });
  assert.equal(quote.commit.inputs.length, 1);
  assert.equal(quote.reveal.inputs.length, 2);
  assert.deepEqual(await wallet.fundingSnapshot(), { utxoCount: 4, totalSats: 400_000n });
});

test("a wallet that cannot cover the quote reports INSUFFICIENT_NODE_FUNDS", async () => {
  const carrierSecretKey = new Uint8Array(32);
  carrierSecretKey[31] = 1;
  const wallet = createBitcoindRelayWallet({
    rpc: createFakeRpc(),
    getCarrierKey: async () => ({ secretKey: carrierSecretKey }),
  });
  await assert.rejects(
    wallet.createFundingQuote({ operation: "TRANSFER", outputs: [{ scriptHex: "51024e73", amountSats: "500000" }] }),
    { code: "INSUFFICIENT_NODE_FUNDS" },
  );
  const oneUtxoWallet = createBitcoindRelayWallet({
    rpc: createFakeRpc({ utxoCount: 1 }),
    getCarrierKey: async () => ({ secretKey: carrierSecretKey }),
  });
  await assert.rejects(
    oneUtxoWallet.createFundingQuote({
      operation: "TRANSFER",
      outputs: [{ scriptHex: "51024e73", amountSats: "1000" }],
    }),
    { code: "INSUFFICIENT_NODE_FUNDS" },
  );
});

test("relay wallet releases all commit and reveal inputs when a quote expires", async () => {
  const rpc = createFakeRpc();
  const carrierSecretKey = new Uint8Array(32);
  carrierSecretKey[31] = 1;
  const wallet = createBitcoindRelayWallet({ rpc, getCarrierKey: async () => ({ secretKey: carrierSecretKey }) });
  const quote = await wallet.createFundingQuote({
    operation: "TRANSFER",
    outputs: [{ scriptHex: "51024e73", amountSats: "1000" }],
    estimatedCommitVsize: 100,
    estimatedRevealVsize: 200,
  });
  await wallet.releaseInputs(quote);

  const releaseCall = rpc.calls.at(-1);
  assert.equal(releaseCall[0], "lockunspent");
  assert.equal(releaseCall[1][0], true);
  assert.equal(releaseCall[1][1].length, quote.commit.inputs.length + quote.reveal.inputs.length);
  assert.equal(rpc.locked.size, 0);
});

async function quoteWithLockedInputs(rpc) {
  const carrierSecretKey = new Uint8Array(32);
  carrierSecretKey[31] = 1;
  const wallet = createBitcoindRelayWallet({ rpc, getCarrierKey: async () => ({ secretKey: carrierSecretKey }) });
  const quote = await wallet.createFundingQuote({
    operation: "TRANSFER",
    outputs: [{ scriptHex: "51024e73", amountSats: "1000" }],
    estimatedCommitVsize: 100,
    estimatedRevealVsize: 200,
  });
  const inputKeys = [...quote.commit.inputs, ...quote.reveal.inputs].map(outpointKey);
  assert.deepEqual([...rpc.locked].sort(), [...inputKeys].sort());
  return { wallet, quote, inputKeys };
}

test("releasing inputs that are already unlocked, as after an interrupted cancellation, unlocks nothing", async () => {
  const rpc = createFakeRpc();
  const { wallet, quote } = await quoteWithLockedInputs(rpc);
  await wallet.releaseInputs(quote);
  const unlockCalls = () => rpc.calls.filter(([method, params]) => method === "lockunspent" && params[0] === true);
  assert.equal(unlockCalls().length, 1);

  await wallet.releaseInputs(quote);
  assert.equal(unlockCalls().length, 1);
  assert.equal(rpc.locked.size, 0);
});

test("releasing inputs after bitcoind dropped some locks unlocks only the inputs still locked", async () => {
  const rpc = createFakeRpc();
  const { wallet, quote, inputKeys } = await quoteWithLockedInputs(rpc);
  assert.ok(inputKeys.length >= 2);
  const [droppedKey, ...stillLockedKeys] = inputKeys;
  rpc.locked.delete(droppedKey);

  await wallet.releaseInputs(quote);
  const releaseCall = rpc.calls.at(-1);
  assert.equal(releaseCall[0], "lockunspent");
  assert.equal(releaseCall[1][0], true);
  assert.deepEqual(releaseCall[1][1].map(outpointKey).sort(), [...stillLockedKeys].sort());
  assert.equal(rpc.locked.size, 0);
});

test("releasing inputs skips a locked input that is already spent", async () => {
  const rpc = createFakeRpc();
  const { wallet, quote, inputKeys } = await quoteWithLockedInputs(rpc);
  const [spentKey, ...unspentKeys] = inputKeys;
  const fakeCall = rpc.call;
  rpc.call = async (method, params, options) => {
    if (method === "gettxout" && outpointKey({ txid: params[0], vout: params[1] }) === spentKey) {
      rpc.calls.push([method, params, options]);
      return null;
    }
    return fakeCall(method, params, options);
  };

  await wallet.releaseInputs(quote);
  assert.deepEqual(rpc.calls.at(-1)[1][1].map(outpointKey).sort(), [...unspentKeys].sort());
  assert.deepEqual([...rpc.locked], [spentKey]);
});

test("restoring inputs that bitcoind still holds locked, as after a node-only restart, locks nothing", async () => {
  const rpc = createFakeRpc();
  const { wallet, quote, inputKeys } = await quoteWithLockedInputs(rpc);
  const lockCalls = () => rpc.calls.filter(([method, params]) => method === "lockunspent" && params[0] === false);
  assert.equal(lockCalls().length, 1);

  await wallet.restoreInputs(quote);
  assert.equal(lockCalls().length, 1);
  assert.deepEqual([...rpc.locked].sort(), [...inputKeys].sort());
});

test("restoring inputs after bitcoind dropped some locks locks only the missing ones", async () => {
  const rpc = createFakeRpc();
  const { wallet, quote, inputKeys } = await quoteWithLockedInputs(rpc);
  const [droppedKey] = inputKeys;
  rpc.locked.delete(droppedKey);

  await wallet.restoreInputs(quote);
  const lockCall = rpc.calls.at(-1);
  assert.equal(lockCall[0], "lockunspent");
  assert.equal(lockCall[1][0], false);
  assert.deepEqual(lockCall[1][1].map(outpointKey), [droppedKey]);
  assert.deepEqual([...rpc.locked].sort(), [...inputKeys].sort());
});

test("restoring inputs after bitcoind restarted locks every unspent input again", async () => {
  const rpc = createFakeRpc();
  const { wallet, quote, inputKeys } = await quoteWithLockedInputs(rpc);
  rpc.locked.clear();

  await wallet.restoreInputs(quote);
  assert.deepEqual(rpc.calls.at(-1)[1][1].map(outpointKey).sort(), [...inputKeys].sort());
  assert.deepEqual([...rpc.locked].sort(), [...inputKeys].sort());
});

test("relay wallet returns locked commit outputs after confirmed reveal failure", async () => {
  const rpc = createFakeRpc();
  const txid = "aa".repeat(32);
  for (const outpoint of [
    { txid, vout: 0 },
    { txid, vout: 1 },
    { txid: "bb".repeat(32), vout: 0 },
  ]) {
    rpc.locked.add(outpointKey(outpoint));
  }
  const wallet = createBitcoindRelayWallet({
    rpc,
    getCarrierKey: async () => ({ secretKey: new Uint8Array(32).fill(1) }),
  });
  await wallet.releaseCommitOutputs(txid);
  assert.deepEqual(rpc.calls.at(-1).slice(0, 2), [
    "lockunspent",
    [
      true,
      [
        { txid, vout: 0 },
        { txid, vout: 1 },
      ],
    ],
  ]);
});

test("node carrier signs a BIP341 tapscript input and finalize returns a complete raw transaction", () => {
  const secretKey = new Uint8Array(32);
  secretKey[31] = 3;
  const publicKeyHex = Buffer.from(schnorr.getPublicKey(secretKey)).toString("hex");
  const carrier = payloadCarrier("aabb", publicKeyHex);
  const draft = buildPsbt({
    inputs: [
      {
        txid: "ab".repeat(32),
        index: 0,
        witnessUtxo: { scriptHex: Buffer.from(carrier.script).toString("hex"), amountSats: "10000" },
        tapInternalKey: carrier.tapInternalKey,
        tapMerkleRoot: carrier.tapMerkleRoot,
        tapLeafScript: carrier.tapLeafScript,
        estimatedWitnessBytes: 2048,
      },
    ],
    outputs: [{ scriptHex: `0014${"44".repeat(20)}`, amountSats: "9000" }],
  });
  const signedPsbt = signCarrierInput(draft.psbt, secretKey);
  const finalized = finalize(signedPsbt);
  const rawTransaction = Transaction.fromRaw(Buffer.from(finalized.rawTransactionHex, "hex"));
  assert.equal(rawTransaction.inputsLength, 1);
  assert.equal(rawTransaction.getInput(0).finalScriptWitness.length, 3);
  assert.equal(finalized.txid, rawTransaction.id);
});

test("carrier key derivation is domain-separated by monotonically increasing index", () => {
  const seed = new Uint8Array(32);
  seed[0] = 9;
  const firstKey = deriveRelayCarrierSecret(seed, 0n);
  const nextKey = deriveRelayCarrierSecret(seed, 1n);
  assert.equal(schnorr.getPublicKey(firstKey).length, 32);
  assert.equal(schnorr.getPublicKey(nextKey).length, 32);
  assert.equal(Buffer.from(firstKey).equals(Buffer.from(nextKey)), false);
});

test("real signAndBroadcast finalizes commit and reveal with wallet and carrier signatures", async () => {
  const walletSecret = new Uint8Array(32);
  walletSecret[31] = 4;
  const walletPublic = schnorr.getPublicKey(walletSecret);
  const walletScript = Buffer.from(p2tr(walletPublic, undefined, undefined, true).script).toString("hex");
  const carrierSecret = new Uint8Array(32);
  carrierSecret[31] = 5;
  const changeScripts = new Map();
  const rawTransactions = [];
  let enlargeSignedWitness = false;
  let changeIndex = 0;
  const rpc = {
    async call(method, params) {
      if (method === "estimatesmartfee") return { feerate: "0.00001000" };
      if (method === "listunspent") {
        return ["ef", "f0"].map((byte, index) => ({
          txid: byte.repeat(32),
          vout: String(index),
          amount: "0.01000000",
          scriptPubKey: walletScript,
          spendable: true,
          solvable: true,
        }));
      }
      if (method === "getrawchangeaddress") {
        changeIndex += 1;
        const address = `change-${changeIndex}`;
        changeScripts.set(address, `0014${String(changeIndex).padStart(2, "0").repeat(20)}`);
        return address;
      }
      if (method === "getaddressinfo") return { scriptPubKey: changeScripts.get(params[0]) };
      if (method === "lockunspent") return true;
      if (method === "walletprocesspsbt") {
        assert.equal(params[2], "DEFAULT");
        const transaction = Transaction.fromPSBT(Buffer.from(params[0], "base64"));
        for (let inputIndex = 0; inputIndex < transaction.inputsLength; inputIndex += 1) {
          const input = transaction.getInput(inputIndex);
          if (Buffer.from(input.witnessUtxo.script).toString("hex") === walletScript) {
            transaction.updateInput(inputIndex, { tapInternalKey: walletPublic });
          }
        }
        transaction.sign(walletSecret);
        if (enlargeSignedWitness) {
          transaction.updateInput(0, { finalScriptWitness: [new Uint8Array(600)] }, true);
        }
        return { psbt: Buffer.from(transaction.toPSBT()).toString("base64"), complete: false };
      }
      throw new Error(`unexpected RPC method ${method}`);
    },
    async sendRawTransaction(rawHex) {
      rawTransactions.push(rawHex);
      return Transaction.fromRaw(Buffer.from(rawHex, "hex")).id;
    },
  };
  const wallet = createBitcoindRelayWallet({ rpc, getCarrierKey: async () => ({ secretKey: carrierSecret }) });
  const marker = { scriptHex: "51024e73", amountSats: "240" };
  const plan = await wallet.createFundingQuote({ operation: "TRANSFER", outputs: [marker] });
  const quote = {
    operation: "TRANSFER",
    carrierSigningPubKeyHex: plan.carrierSigningPubKeyHex,
    commit: plan.commit,
    reveal: plan.reveal,
  };
  const result = await wallet.signAndBroadcast({ draft: { payloadHex: "aabb" }, quote, plan });
  assert.equal(rawTransactions.length, 2);
  assert.equal(result.commitTxid, Transaction.fromRaw(Buffer.from(rawTransactions[0], "hex")).id);
  assert.equal(result.revealTxid, Transaction.fromRaw(Buffer.from(rawTransactions[1], "hex")).id);
  assert.ok(Transaction.fromRaw(Buffer.from(rawTransactions[0], "hex")).vsize > 0);
  assert.ok(Transaction.fromRaw(Buffer.from(rawTransactions[1], "hex")).vsize > 0);
  enlargeSignedWitness = true;
  await assert.rejects(wallet.signAndBroadcast({ draft: { payloadHex: "aabb" }, quote, plan }), {
    code: "RELAY_SIGNED_TX_MISMATCH",
  });
  assert.equal(rawTransactions.length, 2);
});

test("relay inputs are final at any position, so freshly confirmed UTXOs need no relative timelock", async () => {
  const walletSecret = new Uint8Array(32);
  walletSecret[31] = 6;
  const walletPublic = schnorr.getPublicKey(walletSecret);
  const walletScript = Buffer.from(p2tr(walletPublic, undefined, undefined, true).script).toString("hex");
  const carrierSecret = new Uint8Array(32);
  carrierSecret[31] = 7;
  const changeScripts = new Map();
  const rawTransactions = [];
  let changeIndex = 0;
  const rpc = {
    async call(method, params) {
      if (method === "estimatesmartfee") return { feerate: "0.00001000" };
      if (method === "listunspent") {
        // Five 60,000-sat UTXOs with a single confirmation each: the 200,000-sat reveal needs at least three of them.
        return ["e1", "e2", "e3", "e4", "e5"].map((byte, index) => ({
          txid: byte.repeat(32),
          vout: String(index),
          amount: "0.00060000",
          confirmations: 1,
          scriptPubKey: walletScript,
          spendable: true,
          solvable: true,
        }));
      }
      if (method === "getrawchangeaddress") {
        changeIndex += 1;
        const address = `change-${changeIndex}`;
        changeScripts.set(address, `0014${String(changeIndex).padStart(2, "0").repeat(20)}`);
        return address;
      }
      if (method === "getaddressinfo") return { scriptPubKey: changeScripts.get(params[0]) };
      if (method === "lockunspent") return true;
      if (method === "walletprocesspsbt") {
        const transaction = Transaction.fromPSBT(Buffer.from(params[0], "base64"));
        for (let inputIndex = 0; inputIndex < transaction.inputsLength; inputIndex += 1) {
          const input = transaction.getInput(inputIndex);
          if (Buffer.from(input.witnessUtxo.script).toString("hex") === walletScript) {
            transaction.updateInput(inputIndex, { tapInternalKey: walletPublic });
          }
        }
        transaction.sign(walletSecret);
        return { psbt: Buffer.from(transaction.toPSBT()).toString("base64"), complete: false };
      }
      throw new Error(`unexpected RPC method ${method}`);
    },
    async sendRawTransaction(rawHex) {
      rawTransactions.push(rawHex);
      return Transaction.fromRaw(Buffer.from(rawHex, "hex")).id;
    },
  };
  const wallet = createBitcoindRelayWallet({ rpc, getCarrierKey: async () => ({ secretKey: carrierSecret }) });
  const outputs = [
    { scriptHex: "51024e73", amountSats: "240" },
    { scriptHex: `5120${"ab".repeat(32)}`, amountSats: "200000" },
  ];
  const plan = await wallet.createFundingQuote({ operation: "TRANSFER", outputs });
  assert.ok(plan.reveal.inputs.length >= 3, `reveal uses ${plan.reveal.inputs.length} wallet inputs`);
  const quote = {
    operation: "TRANSFER",
    carrierSigningPubKeyHex: plan.carrierSigningPubKeyHex,
    commit: plan.commit,
    reveal: plan.reveal,
  };
  await wallet.signAndBroadcast({ draft: { payloadHex: "aabb" }, quote, plan });
  assert.equal(rawTransactions.length, 2);
  const [commitTx, revealTx] = rawTransactions.map((rawHex) => Transaction.fromRaw(Buffer.from(rawHex, "hex")));
  assert.equal(revealTx.inputsLength, plan.reveal.inputs.length + 1);
  for (const transaction of [commitTx, revealTx]) {
    for (let inputIndex = 0; inputIndex < transaction.inputsLength; inputIndex += 1) {
      assert.equal(transaction.getInput(inputIndex).sequence, 0xffffffff, `input ${inputIndex}`);
    }
  }
});

test("RB4: the carrier sweep spends the carrier leaf to a fresh wallet script with no P2A output", async () => {
  const rpc = createFakeRpc();
  const sent = [];
  rpc.sendRawTransaction = async (rawHex) => {
    sent.push(rawHex);
    return Transaction.fromRaw(Buffer.from(rawHex, "hex")).id;
  };
  const carrierSecretKey = new Uint8Array(32);
  carrierSecretKey[31] = 1;
  const wallet = createBitcoindRelayWallet({ rpc, getCarrierKey: async () => ({ secretKey: carrierSecretKey }) });
  const fundingQuote = await wallet.createFundingQuote({
    operation: "TRANSFER",
    outputs: [{ scriptHex: "51024e73", amountSats: "240" }],
  });
  const quote = { ...fundingQuote, operation: "TRANSFER", lotCount: 0 };
  const payloadHex = `5a534154${"ab".repeat(60)}`;
  const commitTxid = "c0".repeat(32);
  const sweepTxid = await wallet.sweepCarrierOutput({
    draft: { payloadHex },
    quote,
    plan: { carrierSecretKey },
    commitTxid,
  });
  assert.equal(sent.length, 1);
  const sweep = Transaction.fromRaw(Buffer.from(sent[0], "hex"), { allowUnknownOutputs: true });
  assert.equal(sweep.id, sweepTxid);
  assert.equal(sweep.inputsLength, 1);
  assert.equal(Buffer.from(sweep.getInput(0).txid).toString("hex"), commitTxid);
  assert.equal(sweep.getInput(0).index, 0);
  assert.equal(sweep.outputsLength, 1);
  const [output] = [sweep.getOutput(0)];
  const changeScript = rpc.calls.filter(([method]) => method === "getrawchangeaddress").length;
  assert.equal(
    Buffer.from(output.script).toString("hex"),
    `0014${String(changeScript + 10)
      .padStart(2, "0")
      .repeat(20)}`,
  );
  assert.notEqual(Buffer.from(output.script).toString("hex"), "51024e73");
  // The witness spends the payload leaf: signature, leaf script carrying the payload, control block.
  const witness = sweep.getInput(0).finalScriptWitness;
  assert.equal(witness.length, 3);
  const carrier = payloadCarrier(payloadHex, quote.carrierSigningPubKeyHex);
  assert.equal(
    Buffer.from(witness[1]).toString("hex"),
    Buffer.from(carrier.tapLeafScript[0][1]).toString("hex").slice(0, -2),
  );
  // The rest of the 50,000-sat carrier returns to the wallet, paying at least the node's 1.25 sat/vB on the real size.
  const feeSats = 50_000n - output.amount;
  assert.ok(feeSats * 4n >= 5n * BigInt(sweep.vsize), `sweep fee ${feeSats} for ${sweep.vsize} vB`);
  assert.ok(feeSats < 1_000n, `sweep fee ${feeSats}`);
});

test("a transaction's confirmations are the wallet's own count, conflicts included", async () => {
  const answers = {
    confirmed: { confirmations: 7, blockheight: 90 },
    conflicted: { confirmations: -6 },
    malformed: {},
  };
  const wallet = createBitcoindRelayWallet({
    getCarrierKey: async () => ({ secretKey: carrierSecretKey }),
    rpc: {
      async call(method, [txid]) {
        assert.equal(method, "gettransaction");
        if (txid === "down") throw new Error("connect ECONNREFUSED");
        if (answers[txid]) return answers[txid];
        throw Object.assign(new Error("Invalid or non-wallet transaction id"), { code: -5 });
      },
    },
  });
  assert.deepEqual(await wallet.getConfirmation("confirmed"), { confirmations: 7, height: 90 });
  assert.deepEqual(await wallet.getConfirmation("conflicted"), { confirmations: -6, height: null });
  assert.deepEqual(await wallet.getConfirmation("unknown"), { confirmations: 0, height: null });
  await assert.rejects(wallet.getConfirmation("malformed"), /no confirmation count/);
  await assert.rejects(wallet.getConfirmation("down"), /ECONNREFUSED/);
});

test("the commit under a reveal is the parent of its last input when the ledger row does not name it", async () => {
  const [revealTxid, commitTxid, fundingTxid] = ["aa", "bb", "cc"].map((byte) => byte.repeat(32));
  const transactions = {
    [revealTxid]: { confirmations: 0, decoded: { vin: [{ txid: fundingTxid }, { txid: commitTxid }] } },
    [commitTxid]: { confirmations: 9, blockheight: 90, fee: -0.000002 },
  };
  const wallet = createBitcoindRelayWallet({
    getCarrierKey: async () => ({ secretKey: carrierSecretKey }),
    rpc: {
      async call(method, [txid], { exactNumbers = false } = {}) {
        const answer = method === "gettransaction" && transactions[txid];
        if (!answer) throw Object.assign(new Error("not found"), { code: -5 });
        if (!exactNumbers) return answer;
        return { confirmations: "9", blockheight: "90", fee: "-0.00000200" };
      },
    },
  });
  const paid = { status: "confirmed", height: 90, feeSats: "200" };
  assert.deepEqual(await wallet.getCommitPayment({ revealTxid }), paid);
  assert.deepEqual(await wallet.getCommitPayment({ revealTxid: "dd".repeat(32), commitTxid }), paid);
  const unpaid = { height: null, feeSats: null };
  assert.deepEqual(await wallet.getCommitPayment({ revealTxid: "dd".repeat(32) }), { status: "unknown", ...unpaid });
  delete transactions[commitTxid];
  assert.deepEqual(await wallet.getCommitPayment({ revealTxid }), { status: "absent", ...unpaid });
});

const carrierSecretKey = new Uint8Array(32).fill(3);

// A commit with two wallet inputs and the reveal over its carrier, as the node's bitcoind wallet keeps them after both
// left the mempool; `unspent` are the outputs gettxout still finds.
function vanishedRelay({ commitConfirmations = 0, carrierPublicKey = schnorr.getPublicKey(carrierSecretKey) } = {}) {
  const raw = (inputs, outputs) => {
    const transaction = new Transaction({ allowUnknownOutputs: true, allowUnknownInputs: true });
    for (const { txid, index } of inputs) transaction.addInput({ txid, index });
    for (const [scriptHex, amount] of outputs) {
      transaction.addOutput({ script: Buffer.from(scriptHex, "hex"), amount });
    }
    for (const [index, { finalScriptWitness }] of inputs.entries()) {
      transaction.updateInput(index, { finalScriptWitness }, true);
    }
    return transaction;
  };
  const emptyWitness = { finalScriptWitness: [new Uint8Array(64), new Uint8Array(33)] };
  const funding = [1, 2].map((index) => ({ txid: `0${index}`.repeat(32), index, ...emptyWitness }));
  const walletScriptHex = `0014${"01".repeat(20)}`;
  const carrier = payloadCarrier(`5a534154${"ab".repeat(700)}`, Buffer.from(carrierPublicKey).toString("hex"));
  const commit = raw(funding, [
    [Buffer.from(carrier.script).toString("hex"), 50_000n],
    [walletScriptHex, 9_000n],
  ]);
  const [[control, leaf]] = carrier.tapLeafScript;
  const reveal = raw(
    [
      { txid: "03".repeat(32), index: 3, ...emptyWitness },
      {
        txid: commit.id,
        index: 0,
        finalScriptWitness: [new Uint8Array(64), leaf.subarray(0, -1), TaprootControlBlock.encode(control)],
      },
    ],
    [["51024e73", 240n]],
  );
  const sats = (amount, scriptHex) => ({ value: amount, scriptPubKey: { hex: scriptHex } });
  const unspent = new Map([
    [`${"01".repeat(32)}:1`, sats("0.00040000", walletScriptHex)],
    [`${"02".repeat(32)}:2`, sats("0.00070000", walletScriptHex)],
    [`${commit.id}:0`, sats("0.00050000", Buffer.from(carrier.script).toString("hex"))],
  ]);
  const transactions = { [commit.id]: commit, [reveal.id]: reveal };
  const sent = [];
  const base = createFakeRpc();
  const mempool = new Set();
  const rpc = {
    async call(method, params, options) {
      if (method === "gettransaction" && transactions[params[0]]) {
        const confirmations = params[0] === commit.id ? commitConfirmations : 0;
        return { confirmations, hex: transactions[params[0]].hex };
      }
      if (method === "getmempoolentry" && mempool.has(params[0])) return {};
      if (method === "gettransaction" || method === "getmempoolentry") {
        throw Object.assign(new Error("not found"), { code: -5 });
      }
      if (method === "gettxout") {
        assert.equal(params[2], true, "spends in the mempool count");
        return unspent.get(`${params[0]}:${params[1]}`) ?? null;
      }
      if (method === "walletprocesspsbt") return { psbt: signWithCarrierKey(params[0]) };
      return base.call(method, params, options);
    },
    sendRawTransaction: async (rawHex) => {
      const transaction = Transaction.fromRaw(Buffer.from(rawHex, "hex"), { allowUnknownOutputs: true });
      sent.push(transaction);
      return transaction.id;
    },
  };
  const found = [];
  const wallet = createBitcoindRelayWallet({
    rpc,
    getCarrierKey: async () => ({ secretKey: carrierSecretKey }),
    findCarrierSecret: async (publicKeyHex) => {
      found.push(publicKeyHex);
      return publicKeyHex === Buffer.from(schnorr.getPublicKey(carrierSecretKey)).toString("hex")
        ? carrierSecretKey
        : null;
    },
  });
  return { wallet, sent, unspent, mempool, commit, reveal, found };
}

// Stands in for bitcoind's wallet: any final witness will do, nothing here checks the signature.
function signWithCarrierKey(psbt) {
  const transaction = Transaction.fromPSBT(Buffer.from(psbt, "base64"), { allowUnknownOutputs: true });
  transaction.updateInput(0, { finalScriptWitness: [new Uint8Array(71), new Uint8Array(33)] }, true);
  return Buffer.from(transaction.toPSBT()).toString("base64");
}
const outpointsOf = (transaction) =>
  Array.from({ length: transaction.inputsLength }, (unused, index) => {
    const { txid, index: vout } = transaction.getInput(index);
    return `${Buffer.from(txid).toString("hex")}:${vout}`;
  });

test("cancelling a reveal over a confirmed commit returns the carrier to the wallet", async () => {
  const { wallet, sent, reveal, commit } = vanishedRelay({ commitConfirmations: 3 });
  const cancel = await wallet.cancelReveal({ revealTxid: reveal.id });
  assert.deepEqual(outpointsOf(sent[0]), [`${commit.id}:0`]);
  assert.equal(cancel.txid, sent[0].id);
  assert.equal(sent[0].outputsLength, 1);
  assert.equal(sent[0].getOutput(0).amount, 50_000n - BigInt(cancel.feeSats));
  // At least the node's 1.25 sat/vB on the real size, which holds the whole payload.
  assert.ok(
    BigInt(cancel.feeSats) * 4n >= 5n * BigInt(sent[0].vsize) && BigInt(cancel.feeSats) < 1_000n,
    cancel.feeSats,
  );
});

test("cancelling a reveal whose commit vanished too spends the commit's largest input", async () => {
  const { wallet, sent, reveal } = vanishedRelay();
  const cancel = await wallet.cancelReveal({ revealTxid: reveal.id });
  assert.deepEqual(outpointsOf(sent[0]), [`${"02".repeat(32)}:2`]);
  assert.equal(sent[0].getOutput(0).amount, 70_000n - BigInt(cancel.feeSats));
});

test("nothing is sent while the commit waits in the mempool or its inputs or carrier are spent already", async () => {
  const waiting = vanishedRelay();
  waiting.mempool.add(waiting.commit.id);
  assert.equal(await waiting.wallet.cancelReveal({ revealTxid: waiting.reveal.id }), null);
  const dead = vanishedRelay();
  dead.unspent.delete(`${"01".repeat(32)}:1`);
  assert.equal(await dead.wallet.cancelReveal({ revealTxid: dead.reveal.id }), null);
  const swept = vanishedRelay({ commitConfirmations: 3 });
  swept.unspent.delete(`${swept.commit.id}:0`);
  assert.equal(await swept.wallet.cancelReveal({ revealTxid: swept.reveal.id }), null);
  assert.deepEqual([...waiting.sent, ...dead.sent, ...swept.sent], []);
});

test("a carrier whose key this node does not have is reported, not signed for", async () => {
  const carrierPublicKey = schnorr.getPublicKey(new Uint8Array(32).fill(5));
  const { wallet, sent, reveal } = vanishedRelay({ commitConfirmations: 3, carrierPublicKey });
  await assert.rejects(wallet.cancelReveal({ revealTxid: reveal.id }), /no carrier key of this node matches/);
  assert.deepEqual(sent, []);
});
