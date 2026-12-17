// M6: deploy/vps/server/node-key-setup.sh (sourced by install.sh), run with bash against temporary STATE and ETC
// directories and this checkout's node-sign-key tool. Nothing here touches a server or /etc.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import vectorFile from "../fixtures/node-sign-key-vectors.json" with { type: "json" };
import { parseServedStakeTxids } from "../node-api/digest-automations.mjs";

const SETUP_SCRIPT = resolve(import.meta.dirname, "../../deploy/vps/server/node-key-setup.sh");
const CHECKOUT = resolve(import.meta.dirname, "../..");
const vector = vectorFile.vectors.find((entry) => entry.network === "signet" && entry.nodeIndex === 2);
const otherVector = vectorFile.vectors.find((entry) => entry.network === "signet" && entry.nodeIndex === 1);
const regtestVector = vectorFile.vectors.find((entry) => entry.network === "regtest");
const rehearsalVector = vectorFile.vectors.find((entry) => entry.network === "rehearsal");

const RUNNER = `
set -euo pipefail
die() { printf 'STOP: %s\\n' "$1" >&2; exit 1; }
note() { printf '   %s\\n' "$1"; }
. "$SETUP_SCRIPT"
node_key_preflight
printf 'PREFLIGHT %s\\n' "$NODE_KEY_MODE"
node_key_check "$APP"
printf 'CHECKED\\n'
cd "\${CD_BEFORE_INSTALL:-.}"
node_key_install
printf 'RESULT %s|%s|%s\\n' "$NODE_KEY_ORIGIN" "$NODE_KEY_INDEX" "$NODE_SIGN_PK"
`;

