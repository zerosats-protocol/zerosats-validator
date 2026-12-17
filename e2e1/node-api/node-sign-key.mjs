import { randomBytes, randomUUID } from "node:crypto";
import { chmod, link, lstat, open, unlink } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { isMainModule } from "./is-main-module.mjs";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { nodeSignPublicKey, signNodeUnstake } from "../../packages/zsat-core/src/state/node-signatures.mjs";
import { loadNodeSigningSecret } from "./digest-automation.mjs";
import { parseNodeActivationCode } from "../../packages/zsat-core/src/encoding/node-activation-code.mjs";

const SECRET_HEX_PATTERN = /^(?:[0-9a-f]{2}){32}$/i;
const NETWORKS = ["mainnet", "signet", "regtest", "rehearsal"];
// An activation code file is one line plus a comment; anything far larger is not one.
const MAX_ACTIVATION_INPUT_BYTES = 4096;

export function isValidNodeSigningSecret(secretHex) {
  if (typeof secretHex !== "string" || !SECRET_HEX_PATTERN.test(secretHex)) return false;
  const secretValue = BigInt(`0x${secretHex}`);
  return secretValue > 0n && secretValue < secp256k1.Point.Fn.ORDER;
}

function usageError() {
  const error = new Error("USAGE");
  error.code = "USAGE";
  return error;
}

function parseArguments(args) {
  if (args.length === 5 && args[0] === "unstake" && args[1] === "--in" && args[3] === "--stake-txid") {
    if (typeof args[2] !== "string" || args[2].length === 0) throw usageError();
    if (!/^[0-9a-f]{64}$/i.test(args[4])) {
      const error = new TypeError("STAKE_TXID_INVALID");
      error.code = "STAKE_TXID_INVALID";
      throw error;
    }
    return { command: "unstake", path: args[2], stakeTxid: args[4].toLowerCase() };
  }
  // M6: the activation code is read from stdin only, never from an argument (arguments show up in ps and logs).
  if (args.length === 5 && args[0] === "import" && args[1] === "--network" && args[3] === "--out") {
    if (!NETWORKS.includes(args[2]) || args[4].length === 0) throw usageError();
    return { command: "import", network: args[2], path: args[4] };
  }
  if (args.length === 3 && args[0] === "inspect" && args[1] === "--network" && NETWORKS.includes(args[2])) {
    return { command: "inspect", network: args[2] };
  }
  if (args.length !== 3) throw usageError();
  const [command, option, path] = args;
  if (command === "generate" && option === "--out" && path.length > 0) return { command, path };
  if (command === "pubkey" && option === "--in" && path.length > 0) return { command, path };
  throw usageError();
}

// Writes the key file without ever replacing a key: a temporary file is written and fsynced, then hard-linked to the
// target (EEXIST when one exists) and the directory fsynced. A 0-byte target, left by a power loss before this order
// existed, is not a key and is removed first.
async function writeSecretFile(filePath, secretHex) {
  const targetPath = resolve(filePath);
  await removeEmptyTarget(targetPath);
  const temporaryPath = resolve(dirname(targetPath), `.${basename(targetPath)}.${randomUUID()}.tmp`);
  let temporaryFileExists = false;
  try {
    const handle = await open(temporaryPath, "wx", 0o600);
    temporaryFileExists = true;
    try {
      await handle.writeFile(`${secretHex}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(temporaryPath, 0o600);
    await link(temporaryPath, targetPath);
    await unlink(temporaryPath);
    temporaryFileExists = false;
    await syncDirectory(dirname(targetPath));
    return nodeSignPublicKey(secretHex);
  } finally {
    if (temporaryFileExists) await unlink(temporaryPath);
  }
}

async function removeEmptyTarget(targetPath) {
  let info;
  try {
    info = await lstat(targetPath);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  if (info.isFile() && info.size === 0) await unlink(targetPath);
}

async function syncDirectory(directoryPath) {
  const handle = await open(directoryPath, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function readActivationInput(input) {
  if (input.isTTY) throw Object.assign(new Error("NODE_ACTIVATION_CODE_STDIN"), { code: "NODE_ACTIVATION_CODE_STDIN" });
  const chunks = [];
  let size = 0;
  for await (const chunk of input) {
    size += chunk.length;
    if (size > MAX_ACTIVATION_INPUT_BYTES) {
      throw Object.assign(new Error("NODE_ACTIVATION_CODE_INVALID"), { code: "NODE_ACTIVATION_CODE_INVALID" });
    }
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function createValidSecret() {
  for (;;) {
    const candidateHex = randomBytes(32).toString("hex");
    if (isValidNodeSigningSecret(candidateHex)) return candidateHex;
  }
}

function errorCode(error) {
  if (error?.code === "USAGE") return "USAGE";
  if (error?.code === "STAKE_TXID_INVALID") return "STAKE_TXID_INVALID";
  if (error?.code === "EEXIST") return "NODE_SIGN_KEY_EXISTS";
  if (typeof error?.code === "string" && error.code.startsWith("NODE_ACTIVATION_CODE_")) return error.code;
  if (error?.message === "node signing key file permissions must be 600 or stricter") {
    return "NODE_SIGN_KEY_PERMISSIONS";
  }
  return "NODE_SIGN_KEY_INVALID";
}

async function runCommand({ command, network, path, stakeTxid }, input) {
  if (command === "generate") return writeSecretFile(path, createValidSecret());
  if (command === "import" || command === "inspect") {
    const { nodeIndex, secretHex } = parseNodeActivationCode(await readActivationInput(input), network);
    // import prints only the public key (install.sh reads the last line); inspect prints the index and public key.
    return command === "import" ? writeSecretFile(path, secretHex) : `${nodeIndex} ${nodeSignPublicKey(secretHex)}`;
  }
  const secret = await loadNodeSigningSecret(path);
  return command === "unstake" ? signNodeUnstake(stakeTxid, secret) : nodeSignPublicKey(secret);
}

export async function runNodeSignKey(args, output = process.stdout, errors = process.stderr, input = process.stdin) {
  try {
    const result = await runCommand(parseArguments(args), input);
    output.write(`${result}\n`);
    return 0;
  } catch (error) {
    errors.write(`${errorCode(error)}\n`);
    return 1;
  }
}

try {
  if (isMainModule(import.meta.url)) {
    const exitCode = await runNodeSignKey(process.argv.slice(2));
    process.exitCode = exitCode;
  }
} catch (error) {
  process.stderr.write(`${error.code ?? "CLI_ENTRY_UNRESOLVED"}\n`);
  process.exitCode = 1;
}
