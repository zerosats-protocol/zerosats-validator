import assert from "node:assert/strict";
import { mkdtemp, chmod, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { nodeSignPublicKey, verifyNodeUnstake } from "../../packages/zsat-core/src/state/node-signatures.mjs";
import { loadNodeSigningSecret } from "../node-api/digest-automation.mjs";
import { isValidNodeSigningSecret } from "../node-api/node-sign-key.mjs";
import { isMainModule } from "../node-api/is-main-module.mjs";
import { verifyNodeUnstake as verifyWalletNodeUnstake } from "../wallet-api/index.mjs";

const cliPath = new URL("../node-api/node-sign-key.mjs", import.meta.url);

async function withKeyDirectory(callback) {
  const directory = await mkdtemp(join(tmpdir(), "node-sign-key-"));
  try {
    await callback(directory);
  } finally {
    // The temporary directory is isolated to this test invocation.
    const { rm } = await import("node:fs/promises");
    await rm(directory, { recursive: true, force: true });
  }
}

function runCli(args) {
  return spawnSync(process.execPath, [cliPath.pathname, ...args], { encoding: "utf8" });
}

test("generate writes a private key with mode 600 and prints its public key", async () => {
  await withKeyDirectory(async (directory) => {
    const keyPath = join(directory, "node.key");
    const result = runCli(["generate", "--out", keyPath]);
    const keyText = await readFile(keyPath, "utf8");
    const secret = keyText.trim();

    assert.equal(result.status, 0);
    assert.match(keyText, /^[0-9a-f]{64}\n$/);
    assert.equal((await stat(keyPath)).mode & 0o777, 0o600);
    assert.equal(result.stdout, `${nodeSignPublicKey(secret)}\n`);
    assert.equal(await loadNodeSigningSecret(keyPath), secret);
    assert.equal(`${result.stdout}${result.stderr}`.includes(secret), false);
  });
});

test("generate refuses an existing destination without changing it", async () => {
  await withKeyDirectory(async (directory) => {
    const keyPath = join(directory, "node.key");
    await writeFile(keyPath, "keep this file\n", { mode: 0o600 });
    const result = runCli(["generate", "--out", keyPath]);

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /^NODE_SIGN_KEY_EXISTS\n$/);
    assert.equal(await readFile(keyPath, "utf8"), "keep this file\n");
  });
});

test("pubkey prints the same public key for a generated key", async () => {
  await withKeyDirectory(async (directory) => {
    const keyPath = join(directory, "node.key");
    const generated = runCli(["generate", "--out", keyPath]);
    const result = runCli(["pubkey", "--in", keyPath]);

    assert.equal(result.status, 0);
    assert.equal(result.stdout, generated.stdout);
    const secret = (await readFile(keyPath, "utf8")).trim();
    assert.equal(`${result.stdout}${result.stderr}`.includes(secret), false);
  });
});

test("pubkey refuses a key file with mode 644", async () => {
  await withKeyDirectory(async (directory) => {
    const keyPath = join(directory, "node.key");
    await writeFile(keyPath, `${"01".repeat(32)}\n`, { mode: 0o600 });
    await chmod(keyPath, 0o644);
    const result = runCli(["pubkey", "--in", keyPath]);

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /^NODE_SIGN_KEY_PERMISSIONS\n$/);
    assert.equal(`${result.stdout}${result.stderr}`.includes("01".repeat(32)), false);
  });
});

test("pubkey refuses malformed key material without echoing it", async () => {
  await withKeyDirectory(async (directory) => {
    const keyPath = join(directory, "node.key");
    const malformedSecret = "not-a-private-key";
    await writeFile(keyPath, `${malformedSecret}\n`, { mode: 0o600 });
    const result = runCli(["pubkey", "--in", keyPath]);

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /^NODE_SIGN_KEY_INVALID\n$/);
    assert.equal(`${result.stdout}${result.stderr}`.includes(malformedSecret), false);
  });
});

test("secret range accepts n minus one and rejects zero and n", () => {
  const zeroSecret = "00".repeat(32);
  const curveOrder = secp256k1.Point.Fn.ORDER;
  const curveOrderSecret = curveOrder.toString(16).padStart(64, "0");
  const largestSecret = (curveOrder - 1n).toString(16).padStart(64, "0");

  assert.equal(isValidNodeSigningSecret(zeroSecret), false);
  assert.equal(isValidNodeSigningSecret(curveOrderSecret), false);
  assert.equal(isValidNodeSigningSecret(largestSecret), true);
});

test("invalid command arguments print a stable usage error without key material", () => {
  const result = runCli(["generate", "--out"]);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /^USAGE\n$/);
  assert.equal(`${result.stdout}${result.stderr}`.includes("secret"), false);
});