async function withServer(callback) {
  const root = await mkdtemp(join(tmpdir(), "node-key-setup-"));
  try {
    const server = { root, state: join(root, "state"), etc: join(root, "etc"), app: CHECKOUT };
    await mkdir(server.state, { mode: 0o700 });
    await mkdir(server.etc, { mode: 0o755 });
    server.key = join(server.state, "node-sign.key");
    server.meta = join(server.etc, "node-key.meta");
    await callback(server);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function runSetup(server, env = {}, { trace = false, cwd } = {}) {
  const result = spawnSync("bash", [...(trace ? ["-x"] : []), "-c", RUNNER], {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      SETUP_SCRIPT,
      STATE: server.state,
      ETC: server.etc,
      APP: server.app,
      NETWORK: "signet",
      NODE_BIN: process.execPath,
      NODE_KEY_RUN_AS: "",
      NODE_KEY_TTY: join(server.root, "no-terminal"),
      SUDO_UID: String(process.getuid()),
      ...env,
    },
  });
  const groups = /^RESULT (?<origin>[^|]*)\|(?<index>[^|]*)\|(?<pubkey>.*)$/m.exec(result.stdout)?.groups;
  return { ...result, output: `${result.stdout}${result.stderr}`, resultLine: groups ? { ...groups } : null };
}

let codeFileCount = 0;
async function codeFile(server, text, mode = 0o600) {
  codeFileCount += 1;
  const path = join(server.root, `ZSAT-NODE-SECRET-signet-2-${codeFileCount}.txt`);
  await writeFile(path, text, { mode });
  await chmod(path, mode);
  return path;
}

const SECRET_COMMENT = "# SECRET: Zerosats node signing key. Anyone with this file can run your node and unstake it.";
const SECRET_FILE_TEXT = `${SECRET_COMMENT}\r\n${vector.activationCode}\r\n`;

test("an existing key is kept byte for byte: same mode and mtime, no meta written, code file ignored", async () => {
  await withServer(async (server) => {
    await writeFile(server.key, `${otherVector.secretHex}\n`, { mode: 0o600 });
    const old = new Date("2026-01-02T03:04:05Z");
    await utimes(server.key, old, old);
    const before = await stat(server.key);
    const file = await codeFile(server, SECRET_FILE_TEXT);
    const result = runSetup(server, { NODE_KEY_FILE: file });
    assert.equal(result.status, 0, result.output);
    assert.match(result.stdout, /PREFLIGHT keep/);
    assert.match(result.stdout, /exists and is kept/);
    assert.deepEqual(result.resultLine, { origin: "unknown", index: "", pubkey: otherVector.publicKeyHex });
    const after = await stat(server.key);
    assert.equal(await readFile(server.key, "utf8"), `${otherVector.secretHex}\n`);
    assert.equal(after.mode, before.mode);
    assert.equal(after.mtimeMs, before.mtimeMs);
    await assert.rejects(lstat(server.meta), { code: "ENOENT" });
    assert.ok(await stat(file), "the code file is left alone when the key is kept");
  });
});

test("NODE_KEY_FILE imports the code, writes meta, deletes the source file and prints nothing secret", async () => {
  await withServer(async (server) => {
    const file = await codeFile(server, `﻿${SECRET_FILE_TEXT}\n`);
    const result = runSetup(server, { NODE_KEY_FILE: file });
    assert.equal(result.status, 0, result.output);
    assert.deepEqual(result.resultLine, { origin: "wallet-v1", index: "2", pubkey: vector.publicKeyHex });
    assert.equal(await readFile(server.key, "utf8"), `${vector.secretHex}\n`);
    assert.equal((await stat(server.key)).mode & 0o777, 0o600);
    assert.equal(
      await readFile(server.meta, "utf8"),
      `source=wallet-v1\nnetwork=signet\nindex=2\npubkey=${vector.publicKeyHex}\n`,
    );
    assert.equal((await stat(server.meta)).mode & 0o777, 0o644);
    await assert.rejects(lstat(file), { code: "ENOENT" });
    assert.equal(result.output.includes(vector.secretHex), false);
    assert.equal(result.output.includes(vector.activationCode), false);
    // A second run keeps the key and reads the origin back from meta.
    const again = runSetup(server);
    assert.deepEqual(again.resultLine, { origin: "wallet-v1", index: "2", pubkey: vector.publicKeyHex });
  });
});

test("a rehearsal server takes rehearsal codes only, and no other server takes them", async () => {
  await withServer(async (server) => {
    const importCode = async (network, entry) =>
      runSetup(server, { NETWORK: network, NODE_KEY_FILE: await codeFile(server, `${entry.activationCode}\n`) });
    for (const refusedCode of [await importCode("signet", rehearsalVector), await importCode("rehearsal", vector)]) {
      assert.notEqual(refusedCode.status, 0);
      assert.match(refusedCode.stderr, /for another network/);
    }
    const result = await importCode("rehearsal", rehearsalVector);
    assert.equal(result.status, 0, result.output);
    assert.equal(await readFile(server.key, "utf8"), `${rehearsalVector.secretHex}\n`);
    // The origin is read back from node-key.meta, which names the network.
    assert.deepEqual(runSetup(server, { NETWORK: "rehearsal" }).resultLine, result.resultLine);
    assert.equal(result.resultLine.origin, "wallet-v1");
  });
});

test("a 0-byte key counts as missing", async () => {
  await withServer(async (server) => {
    await writeFile(server.key, "", { mode: 0o600 });
    const result = runSetup(server, { NODE_KEY_FILE: await codeFile(server, SECRET_FILE_TEXT) });
    assert.equal(result.status, 0, result.output);
    assert.equal(await readFile(server.key, "utf8"), `${vector.secretHex}\n`);
  });
});

test("unsafe or wrong code files stop in preflight before any key is written", async () => {
  await withServer(async (server) => {
    const cases = [
      [await codeFile(server, SECRET_FILE_TEXT, 0o644), /readable by others/],
      [await codeFile(server, `${regtestVector.activationCode}\n`), /for another network/],
      [await codeFile(server, `${vector.activationCode.slice(0, -2)}qq\n`), /checksum does not match/],
      [await codeFile(server, `${vector.activationCode}\n${vector.activationCode}\n`), /exactly one activation code/],
      [
        await codeFile(server, `${vector.activationCode.slice(0, 20)}${vector.activationCode.slice(20).toUpperCase()}`),
        /mixed upper and lower case/,
      ],
      [join(server.root, "missing.txt"), /not a regular file/],
    ];
    for (const [path, message] of cases) {
      const result = runSetup(server, { NODE_KEY_FILE: path });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, message);
      assert.doesNotMatch(result.stdout, /PREFLIGHT/);
      await assert.rejects(lstat(server.key), { code: "ENOENT" });
      assert.equal(result.output.includes(vector.secretHex), false);
    }
    const target = await codeFile(server, SECRET_FILE_TEXT);
    const link = join(server.root, "link.txt");
    await symlink(target, link);
    const linked = runSetup(server, { NODE_KEY_FILE: link });
    assert.match(linked.stderr, /is a symlink/);
    const both = runSetup(server, { NODE_KEY_FILE: target, NODE_KEY_SOURCE: "random" });
    assert.match(both.stderr, /not both/);
    // Upper case is a valid form of the code.
    const upper = runSetup(server, { NODE_KEY_FILE: await codeFile(server, vector.activationCode.toUpperCase()) });
    assert.equal(upper.status, 0, upper.output);
    assert.equal(upper.resultLine.pubkey, vector.publicKeyHex);
  });
});

