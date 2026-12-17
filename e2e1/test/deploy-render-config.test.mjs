// deploy/vps: the network-dependent part of the server installer (server/render-config.sh) and deploy.sh, run with bash
// against temporary directories and a fake ssh. Nothing here contacts a server.
// fixtures/deploy-signet-config.json holds the files install.sh wrote at 782fed7d6, which both signet servers run.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { NETWORK_MINT_PARAMETERS, NETWORK_PROOF_KEY_SET } from "../../packages/zsat-core/src/params/consensus.mjs";
import { GENESIS_PARAMETER_HASHES } from "../../packages/zsat-core/src/params/upgrade-rule-hashes.mjs";
import { proofFilesDir } from "../src/proof-key-files.mjs";
import signetCases from "../fixtures/deploy-signet-config.json" with { type: "json" };

const CHECKOUT = resolve(import.meta.dirname, "../..");
const RENDER = join(CHECKOUT, "deploy/vps/server/render-config.sh");
const DEPLOY = join(CHECKOUT, "deploy/vps/deploy.sh");
const INSTALL = await readFile(join(CHECKOUT, "deploy/vps/server/install.sh"), "utf8");
const HOT_SCRIPT = `5120${"7a".repeat(32)}`;

async function temporaryDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), "zsv-deploy-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function bash(script, env = {}) {
  return spawnSync(
    "bash",
    ["-c", `set -euo pipefail\ndie() { printf 'STOP: %s\\n' "$1" >&2; exit 1; }\n. "$RENDER"\n${script}`],
    { encoding: "utf8", env: { PATH: process.env.PATH, RENDER, ...env } },
  );
}

function output(script, env) {
  const result = bash(script, env);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function refused(script, env, message) {
  const result = bash(script, env);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, message);
}

async function rendered(t, network, settings) {
  const etc = await temporaryDirectory(t);
  await writeFile(join(etc, "bitcoind-rpcauth.line"), "rpcauth=zsatnode:salt$hash\n");
  const env = {
    NETWORK: network,
    APP: "/opt/zsat",
    VENV: "/opt/zsat-venv",
    STATE: "/var/lib/zsat",
    ETC: etc,
    CREDENTIALS: "/etc/zsat/bitcoind-rpc.credentials",
    API_LOCAL_PORT: "8080",
    HOT_WALLET: "zsat-hot",
    CLIENT_ADDRESS_SUPPORTED: "1",
    RELAY_SUPPORTED: "1",
    DIGEST_SUPPORTED: "1",
    PRESIGN_SUPPORTED: "1",
    HAND_SET_LINES: "",
    PREVIOUS_PUBLIC_API_LINE: "",
    PREVIOUS_UPGRADE_SIGNAL_LINE: "",
    PREVIOUS_SERVED_STAKES_LINE: "",
    ...settings,
  };
  const prepare = `network_profile "$NETWORK"; network_settings;
RPC_URL="http://127.0.0.1:$RPC_PORT/wallet/zsat-relay"`;
  const render = (name) => output(`${prepare}; ${name}`, env).replaceAll(etc, "/etc/zsat");
  return {
    bitcoinConf: render("render_bitcoin_conf"),
    bitcoindUnit: render("render_bitcoind_unit"),
    nodeEnv: render("render_node_env"),
    nodeUnit: render("render_node_unit"),
  };
}

for (const { name, settings, files } of signetCases) {
  test(`signet files are byte for byte those of the running servers: ${name}`, async (t) => {
    const now = await rendered(t, "signet", settings);
    assert.equal(now.bitcoinConf, files["bitcoin.conf"]);
    assert.equal(now.bitcoindUnit, files["bitcoind-signet.service"]);
    assert.equal(now.nodeEnv, files["node.env"]);
    assert.equal(now.nodeUnit, files["zsat-node.service"]);
  });
}

test("mainnet files: full chain, its own unit and port, origin index on disk, relay off", async (t) => {
  const files = await rendered(t, "mainnet", { ROLE: "node", TOR_MODE: "all", NODE_PAYOUT_SCRIPT: HOT_SCRIPT });
  assert.doesNotMatch(Object.values(files).join("\n"), /signet/);
  assert.match(files.bitcoinConf, /^prune=0$/m);
  assert.doesNotMatch(files.bitcoinConf, /^fallbackfee=/m);
  assert.match(files.bitcoinConf, /^\[main\]\nrpcbind=127\.0\.0\.1\nrpcallowip=127\.0\.0\.1\nrpcport=8332$/m);
  assert.match(files.bitcoindUnit, /-datadir=\/var\/lib\/bitcoind-mainnet /);
  assert.match(files.nodeUnit, /^Requires=bitcoind-mainnet\.service$/m);
  for (const line of [
    "ZSAT_NETWORK=mainnet",
    "ZSAT_CONFIG=/opt/zsat/e2e1/config.mainnet.json",
    "ZSAT_BITCOIND_RPC_URL=http://127.0.0.1:8332/wallet/zsat-relay",
    "ZSAT_ORIGIN_INDEX_FILE=/var/lib/zsat/origin-index.sqlite",
    "ZSAT_RELAY_ENABLED=false",
    "ZSAT_RELAY_CARRIER_KEY_FILE=/var/lib/zsat/relay-carrier.key",
    "ZSAT_RELAY_CARRIER_INDEX_FILE=/var/lib/zsat/relay-carrier-index.json",
    "ZSAT_NODE_SIGN_KEY_FILE=/var/lib/zsat/node-sign.key",
  ]) {
    assert.ok(files.nodeEnv.split("\n").includes(line), line);
  }
  assert.doesNotMatch(files.nodeEnv, /ZSAT_RELAY_(QUOTES_FILE|NODE_PAYOUT)/);
});

test("rehearsal files: bitcoind is the signet one, the node gets mainnet's settings", async (t) => {
  const settings = { ROLE: "node", TOR_MODE: "all", NODE_PAYOUT_SCRIPT: HOT_SCRIPT };
  const signet = await rendered(t, "signet", settings);
  const mainnet = await rendered(t, "mainnet", settings);
  const files = await rendered(t, "rehearsal", settings);
  assert.equal(files.bitcoinConf, signet.bitcoinConf);
  assert.match(files.bitcoinConf, /^signet=1$/m);
  assert.match(files.bitcoinConf, /^\[signet\]$/m);
  assert.match(files.bitcoindUnit, /^Description=Bitcoin Core \(signet\) for the Zerosats rehearsal$/m);
  assert.match(files.bitcoindUnit, /-datadir=\/var\/lib\/bitcoind-signet /);
  assert.match(files.nodeUnit, /^Description=.*\(rehearsal\)$/m);
  assert.match(files.nodeUnit, /^Requires=bitcoind-signet\.service$/m);
  assert.equal(
    files.nodeEnv,
    mainnet.nodeEnv
      .replace("ZSAT_NETWORK=mainnet", "ZSAT_NETWORK=rehearsal")
      .replace("config.mainnet.json", "config.rehearsal.json")
      .replace("127.0.0.1:8332", "127.0.0.1:38332"),
  );
});

test("a reinstall keeps the settings an operator added to node.env and rewrites the managed ones", async (t) => {
  const directory = await temporaryDirectory(t);
  const added = [
    "ZSAT_RELAY_LOSS_BUDGET_SATS=150000",
    "ZSAT_RELAY_MAX_OUTSTANDING_SATS=90000",
    "ZSAT_DIGEST_EMERGENCY_MAX_FEE_RATE_SAT_VB=200",
  ];
  const oldEnv = signetCases[2].files["node.env"];
  const path = join(directory, "node.env");
  await writeFile(path, `${oldEnv}# a comment\n${added.join("\n")}\nZSAT_START_HEIGHT=1\nOTHER=1\n`);
  assert.equal(output(`hand_set_node_settings "$1"`.replace("$1", path)), `${added.join("\n")}\n`);
  await writeFile(path, oldEnv);
  assert.equal(output(`hand_set_node_settings "${path}"`), "");
  assert.equal(output(`hand_set_node_settings "${directory}/missing"`), "");
  const files = await rendered(t, "signet", { ...signetCases[0].settings, HAND_SET_LINES: added.join("\n") });
  assert.equal(files.nodeEnv, `${signetCases[0].files["node.env"]}${added.join("\n")}\n`);
  assert.match(INSTALL, /^HAND_SET_LINES="\$\(hand_set_node_settings "\$ETC\/node\.env"\)"$/m);
});

