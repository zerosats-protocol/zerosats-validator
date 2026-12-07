import { isIP } from "node:net";

/**
 * Which client a request counts against for the relay's per-client limits (two active quotes, requests per minute).
 *
 * A node behind a TLS-terminating reverse proxy on the same host sees every request come from the proxy's loopback
 * address, so all users together would share one client's limits (signet, 2026-11-20). When the operator names the
 * header the proxy sets (ZSAT_CLIENT_ADDRESS_HEADER, for example "x-real-ip"), a request from a loopback peer is
 * counted by the address in that header. The header is trusted only from a loopback peer: the proxy must overwrite
 * it, and a client that reaches the node directly cannot pick its own key. The address is used as an in-memory key
 * only; it is never logged or stored.
 */
export function createClientAddressReader({ proxyHeader = "" } = {}) {
  if (typeof proxyHeader !== "string" || (proxyHeader !== "" && !/^[a-z0-9-]{1,64}$/.test(proxyHeader))) {
    throw new TypeError("client address header must be a lowercase HTTP header name");
  }
  return function clientAddress(request) {
    const peerAddress = request.socket?.remoteAddress ?? "anonymous";
    if (proxyHeader === "" || !isLoopbackAddress(peerAddress)) return peerAddress;
    const forwarded = request.headers?.[proxyHeader];
    // One well-formed address only: a list, a repeated header or anything else falls back to the peer address.
    return typeof forwarded === "string" && isIP(forwarded) !== 0 ? forwarded : peerAddress;
  };
}

function isLoopbackAddress(address) {
  const ipv4 = address.startsWith("::ffff:") ? address.slice("::ffff:".length) : address;
  return address === "::1" || (isIP(ipv4) === 4 && ipv4.startsWith("127."));
}