test("with no code file and no terminal a new install stops in preflight; random keys are explicit", async () => {
  await withServer(async (server) => {
    const stopped = runSetup(server);
    assert.notEqual(stopped.status, 0);
    assert.match(stopped.stderr, /needs its activation code: NODE_KEY_FILE=/);
    assert.doesNotMatch(stopped.stdout, /PREFLIGHT/);
    await assert.rejects(lstat(server.key), { code: "ENOENT" });
    const random = runSetup(server, { NODE_KEY_SOURCE: "random" });
    assert.equal(random.status, 0, random.output);
    assert.equal(random.resultLine.origin, "random");
    assert.match(await readFile(server.key, "utf8"), /^[0-9a-f]{64}\n$/);
    assert.equal(
      await readFile(server.meta, "utf8"),
      `source=random\nnetwork=signet\nindex=\npubkey=${random.resultLine.pubkey}\n`,
    );
  });
});

test("the terminal prompt retries a bad paste, accepts RANDOM, and gives up after five tries", async () => {
  await withServer(async (server) => {
    const terminal = join(server.root, "terminal-input");
    const prompts = join(server.root, "terminal-output");
    await writeFile(terminal, `\nnot a code\n${vector.activationCode}\n`);
    const pasted = runSetup(server, { NODE_KEY_TTY: terminal, NODE_KEY_TTY_OUT: prompts });
    assert.equal(pasted.status, 0, pasted.output);
    assert.match(pasted.stdout, /nothing pasted/);
    assert.match(pasted.stdout, /not accepted: .*attempt 1 of 5/);
    assert.deepEqual(pasted.resultLine, { origin: "wallet-v1", index: "2", pubkey: vector.publicKeyHex });
    assert.match(await readFile(prompts, "utf8"), /Paste the node activation code/);
    assert.equal(pasted.output.includes(vector.activationCode), false);
  });
  await withServer(async (server) => {
    const terminal = join(server.root, "terminal-input");
    await writeFile(terminal, "RANDOM\n");
    const random = runSetup(server, { NODE_KEY_TTY: terminal, NODE_KEY_TTY_OUT: join(server.root, "out") });
    assert.equal(random.status, 0, random.output);
    assert.equal(random.resultLine.origin, "random");
    await writeFile(terminal, "a\nb\nc\nd\ne\nf\n");
    await rm(server.key);
    const failed = runSetup(server, { NODE_KEY_TTY: terminal, NODE_KEY_TTY_OUT: join(server.root, "out") });
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /after 5 attempts/);
  });
});