test("every setting the installer writes is managed, so none is written twice", async (t) => {
  const files = await rendered(t, "signet", signetCases[2].settings);
  for (const [, name] of files.nodeEnv.matchAll(/^(ZSAT_[A-Z0-9_]+)=/gm)) {
    output(`[[ "$MANAGED_NODE_SETTINGS" == *" ${name} "* ]] || die "${name}"`);
  }
});

test("a server never changes network; without a setting it is signet", async (t) => {
  const directory = await temporaryDirectory(t);
  const choose = `choose_network "$SETTINGS" "\${REQUESTED:-}"; printf '%s' "$NETWORK"`;
  const SETTINGS = join(directory, "deploy.conf");
  assert.equal(output(choose, { SETTINGS }), "signet");
  assert.equal(output(choose, { SETTINGS, REQUESTED: "mainnet" }), "mainnet");
  refused(choose, { SETTINGS, REQUESTED: "testnet" }, /NETWORK must be signet, rehearsal or mainnet/);
  await writeFile(SETTINGS, "ROLE=node\n"); // written by an installer from before NETWORK
  assert.equal(output(choose, { SETTINGS }), "signet");
  refused(choose, { SETTINGS, REQUESTED: "mainnet" }, /installed for signet/);
  await writeFile(SETTINGS, "ROLE=node\nNETWORK=mainnet\n");
  assert.equal(output(choose, { SETTINGS }), "mainnet");
  refused(choose, { SETTINGS, REQUESTED: "signet" }, /installed for mainnet/);
  refused(choose, { SETTINGS, REQUESTED: "rehearsal" }, /installed for mainnet/);
  await writeFile(SETTINGS, "ROLE=node\nNETWORK=rehearsal\n");
  assert.equal(output(choose, { SETTINGS }), "rehearsal");
  refused(choose, { SETTINGS, REQUESTED: "signet" }, /installed for rehearsal/);
});

test("mainnet refuses the relay and a missing origin index", () => {
  const settings = `network_profile "$NETWORK"; network_settings; printf '%s %s' "$ORIGIN_INDEX" "$RELAY_MODE"`;
  assert.equal(output(settings, { NETWORK: "signet" }), "off on");
  assert.equal(output(settings, { NETWORK: "signet", ORIGIN_INDEX: "on", RELAY: "off" }), "on off");
  assert.equal(output(settings, { NETWORK: "mainnet" }), "on off");
  refused(settings, { NETWORK: "mainnet", ORIGIN_INDEX: "off" }, /does not start without the on-disk origin index/);
  refused(settings, { NETWORK: "mainnet", RELAY: "on" }, /mainnet launches with the relay off/);
  assert.equal(output(settings, { NETWORK: "rehearsal" }), "on off");
  refused(settings, { NETWORK: "rehearsal", ORIGIN_INDEX: "off" }, /a rehearsal node does not start without/);
  refused(settings, { NETWORK: "rehearsal", RELAY: "on" }, /rehearsal launches with the relay off/);
});

// install.sh's own lines for Bitcoin Core, with the download tools and systemctl replaced: the choice of the version,
// the download and the restart. `bitcoind` is the first line the installed one prints, `saved` the version an older
// installer left in deploy.conf and `given` the BITCOIN_VERSION of this run.
function installLines(from, to) {
  assert.equal(INSTALL.split(from).length, 2, from);
  const start = INSTALL.indexOf(from);
  const end = INSTALL.indexOf(to, start);
  assert.ok(end > start, to);
  return INSTALL.slice(start, end);
}
const CORE_STEP = installLines('if [[ "$(installed_bitcoin_version)" ==', "id bitcoind ");
const CORE_RESTART = installLines("if [[ $CONF_CHANGED == 1 ]] ||", "for _ in ");
const CORE_VERSIONS = installLines('note "bitcoind $(bitcoind_versions)"', "\nstep ");
const CORE_SUMMARY = installLines('note "bitcoind:       ', 'note "Zerosats node:');
const CORE_TARBALL = (version) =>
  `https://bitcoincore.org/bin/bitcoin-core-${version}/bitcoin-${version}-x86_64-linux-gnu.tar.gz`;

async function bitcoinCoreStep(t, options) {
  const { network = "signet", bitcoind, saved = "", given = "", sha256 = "" } = options;
  const { canDownload = true, isConfChanged = false, isActive = true, running = "32.1.0" } = options;
  const directory = await temporaryDirectory(t);
  const program = join(directory, "bitcoind");
  if (bitcoind !== undefined) {
    await writeFile(program, `#!/bin/sh\necho '${bitcoind}'\necho 'Copyright (C)'\n`);
    await chmod(program, 0o755);
  }
  const log = join(directory, "log");
  await writeFile(log, "");
  const result = bash(
    `log() { echo "$*" >>"${log}"; }
note() { echo "$1"; }
curl() { log "\${@: -1}"; return ${canDownload ? 0 : 22}; }
sha256sum() { echo "$TARBALL: OK"; }
git() { :; }
gpg() { case "$*" in *--verify*) for _ in 1 2 3; do echo "[GNUPG:] GOODSIG"; done ;; esac; }
tar() { :; }
install() { if [[ "$2" == 0755 ]]; then log "replaced"; else mkdir -p "\${@: -1}"; fi; }
systemctl() { if [[ "$1" == is-active ]]; then return ${isActive ? 0 : 3}; fi; log "systemctl $*"; }
cli() { [[ "$1" == getnetworkinfo ]] && echo "$RUNNING"; }
network_profile "$NETWORK"; PINNED_BITCOIN_SHA256="$SHA256"
bitcoin_version_check "$GIVEN"
${CORE_STEP}${CORE_RESTART}${CORE_VERSIONS}${CORE_SUMMARY}echo "version $BITCOIN_VERSION"`,
    {
      NETWORK: network,
      BITCOIND: program,
      SHA256: sha256,
      GIVEN: given,
      BITCOIN_VERSION: saved,
      CONF_CHANGED: isConfChanged ? "1" : "0",
      RUNNING: running && JSON.stringify({ version: 1, subversion: `/Satoshi:${running}/`, localservicesnames: [] }),
      BLOCKS: "7",
      HEADERS: "8",
      TOR_MODE: "off",
      MIN_GOOD_SIGNATURES: "3",
      TMPDIR: directory,
    },
  );
  return { ...result, log: (await readFile(log, "utf8")).split("\n").filter(Boolean) };
}

const printed = (version) => `Bitcoin Core daemon version v${version} bitcoind`;
const PIN = "ab".repeat(32);

test("a new server gets the pinned Bitcoin Core, not the newest one listed", async (t) => {
  for (const network of [{ network: "signet" }, { network: "rehearsal" }, { network: "mainnet", sha256: PIN }]) {
    const step = await bitcoinCoreStep(t, { ...network, isActive: false });
    assert.equal(step.status, 0, step.stderr);
    assert.match(step.stdout, /version 32\.1$/m);
    assert.deepEqual([step.log[0], step.log.at(-2)], [CORE_TARBALL("32.1"), "replaced"]);
    assert.match(step.log.at(-1), /^systemctl restart bitcoind-(signet|mainnet)$/);
  }
  // Nothing reads the directory listing any more, and a version is not carried over to later runs.
  assert.doesNotMatch(INSTALL, /bitcoincore\.org\/bin\/(?!bitcoin-core-\$)/);
  assert.doesNotMatch(INSTALL.match(/^SETTING_KEYS=.*$/m)[0], /BITCOIN_VERSION/);
  assert.match(INSTALL, /^for key in \$SETTING_KEYS RELAY BITCOIN_VERSION; do\n.*CLI_SET\[\$key\]=/m);
  assert.match(INSTALL, /^bitcoin_version_check "\$\{CLI_SET\[BITCOIN_VERSION\]-\}"/m);
});

