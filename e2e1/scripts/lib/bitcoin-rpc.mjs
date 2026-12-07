import { readFile } from "node:fs/promises";

export function createBitcoinRpc({
  rpcPort,
  cookiePath,
  requestId,
  onTransportError = (error) => error,
  onResponseError = (error) => error,
}) {
  return async function rpc(method, params = [], wallet = null) {
    let response;
    try {
      const auth = (await readFile(cookiePath, "utf8")).trim();
      const walletPath = wallet ? `/wallet/${wallet}` : "";
      response = await fetch(`http://127.0.0.1:${rpcPort}${walletPath}`, {
        method: "POST",
        headers: {
          authorization: `Basic ${Buffer.from(auth).toString("base64")}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "1.0", id: requestId, method, params }),
      });
    } catch (error) {
      throw onTransportError(error);
    }
    let data;
    try {
      data = await response.json();
    } catch (error) {
      throw onResponseError(error);
    }
    if (data.error) throw new Error(`${method}: ${JSON.stringify(data.error)}`);
    return data.result;
  };
}