test("NODE_KEY_REPLACE=1 sets the old key aside and imports the new one", async () => {
  await withServer(async (server) => {
    await writeFile(server.key, `${otherVector.secretHex}\n`, { mode: 0o600 });
    const result = runSetup(server, { NODE_KEY_REPLACE: "1", NODE_KEY_FILE: await codeFile(server, SECRET_FILE_TEXT) });
    assert.equal(result.status, 0, result.output);
    assert.equal(await readFile(server.key, "utf8"), `${vector.secretHex}\n`);
    const replaced = (await readdir(server.state)).filter((name) => name.startsWith("node-sign.key.replaced-"));
    assert.equal(replaced.length, 1);
    assert.match(replaced[0], /^node-sign\.key\.replaced-\d{8}T\d{6}Z$/);
    assert.equal(await readFile(join(server.state, replaced[0]), "utf8"), `${otherVector.secretHex}\n`);
  });
});

test("bash -x never traces the activation code or the secret", async () => {
  await withServer(async (server) => {
    const result = runSetup(server, { NODE_KEY_FILE: await codeFile(server, SECRET_FILE_TEXT) }, { trace: true });
    assert.equal(result.status, 0, result.output);
    assert.match(result.stderr, /^\+ /m);
    assert.equal(result.output.includes(vector.activationCode), false);
    assert.equal(result.output.includes(vector.activationCode.slice(14, 60)), false);
    assert.equal(result.output.includes(vector.secretHex), false);
  });
});

test("meta is parsed strictly and never executed; a meta for another key is rewritten as origin unknown", async () => {
  await withServer(async (server) => {
    await writeFile(server.key, `${vector.secretHex}\n`, { mode: 0o600 });
    const marker = join(server.root, "pwned");
    await writeFile(server.meta, `source=$(touch ${marker})\nnetwork=signet\nindex=2\npubkey=${vector.publicKeyHex}\n`);
    const hostile = runSetup(server);
    assert.equal(hostile.status, 0, hostile.output);
    assert.equal(hostile.resultLine.origin, "unknown");
    await assert.rejects(lstat(marker), { code: "ENOENT" });
    await writeFile(server.meta, `source=wallet-v1\nnetwork=signet\nindex=9\npubkey=${otherVector.publicKeyHex}\n`);
    const mismatch = runSetup(server);
    assert.equal(mismatch.status, 0, mismatch.output);
    assert.match(mismatch.stdout, /names another public key/);
    assert.equal(
      await readFile(server.meta, "utf8"),
      `source=unknown\nnetwork=signet\nindex=\npubkey=${vector.publicKeyHex}\n`,
    );
    await writeFile(server.meta, "source=wallet-v1\nnetwork=signet\n");
    assert.equal(runSetup(server).resultLine.origin, "unknown");
  });
});

test("an older validator package without import keeps existing keys and refuses an import clearly", async () => {
  await withServer(async (server) => {
    const oldApp = join(server.root, "old-app");
    await mkdir(join(oldApp, "e2e1", "node-api"), { recursive: true });
    await writeFile(
      join(oldApp, "e2e1", "node-api", "node-sign-key.mjs"),
      [
        `if (process.argv[2] === "pubkey") console.log(${JSON.stringify(otherVector.publicKeyHex)});`,
        "else process.exit(1);",
        "",
      ].join("\n"),
    );
    await writeFile(server.key, `${otherVector.secretHex}\n`, { mode: 0o600 });
    const kept = runSetup({ ...server, app: oldApp });
    assert.equal(kept.status, 0, kept.output);
    assert.equal(kept.resultLine.pubkey, otherVector.publicKeyHex);
    await rm(server.key);
    const refused = runSetup({ ...server, app: oldApp }, { NODE_KEY_FILE: await codeFile(server, SECRET_FILE_TEXT) });
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /cannot import a node activation code/);
    await assert.rejects(lstat(server.key), { code: "ENOENT" });
  });
});