test("an installed Bitcoin Core stays as it is unless this run names a version", async (t) => {
  const kept = [
    ["32.1.0", "32.1"],
    ["31.0.0", "31.0"],
    ["30.2.1", "30.2.1"],
    ["33.0", "33.0"],
  ];
  for (const [prints, version] of kept) {
    for (const saved of ["", "32.1", "32.2"]) {
      const step = await bitcoinCoreStep(t, { bitcoind: printed(prints), saved, canDownload: false });
      assert.equal(step.status, 0, step.stderr);
      assert.deepEqual(step.log, [], "nothing is downloaded, replaced or restarted");
      assert.match(step.stdout, new RegExp(`^version ${version.replaceAll(".", "\\.")}$`, "m"));
      assert.equal(/kept as it is; a new server gets v32\.1/.test(step.stdout), version !== "32.1");
    }
  }
  const mainnet = await bitcoinCoreStep(t, { network: "mainnet", sha256: PIN, bitcoind: printed("31.0.0") });
  assert.deepEqual([mainnet.status, mainnet.log], [0, []]);

  const named = await bitcoinCoreStep(t, { bitcoind: printed("32.1.0"), given: "32.2" });
  assert.deepEqual(named.log, [
    CORE_TARBALL("32.2"),
    "https://bitcoincore.org/bin/bitcoin-core-32.2/SHA256SUMS",
    "https://bitcoincore.org/bin/bitcoin-core-32.2/SHA256SUMS.asc",
    "replaced",
  ]);
  // The tarball is named without the last zero.
  const zero = await bitcoinCoreStep(t, { bitcoind: printed("31.0.0"), given: "32.1.0" });
  assert.equal(zero.log[0], CORE_TARBALL("32.1"));
  const changed = await bitcoinCoreStep(t, { bitcoind: printed("32.1.0"), given: "32.2", isConfChanged: true });
  assert.equal(changed.log.at(-1), "systemctl restart bitcoind-signet");
  // As on 2026-12-14: the directory is listed, its files are not there yet.
  const missing = await bitcoinCoreStep(t, { bitcoind: printed("32.1.0"), given: "32.2", canDownload: false });
  assert.deepEqual([missing.status, missing.log], [22, [CORE_TARBALL("32.2")]]);
});

test("the output tells the bitcoind that runs from a newer one that is only installed", async (t) => {
  const both =
    /bitcoind:? +v32\.1 is running, v32\.2 is installed\. Change over with: sudo systemctl restart bitcoind-signet/g;
  // In the run that replaced it and, as nothing restarted it, in the next one: at its step and in the summary.
  for (const options of [{ bitcoind: printed("32.1.0"), given: "32.2" }, { bitcoind: printed("32.2.0") }]) {
    const step = await bitcoinCoreStep(t, { ...options, running: "32.1.0" });
    assert.equal(step.stdout.match(both)?.length, 2, step.stdout);
  }
  const after = await bitcoinCoreStep(t, { bitcoind: printed("32.2.0"), running: "32.2.0(a comment)" });
  assert.equal(after.stdout.match(/bitcoind:? +v32\.2$/gm)?.length, 2, after.stdout);
  const silent = await bitcoinCoreStep(t, { bitcoind: printed("32.1.0"), running: "" });
  assert.equal(silent.status, 0, silent.stderr);
  assert.match(silent.stdout, /v\? is running, v32\.1 is installed/);
});

test("a Bitcoin Core version that cannot be told, is no release or is not mainnet's stops the run", async (t) => {
  const refusals = [
    [{ bitcoind: "Segmentation fault" }, /cannot tell which version the installed bitcoind is/],
    [{ bitcoind: printed("32.1.0rc1") }, /cannot tell which version/],
    [{ given: "latest" }, /BITCOIN_VERSION latest is not a release such as 32\.1/],
    [{ given: "32.1/../x" }, /is not a release/],
    [{ network: "mainnet" }, /the sha256 of Bitcoin Core 32\.1 is not pinned yet/],
    [{ network: "mainnet", sha256: PIN, given: "31.0" }, /mainnet installs the pinned 32\.1/],
  ];
  for (const [options, message] of refusals) {
    const step = await bitcoinCoreStep(t, options);
    assert.deepEqual([step.status, step.log], [1, []]);
    assert.match(step.stderr, message);
  }
  const replaced = await bitcoinCoreStep(t, { bitcoind: "Segmentation fault", given: "32.1" });
  assert.deepEqual([replaced.status, replaced.log.at(-1)], [0, "replaced"]);
});

const hasJq = spawnSync("jq", ["--version"]).status === 0;
test("mainnet needs a filled-in config and this server's hot wallet in it", { skip: !hasJq && "no jq" }, async (t) => {
  const directory = await temporaryDirectory(t);
  const config = join(directory, "config.mainnet.json");
  const check = `network_profile "$NETWORK"; node_config_check "${config}"`;
  const mainnet = { NETWORK: "mainnet" };
  await cp(join(CHECKOUT, "e2e1/config.mainnet.template.json"), config);
  refused(check, mainnet, /has no voucher_hot_payout_script/);
  await cp(join(CHECKOUT, "e2e1/config.signet.json"), config);
  refused(check, mainnet, /is for 'signet', not mainnet/);
  const template = JSON.parse(await readFile(join(CHECKOUT, "e2e1/config.mainnet.template.json"), "utf8"));
  const filled = JSON.stringify(template).replace(
    '"voucher_hot_payout_script":""',
    `"voucher_hot_payout_script":"${HOT_SCRIPT}"`,
  );
  await writeFile(config, filled);
  output(check, mainnet);

  const hot = `network_profile "$NETWORK"; hot_wallet_check "${HOT_SCRIPT}" "$OWN" "\${SPENDABLE:-true}"`;
  output(hot, { ...mainnet, OWN: HOT_SCRIPT });
  refused(hot, { ...mainnet, OWN: `5120${"00".repeat(32)}` }, /is not the voucher hot wallet of config\.mainnet\.json/);
  output(hot, { NETWORK: "signet", OWN: `5120${"00".repeat(32)}` });

  const rehearsal = { NETWORK: "rehearsal" };
  refused(check, rehearsal, /is for 'mainnet', not rehearsal/);
  const own = JSON.parse(await readFile(join(CHECKOUT, "e2e1/config.rehearsal.json"), "utf8"));
  await writeFile(config, JSON.stringify({ ...own, mint: { ...own.mint, voucher_hot_payout_script: "" } }));
  refused(check, rehearsal, /has no voucher_hot_payout_script/);
  await writeFile(config, JSON.stringify(own));
  output(check, rehearsal);
  refused(
    hot,
    { ...rehearsal, OWN: `5120${"00".repeat(32)}` },
    /is not the voucher hot wallet of config\.rehearsal\.json/,
  );
  // The right address written down next to a wallet that cannot spend from it.
  for (const network of [mainnet, rehearsal]) {
    refused(
      hot,
      { ...network, OWN: HOT_SCRIPT, SPENDABLE: "false" },
      /does not hold the key of the voucher hot address/,
    );
  }
  output(hot, { NETWORK: "signet", OWN: HOT_SCRIPT, SPENDABLE: "false" });
});

// install.sh's own lines for the hot wallet, with the server's commands replaced: `cli` keeps a log of its calls and
// answers for a wallet whose address has script `walletScript` and that can spend from it or not. They run in this
// order: "installed" is the check of an installed server, "wallets" signet's set-up, "node" the check of a new server.
const INSTALLER = await readFile(join(CHECKOUT, "deploy/vps/server/install.sh"), "utf8");
const RENDER_TEXT = await readFile(RENDER, "utf8");
const DEPLOY_TEXT = await readFile(join(CHECKOUT, "deploy/vps/deploy.sh"), "utf8");
const PHASE_TWO_CHECK = `  PHASE_TWO_HEIGHT="$(phase_two_height "$BUNDLE/validator")" || exit 1
  staged_hot_wallet "$BUNDLE/validator" "$PHASE_TWO_HEIGHT"
fi
`;
const HOT_LINES = {
  installed: `if [[ "$ROLE" == official && -e /etc/systemd/system/zsat-node.service ]] && mainnet_rules; then
${PHASE_TWO_CHECK}`,
  wallets: `if [[ "$ROLE" == official ]] && ! mainnet_rules; then set_up_hot_wallet "$BUNDLE/validator"; fi
`,
  node: `if [[ "$ROLE" == official ]] && mainnet_rules; then  # a new server has no node to ask before this
${PHASE_TWO_CHECK}`,
};

