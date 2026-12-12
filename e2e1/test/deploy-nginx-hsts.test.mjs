// deploy/vps/server/install.sh: the HSTS setting and the nginx site it writes. The setting block (between
// "# HSTS begin" and "# HSTS end") and the site heredocs are cut from the script and run with bash against stub
// values; nothing here touches a server, /etc or nginx itself.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const INSTALL = readFileSync(resolve(import.meta.dirname, "../../deploy/vps/server/install.sh"), "utf8");
const DEPLOY = readFileSync(resolve(import.meta.dirname, "../../deploy/vps/deploy.sh"), "utf8");

function between(text, start, end) {
  const from = text.indexOf(start);
  assert.notEqual(from, -1, `install.sh has no "${start}"`);
  const to = text.indexOf(end, from + start.length);
  assert.notEqual(to, -1, `install.sh has no "${end}" after "${start}"`);
  return text.slice(from, to + end.length);
}

const SETTING_BLOCK = between(INSTALL, "# HSTS begin", "# HSTS end");
const SITE_BLOCK = between(
  INSTALL,
  "{\ncat <<EOF\n# Managed by Zerosats install.sh. No access log",
  "} > /etc/nginx/sites-available/zsat",
).replace(/ > \/etc\/nginx\/sites-available\/zsat$/, "");

function runBash(script, env) {
  const result = spawnSync("bash", ["-c", script], { encoding: "utf8", env: { PATH: process.env.PATH, ...env } });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

const PRELUDE = `set -euo pipefail\ndie() { printf 'STOP: %s\\n' "$1" >&2; exit 1; }\n`;

function hstsHeader(env) {
  return runBash(`${PRELUDE}${SETTING_BLOCK}\nprintf '%s' "$HSTS_HEADER"`, env);
}

function renderSite(role, env = {}) {
  const stubs = {
    ROLE: role,
    ACME_ROOT: "/var/www/acme",
    ETC: "/etc/zsat",
    WEB_ROOT: "/var/www/zsat",
    CSP: "default-src 'self'",
    API_PUBLIC_PORT: "8443",
    API_LOCAL_PORT: "8080",
  };
  const result = runBash(`${PRELUDE}${SETTING_BLOCK}\n${SITE_BLOCK}`, { ...stubs, ...env });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

// Each top-level server block of the rendered site, keyed by its first listen port.
function serverBlocks(config) {
  const blocks = {};
  for (const match of config.matchAll(/^server \{\n([\s\S]*?)^\}$/gm)) {
    const port = match[1].match(/listen (\d+)/)[1];
    blocks[port] = match[1];
  }
  return blocks;
}

const HSTS_DAY = 'add_header Strict-Transport-Security "max-age=86400" always;';

test("HSTS_MAX_AGE: unset is one day, 0 or empty sends nothing, other values are whole seconds", () => {
  assert.equal(hstsHeader({}).stdout, HSTS_DAY);
  assert.equal(
    hstsHeader({ HSTS_MAX_AGE: "3600" }).stdout,
    'add_header Strict-Transport-Security "max-age=3600" always;',
  );
  assert.equal(hstsHeader({ HSTS_MAX_AGE: "0086400" }).stdout, HSTS_DAY);
  for (const off of ["", "0", "000"]) assert.equal(hstsHeader({ HSTS_MAX_AGE: off }).stdout, "", `HSTS_MAX_AGE=${off}`);
  for (const bad of ["1d", "-1", "86400; preload", "1e9", "1234567890"]) {
    const result = hstsHeader({ HSTS_MAX_AGE: bad });
    assert.notEqual(result.status, 0, `HSTS_MAX_AGE=${bad} must stop the install`);
    assert.match(result.stderr, /STOP: HSTS_MAX_AGE must be whole seconds/);
  }
});

test("official site: HSTS on the 443 website block only, inherited by every location", () => {
  const blocks = serverBlocks(renderSite("official"));
  assert.deepEqual(Object.keys(blocks).sort(), ["443", "80", "8443"]);
  assert.equal(blocks["443"].split(HSTS_DAY).length - 1, 1);
  assert.doesNotMatch(blocks["443"], /includeSubDomains|preload/);
  // nginx inherits server-level add_header only into locations that have none of their own.
  for (const line of blocks["443"].split("\n").filter((row) => row.trim().startsWith("location"))) {
    assert.doesNotMatch(line, /add_header/, `443 location must not override the server headers: ${line}`);
  }
  assert.doesNotMatch(blocks["80"], /Strict-Transport-Security/);
  assert.match(blocks["80"], /location \^~ \/\.well-known\/acme-challenge\/ \{ root \/var\/www\/acme;/);
  assert.match(blocks["80"], /return 301 https:\/\/\$host\$request_uri;/);
  assert.doesNotMatch(blocks["8443"], /Strict-Transport-Security/);
});

test("official site with HSTS_MAX_AGE=0: no header anywhere, other headers unchanged", () => {
  const config = renderSite("official", { HSTS_MAX_AGE: "0" });
  assert.doesNotMatch(config, /Strict-Transport-Security/);
  assert.match(serverBlocks(config)["443"], /add_header Referrer-Policy no-referrer always;/);
});

test("node-only server: no website block and no HSTS", () => {
  const config = renderSite("node");
  assert.deepEqual(Object.keys(serverBlocks(config)).sort(), ["80", "8443"]);
  assert.doesNotMatch(config, /Strict-Transport-Security/);
});

test("HSTS_MAX_AGE is stored in deploy.conf and passed on by deploy.sh", () => {
  assert.match(INSTALL, /^SETTING_KEYS="[^"]*\bHSTS_MAX_AGE\b[^"]*"$/m);
  assert.match(DEPLOY, /for key in [^;]*\bHSTS_MAX_AGE\b/);
});
