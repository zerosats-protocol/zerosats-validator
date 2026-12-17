// Runs the real node program against a stand-in for bitcoind that only knows which chain it is on.
import { spawn } from "node:child_process";
import { createServer } from "node:http";

export const E2E_ROOT = new URL("../..", import.meta.url).pathname;

/** Runs the node until it exits, prints `stopAt` or has run for 20 seconds, and returns its exit code and stderr. */
export async function runNode(env, stopAt = null) {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("ZSAT_")));
  const child = spawn(process.execPath, ["node-api/main.mjs"], {
    cwd: E2E_ROOT,
    env: { ...inherited, ...env },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const deadline = setTimeout(() => child.kill("SIGKILL"), 20_000);
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
    if (stopAt && stderr.includes(stopAt)) child.kill("SIGKILL");
  });
  const code = await new Promise((resolve) => child.once("close", resolve));
  clearTimeout(deadline);
  return { code, stderr };
}

/**
 * Serves getblockchaininfo, getblockcount and getblockhash from `answers`: chain, genesisHash and, optionally, blocks
 * and initialblockdownload. With `rawBlocks` (empty-bitcoin-blocks.mjs) it serves getblock too, with no answer from
 * height `holdBlocksFrom` on; `heldRequests` counts those. Every other method gets an error that says "in this
 * stand-in".
 */
export async function startBitcoindStandIn(t) {
  const standIn = { answers: {}, url: "", heldRequests: 0 };
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const { id, method, params } = JSON.parse(body);
    const { chain, genesisHash, blocks = 0, initialblockdownload = false, rawBlocks, holdBlocksFrom } = standIn.answers;
    const raw = method === "getblock" && [...(rawBlocks ?? [])].find(([, { hash }]) => hash === params[0]);
    if (raw && raw[0] >= (holdBlocksFrom ?? Infinity)) {
      standIn.heldRequests += 1;
      response.destroy();
      return;
    }
    const results = {
      getblockchaininfo: { chain, blocks, headers: blocks, initialblockdownload, verificationprogress: 1 },
      getblockcount: blocks,
      getblockhash: params?.[0] === 0 ? genesisHash : (rawBlocks?.get(params?.[0])?.hash ?? "ab".repeat(32)),
      ...(raw ? { getblock: params[1] === 0 ? raw[1].hex : raw[1].verbose } : {}),
    };
    const known = method in results;
    const error = known ? null : { code: -32601, message: `no ${method} in this stand-in` };
    response.end(JSON.stringify({ id, result: known ? results[method] : null, error }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  standIn.url = `http://127.0.0.1:${server.address().port}`;
  return standIn;
}