async function hotWalletSteps(t, options) {
  const { network, role = "official", height, walletScript = "", canSpend = true } = options;
  const { wallets = ["zsat-relay", "zsat-hot"], address = "the-address", isInstalled = true } = options;
  const directory = await temporaryDirectory(t);
  for (const path of ["etc", "validator/e2e1/scripts", "validator/packages/zsat-core/src"]) {
    await mkdir(join(directory, path), { recursive: true });
  }
  await writeFile(join(directory, "validator/e2e1/scripts/phase-two-height.mjs"), "");
  const configured = JSON.stringify({ mint: { voucher_hot_payout_script: HOT_SCRIPT } });
  await writeFile(join(directory, "validator/e2e1", `config.${network}.json`), configured);
  if (address) await writeFile(join(directory, "etc/voucher-hot.address"), address);
  if (isInstalled) await writeFile(join(directory, "zsat-node.service"), "");
  const log = join(directory, "log");
  await writeFile(log, "");
  const lines = Object.entries(HOT_LINES).map(([name, code]) => `echo "-- ${name}" >>"${log}"\n${code}`);
  const script = lines.join("").replace("/etc/systemd/system", directory);
  const result = bash(
    `network_profile "$NETWORK"; HOT_ADDRESS=""; HOT_SCRIPT=""
cli() { echo "$*" >>"${log}"
  case "$*" in
    listwalletdir) echo '${JSON.stringify({ wallets: wallets.map((name) => ({ name })) })}' ;;
    listwallets) echo '["zsat-relay"]' ;;
    *getnewaddress*) echo the-address ;;
    *getaddressinfo*) echo '{"scriptPubKey":"${walletScript}","ismine":${canSpend}}' ;;
    *getwalletinfo) echo '{"private_keys_enabled":true}' ;;
  esac; }
sudo() { echo "asks as $2" >>"${log}"; ${height === undefined ? "return 1" : `echo ${height}`}; }
${script}
echo "wallet=$HOT_WALLET address=$HOT_ADDRESS"`,
    { NETWORK: network, ROLE: role, HOT_WALLET: "zsat-hot", BUNDLE: directory, ETC: join(directory, "etc") },
  );
  return { ...result, log: (await readFile(log, "utf8")).trim().split("\n") };
}

const ADDRESS_INFO = "-rpcwallet=zsat-hot getaddressinfo the-address";
const LOADED = ["listwallets", "listwalletdir", "loadwallet zsat-hot true", ADDRESS_INFO];
const CHECKED = ["asks as nobody", "listwalletdir", ...LOADED, "-rpcwallet=zsat-hot getwalletinfo"];
const needsJq = { skip: !hasJq && "no jq" };