// Fable review 18 M-2: install.sh keeps a hand-set ZSAT_NODE_STAKE_TXID line of node.env exactly as the node reads it
// (parseServedStakeTxids), or stops; it never drops a valid list silently or keeps one the node would refuse.
const SERVED_RUNNER = `
set -euo pipefail
die() { printf 'STOP: %s\\n' "$1" >&2; exit 1; }
note() { printf '   %s\\n' "$1"; }
. "$SETUP_SCRIPT"
node_served_stakes_preflight
printf 'LINE[%s]\\n' "$NODE_SERVED_STAKES_LINE"
`;

function servedStakesLine(server, envText) {
  return spawnSync("bash", ["-c", SERVED_RUNNER], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      SETUP_SCRIPT,
      STATE: server.state,
      ETC: server.etc,
      APP: server.app,
      NETWORK: "signet",
    },
  });
}

test("ZSAT_NODE_STAKE_TXID in node.env is kept exactly as the node parses it, or install stops", async () => {
  const a = "ab".repeat(32);
  const b = "CD".repeat(32);
  const nine = Array.from({ length: 9 }, (unused, index) => index.toString(16).padStart(64, "0")).join(",");
  const eight = nine.split(",").slice(0, 8).join(",");
  // Values made of hex digits, commas, spaces and tabs (optionally quoted): the node sees the same text.
  const values = [
    "",
    "   ",
    "\t",
    a,
    ` ${a} `,
    `${a},${b}`,
    `${a} , ${b}`,
    `\t${b.toLowerCase()},\t${a}\t`,
    `"${a}, ${b}"`,
    `'${a}'`,
    eight,
    nine,
    `${a},`,
    `,${a}`,
    `${a},,${b}`,
    `${a},${a.toUpperCase()}`,
    a.slice(2),
    `${a}0`,
    `ab ${a.slice(3)}`,
    ",",
  ];
  await withServer(async (server) => {
    const envFile = join(server.etc, "node.env");
    for (const value of values) {
      await writeFile(envFile, `ZSAT_NETWORK=signet\nZSAT_NODE_STAKE_TXID=${value}\nZSAT_POLL_SECONDS=15\n`);
      const result = servedStakesLine(server);
      const unquoted = /^(["'])(.*)\1$/.exec(value)?.[2] ?? value;
      let expected;
      try {
        const parsed = parseServedStakeTxids(unquoted);
        expected = parsed === null ? "" : `ZSAT_NODE_STAKE_TXID=${parsed.join(",")}`;
      } catch {
        expected = null;
      }
      if (expected === null) {
        assert.notEqual(result.status, 0, `accepted ${JSON.stringify(value)}: ${result.stdout}`);
        assert.match(result.stderr, /STOP: .*ZSAT_NODE_STAKE_TXID/, JSON.stringify(value));
      } else {
        assert.equal(result.status, 0, `${JSON.stringify(value)}: ${result.stderr}`);
        assert.equal(result.stdout, `LINE[${expected}]\n`, JSON.stringify(value));
      }
    }
    // Anything else the node might read differently stops the run instead of being guessed at or dropped.
    for (const text of [
      `ZSAT_NODE_STAKE_TXID=${a}\r\n`,
      `ZSAT_NODE_STAKE_TXID= ${a}\n`,
      `ZSAT_NODE_STAKE_TXID="${a}\n`,
      `ZSAT_NODE_STAKE_TXID=${a}\nZSAT_NODE_STAKE_TXID=${b}\n`,
      `  ZSAT_NODE_STAKE_TXID=${a}\n`,
      `ZSAT_NODE_STAKE_TXID =${a}\n`,
    ]) {
      await writeFile(envFile, text);
      const result = servedStakesLine(server);
      assert.notEqual(result.status, 0, JSON.stringify(text));
      assert.match(result.stderr, /STOP: .*ZSAT_NODE_STAKE_TXID/, JSON.stringify(text));
    }
    // No line, a commented line, or no node.env at all: nothing to keep.
    for (const text of ["ZSAT_NETWORK=signet\n", `# ZSAT_NODE_STAKE_TXID=${a}\n`]) {
      await writeFile(envFile, text);
      assert.equal(servedStakesLine(server).stdout, "LINE[]\n", JSON.stringify(text));
    }
    await rm(envFile);
    assert.equal(servedStakesLine(server).stdout, "LINE[]\n");
  });
});

// Fable review 18 M-3: NODE_KEY_REPLACE=1 checks the code before the old key moves, and a failed import or generate
// puts the old key back.
test("NODE_KEY_REPLACE=1 keeps the old key in place when the new key cannot be made", async () => {
  await withServer(async (server) => {
    const fakeApp = join(server.root, "fake-app");
    await mkdir(join(fakeApp, "e2e1", "node-api"), { recursive: true });
    await writeFile(
      join(fakeApp, "e2e1", "node-api", "node-sign-key.mjs"),
      [
        '// "import" is supported by this fake tool; FAKE_FAIL names the command that fails.',
        "const command = process.argv[2];",
        "if (command === process.env.FAKE_FAIL) { console.error('ERROR fake'); process.exit(1); }",
        `if (command === "inspect") console.log("2 ${vector.publicKeyHex}");`,
        `else console.log(${JSON.stringify(vector.publicKeyHex)});`,
        "",
      ].join("\n"),
    );
    for (const [fail, env] of [
      ["inspect", { NODE_KEY_FILE: "code" }],
      ["import", { NODE_KEY_FILE: "code" }],
      ["generate", { NODE_KEY_SOURCE: "random" }],
    ]) {
      await writeFile(server.key, `${otherVector.secretHex}\n`, { mode: 0o600 });
      const extra = { NODE_KEY_REPLACE: "1", FAKE_FAIL: fail, ...env };
      if (extra.NODE_KEY_FILE) extra.NODE_KEY_FILE = await codeFile(server, SECRET_FILE_TEXT);
      const result = runSetup({ ...server, app: fakeApp }, extra);
      assert.notEqual(result.status, 0, `${fail}: ${result.output}`);
      assert.equal(await readFile(server.key, "utf8"), `${otherVector.secretHex}\n`, fail);
      assert.deepEqual(await readdir(server.state), ["node-sign.key"], fail);
      if (fail === "inspect") assert.doesNotMatch(result.output, /old node signing key/);
      else assert.match(result.output, /old node signing key restored to /, fail);
      assert.doesNotMatch(result.output, new RegExp(vector.activationCode, "i"), fail);
    }
  });
});

// Fable review 18 M-4: install.sh runs `cd /` before the import; a relative NODE_KEY_FILE is still the file deleted,
// and a file that cannot be deleted is reported loudly instead of being left behind quietly.
test("a relative NODE_KEY_FILE is deleted after cd /, and a failed delete is reported", async () => {
  await withServer(async (server) => {
    const path = await codeFile(server, SECRET_FILE_TEXT);
    const relative = path.slice(server.root.length + 1);
    const result = runSetup(server, { NODE_KEY_FILE: relative, CD_BEFORE_INSTALL: "/" }, { cwd: server.root });
    assert.equal(result.status, 0, result.output);
    await assert.rejects(lstat(path), { code: "ENOENT" });
    assert.match(result.output, /activation code file \/.* deleted/);
  });
  await withServer(async (server) => {
    const locked = join(server.root, "locked");
    await mkdir(locked, { mode: 0o700 });
    const path = join(locked, "code.txt");
    await writeFile(path, SECRET_FILE_TEXT, { mode: 0o600 });
    await chmod(locked, 0o500);
    try {
      const result = runSetup(server, { NODE_KEY_FILE: path });
      assert.equal(result.status, 0, result.output);
      assert.equal((await stat(path)).isFile(), true);
      assert.match(result.output, /WARNING: the activation code file .* could not be deleted/);
      assert.doesNotMatch(result.output, new RegExp(vector.activationCode, "i"));
    } finally {
      await chmod(locked, 0o700);
    }
  });
});

// Fable review 18 L-7: pasting the whole downloaded file (a # comment line, then the code) or pressing Enter is not a
// failed attempt; five refused codes still stop, and so do the end of input and endless blank or comment lines.
test("blank and # lines pasted on the terminal are not counted as attempts", async () => {
  await withServer(async (server) => {
    const terminal = join(server.root, "terminal-input");
    const prompts = join(server.root, "terminal-output");
    await writeFile(terminal, SECRET_FILE_TEXT);
    const pasted = runSetup(server, { NODE_KEY_TTY: terminal, NODE_KEY_TTY_OUT: prompts });
    assert.equal(pasted.status, 0, pasted.output);
    assert.doesNotMatch(pasted.output, /not accepted|nothing pasted/);
    assert.equal((await readFile(prompts, "utf8")).match(/Paste the node activation code/g).length, 1);
    assert.deepEqual(pasted.resultLine, { origin: "wallet-v1", index: "2", pubkey: vector.publicKeyHex });
    await rm(server.key);
    await writeFile(terminal, `bad1\n\n# c\nbad2\n   \nbad3\n#\nbad4\n\n${vector.activationCode}\n`);
    const fourBad = runSetup(server, { NODE_KEY_TTY: terminal, NODE_KEY_TTY_OUT: prompts });
    assert.equal(fourBad.status, 0, fourBad.output);
    assert.match(fourBad.stdout, /attempt 4 of 5/);
    await rm(server.key);
    await writeFile(terminal, "bad1\n\nbad2\n# c\nbad3\n\nbad4\n\nbad5\n" + vector.activationCode + "\n");
    const fiveBad = runSetup(server, { NODE_KEY_TTY: terminal, NODE_KEY_TTY_OUT: prompts });
    assert.notEqual(fiveBad.status, 0);
    assert.match(fiveBad.stderr, /after 5 attempts/);
    for (const [text, message] of [
      ["\n\n", /end of input/],
      ["# a\n".repeat(21), /after 20 blank or comment lines/],
    ]) {
      await writeFile(terminal, text);
      const stopped = runSetup(server, { NODE_KEY_TTY: terminal, NODE_KEY_TTY_OUT: prompts });
      assert.notEqual(stopped.status, 0, JSON.stringify(text));
      assert.match(stopped.stderr, message);
      await assert.rejects(lstat(server.key), { code: "ENOENT" });
    }
  });
});

test("what would stop the key step is found by the check, before the node is stopped", async () => {
  await withServer(async (server) => {
    await writeFile(server.key, "not a key", { mode: 0o600 });
    const damaged = runSetup(server);
    assert.equal(damaged.status, 1);
    assert.match(damaged.stderr, /could not read the node signing key/);
    assert.doesNotMatch(damaged.stdout, /CHECKED/);
  });
  await withServer(async (server) => {
    const codeFile = join(server.root, "code.txt");
    await writeFile(codeFile, `${vector.activationCode}\n`, { mode: 0o600 });
    const tool = join(server.root, "app/e2e1/node-api");
    await mkdir(tool, { recursive: true });
    server.app = join(server.root, "app");
    for (const [source, reason] of [
      ["process.exit(1);", /cannot import a node activation code/],
      ['const commands = ["import"]; process.exit(commands.length);', /not accepted by the validator tool/],
    ]) {
      await writeFile(join(tool, "node-sign-key.mjs"), source);
      const refused = runSetup(server, { NODE_KEY_FILE: codeFile });
      assert.equal(refused.status, 1);
      assert.match(refused.stderr, reason);
      assert.doesNotMatch(refused.stdout, /CHECKED/);
      assert.doesNotMatch(refused.stdout + refused.stderr, new RegExp(vector.activationCode));
    }
  });
});