test("unstake prints a core-verifiable signature without exposing the private key", async () => {
  await withKeyDirectory(async (directory) => {
    const keyPath = join(directory, "node.key");
    const secret = "01".padStart(64, "0");
    const stakeTxid = "ab".repeat(32);
    await writeFile(keyPath, `${secret}\n`, { mode: 0o600 });
    const result = runCli(["unstake", "--in", keyPath, "--stake-txid", stakeTxid]);
    const signature = result.stdout.trim();

    assert.equal(result.status, 0);
    assert.match(result.stdout, /^[0-9a-f]{128}\n$/);
    assert.equal(result.stderr, "");
    assert.equal(verifyNodeUnstake({ stakeTxid, nodeSignPk: nodeSignPublicKey(secret), sig: signature }), true);
    assert.equal(verifyWalletNodeUnstake(stakeTxid, signature, nodeSignPublicKey(secret)), true);
    assert.equal(`${result.stdout}${result.stderr}`.includes(secret), false);
  });
});

test("unstake rejects a non-64-hex stake txid without printing key material", async () => {
  await withKeyDirectory(async (directory) => {
    const keyPath = join(directory, "node.key");
    const secret = "01".padStart(64, "0");
    await writeFile(keyPath, `${secret}\n`, { mode: 0o600 });
    const result = runCli(["unstake", "--in", keyPath, "--stake-txid", "not-a-txid"]);

    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "STAKE_TXID_INVALID\n");
    assert.equal(`${result.stdout}${result.stderr}`.includes(secret), false);
  });
});

test("node signing commands work through symlinks under /tmp and /private/tmp", async () => {
  const directory = await mkdtemp("/tmp/zsv-node-sign-key-link-");
  try {
    const linkedCliPath = join(directory, "node-sign-key.mjs");
    await symlink(cliPath.pathname, linkedCliPath);
    const invokedPaths = new Set([linkedCliPath, linkedCliPath.replace(/^\/tmp\//, "/private/tmp/")]);

    let invocationIndex = 0;
    for (const invokedPath of invokedPaths) {
      const keyPath = join(directory, `node-${invocationIndex}.key`);
      invocationIndex += 1;
      const generated = spawnSync(process.execPath, [invokedPath, "generate", "--out", keyPath], { encoding: "utf8" });
      const publicKey = generated.stdout;
      const pubkey = spawnSync(process.execPath, [invokedPath, "pubkey", "--in", keyPath], { encoding: "utf8" });
      const unstake = spawnSync(
        process.execPath,
        [invokedPath, "unstake", "--in", keyPath, "--stake-txid", "ab".repeat(32)],
        { encoding: "utf8" },
      );

      assert.equal(generated.status, 0);
      assert.match(publicKey, /^[0-9a-f]{64}\n$/);
      assert.equal(pubkey.status, 0);
      assert.equal(pubkey.stdout, generated.stdout);
      assert.equal(pubkey.stderr, "");
      assert.equal(unstake.status, 0);
      assert.match(unstake.stdout, /^[0-9a-f]{128}\n$/);
      assert.equal(unstake.stderr, "");
    }
  } finally {
    const { rm } = await import("node:fs/promises");
    await rm(directory, { recursive: true, force: true });
  }
});

test("node signing CLI works through an extensionless npm-bin-style symlink", async () => {
  const directory = await mkdtemp("/tmp/zsv-node-sign-key-bin-");
  try {
    const keyPath = join(directory, "node.key");
    const linkedCliPath = join(directory, "node-sign-key");
    await symlink(cliPath.pathname, linkedCliPath);
    const generated = runCli(["generate", "--out", keyPath]);
    const directPubkey = runCli(["pubkey", "--in", keyPath]);
    const linkedPubkey = spawnSync(process.execPath, [linkedCliPath, "pubkey", "--in", keyPath], {
      encoding: "utf8",
    });

    assert.equal(generated.status, 0);
    assert.equal(directPubkey.status, 0);
    assert.equal(linkedPubkey.status, 0);
    assert.equal(linkedPubkey.stdout, directPubkey.stdout);
    assert.equal(linkedPubkey.stderr, "");
  } finally {
    const { rm } = await import("node:fs/promises");
    await rm(directory, { recursive: true, force: true });
  }
});

test("importing node signing CLI has no output or filesystem effects", () => {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `import(${JSON.stringify(cliPath.href)})`], {
    encoding: "utf8",
  });

  assert.equal(result.status, 0);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "");
});

test("unresolvable node signing CLI entry reports a stable error code", async () => {
  const directory = await mkdtemp("/tmp/zsv-node-sign-key-missing-");
  try {
    const missingCliPath = join(directory, "node-sign-key.mjs");
    assert.throws(() => isMainModule(cliPath.href, missingCliPath), { code: "CLI_ENTRY_UNRESOLVED" });
  } finally {
    const { rm } = await import("node:fs/promises");
    await rm(directory, { recursive: true, force: true });
  }
});

