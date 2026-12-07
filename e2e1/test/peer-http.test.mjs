// M22: the guarded outbound client nodes use to reach each other (peer-http.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { createSocket } from "node:dgram";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_CONCURRENT_RESOLVES,
  PEER_ADDRESS_PRIVATE,
  PEER_NETWORK_ERROR,
  PEER_PORT_REFUSED,
  PEER_RESPONSE_TOO_LARGE,
  PEER_TIMEOUT,
  createResolverLookup,
  isPublicAddress,
  peerRequest,
  resolvePeerTarget,
} from "../node-api/peer-http.mjs";

test("only public unicast addresses count as public", () => {
  for (const address of ["8.8.8.8", "203.0.114.1", "2606:4700::1111"]) assert.equal(isPublicAddress(address), true);
  for (const address of [
    "10.1.2.3",
    "127.0.0.1",
    "169.254.169.254",
    "100.64.0.1",
    "172.16.0.1",
    "192.168.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "::1",
    "::",
    "fd00::1",
    "fe80::1",
    "::ffff:10.0.0.1",
    "::ffff:8.8.8.8",
    "64:ff9b::a00:1",
    "2001::1",
    "2001:0:4136:e378::1",
    "fec0::1",
    "node.example.org",
  ]) {
    assert.equal(isPublicAddress(address), false, address);
  }
});

test("a peer whose apiUrl resolves to a private address gets no request; a public one is pinned", async () => {
  const sent = [];
  const transport = async (call) => {
    sent.push(call);
    return { status: 200, text: "{}", bytes: 2 };
  };
  const lookupTo =
    (...addresses) =>
    async () =>
      addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  for (const addresses of [["10.0.0.5"], ["8.8.8.8", "10.0.0.5"], ["::1"]]) {
    await assert.rejects(
      peerRequest({
        apiUrl: "https://node.example.org",
        path: "/peer/presigs",
        allowPrivate: false,
        lookup: lookupTo(...addresses),
        transport,
      }),
      { code: PEER_ADDRESS_PRIVATE },
    );
  }
  await assert.rejects(
    peerRequest({ apiUrl: "https://10.0.0.9:8443", path: "/status", allowPrivate: false, transport }),
    { code: PEER_ADDRESS_PRIVATE },
  );
  await assert.rejects(
    peerRequest({ apiUrl: "http://node.example.org", path: "/status", allowPrivate: false, transport }),
    { code: PEER_ADDRESS_PRIVATE },
  );
  assert.equal(sent.length, 0);
  const answer = await peerRequest({
    apiUrl: "https://node.example.org",
    path: "/status",
    allowPrivate: false,
    lookup: lookupTo("8.8.8.8"),
    transport,
  });
  assert.equal(answer.status, 200);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].address, "8.8.8.8");
  assert.equal(sent[0].url.hostname, "node.example.org");
});