test("the hot wallet of an installed server is checked before any service is touched", () => {
  const at = (text) => {
    assert.equal(INSTALLER.split(text).length, 2, text);
    return INSTALLER.indexOf(text);
  };
  const firstTouch = INSTALLER.search(/^[^#\n]*(apt-get|systemctl|cli [a-z]+wallet|ufw )/m);
  assert.ok(at(HOT_LINES.installed) < firstTouch);
  assert.ok(at(HOT_LINES.wallets) < at('step "Node.js 22"'));
  assert.ok(at(HOT_LINES.node) > at('note "node $(/usr/local/bin/node -v)"'));
  assert.ok(at(HOT_LINES.node) < at("\nstop_node() {"));
});

test("the node is stopped only once the new version is built and checked", () => {
  const stop = INSTALLER.indexOf("\nstop_node\nOLD_VERSION_INTACT=0\nrm -rf");
  const started = INSTALLER.indexOf("systemctl restart zsat-node\n  NODE_DOWN=0\n");
  assert.ok(stop > 0 && started > stop);
  assert.equal(INSTALLER.split("systemctl stop zsat-node").length, 2);
  for (const step of [
    '"$KEY_CHECK" --network "$NETWORK" --build',
    "npm ci ",
    "chain extractor missing",
    'relay_index_check "$NEW_APP"',
    'node_key_check "$NEW_APP"',
    'then running_node_check "$NEW_APP"; fi',
    "web build has no Content-Security-Policy",
    "could not add the node API origins",
    'CHAIN="$(cli getblockchaininfo)"',
  ]) {
    const at = INSTALLER.indexOf(step);
    assert.ok(at > 0 && at < stop, step);
  }
  // What is left between the two. A new line here needs its row in the README (安装中途失败), or belongs above the stop.
  const reasons = INSTALLER.slice(stop, started).match(/die "[^"]*"/g);
  assert.deepEqual(reasons, [
    'die "python package embit is not importable for the node"',
    'die "node code does not load (missing dependency?)"',
    'die "$STATE must be owned by zsat with mode 700 (it holds the node and relay keys)"',
    'die "$STATE/node-sign.key must be owned by zsat with mode 600"',
  ]);
});

test("an installation that ends with the node stopped says so last", () => {
  const cleanup = INSTALLER.match(/^cleanup_build\(\) \{\n[^]*?\n\}$/m)[0];
  const run = (script) =>
    bash(`systemctl() { :; }; BUILD=""; BUILD_UNIT=x\n${cleanup}\ntrap cleanup_build EXIT\n${script}`);
  const down = run('NODE_DOWN=1; die "disk full"');
  assert.equal(down.status, 1);
  assert.match(down.stderr, /disk full[^]*the Zerosats node is stopped and was not started again/);
  for (const script of ['die "disk full"', 'NODE_DOWN=1; NODE_DOWN=0; die "disk full"']) {
    const running = run(script);
    assert.equal(running.status, 1);
    assert.doesNotMatch(running.stderr, /is stopped/);
  }
  assert.equal(run("NODE_DOWN=1; exit 0").status, 1, "also where the script went on to its end");
  assert.equal(run("NODE_DOWN=1; exit 143").status, 143);
  assert.match(INSTALLER, /NODE_DOWN=1; systemctl restart zsat-node\n {2}NODE_DOWN=0\nfi/);
});

test("an installation whose terminal goes away cleans up, and the next removes what a killed one left", async (t) => {
  const root = await temporaryDirectory(t);
  const left = join(root, "zsat-build.abcdefgh");
  const others = ["zsat-build", "zsat", "zsat-build.abc"].map((name) => join(root, name));
  for (const path of [left, ...others]) await mkdir(path);
  const start = INSTALLER.match(/^systemctl stop 'zsat-build[^]*?^trap 'exit 143' TERM$/m)[0].replaceAll("/opt", root);
  const run = (script) => bash(`systemctl() { echo "$*" >>"${root}/log"; }\n${start}\n${script}`);
  const unplugged = run('NODE_DOWN=1; echo "$BUILD" >"' + root + '/build"; exec >&- 2>&-; kill -HUP $$; sleep 5');
  assert.equal(unplugged.status, 129);
  assert.equal(existsSync(left), false);
  for (const path of others) assert.ok(existsSync(path), path);
  const build = (await readFile(join(root, "build"), "utf8")).trim();
  assert.match(build, /zsat-build\.\w{8}$/);
  assert.equal(existsSync(build), false);
  assert.match(
    await readFile(join(root, "log"), "utf8"),
    /^stop zsat-build\.\*\.service\nstop zsat-build\.\w{8}\.service\n$/,
  );
  // It goes while nothing else is wrong: before the new build directory, and only under the lock.
  assert.ok(INSTALLER.indexOf("flock -n 9") < INSTALLER.indexOf("systemctl stop 'zsat-build"));
});

// install.sh's lines that stop the node and build, with every command written down instead of run.
async function buildSteps(t, { isEnabled = true, isBuilt = true, after = "", ...env }) {
  const directory = await temporaryDirectory(t);
  const log = join(directory, "log");
  await writeFile(join(directory, "zsat-node.service"), "");
  await writeFile(join(directory, "meminfo"), "MemAvailable:    2097152 kB\nSwapFree:    0 kB\n");
  const cleanup = INSTALLER.match(/^cleanup_build\(\) \{\n[^]*?\n\}$/m)[0];
  const build = INSTALLER.match(/^stop_node\(\) \{\n[^]*?^systemd-run [^\n]*\n/m)[0].replace(
    /\\\n$/,
    "\\\n x || die failed\n",
  );
  const result = bash(
    `systemctl() { echo "$*" >>"${log}"; ${isEnabled ? "" : '[[ "$1" != is-enabled ]]; '}}
systemd-run() { echo "build $*" >>"${log}"; ${isBuilt ? "" : "return 1; "}}
BUILD=""; BUILD_UNIT=x\n${cleanup}\ntrap cleanup_build EXIT
${build.replace("/etc/systemd/system", directory)}${after}`,
    { MEMINFO: join(directory, "meminfo"), ...env },
  );
  return { ...result, log: (await readFile(log, "utf8")).trim().split("\n") };
}
const LIMITS = "--property=MemoryMax=768M --property=OOMScoreAdjust=900";

test("a second signal does not cut the cleanup short", async (t) => {
  const root = await temporaryDirectory(t);
  const cleanup = INSTALLER.match(/^cleanup_build\(\) \{\n[^]*?\n\}$/m)[0].replaceAll("/opt", root);
  for (const signal of ["HUP", "INT", "TERM", "PIPE"]) {
    const build = join(root, "zsat-build.abcdefgh");
    await mkdir(build);
    const traps = INSTALLER.match(/^trap 'exit 129' HUP$[^]*?^trap 'exit 143' TERM$/m)[0];
    const result = bash(`BUILD="${build}"; BUILD_UNIT=x; systemctl() { kill -${signal} $$; }
${cleanup}\ntrap cleanup_build EXIT\n${traps}\ndie first`);
    assert.equal(result.status, 1, signal);
    assert.equal(existsSync(build), false, signal);
  }
});

test("the build runs beside the node, within a limit and without swap, or after it was stopped", async (t) => {
  const beside = await buildSteps(t, {});
  assert.equal(beside.status, 0);
  assert.equal(beside.log.length, 2);
  assert.ok(beside.log[0].endsWith(`${LIMITS} --property=MemorySwapMax=0 x`), beside.log[0]);
  const first = await buildSteps(t, { STOP_NODE_FIRST: "1", after: "stop_node; NODE_DOWN=0" });
  assert.equal(first.status, 0);
  assert.deepEqual(first.log.slice(0, 2), ["is-enabled --quiet zsat-node", "stop zsat-node"]);
  assert.ok(first.log[2].endsWith(`${LIMITS} x`), first.log[2]);
  assert.equal(first.log.filter((line) => line === "stop zsat-node").length, 1, "once");
});

test("a failure before any file was replaced starts the old node again, and only then", async (t) => {
  const failed = await buildSteps(t, { STOP_NODE_FIRST: "1", isBuilt: false });
  assert.equal(failed.status, 1);
  assert.deepEqual(failed.log.slice(-2), ["stop x", "start zsat-node"], "the build's memory is free first");
  assert.match(failed.stderr, /nothing was installed; the Zerosats node runs the old version again/);
  assert.doesNotMatch(failed.stderr, /was not started again/);
  for (const options of [{ isEnabled: false, isBuilt: false }, { after: "OLD_VERSION_INTACT=0; die disk" }]) {
    const down = await buildSteps(t, { STOP_NODE_FIRST: "1", ...options });
    assert.equal(down.status, 1);
    assert.ok(!down.log.includes("start zsat-node"));
    assert.match(down.stderr, /is stopped and was not started again/);
  }
  const beside = await buildSteps(t, { isBuilt: false });
  assert.ok(!beside.log.includes("start zsat-node"), "it never stopped");
});

test("a server without the memory to build beside its node is told so before anything is done", async (t) => {
  const directory = await temporaryDirectory(t);
  const check = `build_memory_check() ${RENDER_TEXT.match(/^build_memory_check\(\) (\{\n[^]*?\n\})$/m)[1]}
build_memory_check`.replace("/etc/systemd/system", directory);
  const meminfo = join(directory, "meminfo");
  const memory = (megabytes) => writeFile(meminfo, `MemAvailable: ${megabytes * 1024} kB\nSwapFree: 2869248 kB\n`);
  await memory(347);
  output(check, { MEMINFO: meminfo });
  await writeFile(join(directory, "zsat-node.service"), "");
  const tooLittle =
    /347 MB of memory are available.*needs 1024 MB \(free swap, 2802 MB, does not count.*STOP_NODE_FIRST=1/s;
  refused(check, { MEMINFO: meminfo }, tooLittle);
  output(check, { MEMINFO: meminfo, STOP_NODE_FIRST: "1" });
  await memory(1023);
  refused(check, { MEMINFO: meminfo }, /1023 MB of memory/);
  await memory(1024);
  output(check, { MEMINFO: meminfo });
  await writeFile(meminfo, "");
  refused(check, { MEMINFO: meminfo }, /cannot read how much memory is available/);
  // Asked before the first package or service is touched, and again right before the build.
  const asked = [...INSTALLER.matchAll(/^build_memory_check$/gm)].map(({ index }) => index);
  assert.equal(asked.length, 2);
  assert.ok(asked[0] < INSTALLER.search(/^[^#\n]*(apt-get|systemctl|ufw )/m));
  assert.ok(asked[1] < INSTALLER.indexOf("\nsystemd-run "));
  assert.match(DEPLOY_TEXT, /^ {2}NODE_KEY_FILE .* STOP_NODE_FIRST; do$/m);
  assert.doesNotMatch(INSTALLER.match(/^SETTING_KEYS=.*$/m)[0], /STOP_NODE_FIRST/);
});

test("a used relay key without its index, or a version that cannot start, is found before the stop", async (t) => {
  const state = await temporaryDirectory(t);
  const index = { STATE: state, NETWORK: "signet" };
  const check = `relay_index_check "${CHECKOUT}"`;
  output(check, index);
  const key = join(state, "relay-carrier.key");
  await writeFile(key, "zsat-relay-carrier-v1\nseed=00\n");
  output(check, index);
  await writeFile(key, "zsat-relay-carrier-v2\nseed=00\n");
  refused(check, index, /relay-carrier-index\.json is missing/);
  await writeFile(join(state, "relay-carrier-index.json"), "{}");
  output(check, index);

  const start = `sudo() { shift 2; [[ "$1" != /usr/local/bin/node ]] || shift; "$NODE" "$@"; }
du() { printf '%s\\tx\\n' "$NEEDED"; }; df() { echo header; echo "disk 0 0 1000000 x"; }
network_profile "$NETWORK"; running_node_check "${CHECKOUT}"`;
  const server = { NODE: process.execPath, APP: "/opt/zsat", NETWORK: "signet", ROLE: "node", NEEDED: "897599" };
  output(start, server);
  refused(start, { ...server, NEEDED: "897600" }, /has 976 MB free and the new version needs 976 MB/);
  refused(start, { ...server, NETWORK: "mainnet" }, /cannot start on mainnet \(MINT_START_HEIGHT_NOT_FROZEN\)/);
  refused(start.replace('"$NODE" "$@"', "echo none"), server, /printed no block height: none/);
  // The website comes on top of it, here as large again.
  const official = { ...server, ROLE: "official", BUNDLE: "/bundle" };
  refused(start, official, /the new version needs 1853 MB/);
  output(start, { ...official, NEEDED: "448799" });
  // A start height alone is not enough where mainnet's rules apply: addresses and the anchor key are checked as well.
  const config = JSON.parse(await readFile(join(CHECKOUT, "e2e1/config.rehearsal.json"), "utf8"));
  const otherConfig = join(state, "config.json");
  await writeFile(otherConfig, JSON.stringify({ ...config, mint: { ...config.mint, treasury_address: "" } }));
  const withHeight = start
    .replace('"$NODE" "$@"', 'if [[ "$1" == node-api/* ]]; then echo 900000; else "$NODE" "$@"; fi')
    .replace("running_node_check", `NODE_CONFIG="${otherConfig}"; running_node_check`);
  refused(
    withHeight,
    { ...server, NETWORK: "rehearsal" },
    /would not start on rehearsal \(CONFIG_ADDRESS_MISMATCH: mint\.treasury_address .*the installed node was left/s,
  );
});

test("signet sets up the hot wallet as it always has, whatever is in it", needsJq, async (t) => {
  for (const wallet of [{ walletScript: HOT_SCRIPT }, { walletScript: "5120ff", canSpend: false }]) {
    const { status, stdout, log } = await hotWalletSteps(t, { network: "signet", ...wallet });
    assert.equal(status, 0);
    assert.equal(stdout, "wallet=zsat-hot address=the-address\n");
    assert.deepEqual(log, ["-- installed", "-- wallets", ...LOADED, "-- node"]);
  }
  const { log } = await hotWalletSteps(t, { network: "signet", wallets: ["zsat-relay"], address: "" });
  assert.deepEqual(log, [
    "-- installed",
    "-- wallets",
    "listwallets",
    "listwalletdir",
    "-named createwallet wallet_name=zsat-hot descriptors=true load_on_startup=true",
    "-rpcwallet=zsat-hot getnewaddress voucher-hot bech32m",
    ADDRESS_INFO,
    "-- node",
  ]);
});

test("phase one of mainnet and the rehearsal: no hot wallet, and the node is not told of one", async (t) => {
  for (const network of ["mainnet", "rehearsal"]) {
    const { status, stdout, log } = await hotWalletSteps(t, { network, height: "none" });
    assert.equal(status, 0);
    assert.equal(stdout, "wallet= address=\n");
    assert.deepEqual(log, ["-- installed", "asks as nobody", "-- wallets", "-- node", "asks as nobody"]);
    const settings = { ROLE: "official", TOR_MODE: "all", NODE_PAYOUT_SCRIPT: HOT_SCRIPT };
    const phaseOne = await rendered(t, network, { ...settings, HOT_WALLET: "" });
    assert.doesNotMatch(phaseOne.nodeEnv, /PAYOUT_BITCOIND_WALLET/);
    const phaseTwo = await rendered(t, network, settings);
    assert.match(phaseTwo.nodeEnv, /^ZSAT_PAYOUT_BITCOIND_WALLET=zsat-hot$/m);
  }
});

test("a release that opens phase two is not installed without a hot wallet that can spend", needsJq, async (t) => {
  for (const network of ["mainnet", "rehearsal"]) {
    const ready = { network, height: "340000", walletScript: HOT_SCRIPT };
    const { status, stdout, log } = await hotWalletSteps(t, ready);
    assert.equal(status, 0);
    assert.equal(stdout, "wallet=zsat-hot address=the-address\n");
    assert.deepEqual(log, ["-- installed", ...CHECKED, "-- wallets", "-- node", ...CHECKED]);
    for (const [change, reason] of [
      [{ wallets: ["zsat-relay"] }, /has no zsat-hot wallet: restore the voucher hot wallet from its backup/],
      [{ address: "" }, /has no zsat-hot wallet: restore the voucher hot wallet from its backup/],
      [{ walletScript: `5120${"00".repeat(32)}` }, /is not the voucher hot wallet of config.*restore the right backup/],
      [{ canSpend: false }, /does not hold the key of the voucher hot address.*restore the right backup/],
      [{ height: "''" }, /cannot say when phase two opens/],
      [{ height: "open" }, /cannot say when phase two opens/],
      [{ height: undefined }, /cannot say when phase two opens/],
    ]) {
      for (const isInstalled of [true, false]) {
        const stopped = await hotWalletSteps(t, { ...ready, ...change, isInstalled });
        assert.equal(stopped.status, 1);
        assert.match(stopped.stderr, reason);
        assert.equal(stopped.log.includes("-- wallets"), !isInstalled);
        assert.ok(!stopped.log.some((call) => /createwallet|getnewaddress/.test(call)), "nothing is made here");
      }
    }
    const { status: nodeStatus, log: nodeLog } = await hotWalletSteps(t, { ...ready, role: "node" });
    assert.equal(nodeStatus, 0);
    assert.deepEqual(nodeLog, ["-- installed", "-- wallets", "-- node"]);
  }
});

test("phase-two-height.mjs says none only while the code has no opening height", async (t) => {
  const root = await temporaryDirectory(t);
  for (const path of ["packages/zsat-core/src", "e2e1/scripts/phase-two-height.mjs"]) {
    await cp(join(CHECKOUT, path), join(root, path), { recursive: true });
  }
  const ask = (...args) =>
    spawnSync(process.execPath, [join(root, "e2e1/scripts/phase-two-height.mjs"), ...args], { encoding: "utf8" });
  const answers = () => ["signet", "rehearsal", "mainnet"].map((network) => ask("--network", network).stdout);
  assert.deepEqual(answers(), ["open\n", "none\n", "none\n"]);
  const phases = join(root, "packages/zsat-core/src/params/launch-phase.mjs");
  const code = await readFile(phases, "utf8");
  await writeFile(
    phases,
    code.replaceAll("staged: true, phaseTwoOpeningHeight: null", "staged: true, phaseTwoOpeningHeight: 340_000"),
  );
  assert.deepEqual(answers(), ["open\n", "340000\n", "340000\n"]);
  assert.equal(ask("--network", "testnet").status, 1);
  assert.equal(ask().status, 1);
});

/**
 * "uid:gid:user:group" of every entry of a tar archive. Extended headers must not name a user, nor carry extended
 * attributes (LIBARCHIVE.xattr, SCHILY.xattr); nor may there be "._" files, macOS's other place for them, which its
 * own tar leaves out of a listing.
 */
function tarOwners(archive) {
  const owners = [];
  for (let offset = 0; archive[offset]; ) {
    const field = (start, length) =>
      archive
        .toString("latin1", offset + start, offset + start + length)
        .split("\0")[0]
        .trim();
    const size = parseInt(field(124, 12), 8);
    assert.doesNotMatch(field(0, 100), /(^|\/)\._/);
    const isExtended = "xg".includes(field(156, 1) || "0");
    if (isExtended)
      assert.doesNotMatch(archive.toString("latin1", offset + 512, offset + 512 + size), /[ug](name|id)=|xattr/);
    else
      owners.push([parseInt(field(108, 8), 8), parseInt(field(116, 8), 8), field(265, 32), field(297, 32)].join(":"));
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return owners;
}

// A small validator repository with two networks' keys pinned, and an ssh and scp that only write down their arguments.
async function deployFixture(t) {
  const root = await temporaryDirectory(t);
  const validator = join(root, "validator");
  const put = async (path, text) => {
    await mkdir(dirname(join(validator, path)), { recursive: true });
    await writeFile(join(validator, path), text);
  };
  const pins = { signet: {}, mainnet: {}, rehearsal: {} };
  const keyFor = (network, circuit) => JSON.stringify({ network, circuit });
  for (const network of ["signet", "mainnet", "rehearsal"]) {
    for (const [circuit, pinName] of [
      ["transfer2x2-referral", "transfer2x2Referral"],
      ["claim-owner", "claimOwner"],
      ["hold", "hold"],
    ]) {
      pins[network][pinName] =
        network !== "signet" && circuit === "hold"
          ? ""
          : createHash("sha256").update(keyFor(network, circuit)).digest("hex");
    }
  }
  // Stand-ins for the parameter tables, with these pins; the checks that read them are the real ones.
  const writePins = async () => {
    const digest = (text) => createHash("sha256").update(text).digest("hex");
    const launchKeys = (network) => ({ ...pins[network] });
    const canonical = (network) => ({
      claimOwner: digest(`${network} c`),
      transfer2x2Referral: digest(`${network} t`),
    });
    const file = (network, name) => ({ file: name, bytes: 1, sha256: digest(`${network} ${name}`) });
    const artifacts = (network) => ({
      claimOwner: { wasm: file("any", "claim.wasm"), zkey: file(network, "claim.zkey") },
      transfer2x2Referral: { wasm: file("any", "transfer.wasm"), zkey: file(network, "transfer.zkey") },
      hold: { verificationKeyCanonicalSha256: "", wasm: { sha256: "" }, zkey: { sha256: "" } },
    });
    const table = (valueOf) =>
      JSON.stringify(Object.fromEntries(["signet", "mainnet", "rehearsal"].map((name) => [name, valueOf(name)])));
    const module = (path, names, valueOf, lookup) =>
      put(
        `packages/zsat-core/src/params/${path}`,
        `const all = ${table(valueOf)};\nexport const ${lookup} = (network) => all[network] ?? all.signet;
export const MAINNET_${names} = all.mainnet;\nexport const REHEARSAL_${names} = all.rehearsal;\n`,
      );
    await module("verification-key-files.mjs", "VERIFICATION_KEY_SHA256", launchKeys, "verificationKeySha256For");
    await module("proof-artifacts.mjs", "PROOF_ARTIFACTS", artifacts, "proofArtifactsFor");
    const canonicalName = "VERIFICATION_KEY_CANONICAL_SHA256";
    await module("consensus.mjs", canonicalName, canonical, "verificationKeyCanonicalSha256For");
    const consensus = await readFile(join(validator, "packages/zsat-core/src/params/consensus.mjs"), "utf8");
    await put(
      "packages/zsat-core/src/params/consensus.mjs",
      `${consensus}export const NETWORK_PROOF_KEY_SET = ${JSON.stringify(NETWORK_PROOF_KEY_SET)};
export const hasMainnetRules = (network) => network !== "signet";\n`,
    );
  };
  await writePins();
  for (const path of [
    "packages/zsat-core/src/params/rule-version-table-error.mjs",
    "packages/zsat-core/src/params/launch-proof-keys.mjs",
    "packages/zsat-core/src/params/refused-proof-keys.mjs",
    "packages/zsat-core/src/rules/verification-key-errors.mjs",
    "e2e1/src/verification-keys.mjs",
    "e2e1/src/proof-key-files.mjs",
    "e2e1/scripts/check-deploy-keys.mjs",
  ]) {
    await put(path, await readFile(join(CHECKOUT, path), "utf8"));
  }
  await put("e2e1/config.signet.json", "{}");
  // Stands in for the node's own start check, which the test of the real script below covers.
  await put(
    "e2e1/scripts/check-launch-parameters.mjs",
    `import { readFileSync } from "node:fs";
const { open } = JSON.parse(readFileSync(0, "utf8"));
if (open) { console.error(process.argv[3] + " UNSET: " + open); process.exitCode = 1; }\n`,
  );
  await put(".gitignore", "build/\n");
  const git = (...args) =>
    assert.equal(spawnSync("git", ["-C", validator, ...args], { encoding: "utf8" }).status, 0, args.join(" "));
  const commit = () => {
    git("add", ".");
    git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");
  };
  git("init", "-q");
  commit();
  const installKeys = async (network) => {
    for (const circuit of ["transfer2x2-referral", "claim-owner", "hold"]) {
      const directory = relative(CHECKOUT, proofFilesDir(circuit, network, join(CHECKOUT, "e2e1/build")));
      await put(`${directory}/verification_key.json`, keyFor(network, circuit));
    }
  };
  const bin = join(root, "bin");
  const log = join(root, "ssh.log");
  const uploaded = join(root, "uploaded.tgz");
  await mkdir(bin);
  await writeFile(
    join(bin, "ssh"),
    `#!/bin/sh\nif [ "$1" = -G ]; then echo "hostname 192.0.2.7"; exit 0; fi\nprintf '%s\\n' "$*" >> "${log}"\n`,
  );
  await writeFile(join(bin, "scp"), `#!/bin/sh\ncp "$2" "${uploaded}"\n`);
  await chmod(join(bin, "ssh"), 0o755);
  await chmod(join(bin, "scp"), 0o755);
  const run = (env) =>
    spawnSync("bash", [DEPLOY], {
      encoding: "utf8",
      env: {
        PATH: `${bin}:${dirname(process.execPath)}:${process.env.PATH}`,
        HOME: root,
        VALIDATOR_DIR: validator,
        VALIDATOR_REF: "HEAD",
        ROLE: "node",
        ...env,
      },
    });
  // A website checkout whose build only writes down what it was given.
  const website = async () => {
    const web = join(root, "web");
    const buildLog = join(root, "web-build.log");
    await mkdir(join(web, "scripts"), { recursive: true });
    await mkdir(join(web, "node_modules/zerosats-validator"), { recursive: true });
    await writeFile(join(web, "node_modules/.zsat-validator-commit"), "abcdef0123\n");
    await writeFile(join(web, ".gitignore"), "node_modules/\n");
    await writeFile(
      join(web, "scripts/build.mjs"),
      `import { writeFileSync } from "node:fs";
const { VITE_ZSAT_NETWORK, ZSAT_EXTRA_SIGNET_ORIGINS } = process.env;
writeFileSync(${JSON.stringify(buildLog)}, VITE_ZSAT_NETWORK + "|" + ZSAT_EXTRA_SIGNET_ORIGINS);
`,
    );
    const author = ["-c", "user.name=test", "-c", "user.email=test@example.invalid"];
    for (const args of [
      ["init", "-q"],
      ["add", "."],
      [...author, "commit", "-qm", "fixture"],
    ]) {
      assert.equal(spawnSync("git", ["-C", web, ...args]).status, 0, args.join(" "));
    }
    return { web, buildLog };
  };
  return {
    run,
    website,
    installKeys,
    // The mistake the check is there for: mainnet pins the rehearsal's keys, and has the files that match.
    pinRehearsalKeysOnMainnet: async () => {
      pins.mainnet = pins.rehearsal;
      await writePins();
      for (const circuit of ["transfer2x2-referral", "claim-owner"]) {
        await put(`e2e1/build/mainnet/${circuit}/verification_key.json`, keyFor("rehearsal", circuit));
      }
    },
    put,
    commit,
    sshLog: () => readFile(log, "utf8").catch(() => ""),
    bundleFiles: () => spawnSync("tar", ["-tzf", uploaded], { encoding: "utf8" }).stdout.split("\n"),
    /** On macOS only: Linux's tar does not store them unless asked to. */
    setExtendedAttribute: (path) => {
      if (process.platform !== "darwin") return;
      assert.equal(spawnSync("xattr", ["-w", "zsat.test", "yes", join(validator, path)]).status, 0);
    },
    bundleOwners: async () => tarOwners(gunzipSync(await readFile(uploaded))),
    /** Puts a `tar` first on the PATH that says it is GNU tar; returns the arguments it packed with. */
    useGnuTar: async () => {
      const real = spawnSync("sh", ["-c", "command -v tar"], { encoding: "utf8" }).stdout.trim();
      const tarLog = join(root, "tar.log");
      await writeFile(
        join(bin, "tar"),
        `#!/bin/bash
if [ "$1" = --version ]; then echo "tar (GNU tar) 1.35"; exit 0; fi
if [[ " $* " == *" -czf "* ]]; then echo "$*" >> "${tarLog}"; while [[ "$1" == --* ]]; do shift; done; fi
exec "${real}" "$@"\n`,
      );
      await chmod(join(bin, "tar"), 0o755);
      return () => readFile(tarLog, "utf8");
    },
  };
}

test("deploy.sh on signet: the same install command as before, plus the network and the new settings", async (t) => {
  const fixture = await deployFixture(t);
  await fixture.installKeys("signet");
  const result = fixture.run({ ZSAT_SSH_HOST: "node-2", ORIGIN_INDEX: "on", TOR_MODE: "off" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    (await fixture.sshLog()).trim().split("\n").at(-1),
    "-t node-2 sudo NETWORK=signet ROLE=node PUBLIC_IP=192.0.2.7 TOR_MODE=off ORIGIN_INDEX=on " +
      "bash ~/zsat-bundle/deploy/install.sh ~/zsat-bundle",
  );
  const files = fixture.bundleFiles();
  for (const name of ["install.sh", "render-config.sh", "node-key-setup.sh", "status.sh"]) {
    assert.ok(files.includes(`zsat-bundle/deploy/${name}`), name);
  }
  assert.equal(files.filter((name) => name.endsWith("verification_key.json")).length, 3);
});

test("deploy.sh packs a bundle that does not name the user who packed it, with bsdtar and with GNU tar", async (t) => {
  const fixture = await deployFixture(t);
  await fixture.installKeys("signet");
  fixture.setExtendedAttribute("e2e1/build/claim-owner/verification_key.json");
  assert.equal(fixture.run({ ZSAT_SSH_HOST: "node-2" }).status, 0);
  const owners = await fixture.bundleOwners();
  assert.ok(owners.length > 10);
  assert.deepEqual([...new Set(owners)], ["0:0::"]);

  // Only one of the two tars is on a machine, so the other is told by the arguments it gets.
  const packedWith = await fixture.useGnuTar();
  assert.equal(fixture.run({ ZSAT_SSH_HOST: "node-2" }).status, 0);
  assert.match(await packedWith(), /^--owner=0 --group=0 --numeric-owner -czf \S+ -C \S+ zsat-bundle\n$/);
  // The package for other operators is packed by the same function as the uploaded one.
  const script = await readFile(DEPLOY, "utf8");
  assert.equal(script.match(/tar .*-czf/g).length, 1);
  assert.equal(script.match(/^ *pack_bundle "/gm).length, 2);
});

test("deploy.sh refuses keys of another network before it uploads anything", async (t) => {
  const fixture = await deployFixture(t);
  await fixture.installKeys("signet");
  await fixture.put("e2e1/build/claim-owner/verification_key.json", "another key");
  const result = fixture.run({ ZSAT_SSH_HOST: "node-2" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /verification keys in .* are not the ones pinned for signet/);
  assert.doesNotMatch(await fixture.sshLog(), /install\.sh|tar/);
});

test("deploy.sh on mainnet: explicit host, pinned keys and a config, checked before any connection", async (t) => {
  const fixture = await deployFixture(t);
  await fixture.installKeys("signet");
  const mainnet = { NETWORK: "mainnet", ZSAT_SSH_HOST: "main-1" };
  assert.match(fixture.run({ NETWORK: "mainnet" }).stderr, /name the mainnet server/);
  assert.match(fixture.run(mainnet).stderr, /not the ones pinned for mainnet/);
  await fixture.installKeys("mainnet");
  assert.match(fixture.run(mainnet).stderr, /has no e2e1\/config\.mainnet\.json/);
  assert.equal(await fixture.sshLog(), "");

  await fixture.put("e2e1/config.mainnet.json", '{"open":"treasuryAddress"}');
  fixture.commit();
  assert.match(
    fixture.run(mainnet).stderr,
    /mainnet UNSET: treasuryAddress[^]*launch parameters of mainnet are not all set/,
  );
  assert.equal(await fixture.sshLog(), "");

  await fixture.put("e2e1/config.mainnet.json", "{}");
  fixture.commit();
  const result = fixture.run(mainnet);
  assert.equal(result.status, 0, result.stderr);
  assert.match(await fixture.sshLog(), /sudo NETWORK=mainnet ROLE=node PUBLIC_IP=192\.0\.2\.7 bash/);
  const keys = fixture.bundleFiles().filter((name) => name.endsWith("verification_key.json"));
  // The node reads them from build/mainnet/; the development keys beside them stay behind.
  assert.deepEqual(keys.map((name) => name.split("/build/").at(-1)).sort(), [
    "mainnet/claim-owner/verification_key.json",
    "mainnet/transfer2x2-referral/verification_key.json",
  ]);
});

test("deploy.sh on the rehearsal: checked like mainnet before any connection", async (t) => {
  const fixture = await deployFixture(t);
  await fixture.installKeys("signet");
  const rehearsal = { NETWORK: "rehearsal", ZSAT_SSH_HOST: "rehearsal-1" };
  assert.match(fixture.run({ NETWORK: "rehearsal" }).stderr, /name the rehearsal server/);
  assert.match(fixture.run(rehearsal).stderr, /not the ones pinned for rehearsal/);
  await fixture.installKeys("rehearsal");
  assert.match(fixture.run(rehearsal).stderr, /has no e2e1\/config\.rehearsal\.json/);
  assert.equal(await fixture.sshLog(), "");

  await fixture.put("e2e1/config.rehearsal.json", '{"open":"treasuryAddress"}');
  fixture.commit();
  assert.match(
    fixture.run(rehearsal).stderr,
    /rehearsal UNSET: treasuryAddress[^]*launch parameters of rehearsal are not all set/,
  );
  assert.equal(await fixture.sshLog(), "");

  await fixture.put("e2e1/config.rehearsal.json", "{}");
  fixture.commit();
  const result = fixture.run(rehearsal);
  assert.equal(result.status, 0, result.stderr);
  assert.match(await fixture.sshLog(), /sudo NETWORK=rehearsal ROLE=node PUBLIC_IP=192\.0\.2\.7 bash/);
  const keys = fixture.bundleFiles().filter((name) => name.endsWith("verification_key.json"));
  // The node reads them from build/rehearsal/; the development keys beside them stay behind.
  assert.deepEqual(keys.map((name) => name.split("/build/").at(-1)).sort(), [
    "rehearsal/claim-owner/verification_key.json",
    "rehearsal/transfer2x2-referral/verification_key.json",
  ]);
});

test("deploy.sh refuses a mainnet that pins the rehearsal's keys, though the files match", async (t) => {
  const fixture = await deployFixture(t);
  await fixture.put("e2e1/config.mainnet.json", "{}");
  await fixture.pinRehearsalKeysOnMainnet();
  fixture.commit();
  const result = fixture.run({ NETWORK: "mainnet", ZSAT_SSH_HOST: "main-1" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /MAINNET_TEST_PARAMETER_REJECTED: verificationKeySha256\.claimOwner/);
  assert.equal(await fixture.sshLog(), "");
});

test("deploy.sh builds the website with the server's own origin, except on mainnet", async (t) => {
  for (const [network, origins] of [
    ["signet", "https://192.0.2.7"],
    ["rehearsal", "https://192.0.2.7"],
    ["mainnet", ""],
  ]) {
    const fixture = await deployFixture(t);
    await fixture.installKeys(network);
    await fixture.put(`e2e1/config.${network}.json`, "{}\n");
    fixture.commit();
    const { web, buildLog } = await fixture.website();
    const env = { NETWORK: network, ZSAT_SSH_HOST: "server-1", ROLE: "official", WEB_DIR: web, WEB_REF: "HEAD" };
    const result = fixture.run({ ...env, WEB_VALIDATOR_REF: "abcdef012" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(await readFile(buildLog, "utf8"), `${network}|${origins}`);
  }
});

// server/status.sh with the server's own commands replaced; it only reads, but its paths are under /etc and /var.
test("status.sh asks the bitcoind the installer set up", async (t) => {
  const status = await readFile(join(CHECKOUT, "deploy/vps/server/status.sh"), "utf8");
  for (const network of ["signet", "rehearsal", "mainnet"]) {
    const root = await temporaryDirectory(t);
    await mkdir(join(root, "etc/zsat"), { recursive: true });
    await writeFile(join(root, "etc/zsat/deploy.conf"), `NETWORK=${network}\n`);
    const tools = `systemctl() { echo "unit:$2"; }; sudo() { echo "$*" >&2; }; journalctl() { :; }; curl() { return 1; }
free() { :; }; df() { :; }\n`;
    const script = tools + status.replaceAll("/etc/zsat", join(root, "etc/zsat")).replaceAll("/var/lib/zsat", root);
    const result = spawnSync("bash", ["-c", script], { encoding: "utf8", env: { PATH: process.env.PATH } });
    const profile = `network_profile "$NETWORK"; printf '%s %s' "$BITCOIND_UNIT" "$DATADIR"`;
    const [unit, datadir] = output(profile, { NETWORK: network }).split(" ");
    assert.match(result.stdout, new RegExp(`unit:${unit}\\n`));
    assert.match(result.stderr, new RegExp(`bitcoin-cli -datadir=${datadir} `));
    assert.match(result.stdout, network === "mainnet" ? /balances are real BTC/ : /balances are public test coins/);
  }
});

test("check-deploy-keys: the signet keys pass on signet and are refused on mainnet", () => {
  const check = (network) =>
    spawnSync(
      process.execPath,
      ["scripts/check-deploy-keys.mjs", "--network", network, "--build", join(CHECKOUT, "e2e1/build")],
      { cwd: join(CHECKOUT, "e2e1"), encoding: "utf8" },
    );
  assert.equal(check("signet").stdout, "transfer2x2-referral\nclaim-owner\nhold\n");
  const mainnet = check("mainnet");
  assert.equal(mainnet.status, 1);
  assert.match(mainnet.stderr, /MAINNET_LAUNCH_PARAMETER_UNSET: verificationKeySha256\.claimOwner/);
});

test("check-launch-parameters: the node's own start checks, on the configuration it is given", async () => {
  const check = (network, config) =>
    spawnSync(process.execPath, ["scripts/check-launch-parameters.mjs", "--network", network], {
      cwd: join(CHECKOUT, "e2e1"),
      encoding: "utf8",
      input: config,
    });
  const read = (network) => readFile(join(CHECKOUT, `e2e1/config.${network}.json`), "utf8");
  assert.equal(check("signet", await read("signet")).status, 0);
  // Accepted once its start height and parameter hash are in the code, refused until then.
  // For each missing value on its own, see test/rehearsal-network.test.mjs.
  const rehearsal = check("rehearsal", await read("rehearsal"));
  if (NETWORK_MINT_PARAMETERS.rehearsal.mintStartHeight !== null && GENESIS_PARAMETER_HASHES.rehearsal !== "") {
    assert.equal(rehearsal.stderr, "");
    assert.equal(rehearsal.status, 0);
  } else {
    assert.equal(rehearsal.status, 1);
    assert.match(rehearsal.stderr, /^MAINNET_LAUNCH_PARAMETER_UNSET: /);
  }
  // Every address of the configuration is the code's, the script form included.
  const other = JSON.parse(await read("rehearsal"));
  const fields = [];
  for (const section of ["mint", "market"]) {
    for (const field of Object.keys(other[section])) {
      if (/_(?:address|script)$/.test(field) && field !== "p2a_marker_script") fields.push([section, field]);
    }
  }
  assert.equal(fields.length, 9);
  for (const [section, field] of fields) {
    const swap = field === "treasury_address" || field === "treasury_script" ? "voucher_pool" : "treasury";
    const another = other.mint[`${swap}${field.endsWith("_script") ? "_script" : "_address"}`];
    for (const value of ["", another, undefined]) {
      const changed = check(
        "rehearsal",
        JSON.stringify({ ...other, [section]: { ...other[section], [field]: value } }),
      );
      assert.equal(changed.status, 1);
      assert.match(changed.stderr, new RegExp(`^CONFIG_ADDRESS_MISMATCH: ${section}\\.${field} `));
    }
  }
  const wrongNetwork = check("mainnet", await read("rehearsal"));
  assert.equal(wrongNetwork.status, 1);
  assert.match(wrongNetwork.stderr, /config is for rehearsal, not mainnet/);
});

// The installer runs the check on the server before it installs any package.
test("check-deploy-keys needs no installed package", async (t) => {
  const root = await temporaryDirectory(t);
  for (const path of ["packages/zsat-core/src", "e2e1/src", "e2e1/scripts/check-deploy-keys.mjs"]) {
    await cp(join(CHECKOUT, path), join(root, path), { recursive: true });
  }
  const args = ["--network", "signet", "--build", join(CHECKOUT, "e2e1/build")];
  const script = join(root, "e2e1/scripts/check-deploy-keys.mjs");
  const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
  assert.equal(result.stderr, "");
  assert.equal(result.stdout, "transfer2x2-referral\nclaim-owner\nhold\n");
});
