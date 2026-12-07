const MAX_API_URL_BYTES = 120;
const URL_PATTERN = /^(https?):\/\/([^/?#]+)$/;

function isPrivateIpv4(host) {
  const octets = host.split(".").map((part) => Number(part));
  if (octets.length !== 4 || octets.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) return false;
  return (
    octets[0] === 10 ||
    octets[0] === 127 ||
    (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
    (octets[0] === 192 && octets[1] === 168)
  );
}

function isValidHost(host) {
  if (host.startsWith("[") && host.endsWith("]")) {
    const address = host.slice(1, -1);
    if (!/^[0-9a-f:.]+$/i.test(address) || !address.includes(":")) return false;
    try {
      new URL(`http://[${address}]/`);
      return true;
    } catch {
      return false;
    }
  }
  if (/^[0-9.]+$/.test(host)) {
    const octets = host.split(".");
    return octets.length === 4 && octets.every((part) => /^(0|[1-9][0-9]{0,2})$/.test(part) && Number(part) <= 255);
  }
  if (host.length > 253) return false;
  return host.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
}

export function validateNodeApiUrl(apiUrl, network) {
  if (apiUrl === undefined || apiUrl === null || apiUrl === "") return "";
  if (typeof apiUrl !== "string" || apiUrl.length > MAX_API_URL_BYTES || /[^\x21-\x7e]/.test(apiUrl)) {
    throw new TypeError("DIGEST apiUrl must be empty or at most 120 printable ASCII bytes");
  }
  const match = URL_PATTERN.exec(apiUrl);
  if (!match) throw new TypeError("DIGEST apiUrl must contain only a scheme and host with optional port");
  const [, scheme, authority] = match;
  if (authority.includes("@") || authority.includes("%")) {
    throw new TypeError("DIGEST apiUrl must not contain userinfo or an IPv6 zone");
  }
  let parsed;
  try {
    parsed = new URL(apiUrl);
  } catch {
    throw new TypeError("DIGEST apiUrl is invalid");
  }
  const host = parsed.hostname.toLowerCase();
  if (
    !isValidHost(host) ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash
  ) {
    throw new TypeError("DIGEST apiUrl host or authority is invalid");
  }
  const port = parsed.port === "" ? null : Number(parsed.port);
  if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new TypeError("DIGEST apiUrl port must be from 1 to 65535");
  }
  if (network !== "regtest" && scheme !== "https") {
    throw new TypeError("DIGEST apiUrl must use https outside regtest");
  }
  if (
    scheme === "http" &&
    !(host === "localhost" || isPrivateIpv4(host) || host === "[::1]" || /^\[(?:fc|fd|fe8|fe9|fea|feb)/i.test(host))
  ) {
    throw new TypeError("regtest http DIGEST apiUrl must use localhost or a private IP address");
  }
  return apiUrl;
}
