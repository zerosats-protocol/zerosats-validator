import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BITCOIND_RPC_TRANSPORT_ERROR, BitcoindRpcError, createBitcoindRpc } from "../node-api/bitcoind-rpc.mjs";
import { isRetryableFollowingError } from "../node-api/retryable-errors.mjs";

const url = "http://127.0.0.1:38332";

function fakeBitcoind(handler) {
  const requests = [];
  const fetchImpl = async (target, init) => {
    const request = { authorization: init.headers.authorization, body: JSON.parse(init.body) };
    requests.push(request);
    const { status = 200, text } = handler(request, requests.length);
    return { status, text: async () => text };
  };
  return { fetchImpl, requests };
}

test("bitcoind RPC reads user:password from a file and rereads it after a rejection", async () => {
  const directory = await mkdtemp(join(tmpdir(), "zsat-rpc-"));
  const credentialsPath = join(directory, "credentials");
  await writeFile(credentialsPath, "zsatnode:first\n");
  const basic = (text) => `Basic ${Buffer.from(text).toString("base64")}`;
  const bitcoind = fakeBitcoind((request, count) =>
    count === 2 ? { status: 401, text: "" } : { text: JSON.stringify({ result: 100 + count, error: null }) },
  );
  const rpc = createBitcoindRpc({ url, credentialsPath, fetchImpl: bitcoind.fetchImpl });
  assert.equal(await rpc.getBlockCount(), 101);
  // bitcoind restarted and renewed its credentials: the next call is rejected once, rereads the file and retries.
  await writeFile(credentialsPath, "zsatnode:second\n");
  assert.equal(await rpc.getBlockCount(), 103);
  assert.deepEqual(
    bitcoind.requests.map((request) => request.authorization),
    [basic("zsatnode:first"), basic("zsatnode:first"), basic("zsatnode:second")],
  );
  assert.equal(bitcoind.requests[2].body.method, "getblockcount");

  await writeFile(credentialsPath, "no-separator");
  const fresh = createBitcoindRpc({ url, credentialsPath, fetchImpl: bitcoind.fetchImpl });
  // A malformed file is a configuration error: it is thrown as is, not wrapped as a retryable RPC failure.
  await assert.rejects(fresh.getBlockCount(), (error) => {
    assert.ok(error instanceof TypeError);
    assert.equal(error instanceof BitcoindRpcError, false);
    assert.match(error.message, /must hold user:password/);
    return true;
  });
  // An empty file or a partial cookie is bitcoind rewriting it during a restart, so it stays retryable.
  for (const partial of ["", "__cookie__"]) {
    await writeFile(credentialsPath, partial);
    const restarting = createBitcoindRpc({ url, credentialsPath, fetchImpl: bitcoind.fetchImpl });
    await assert.rejects(restarting.getBlockCount(), (error) => {
      assert.ok(error instanceof BitcoindRpcError);
      assert.equal(error.code, BITCOIND_RPC_TRANSPORT_ERROR);
      return true;
    });
  }
  assert.throws(() => createBitcoindRpc({ url: "http://10.0.0.5:38332", credentialsPath }), /on this machine/);
});

test("bitcoind RPC keeps BTC amounts as their printed text and reports RPC errors with their code", async () => {
  const directory = await mkdtemp(join(tmpdir(), "zsat-rpc-"));
  const credentialsPath = join(directory, "credentials");
  await writeFile(credentialsPath, "zsatnode:secret");
  const bitcoind = fakeBitcoind((request) =>
    request.body.method === "getblock"
      ? { text: '{"result":{"tx":[{"vin":[{"prevout":{"value":0.00012345}}]}]},"error":null}' }
      : { text: '{"result":null,"error":{"code":-26,"message":"min relay fee not met"}}' },
  );
  const rpc = createBitcoindRpc({ url, credentialsPath, fetchImpl: bitcoind.fetchImpl });
  const block = await rpc.getBlockWithPrevouts("aa".repeat(32));
  assert.equal(block.tx[0].vin[0].prevout.value, "0.00012345");
  await assert.rejects(rpc.sendRawTransaction("00"), (error) => {
    assert.ok(error instanceof BitcoindRpcError);
    assert.equal(error.code, -26);
    assert.equal(error.rpcMethod, "sendrawtransaction");
    assert.equal(error.message, "bitcoind sendrawtransaction failed: min relay fee not met");
    return true;
  });
});

// A bitcoind restart shows up as a socket closed mid-request, a reply cut off, or a cookie briefly missing; each
// becomes a retryable BitcoindRpcError that keeps its cause.
test("bitcoind RPC wraps transport and cookie failures as retryable BitcoindRpcError", async () => {
  const directory = await mkdtemp(join(tmpdir(), "zsat-rpc-"));
  const credentialsPath = join(directory, "credentials");
  await writeFile(credentialsPath, "zsatnode:secret");
  const assertTransportError = (method, causeCode) => (error) => {
    assert.ok(error instanceof BitcoindRpcError);
    assert.equal(error.code, BITCOIND_RPC_TRANSPORT_ERROR);
    assert.equal(error.rpcMethod, method);
    assert.equal(error.cause?.cause?.code ?? error.cause?.code, causeCode);
    assert.equal(isRetryableFollowingError(error), true);
    return true;
  };
  const socketClosed = createBitcoindRpc({
    url,
    credentialsPath,
    fetchImpl: async () => {
      throw new TypeError("fetch failed", { cause: { code: "UND_ERR_SOCKET" } });
    },
  });
  await assert.rejects(socketClosed.getBlockCount(), assertTransportError("getblockcount", "UND_ERR_SOCKET"));
  const replyCutOff = createBitcoindRpc({
    url,
    credentialsPath,
    fetchImpl: async () => ({
      status: 200,
      text: async () => {
        throw new TypeError("terminated", { cause: { code: "UND_ERR_SOCKET" } });
      },
    }),
  });
  await assert.rejects(replyCutOff.getBlockHash(5), assertTransportError("getblockhash", "UND_ERR_SOCKET"));
  const cookieMissing = createBitcoindRpc({
    url,
    credentialsPath: join(directory, "missing-cookie"),
    fetchImpl: fakeBitcoind(() => ({ text: '{"result":1,"error":null}' })).fetchImpl,
  });
  await assert.rejects(cookieMissing.getBlockCount(), assertTransportError("getblockcount", "ENOENT"));
});

test("bitcoind RPC reports a numeric error code even when the call keeps numbers as text", async () => {
  const directory = await mkdtemp(join(tmpdir(), "zsat-rpc-"));
  const credentialsPath = join(directory, "credentials");
  await writeFile(credentialsPath, "zsatnode:secret\n");
  const bitcoind = fakeBitcoind(() => ({
    status: 500,
    text: '{"result":null,"error":{"code":-5,"message":"No such mempool transaction"}}',
  }));
  const rpc = createBitcoindRpc({ url, credentialsPath, fetchImpl: bitcoind.fetchImpl });
  for (const exactNumbers of [false, true]) {
    await assert.rejects(rpc.call("getrawtransaction", ["aa".repeat(32), true], { exactNumbers }), (error) => {
      assert.ok(error instanceof BitcoindRpcError);
      assert.equal(error.code, -5);
      return true;
    });
  }
});
