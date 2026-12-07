import test from "node:test";
import assert from "node:assert/strict";
import { createClientAddressReader } from "../node-api/client-address.mjs";

function requestFrom(remoteAddress, headers = {}) {
  return { socket: { remoteAddress }, headers };
}

test("without a proxy header setting the peer address is the client", () => {
  const clientAddress = createClientAddressReader();
  assert.equal(clientAddress(requestFrom("198.51.100.4", { "x-real-ip": "203.0.113.7" })), "198.51.100.4");
  assert.equal(clientAddress(requestFrom(undefined)), "anonymous");
});

test("a loopback proxy's header names the client, for IPv4 and IPv6 peers and clients", () => {
  const clientAddress = createClientAddressReader({ proxyHeader: "x-real-ip" });
  for (const proxyAddress of ["127.0.0.1", "127.8.9.10", "::1", "::ffff:127.0.0.1"]) {
    assert.equal(clientAddress(requestFrom(proxyAddress, { "x-real-ip": "203.0.113.7" })), "203.0.113.7");
    assert.equal(clientAddress(requestFrom(proxyAddress, { "x-real-ip": "2001:db8::9" })), "2001:db8::9");
  }
});

test("the header is ignored from a peer that is not loopback", () => {
  const clientAddress = createClientAddressReader({ proxyHeader: "x-real-ip" });
  for (const peerAddress of ["198.51.100.4", "128.0.0.1", "::ffff:198.51.100.4", "2001:db8::1"]) {
    assert.equal(clientAddress(requestFrom(peerAddress, { "x-real-ip": "203.0.113.7" })), peerAddress);
  }
});

test("a missing, repeated, listed or malformed header falls back to the proxy address", () => {
  const clientAddress = createClientAddressReader({ proxyHeader: "x-real-ip" });
  const malformed = [undefined, "", "203.0.113.7, 198.51.100.1", "not-an-address", "203.0.113.7:443", ["203.0.113.7"]];
  for (const value of malformed) {
    assert.equal(clientAddress(requestFrom("127.0.0.1", { "x-real-ip": value })), "127.0.0.1");
  }
});

test("the header name must be a lowercase HTTP header name", () => {
  for (const proxyHeader of ["X-Real-IP", "x real ip", "x".repeat(65), 5]) {
    assert.throws(() => createClientAddressReader({ proxyHeader }), /lowercase HTTP header name/);
  }
  assert.equal(typeof createClientAddressReader({ proxyHeader: "x-forwarded-for" }), "function");
});