test("peer requests follow no redirect and are cut off by size and time", async () => {
  let redirectTargetHits = 0;
  const server = createHttpServer((request, response) => {
    if (request.url === "/redirect") {
      response.writeHead(302, { location: "/target" });
      response.end();
    } else if (request.url === "/target") {
      redirectTargetHits += 1;
      response.end("{}");
    } else if (request.url === "/large") {
      response.end("x".repeat(70 * 1024));
    }
    // /slow never answers.
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const apiUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const redirect = await peerRequest({ apiUrl, path: "/redirect", allowPrivate: true });
    assert.equal(redirect.status, 302);
    assert.equal(redirectTargetHits, 0);
    await assert.rejects(peerRequest({ apiUrl, path: "/large", allowPrivate: true }), {
      code: PEER_RESPONSE_TOO_LARGE,
    });
    await assert.rejects(peerRequest({ apiUrl, path: "/slow", allowPrivate: true, timeoutMs: 200 }), {
      code: PEER_TIMEOUT,
    });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("peer requests verify the TLS certificate", { skip: !hasOpenssl() && "openssl not found" }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "zsat-peer-tls-"));
  const server = await selfSignedServer(directory);
  try {
    await assert.rejects(
      peerRequest({
        apiUrl: `https://localhost:${server.address().port}`,
        path: "/status",
        allowPrivate: true,
        lookup: async () => [{ address: "127.0.0.1", family: 4 }],
      }),
      (error) => error.code === PEER_NETWORK_ERROR && /SELF_SIGNED|CERT/.test(error.message),
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

function hasOpenssl() {
  return spawnSync("openssl", ["version"], { stdio: "ignore" }).status === 0;
}

async function selfSignedServer(directory) {
  const keyPath = join(directory, "key.pem");
  const certPath = join(directory, "cert.pem");
  const made = spawnSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-keyout",
      keyPath,
      "-out",
      certPath,
    ],
    { stdio: "ignore" },
  );
  assert.equal(made.status, 0, "openssl could not make a test certificate");
  const server = createHttpsServer(
    { key: await readFile(keyPath), cert: await readFile(certPath) },
    (request, response) => response.end("{}"),
  );
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server;
}

test("a DNS server that never answers fails the request on time and does not hold up file writes", async () => {
  const blackHole = createSocket("udp4");
  blackHole.on("message", () => {});
  await new Promise((resolve) => blackHole.bind(0, "127.0.0.1", resolve));
  const lookup = createResolverLookup({ servers: [`127.0.0.1:${blackHole.address().port}`] });
  const directory = await mkdtemp(join(tmpdir(), "zsat-peer-dns-"));
  try {
    const started = Date.now();
    const requests = Array.from({ length: 6 }, () =>
      peerRequest({ apiUrl: "https://node.example.org", path: "/status", allowPrivate: false, lookup, timeoutMs: 600 }),
    );
    // While six lookups hang, file writes and reads go on at normal speed (c-ares does not use the thread pool).
    const writesStarted = Date.now();
    for (let index = 0; index < 20; index += 1) {
      await writeFile(join(directory, `file-${index}`), "x".repeat(1024));
      await readFile(join(directory, `file-${index}`));
    }
    assert.ok(Date.now() - writesStarted < 400, `file writes took ${Date.now() - writesStarted} ms`);
    for (const result of await Promise.allSettled(requests)) {
      assert.equal(result.status, "rejected");
      assert.equal(result.reason.code, "PEER_TIMEOUT");
    }
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 550 && elapsed < 2_000, `requests ended after ${elapsed} ms`);
  } finally {
    blackHole.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("at most two DNS lookups run at once, and waiting for one counts against the time limit", async () => {
  let active = 0;
  let most = 0;
  const lookup = async () => {
    active += 1;
    most = Math.max(most, active);
    await new Promise((resolve) => setTimeout(resolve, 150));
    active -= 1;
    return [{ address: "8.8.8.8", family: 4 }];
  };
  const transport = async () => ({ status: 200, text: "{}", bytes: 2 });
  const results = await Promise.allSettled(
    Array.from({ length: 6 }, () =>
      peerRequest({
        apiUrl: "https://node.example.org",
        path: "/status",
        allowPrivate: false,
        lookup,
        transport,
        timeoutMs: 400,
      }),
    ),
  );
  assert.equal(most, MAX_CONCURRENT_RESOLVES);
  // Three rounds of 150 ms do not fit in 400 ms: the last two time out waiting for a slot.
  assert.deepEqual(
    results.map((result) => (result.status === "fulfilled" ? 200 : result.reason.code)),
    [200, 200, 200, 200, "PEER_TIMEOUT", "PEER_TIMEOUT"],
  );
});

test("peers may use port 443 or 1024 and above; a resolved address is checked again", async () => {
  const sent = [];
  const transport = async (call) => {
    sent.push(call.url.port);
    return { status: 200, text: "{}", bytes: 2 };
  };
  const lookup = async () => [{ address: "8.8.8.8", family: 4 }];
  for (const apiUrl of ["https://node.example.org", "https://node.example.org:443", "https://node.example.org:8443"]) {
    assert.equal((await peerRequest({ apiUrl, path: "/status", allowPrivate: false, lookup, transport })).status, 200);
  }
  for (const port of [22, 25, 80, 1023]) {
    const apiUrl = `https://node.example.org:${port}`;
    await assert.rejects(peerRequest({ apiUrl, path: "/status", allowPrivate: false, lookup, transport }), {
      code: PEER_PORT_REFUSED,
    });
    await assert.rejects(resolvePeerTarget({ apiUrl, allowPrivate: false, lookup }), { code: PEER_PORT_REFUSED });
  }
  assert.equal(sent.length, 3);
  // Regtest nodes run on any local port.
  assert.equal(
    (await peerRequest({ apiUrl: "http://127.0.0.1:80", path: "/status", allowPrivate: true, transport })).status,
    200,
  );
  assert.deepEqual(await resolvePeerTarget({ apiUrl: "https://node.example.org:8443", allowPrivate: false, lookup }), {
    address: "8.8.8.8",
    family: 4,
  });
  await assert.rejects(
    peerRequest({
      apiUrl: "https://node.example.org",
      path: "/status",
      allowPrivate: false,
      resolved: { address: "10.0.0.1", family: 4 },
      transport,
    }),
    { code: PEER_ADDRESS_PRIVATE },
  );
});