// M6: install.sh pipes the activation code to `import` on stdin.
const activationVectors = JSON.parse(
  await readFile(new URL("../fixtures/node-sign-key-vectors.json", import.meta.url), "utf8"),
).vectors;
const signetVector = activationVectors.find((vector) => vector.network === "signet" && vector.nodeIndex === 2);

function runCliWithInput(args, input) {
  return spawnSync(process.execPath, [cliPath.pathname, ...args], { encoding: "utf8", input });
}

test("import reads the code from stdin, writes the key with mode 600, prints only the public key", async () => {
  await withKeyDirectory(async (directory) => {
    const keyPath = join(directory, "node.key");
    const file = `# SECRET: Zerosats node signing key.\r\n${signetVector.activationCode}\r\n`;
    const result = runCliWithInput(["import", "--network", "signet", "--out", keyPath], file);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `${signetVector.publicKeyHex}\n`);
    assert.equal(result.stderr, "");
    assert.equal(await readFile(keyPath, "utf8"), `${signetVector.secretHex}\n`);
    assert.equal((await stat(keyPath)).mode & 0o777, 0o600);
    assert.equal(await loadNodeSigningSecret(keyPath), signetVector.secretHex);
    const inspected = runCliWithInput(["inspect", "--network", "signet"], signetVector.activationCode);
    assert.equal(inspected.stdout, `${signetVector.nodeIndex} ${signetVector.publicKeyHex}\n`);
    for (const output of [result.stdout, inspected.stdout]) {
      assert.equal(output.includes(signetVector.secretHex), false);
      assert.equal(output.includes(signetVector.activationCode), false);
    }
  });
});

test("import never takes the code as an argument and never replaces a key", async () => {
  await withKeyDirectory(async (directory) => {
    const keyPath = join(directory, "node.key");
    for (const args of [
      ["import", "--network", "signet", "--out", keyPath, signetVector.activationCode],
      ["import", "--network", "signet", signetVector.activationCode],
      ["import", "--network", "testnet", "--out", keyPath],
      ["inspect", "--network", "signet", signetVector.activationCode],
    ]) {
      const result = runCliWithInput(args, signetVector.activationCode);
      assert.equal(result.status, 1);
      assert.equal(result.stderr, "USAGE\n");
      assert.equal(result.stdout, "");
    }
    await writeFile(keyPath, "keep this key\n", { mode: 0o600 });
    const existing = runCliWithInput(["import", "--network", "signet", "--out", keyPath], signetVector.activationCode);
    assert.equal(existing.status, 1);
    assert.equal(existing.stderr, "NODE_SIGN_KEY_EXISTS\n");
    assert.equal(await readFile(keyPath, "utf8"), "keep this key\n");
  });
});

test("import and generate replace a 0-byte key file left by a power loss", async () => {
  await withKeyDirectory(async (directory) => {
    const importPath = join(directory, "imported.key");
    await writeFile(importPath, "", { mode: 0o600 });
    const imported = runCliWithInput(
      ["import", "--network", "signet", "--out", importPath],
      signetVector.activationCode,
    );
    assert.equal(imported.status, 0, imported.stderr);
    assert.equal(await readFile(importPath, "utf8"), `${signetVector.secretHex}\n`);
    const generatedPath = join(directory, "generated.key");
    await writeFile(generatedPath, "", { mode: 0o600 });
    const generated = runCli(["generate", "--out", generatedPath]);
    assert.equal(generated.status, 0, generated.stderr);
    assert.match(await readFile(generatedPath, "utf8"), /^[0-9a-f]{64}\n$/);
  });
});

test("import rejects a code for another network, a damaged code and oversized input without writing", async () => {
  await withKeyDirectory(async (directory) => {
    const keyPath = join(directory, "node.key");
    const cases = [
      ["regtest", signetVector.activationCode, "NODE_ACTIVATION_CODE_NETWORK"],
      ["signet", `${signetVector.activationCode.slice(0, -1)}q`, "NODE_ACTIVATION_CODE_INVALID"],
      ["signet", `${signetVector.activationCode}\n${signetVector.activationCode}\n`, "NODE_ACTIVATION_CODE_LINES"],
      ["signet", "", "NODE_ACTIVATION_CODE_LINES"],
      ["signet", `#${"x".repeat(5000)}\n${signetVector.activationCode}`, "NODE_ACTIVATION_CODE_INVALID"],
    ];
    for (const [network, input, code] of cases) {
      const result = runCliWithInput(["import", "--network", network, "--out", keyPath], input);
      assert.equal(result.status, 1);
      assert.equal(result.stderr, `${code}\n`);
      assert.equal(result.stdout, "");
      await assert.rejects(stat(keyPath), { code: "ENOENT" });
    }
  });
});
