import { readFile, writeFile } from "node:fs/promises";
import { createDigestPayload, createUnstakePayload } from "../src/market-payload.mjs";
import { signNodeDigest, signNodeUnstake } from "../src/node-signatures.mjs";
import { validateNodeApiUrl } from "../../packages/zsat-core/src/rules/node-api-url.mjs";

const [requestPath, outputPath] = process.argv.slice(2);
if (!requestPath || !outputPath) throw new Error("usage: create-node-control-payload.mjs <request.json> <output.json>");
const request = JSON.parse(await readFile(requestPath, "utf8"));
let payload;
if (request.type === "DIGEST") {
  const network = process.env.ZSAT_NETWORK ?? request.network;
  const apiUrl = validateNodeApiUrl(process.env.ZSAT_PUBLIC_API_URL ?? request.apiUrl ?? "", network);
  const fields = {
    stakeTxid: request.stakeTxid,
    height: request.height,
    running_version: request.running_version,
    signal: request.signal,
    stateRoot: request.stateRoot,
    blockHash: request.blockHash,
    apiUrl,
  };
  payload = createDigestPayload({
    ...fields,
    digestVersion: 4,
    apiUrl,
    sig: signNodeDigest(fields, request.nodeSignSecretHex),
    outputs: request.outputs,
  });
} else if (request.type === "UNSTAKE") {
  payload = createUnstakePayload({
    stakeTxid: request.stakeTxid,
    sig: signNodeUnstake(request.stakeTxid, request.nodeSignSecretHex),
    outputs: request.outputs,
  });
} else throw new TypeError("control payload type must be DIGEST or UNSTAKE");
await writeFile(outputPath, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
process.stdout.write(
  JSON.stringify({
    type: payload.type,
    payloadBytes: Buffer.from(payload.payloadHex, "hex").length,
    hbody: payload.hbody,
  }),
);
process.exit(0);
