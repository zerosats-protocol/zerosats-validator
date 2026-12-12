#!/usr/bin/env bash
# Zerosats server, one-shot install (signet). Run as root on Ubuntu 22.04/24.04 x86_64, from an unpacked bundle:
#   sudo PUBLIC_IP=<vps ipv4> [ROLE=official|node] [TOR_MODE=off|onion|all] [WEB_ALLOW_IPS="ip ..."] \
#     [TLS=letsencrypt|selfsigned] [DOMAIN=<name>] [NODE_PAYOUT_ADDRESS=<tb1...>] [NODE_URLS="https://ip:8443,..."] \
#     [ORIGIN_INDEX=off|on] [HSTS_MAX_AGE=<seconds, 0 = off>] [NODE_KEY_FILE=<activation code file> | NODE_KEY_SOURCE=random] [NODE_KEY_REPLACE=1] \
#     bash install.sh <bundle>
# ORIGIN_INDEX=on keeps the carrier origin index on disk (SQLite under /var/lib/zsat) instead of in memory; default off.
# ROLE=official (bundle has web/): website + node + voucher hot wallet. ROLE=node (node-only bundle): node + its API.
# Idempotent: every run converges the server to the same state; re-run it to update code or change settings.
# Every secret (RPC password, relay carrier seed, bitcoind wallet keys) is generated here and never printed. The node
# signing key of a new node comes from the wallet's activation code (staking page; NODE_KEY_FILE or pasted on the
# terminal) or, only with NODE_KEY_SOURCE=random, is generated here; an existing key is kept (node-key-setup.sh).
# Signet only. Before mainnet the OS is reinstalled and a mainnet variant of this script is written.
set -euo pipefail
umask 022

BUNDLE="$(cd "${1:-$(dirname "$0")/..}" && pwd)"
NETWORK=signet
DATADIR=/var/lib/bitcoind-signet
RPC_PORT=38332
API_LOCAL_PORT=8080
API_PUBLIC_PORT=8443
APP=/opt/zsat
VENV=/opt/zsat-venv
WEB_ROOT=/var/www/zsat
ACME_ROOT=/var/www/acme
STATE=/var/lib/zsat
ETC=/etc/zsat
DEPLOY_STATE="$ETC/deploy-state"  # root-only; never store root write targets in $STATE
SETTINGS="$ETC/deploy.conf"
CREDENTIALS="$ETC/bitcoind-rpc.credentials"
RELAY_WALLET=zsat-relay
HOT_WALLET=zsat-hot
MIN_GOOD_SIGNATURES=3

step() { printf '\n\033[1m== %s\033[0m\n' "$1"; }
note() { printf '   %s\n' "$1"; }
die() { printf '\n\033[31mSTOP: %s\033[0m\n' "$1" >&2; exit 1; }
cli() { sudo -u bitcoind bitcoin-cli -datadir="$DATADIR" -conf="$DATADIR/bitcoin.conf" "$@"; }

# ---------------------------------------------------------------------------------------------------- preflight
step "checks"
[[ $EUID -eq 0 ]] || die "run as root (sudo)"
# shellcheck disable=SC1091
. /etc/os-release
[[ "$ID" == ubuntu && ( "$VERSION_ID" == 22.04 || "$VERSION_ID" == 24.04 ) ]] || die "needs Ubuntu 22.04 or 24.04, found $PRETTY_NAME"
[[ "$(uname -m)" == x86_64 ]] || die "needs x86_64"
for f in validator/e2e1/node-api/main.mjs validator/e2e1/config.signet.json; do
  [[ -e "$BUNDLE/$f" ]] || die "bundle is missing $f (run deploy.sh on the Mac)"
done

# Settings persist in $SETTINGS; a value given on the command line wins and is saved for the next run.
# Refuse redirected or writable configuration roots before reading/writing deployment metadata.
[[ ! -L "$ETC" ]] || die "$ETC must not be a symlink"
if [[ -e "$ETC" ]]; then
  [[ "$(stat -c %u "$ETC")" == 0 && -z "$(find "$ETC" -maxdepth 0 -perm /022 -print)" ]] \
    || die "$ETC must be root-owned and not group/world writable"
fi
install -d -o root -g root -m 0755 "$ETC"
[[ ! -L "$DEPLOY_STATE" ]] || die "$DEPLOY_STATE must not be a symlink"
if [[ -e "$DEPLOY_STATE" ]]; then
  [[ "$(stat -c %u "$DEPLOY_STATE")" == 0 && -z "$(find "$DEPLOY_STATE" -maxdepth 0 -perm /022 -print)" ]] \
    || die "$DEPLOY_STATE must be root-owned and not group/world writable"
fi
install -d -o root -g root -m 0700 "$DEPLOY_STATE"
# Serialize deployment so build publication and firewall reconciliation cannot race.
exec 9>"$DEPLOY_STATE/install.lock"
flock -n 9 || die "another installation is running"
SETTING_KEYS="ROLE PUBLIC_IP DOMAIN TOR_MODE WEB_ALLOW_IPS TLS NODE_PAYOUT_ADDRESS NODE_URLS BITCOIN_VERSION NODE_VERSION ONION_SSH ORIGIN_INDEX HSTS_MAX_AGE"
# The protocol start height is a consensus parameter in the validator now (MINT_START_HEIGHT), not a deploy setting.
[[ -z "${START_HEIGHT:-}" ]] || die "START_HEIGHT is no longer a setting: the start height is frozen in the validator code"
declare -A CLI_SET=()
for key in $SETTING_KEYS; do
  if [[ -n "${!key+x}" ]]; then CLI_SET[$key]="${!key}"; fi
done
# shellcheck disable=SC1090
if [[ -f "$SETTINGS" ]]; then . "$SETTINGS"; fi
unset START_HEIGHT  # an older deploy.conf may still carry it
for key in "${!CLI_SET[@]}"; do printf -v "$key" '%s' "${CLI_SET[$key]}"; done
PUBLIC_IP="${PUBLIC_IP:-}"; TOR_MODE="${TOR_MODE:-}"
WEB_ALLOW_IPS="${WEB_ALLOW_IPS:-}"; TLS="${TLS:-letsencrypt}"; BITCOIN_VERSION="${BITCOIN_VERSION:-}"
NODE_VERSION="${NODE_VERSION:-}"; ONION_SSH="${ONION_SSH:-}"; NODE_PAYOUT_ADDRESS="${NODE_PAYOUT_ADDRESS:-}"
NODE_URLS="${NODE_URLS:-}"; DOMAIN="${DOMAIN:-}"; ORIGIN_INDEX="${ORIGIN_INDEX:-off}"
[[ "$ORIGIN_INDEX" == off || "$ORIGIN_INDEX" == on ]] || die "ORIGIN_INDEX must be off or on"
# HSTS begin: Strict-Transport-Security on the website (443, ROLE=official only), in seconds. Unset: one day. 0 or empty:
# no header. No includeSubDomains, no preload. Browsers ignore the header on an IP address and on a connection with a
# certificate error, so it only takes effect behind a trusted certificate for DOMAIN.
HSTS_MAX_AGE="${HSTS_MAX_AGE-86400}"
[[ -z "$HSTS_MAX_AGE" || "$HSTS_MAX_AGE" =~ ^[0-9]{1,9}$ ]] || die "HSTS_MAX_AGE must be whole seconds (0 or empty: no header)"
HSTS_HEADER=""
if [[ -n "$HSTS_MAX_AGE" ]] && (( 10#$HSTS_MAX_AGE > 0 )); then
  HSTS_HEADER="add_header Strict-Transport-Security \"max-age=$((10#$HSTS_MAX_AGE))\" always;"
fi
# HSTS end
# The on-disk origin index (M4) needs a validator that reads ZSAT_ORIGIN_INDEX_FILE; checked before anything changes.
if [[ "$ORIGIN_INDEX" == on ]] && ! grep -q 'ZSAT_ORIGIN_INDEX_FILE' "$BUNDLE/validator/e2e1/node-api/main.mjs"; then
  die "ORIGIN_INDEX=on needs a validator with the on-disk origin index (ZSAT_ORIGIN_INDEX_FILE)"
fi
[[ -z "$DOMAIN" || "$DOMAIN" =~ ^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$ ]] \
  || die "DOMAIN must be a bare host name (its A record pointing at $PUBLIC_IP)"
# The address wallets use for this node: https with a certificate browsers trust (never self-signed).
API_HOST="${DOMAIN:-$PUBLIC_IP}"
if [[ -z "${ROLE:-}" ]]; then if [[ -e "$BUNDLE/web/index.html" ]]; then ROLE=official; else ROLE=node; fi; fi
[[ "$ROLE" == official || "$ROLE" == node ]] || die "ROLE must be official or node"
if [[ "$ROLE" == official && ! -e "$BUNDLE/web/index.html" ]]; then die "ROLE=official needs a bundle with web/ (deploy.sh)"; fi

ipv4_re='^([0-9]{1,3}\.){3}[0-9]{1,3}$'
[[ "$PUBLIC_IP" =~ $ipv4_re ]] || die "PUBLIC_IP must be the server's IPv4 address"
# Tor is optional. Default: on for the official server (onion peers + SSH onion), off for player nodes, whose
# public API shows the server IP anyway; TOR_MODE=all hides the IP for peers and broadcasts.
if [[ -z "$TOR_MODE" ]]; then if [[ "$ROLE" == official ]]; then TOR_MODE=onion; else TOR_MODE=off; fi; fi
if [[ -z "$ONION_SSH" ]]; then if [[ "$TOR_MODE" == off ]]; then ONION_SSH=0; else ONION_SSH=1; fi; fi
[[ "$TOR_MODE" == off || "$TOR_MODE" == onion || "$TOR_MODE" == all ]] || die "TOR_MODE must be off, onion or all"
[[ "$TOR_MODE" != off || "$ONION_SSH" == 0 ]] || die "ONION_SSH=1 needs TOR_MODE onion or all"
[[ "$TLS" == letsencrypt || "$TLS" == selfsigned ]] || die "TLS must be letsencrypt or selfsigned"
for url in ${NODE_URLS//,/ }; do
  [[ "$url" =~ ^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?$ ]] || die "NODE_URLS entry '$url' is not a bare https origin"
done
for ip in $WEB_ALLOW_IPS; do
  [[ "$ip" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}(/[0-9]{1,2})?$ ]] || die "WEB_ALLOW_IPS entry '$ip' is not IPv4/CIDR"
done
if ! ip -4 addr | grep -q "inet $PUBLIC_IP/"; then
  note "warning: $PUBLIC_IP is not on a local interface (fine behind provider NAT, otherwise check the IP)"
fi
{
  echo "# Written by install.sh; edit or pass on the command line, then re-run install.sh."
  for key in $SETTING_KEYS; do
    printf '%s=%q\n' "$key" "${!key}"
  done
} > "$SETTINGS"
chmod 0644 "$SETTINGS"

# Node signing key (M6): where a new key comes from is settled now, before anything is installed, so a new node without
# its activation code stops here. NODE_KEY_* are never written to deploy.conf.
# shellcheck source=node-key-setup.sh
. "$BUNDLE/deploy/node-key-setup.sh"
node_key_preflight
# A hand-set ZSAT_NODE_STAKE_TXID in node.env is checked now as the node reads it: a malformed one stops the run here.
node_served_stakes_preflight

# ---------------------------------------------------------------------------------------------------- base system
step "packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q ufw curl ca-certificates gnupg git python3 python3-venv rsync nginx openssl jq snapd unattended-upgrades xz-utils
systemctl enable --now unattended-upgrades >/dev/null 2>&1 || true

step "swap (2 GB)"
if swapon --show --noheadings | grep -q .; then
  note "swap already present"
else
  [[ -f /swapfile ]] || { fallocate -l 2G /swapfile; chmod 600 /swapfile; mkswap /swapfile >/dev/null; }
  if swapon /swapfile 2>/dev/null; then
    grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  else
    # Containers (LXC/OpenVZ) do not allow swapon; carry on without swap (bitcoind and the node fit in 4 GB).
    note "swap not allowed here (container VPS); continuing without swap"
  fi
fi

step "SSH: keys only"
LOGIN_USER="${SUDO_USER:-root}"
LOGIN_HOME="$(getent passwd "$LOGIN_USER" | cut -d: -f6)"
if [[ -s "$LOGIN_HOME/.ssh/authorized_keys" ]]; then
  cat > /etc/ssh/sshd_config.d/10-zsat.conf <<'EOF'
# Managed by Zerosats install.sh
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
EOF
  sshd -t || die "sshd rejected /etc/ssh/sshd_config.d/10-zsat.conf"
  systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true
  note "password login off ($LOGIN_USER logs in with its key)"
else
  note "warning: $LOGIN_USER has no authorized_keys; password login left on so you are not locked out"
fi

step "firewall"
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
ufw allow OpenSSH >/dev/null
ufw allow 80/tcp >/dev/null   # Let's Encrypt validation and redirect to HTTPS
# These two exact TCP ports belong to this installer. Remove tagged rules and migrate
# old, untagged ALLOW rules (including stale sources no longer in deploy.conf).
# Keep rules carrying another operator's comment. Delete in descending order because
# UFW renumbers after every deletion; include IPv6 and 443 even after switching to node.
# status numbered hides saved rules while inactive. Enable after allowing SSH so
# saved legacy rules are visible and can be reconciled on the first run as well.
ufw --force enable >/dev/null
FIREWALL_RULES="$(LC_ALL=C ufw status numbered)"
OLD_RULE_NUMBERS="$(awk -v api="$API_PUBLIC_PORT/tcp" '
  /^\[/ {
    line=$0
    sub(/^\[[[:space:]]*/, "", line)
    n=line; sub(/\].*$/, "", n)
    sub(/^[0-9]+\][[:space:]]*/, "", line)
    split(line, fields, /[[:space:]]+/)
    if ((fields[1] == "443/tcp" || fields[1] == api) && line ~ /ALLOW IN/ &&
        (line !~ /#/ || line ~ /# zsat-web([[:space:]]|$)/)) print n
  }
' <<<"$FIREWALL_RULES" | sort -rn)"
while IFS= read -r rule; do
  [[ -n "$rule" ]] || continue
  ufw --force delete "$rule" >/dev/null
done <<<"$OLD_RULE_NUMBERS"
WEB_PORTS="$API_PUBLIC_PORT"
if [[ "$ROLE" == official ]]; then WEB_PORTS="443 $API_PUBLIC_PORT"; fi
for port in $WEB_PORTS; do
  if [[ -z "$WEB_ALLOW_IPS" ]]; then
    ufw allow "$port/tcp" comment zsat-web >/dev/null
  else
    for ip in $WEB_ALLOW_IPS; do
      ufw allow from "$ip" to any port "$port" proto tcp comment zsat-web >/dev/null
    done
  fi
done
note "inbound: 22, 80, ${WEB_PORTS// /, }${WEB_ALLOW_IPS:+ (${WEB_PORTS// //} only from: $WEB_ALLOW_IPS)}; bitcoind RPC and the node process stay on 127.0.0.1"
note "if the provider's panel has its own firewall, open the same ports there"

# ---------------------------------------------------------------------------------------------------- Tor
step "Tor ($TOR_MODE)"
ONION_HOST=""
if [[ "$TOR_MODE" == off ]]; then
  if systemctl is-active --quiet tor 2>/dev/null; then systemctl disable --now tor >/dev/null 2>&1 || true; fi
  note "not used"
else
apt-get install -y -q tor
TORRC=/etc/tor/torrc
BEGIN='# >>> zerosats (managed by install.sh)'
END='# <<< zerosats'
sed -i "/^$BEGIN\$/,/^$END\$/d" "$TORRC"
{
  echo "$BEGIN"
  echo "SocksPort 127.0.0.1:9050"
  if [[ "$ONION_SSH" == 1 ]]; then
    echo "HiddenServiceDir /var/lib/tor/zsat-ssh/"
    echo "HiddenServicePort 22 127.0.0.1:22"
  fi
  echo "$END"
} >> "$TORRC"
systemctl enable tor >/dev/null 2>&1
systemctl restart tor
if [[ "$ONION_SSH" == 1 ]]; then
  for _ in $(seq 30); do [[ -s /var/lib/tor/zsat-ssh/hostname ]] && break; sleep 2; done
  ONION_HOST="$(cat /var/lib/tor/zsat-ssh/hostname 2>/dev/null || true)"
fi
fi

# ---------------------------------------------------------------------------------------------------- Bitcoin Core
step "Bitcoin Core"
if [[ -z "$BITCOIN_VERSION" ]]; then
  BITCOIN_VERSION="$(curl -fsS https://bitcoincore.org/bin/ | grep -oE 'bitcoin-core-[0-9]+\.[0-9]+(\.[0-9]+)?/' \
    | sed -E 's#bitcoin-core-##; s#/##' | sort -V | tail -1)"
  [[ -n "$BITCOIN_VERSION" ]] || die "could not read the latest version from bitcoincore.org; set BITCOIN_VERSION"
fi
# bitcoind prints e.g. "Bitcoin Core daemon version v32.1.0 bitcoind" while the download is named 32.1: accept a trailing ".0" and text after it.
if [[ -x /usr/local/bin/bitcoind ]] && /usr/local/bin/bitcoind -version | head -1 | grep -qE "version v${BITCOIN_VERSION//./\\.}(\.0)?( |\$)"; then
  note "bitcoind v$BITCOIN_VERSION already installed"
else
  DL="$(mktemp -d)"
  TARBALL="bitcoin-${BITCOIN_VERSION}-x86_64-linux-gnu.tar.gz"
  BASE="https://bitcoincore.org/bin/bitcoin-core-${BITCOIN_VERSION}"
  curl -fsSL -o "$DL/$TARBALL" "$BASE/$TARBALL"
  curl -fsSL -o "$DL/SHA256SUMS" "$BASE/SHA256SUMS"
  curl -fsSL -o "$DL/SHA256SUMS.asc" "$BASE/SHA256SUMS.asc"
  (cd "$DL" && sha256sum --ignore-missing --check SHA256SUMS | grep -q "^$TARBALL: OK\$") || die "bitcoin tarball checksum mismatch"
  git clone -q --depth 1 https://github.com/bitcoin-core/guix.sigs.git "$DL/guix.sigs"
  export GNUPGHOME="$DL/gnupg"; install -d -m 0700 "$GNUPGHOME"
  gpg -q --import "$DL"/guix.sigs/builder-keys/*.gpg 2>/dev/null || true
  VERIFY="$(gpg --status-fd 1 --verify "$DL/SHA256SUMS.asc" "$DL/SHA256SUMS" 2>/dev/null || true)"
  unset GNUPGHOME
  if grep -q '^\[GNUPG:\] BADSIG' <<<"$VERIFY"; then die "a BAD signature on SHA256SUMS: do not install"; fi
  GOOD="$(grep -c '^\[GNUPG:\] GOODSIG' <<<"$VERIFY" || true)"
  (( GOOD >= MIN_GOOD_SIGNATURES )) || die "only $GOOD good builder signatures on SHA256SUMS (need $MIN_GOOD_SIGNATURES)"
  tar -xzf "$DL/$TARBALL" -C "$DL"
  install -m 0755 "$DL/bitcoin-${BITCOIN_VERSION}/bin/bitcoind" "$DL/bitcoin-${BITCOIN_VERSION}/bin/bitcoin-cli" /usr/local/bin/
  rm -rf "$DL"
  note "installed bitcoind v$BITCOIN_VERSION (checksum OK, $GOOD good builder signatures)"
fi

id bitcoind >/dev/null 2>&1 || useradd --system --home "$DATADIR" --shell /usr/sbin/nologin bitcoind
install -d -o bitcoind -g bitcoind -m 0750 "$DATADIR"
id zsat >/dev/null 2>&1 || useradd --system --home "$APP" --shell /usr/sbin/nologin zsat

# RPC account: password generated here once, kept only in $CREDENTIALS (root:zsat 0640); bitcoind gets the hash.
if [[ ! -s "$CREDENTIALS" ]]; then
  (umask 077; printf 'zsatnode:%s\n' "$(openssl rand -hex 32)" > "$CREDENTIALS")
fi
grep -Eq '^zsatnode:[0-9a-f]{64}$' "$CREDENTIALS" || die "$CREDENTIALS has an unexpected format"
chown root:zsat "$CREDENTIALS"; chmod 0640 "$CREDENTIALS"
if [[ ! -s "$ETC/bitcoind-rpcauth.line" ]]; then
  cut -d: -f2 "$CREDENTIALS" | python3 -c '
import hmac, secrets, sys
password = sys.stdin.read().strip()
salt = secrets.token_hex(16)
print("rpcauth=zsatnode:%s$%s" % (salt, hmac.new(salt.encode(), password.encode(), "sha256").hexdigest()))
' > "$ETC/bitcoind-rpcauth.line"
  chmod 0600 "$ETC/bitcoind-rpcauth.line"
fi

[[ -f "$DATADIR/extra.conf" ]] || install -o bitcoind -g bitcoind -m 0640 /dev/null "$DATADIR/extra.conf"
NEW_CONF="$(mktemp)"
{
  cat <<EOF
# Managed by Zerosats install.sh: changes here are overwritten. Put local additions (addnode=...) in extra.conf.
signet=1
server=1
txindex=0
prune=10000
# 300 MB: raising it OOM-killed bitcoind in a 4 GB container (2026-11-03); keep it.
dbcache=300
# signet often has no fee estimate; the relay wallet (DIGESTs, relayed txs) then pays 2 sat/vB.
fallbackfee=0.00002
maxconnections=24
listen=0
includeconf=extra.conf

[signet]
rpcbind=127.0.0.1
rpcallowip=127.0.0.1
rpcport=$RPC_PORT
$(cat "$ETC/bitcoind-rpcauth.line")
EOF
  if [[ "$TOR_MODE" == all ]]; then
    echo "# TOR_MODE=all: every peer connection and every broadcast goes through Tor (the server IP is not seen)."
    echo "proxy=127.0.0.1:9050"
  elif [[ "$TOR_MODE" == onion ]]; then
    echo "# TOR_MODE=onion: clearnet peers direct, onion peers through Tor. Use TOR_MODE=all to hide the server IP."
    echo "onion=127.0.0.1:9050"
  fi
} > "$NEW_CONF"
CONF_CHANGED=0
if ! cmp -s "$NEW_CONF" "$DATADIR/bitcoin.conf" 2>/dev/null; then
  install -o bitcoind -g bitcoind -m 0640 "$NEW_CONF" "$DATADIR/bitcoin.conf"; CONF_CHANGED=1
fi
rm -f "$NEW_CONF"

cat > /etc/systemd/system/bitcoind-signet.service <<EOF
[Unit]
Description=Bitcoin Core (signet) for the Zerosats internal test
After=network-online.target$( [[ "$TOR_MODE" == off ]] || echo " tor.service")
Wants=network-online.target$( [[ "$TOR_MODE" == off ]] || echo " tor.service")

[Service]
User=bitcoind
Group=bitcoind
Type=simple
ExecStart=/usr/local/bin/bitcoind -datadir=$DATADIR -conf=$DATADIR/bitcoin.conf -printtoconsole=0
Restart=on-failure
RestartSec=30
TimeoutStopSec=600
PrivateTmp=true
ProtectSystem=full
NoNewPrivileges=true
MemoryMax=2G

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable bitcoind-signet >/dev/null 2>&1
if [[ $CONF_CHANGED == 1 ]] || ! systemctl is-active --quiet bitcoind-signet; then systemctl restart bitcoind-signet; fi
for _ in $(seq 60); do cli getblockchaininfo >/dev/null 2>&1 && break; sleep 3; done
cli getblockchaininfo >/dev/null || die "bitcoind RPC does not answer; see sudo tail $DATADIR/signet/debug.log"

step "node wallets (keys generated inside bitcoind on this server)"
# zsat-relay: the node's own BTC for paying fees of fully private TRANSFER/LIST (M5 3a).
# zsat-hot:   the small voucher auto-pay hot wallet (M5 3b); topped up monthly from the 2-of-3 voucher wallet.
ensure_wallet() {
  local name="$1"
  if cli listwallets | jq -e --arg n "$name" 'index($n) != null' >/dev/null; then return; fi
  if cli listwalletdir | jq -e --arg n "$name" '.wallets | map(.name) | index($n) != null' >/dev/null; then
    cli loadwallet "$name" true >/dev/null
  else
    cli -named createwallet wallet_name="$name" descriptors=true load_on_startup=true >/dev/null
  fi
}
wallet_address() {  # one fixed address per role, created once and remembered (addresses are public)
  local wallet="$1" role="$2" file="$ETC/$2.address"
  if [[ ! -s "$file" ]]; then cli -rpcwallet="$wallet" getnewaddress "$role" bech32m > "$file"; fi
  cat "$file"
}
ensure_wallet "$RELAY_WALLET"
RELAY_FUND_ADDRESS="$(wallet_address "$RELAY_WALLET" relay-funding)"
# Where this node's voucher settlements are paid: the operator's own address if given, else one in zsat-relay.
PAYOUT_ADDRESS="$NODE_PAYOUT_ADDRESS"
[[ -n "$PAYOUT_ADDRESS" ]] || PAYOUT_ADDRESS="$(wallet_address "$RELAY_WALLET" node-payout)"
PAYOUT_CHECK="$(cli validateaddress "$PAYOUT_ADDRESS")"
[[ "$(jq -r .isvalid <<<"$PAYOUT_CHECK")" == true ]] || die "NODE_PAYOUT_ADDRESS is not a valid signet address"
NODE_PAYOUT_SCRIPT="$(jq -r .scriptPubKey <<<"$PAYOUT_CHECK")"
HOT_ADDRESS=""; HOT_SCRIPT=""
if [[ "$ROLE" == official ]]; then
  ensure_wallet "$HOT_WALLET"
  HOT_ADDRESS="$(wallet_address "$HOT_WALLET" voucher-hot)"
  HOT_SCRIPT="$(cli -rpcwallet="$HOT_WALLET" getaddressinfo "$HOT_ADDRESS" | jq -r .scriptPubKey)"
fi

# ---------------------------------------------------------------------------------------------------- Node.js
step "Node.js 22"
PINNED_NODE_VERSION="22.23.5"   # the node refuses to start on any other version (node:sqlite); change only together with the validator pin
NODE_VERSION="${NODE_VERSION#v}"; NODE_VERSION="${NODE_VERSION:-$PINNED_NODE_VERSION}"
if [[ "$NODE_VERSION" != "$PINNED_NODE_VERSION" ]]; then note "NODE_VERSION $NODE_VERSION replaced by pinned $PINNED_NODE_VERSION"; NODE_VERSION="$PINNED_NODE_VERSION"; fi
NODE_DIR="/opt/node-v$NODE_VERSION"
if [[ ! -x "$NODE_DIR/bin/node" ]]; then
  DL="$(mktemp -d)"; NODE_TAR="node-v$NODE_VERSION-linux-x64.tar.xz"
  curl -fsSL -o "$DL/$NODE_TAR" "https://nodejs.org/dist/v$NODE_VERSION/$NODE_TAR"
  curl -fsSL -o "$DL/SHASUMS256.txt" "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt"
  (cd "$DL" && grep " $NODE_TAR\$" SHASUMS256.txt | sha256sum --check --quiet) || die "Node.js checksum mismatch"
  install -d "$NODE_DIR"; tar -xJf "$DL/$NODE_TAR" -C "$NODE_DIR" --strip-components=1; rm -rf "$DL"
fi
for bin in node npm npx; do ln -sfn "$NODE_DIR/bin/$bin" "/usr/local/bin/$bin"; done
note "node $(/usr/local/bin/node -v)"

# ---------------------------------------------------------------------------------------------------- Zerosats node
step "Zerosats node code"
# Stop the node first: only one process may use the relay carrier index file, old and new node versions must never
# run side by side, and a clean stop leaves no half-written files behind.
if systemctl is-active --quiet zsat-node; then systemctl stop zsat-node; fi
# Build under a separate identity with no access to node/wallet credentials. A fresh
# workspace avoids executing a previous deployment's pip/npm files as root. systemd
# kills the whole build cgroup before root takes ownership of the resulting files.
id zsat-build >/dev/null 2>&1 || useradd --system --no-create-home --home /nonexistent --shell /usr/sbin/nologin zsat-build
[[ "$(id -u zsat-build)" != 0 && "$(id -Gn zsat-build)" == zsat-build ]] \
  || die "zsat-build must be an unprivileged account with only its own group"
BUILD="$(mktemp -d /opt/zsat-build.XXXXXXXX)"
BUILD_UNIT="${BUILD##*/}.service"
cleanup_build() {
  local status=$?
  trap - EXIT
  # Stop any remaining build processes before touching their output (also on signals).
  systemctl stop "$BUILD_UNIT" >/dev/null 2>&1 || true
  # No trailing slash: rm removes symlinks themselves, never their targets.
  if [[ "$BUILD" == /opt/zsat-build.* && "$BUILD" != /opt/zsat-build. ]]; then
    rm -rf -- "$BUILD" || status=1
  fi
  exit "$status"
}
trap cleanup_build EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
chmod 0755 "$BUILD"
install -d -o zsat-build -g zsat-build -m 0700 "$BUILD/work"
rsync -a --no-owner --no-group --exclude node_modules "$BUNDLE/validator/" "$BUILD/work/app/"
chown -hR zsat-build:zsat-build "$BUILD/work"
# Build at the final absolute path inside the sandbox so pip shebangs stay valid.
# The bind mount keeps the host's existing venv untouched until publication.
[[ ! -L "$VENV" ]] || die "$VENV must not be a symlink"
if [[ -e "$VENV" ]]; then
  [[ -d "$VENV" && "$(stat -c %u "$VENV")" == 0 && -z "$(find -P "$VENV" -maxdepth 0 -perm /022 -print)" ]] \
    || die "$VENV must be a root-owned directory and not group/world writable"
fi
install -d -o root -g root -m 0755 "$VENV"
install -d -o zsat-build -g zsat-build -m 0755 "$BUILD/work/venv"
systemd-run --quiet --wait --pipe --collect --unit="$BUILD_UNIT" \
  --property=User=zsat-build --property=Group=zsat-build \
  --property=NoNewPrivileges=yes --property=CapabilityBoundingSet= \
  --property=ProtectSystem=strict --property=ProtectHome=yes \
  --property=PrivateTmp=yes --property=PrivateDevices=yes \
  --property=ProtectKernelTunables=yes --property=ProtectKernelModules=yes \
  --property=ProtectControlGroups=yes --property=ProtectProc=invisible \
  --property=RestrictSUIDSGID=yes --property=RestrictAddressFamilies="AF_INET AF_INET6" \
  --property=InaccessiblePaths="$ETC -$STATE $DATADIR -$APP" \
  --property=BindPaths="$BUILD/work/venv:$VENV" \
  --property=ReadWritePaths="$BUILD/work $VENV" \
  /usr/bin/env -i HOME="$BUILD/work" PATH=/usr/local/bin:/usr/bin:/bin \
  /bin/bash -euo pipefail -c '
    cd "$1/app"
    npm ci --ignore-scripts --omit=dev --no-audit --no-fund --loglevel=error
    python3 -m venv "$2"
    if [[ -f e2e1/requirements.txt ]]; then
      "$2/bin/python" -m pip install -q --disable-pip-version-check -r e2e1/requirements.txt
    else
      "$2/bin/python" -m pip install -q --disable-pip-version-check embit==0.8.0
    fi
    "$2/bin/python" -c "import embit"
    node --input-type=module -e "await import(\"./e2e1/src/formal-replay-callbacks.mjs\")"
  ' build "$BUILD/work" "$VENV" || die "isolated dependency build failed; nothing published"
chown -hR root:root "$BUILD/work"
chmod -R go-w "$BUILD/work"
chmod 0755 "$BUILD/work"
[[ -f "$BUILD/work/app/e2e1/scripts/extract_chain_transactions.py" ]] || die "chain extractor missing from the bundle"
for vk in "$BUILD/work"/app/e2e1/build/*/verification_key.json; do [[ -s "$vk" ]] || die "verification keys missing from the bundle"; done
# Refuse a redirected publication root; recursive removal does not follow links.
[[ ! -L "$VENV" && ! -L "$BUILD/work/venv" && -d "$BUILD/work/venv" ]] \
  || die "venv publication paths must be real directories"
rm -rf -- "$VENV"
mv -T -- "$BUILD/work/venv" "$VENV"
install -d -o root -g root -m 0755 "$APP"
rsync -a --delete "$BUILD/work/app/" "$APP/"
if [[ -f "$BUNDLE/MANIFEST" ]]; then install -m 0644 "$BUNDLE/MANIFEST" "$ETC/deployed-MANIFEST"; fi
cd /   # zsat cannot enter the invoking directory (/root); run the sudo -u zsat commands below from /
sudo -u zsat env PATH="$VENV/bin:/usr/local/bin:/usr/bin:/bin" python3 -c 'import embit' \
  || die "python package embit is not importable for the node"
sudo -u zsat /usr/local/bin/node --input-type=module -e "await import('$APP/e2e1/src/formal-replay-callbacks.mjs')" \
  || die "node code does not load (missing dependency?)"
[[ ! -L "$STATE" ]] || die "$STATE must not be a symlink"
install -d -o zsat -g zsat -m 0700 "$STATE"
chmod 0700 "$STATE"; chown zsat:zsat "$STATE"
[[ "$(stat -c '%U %a' "$STATE")" == "zsat 700" ]] || die "$STATE must be owned by zsat with mode 700 (it holds the node and relay keys)"
sudo -u zsat find "$STATE" -maxdepth 1 -name '*.tmp' -delete   # leftovers of an interrupted atomic write

RELAY_SUPPORTED=0
if grep -q 'ZSAT_RELAY_ENABLED' "$APP/e2e1/node-api/main.mjs"; then RELAY_SUPPORTED=1; fi
PRESIGN_SUPPORTED=0
if grep -q 'ZSAT_PRESIGN_STATE_FILE' "$APP/e2e1/node-api/main.mjs"; then PRESIGN_SUPPORTED=1; fi
if [[ $RELAY_SUPPORTED == 1 && ! -s "$STATE/relay-carrier.key" ]]; then
  sudo -u zsat bash -c "umask 077; printf 'zsat-relay-carrier-v1\nseed=%s\nnext_index=0\n' \"\$(openssl rand -hex 32)\" > '$STATE/relay-carrier.key'"
fi

# The relay carrier index file must exist before the node starts (it refuses with RELAY_CARRIER_INDEX_MISSING, so a
# restored key can never silently restart at index 0). A fresh v1 key file starts at 0; a v2 key without its index is
# not guessed at: restore the index from the backup instead.
if [[ $RELAY_SUPPORTED == 1 && ! -e "$STATE/relay-carrier-index.json" ]]; then
  if head -1 "$STATE/relay-carrier.key" | grep -q '^zsat-relay-carrier-v1$'; then
    sudo -u zsat bash -c "umask 077; printf 'zsat-relay-carrier-index-v1\nnext_index=0\n' > '$STATE/relay-carrier-index.json'"
  else
    die "$STATE/relay-carrier-index.json is missing but the relay key is not a fresh v1 file: restore the index from the backup (README: 恢复), do not create a new one"
  fi
fi

# Automatic DIGESTs: the node signs with its own key (mode 600, never printed): kept, imported from the wallet's
# activation code, or generated, as node_key_preflight decided; only the public key nodeSignPk is shown, for the STAKE
# that registers this node. Fees come from the relay wallet.
DIGEST_SUPPORTED=0; NODE_SIGN_PK=""
SIGN_TOOL=node-api/node-sign-key.mjs
if [[ -e "$APP/e2e1/$SIGN_TOOL" ]]; then
  DIGEST_SUPPORTED=1
  node_key_install
  [[ "$(stat -c '%U %a' "$STATE/node-sign.key")" == "zsat 600" ]] || die "$STATE/node-sign.key must be owned by zsat with mode 600"
  # The DIGEST state file holds carrier commitment keys; the node refuses to start unless it is mode 600.
  if [[ -e "$STATE/digest-state.json" ]]; then chown zsat:zsat "$STATE/digest-state.json"; chmod 0600 "$STATE/digest-state.json"; fi
fi

RPC_URL="http://127.0.0.1:$RPC_PORT"
if [[ $RELAY_SUPPORTED == 1 ]]; then RPC_URL="$RPC_URL/wallet/$RELAY_WALLET"; fi
# The public API URL is decided only after TLS (below), but the node restarts before that: keep the current value so the
# restart loads it, and the TLS step restarts the node again only when the URL really changes.
PREVIOUS_PUBLIC_API_LINE="$(grep -m1 '^ZSAT_PUBLIC_API_URL=' "$ETC/node.env" 2>/dev/null || true)"
# An operator-set upgrade signal (ZSAT_DIGEST_UPGRADE_SIGNAL, set by hand while this node proposes or votes for a rule
# upgrade) must survive a redeploy: dropping it would make the next DIGEST carry no signal and withdraw this node's vote.
PREVIOUS_UPGRADE_SIGNAL_LINE="$(grep -m1 '^ZSAT_DIGEST_UPGRADE_SIGNAL=' "$ETC/node.env" 2>/dev/null || true)"
# The operator's list of stakes this node signs DIGESTs for (M6, set by hand) must survive a redeploy too: without it
# the node would fall back to the earliest stake with its key, which may be a stranger's. node_served_stakes_preflight
# validated and normalized it before anything changed.
PREVIOUS_SERVED_STAKES_LINE="$NODE_SERVED_STAKES_LINE"
{
  cat <<EOF
# Managed by Zerosats install.sh (re-run it to change). The node never logs client addresses.
ZSAT_NETWORK=$NETWORK
ZSAT_CONFIG=$APP/e2e1/config.signet.json
ZSAT_API_HOST=127.0.0.1
ZSAT_API_PORT=$API_LOCAL_PORT
ZSAT_BITCOIND_RPC_URL=$RPC_URL
ZSAT_BITCOIND_CREDENTIALS=$CREDENTIALS
ZSAT_POLL_SECONDS=15
EOF
# nginx (below) terminates TLS on this host and sets X-Real-IP; with this the node counts relay limits per client
# instead of once for the proxy. Only validators that have node-api/client-address.mjs read it.
if [[ -f "$APP/e2e1/node-api/client-address.mjs" ]]; then echo "ZSAT_CLIENT_ADDRESS_HEADER=x-real-ip"; fi
  if [[ $RELAY_SUPPORTED == 1 ]]; then
    cat <<EOF
ZSAT_RELAY_ENABLED=true
ZSAT_RELAY_NODE_PAYOUT_SCRIPT_HEX=$NODE_PAYOUT_SCRIPT
ZSAT_RELAY_CARRIER_KEY_FILE=$STATE/relay-carrier.key
ZSAT_RELAY_CARRIER_INDEX_FILE=$STATE/relay-carrier-index.json
ZSAT_RELAY_QUOTES_FILE=$STATE/relay-quotes.json
EOF
  fi
  if [[ $DIGEST_SUPPORTED == 1 ]]; then
    cat <<EOF
ZSAT_NODE_SIGN_KEY_FILE=$STATE/node-sign.key
ZSAT_DIGEST_STATE_FILE=$STATE/digest-state.json
EOF
  fi
  if [[ $PRESIGN_SUPPORTED == 1 ]]; then
    echo "ZSAT_PRESIGN_STATE_FILE=$STATE/presign-state.json"
  fi
  # The node recreates this file empty at every start and replays into it; with off it keeps the index in memory and
  # an old file is left unused (delete it by hand to free the disk).
  if [[ "$ORIGIN_INDEX" == on ]]; then echo "ZSAT_ORIGIN_INDEX_FILE=$STATE/origin-index.sqlite"; fi
  # Voucher auto-pay (M5 3b, official server only) is not in the node yet; when it lands it reads its wallet here.
  if [[ "$ROLE" == official ]]; then echo "ZSAT_PAYOUT_BITCOIND_WALLET=$HOT_WALLET"; fi
  if [[ -n "$PREVIOUS_PUBLIC_API_LINE" ]]; then echo "$PREVIOUS_PUBLIC_API_LINE"; fi
  if [[ -n "$PREVIOUS_UPGRADE_SIGNAL_LINE" ]]; then echo "$PREVIOUS_UPGRADE_SIGNAL_LINE"; fi
  if [[ -n "$PREVIOUS_SERVED_STAKES_LINE" ]]; then echo "$PREVIOUS_SERVED_STAKES_LINE"; fi
} > "$ETC/node.env.new"
chown root:zsat "$ETC/node.env.new"; chmod 0640 "$ETC/node.env.new"; mv "$ETC/node.env.new" "$ETC/node.env"

cat > /etc/systemd/system/zsat-node.service <<EOF
[Unit]
Description=Zerosats node data API (signet internal test)
After=bitcoind-signet.service
Requires=bitcoind-signet.service

[Service]
User=zsat
Group=zsat
Type=simple
WorkingDirectory=$APP/e2e1
EnvironmentFile=$ETC/node.env
Environment=PATH=$VENV/bin:/usr/local/bin:/usr/bin:/bin
Environment=NODE_OPTIONS=--max-old-space-size=1600
ExecStart=/usr/local/bin/node node-api/main.mjs
Restart=on-failure
RestartSec=30
PrivateTmp=true
ProtectSystem=full
ProtectHome=true
NoNewPrivileges=true
ReadWritePaths=$STATE
UMask=0077
MemoryMax=2400M

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload

# The node starts only once the validator has frozen MINT_START_HEIGHT for signet. While bitcoind is still in its
# initial sync the node waits by itself (/status reports syncing, other endpoints 503 NODE_SYNCING).
CHAIN="$(cli getblockchaininfo)"
BLOCKS="$(jq -r .blocks <<<"$CHAIN")"; HEADERS="$(jq -r .headers <<<"$CHAIN")"
NODE_STATE=""
START_TOOL=node-api/print-mint-start-height.mjs
MINT_START=""
if [[ ! -e "$APP/e2e1/$START_TOOL" ]]; then
  systemctl disable --now zsat-node >/dev/null 2>&1 || true
  NODE_STATE="not started: this validator version has no $START_TOOL; deploy a newer commit"
elif ! START_OUT="$(cd "$APP/e2e1" && sudo -u zsat /usr/local/bin/node "$START_TOOL" --network "$NETWORK" 2>&1)"; then
  systemctl disable --now zsat-node >/dev/null 2>&1 || true
  if grep -q MINT_START_HEIGHT_NOT_FROZEN <<<"$START_OUT"; then
    NODE_STATE="not started: the signet start height is not frozen in this validator version yet; deploy the frozen commit"
  else
    NODE_STATE="not started: $START_TOOL failed: $(tail -1 <<<"$START_OUT")"
  fi
elif MINT_START="$(tail -1 <<<"$START_OUT" | tr -d '[:space:]')"; [[ ! "$MINT_START" =~ ^[0-9]+$ ]]; then
  systemctl disable --now zsat-node >/dev/null 2>&1 || true
  NODE_STATE="not started: $START_TOOL printed '$MINT_START', not a block height"
else
  systemctl enable zsat-node >/dev/null 2>&1
  systemctl restart zsat-node
  # What the running node loaded: the TLS step compares against this to decide whether to restart again.
  install -o root -g root -m 0600 "$ETC/node.env" "$DEPLOY_STATE/node.env.applied"
  for _ in $(seq 40); do curl -fsS -m 3 "http://127.0.0.1:$API_LOCAL_PORT/status" >/dev/null 2>&1 && break; sleep 3; done
  if curl -fsS -m 3 "http://127.0.0.1:$API_LOCAL_PORT/status" >/dev/null 2>&1; then
    NODE_STATE="running; protocol start height $MINT_START (bitcoind at $BLOCKS/$HEADERS)"
  else
    NODE_ERR="$(journalctl -u zsat-node -n 20 --no-pager 2>/dev/null | grep -iE 'failed to start|error|mismatch' | tail -1 || true)"
    NODE_STATE="FAILED: started but /status not answering${NODE_ERR:+ ($NODE_ERR)}; see: sudo journalctl -u zsat-node -n 50"
    NODE_FAILED=1
  fi
fi

# ---------------------------------------------------------------------------------------------------- website
step "HTTPS on the IP, no domain ($ROLE)"
install -d -m 0755 "$ACME_ROOT"
API_ORIGIN="https://$API_HOST:$API_PUBLIC_PORT"
if [[ "$ROLE" == official ]]; then
  install -d -m 0755 "$WEB_ROOT"
  rsync -a --delete "$BUNDLE/web/" "$WEB_ROOT/"
  chown -R root:root "$WEB_ROOT"
  CSP="$(sed -n 's/^[[:space:]]*Content-Security-Policy:[[:space:]]*//p' "$WEB_ROOT/_headers" 2>/dev/null | head -1)"
  [[ -n "$CSP" ]] || die "web build has no Content-Security-Policy in _headers"
  # The browser talks to every node the build lists: this server's API plus NODE_URLS.
  CONNECT="$API_ORIGIN"
  for url in ${NODE_URLS//,/ }; do [[ "$url" == "$API_ORIGIN" ]] || CONNECT="$CONNECT $url"; done
  CSP="${CSP/"connect-src 'self'"/"connect-src 'self' $CONNECT"}"
  grep -q "$API_ORIGIN" <<<"$CSP" || die "could not add the node API origins to connect-src"
else
  rm -rf "$WEB_ROOT"
fi

install -d -m 0755 "$ETC/tls"
if [[ ! -e "$ETC/tls/fullchain.pem" ]]; then
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 30 -subj "/CN=$API_HOST" \
    -addext "subjectAltName=IP:$PUBLIC_IP" -keyout "$ETC/tls/selfsigned.key" -out "$ETC/tls/selfsigned.pem" 2>/dev/null
  chmod 0600 "$ETC/tls/selfsigned.key"
  ln -sfn "$ETC/tls/selfsigned.pem" "$ETC/tls/fullchain.pem"; ln -sfn "$ETC/tls/selfsigned.key" "$ETC/tls/privkey.pem"
fi

cat > /etc/nginx/conf.d/zsat-limits.conf <<'EOF'
# Managed by Zerosats install.sh. Per-connection rate limits; addresses stay in memory only, nothing is logged.
limit_req_zone $binary_remote_addr zone=zsat_api:10m rate=20r/s;
limit_req_zone $binary_remote_addr zone=zsat_relay:10m rate=1r/s;
limit_req_zone $binary_remote_addr zone=zsat_peer:10m rate=1r/s;
EOF
# Pages and other unhashed files are revalidated on every load, so a redeploy (new CSP, new node list) reaches browsers
# at once; Vite's content-hashed files under /assets/ never change and may be cached for good.
cat > /etc/nginx/conf.d/zsat-cache.conf <<'EOF'
# Managed by Zerosats install.sh.
map $uri $zsat_cache_control {
  default    "no-cache";
  ~^/assets/ "public, max-age=31536000, immutable";
}
EOF
# Wallet scans pull megabytes of JSON per connect; compressed they are about 1/20 the size (project decision).
# Responses are public chain data and static files, with no cookies or secrets, so compression leaks nothing.
cat > /etc/nginx/conf.d/zsat-gzip.conf <<'EOF'
# Zerosats: compress JSON, JS and CSS. API data is public chain data, no secrets or cookies.
gzip_vary on;
gzip_proxied any;
gzip_comp_level 5;
gzip_min_length 1024;
gzip_types application/json application/javascript text/javascript text/css text/plain image/svg+xml application/wasm;
EOF
{
cat <<EOF
# Managed by Zerosats install.sh. No access log on purpose.
server {
  listen 80 default_server;
  server_name _;
  access_log off;
  location ^~ /.well-known/acme-challenge/ { root $ACME_ROOT; default_type text/plain; }
  location / { return 301 https://\$host\$request_uri; }
}
EOF
if [[ "$ROLE" == official ]]; then cat <<EOF
server {
  listen 443 ssl default_server;
  server_name _;
  access_log off;
  error_log /var/log/nginx/zsat-error.log crit;
  ssl_certificate $ETC/tls/fullchain.pem;
  ssl_certificate_key $ETC/tls/privkey.pem;
  ssl_protocols TLSv1.2 TLSv1.3;
  root $WEB_ROOT;
  index index.html;
  add_header Content-Security-Policy "$CSP" always;
  add_header X-Content-Type-Options nosniff always;
  add_header Referrer-Policy no-referrer always;
  add_header Cache-Control \$zsat_cache_control always;
  $HSTS_HEADER
  location = /_headers { return 404; }
  location ~ \.wasm\$ { types { } default_type application/wasm; }
  location / { try_files \$uri \$uri/ /index.html; }
}
EOF
fi
cat <<EOF
server {
  listen $API_PUBLIC_PORT ssl;
  server_name _;
  access_log off;
  error_log /var/log/nginx/zsat-error.log crit;
  ssl_certificate $ETC/tls/fullchain.pem;
  ssl_certificate_key $ETC/tls/privkey.pem;
  ssl_protocols TLSv1.2 TLSv1.3;
  client_max_body_size 1m;
  proxy_set_header Host \$host;
  # Overwrites whatever the client sent: the node trusts this header only from this proxy (loopback).
  proxy_set_header X-Real-IP \$remote_addr;
  proxy_read_timeout 120s;
  # The website (another origin) and other nodes' pages read this API from the browser: public data, no cookies,
  # so any origin may read it. Our own CORS headers replace whatever the node sends, so they never double up.
  location /relay/ {
    limit_req zone=zsat_relay burst=5 nodelay;
    if (\$request_method = OPTIONS) { add_header Access-Control-Allow-Origin "*" always; add_header Access-Control-Allow-Methods "GET, POST, OPTIONS" always; add_header Access-Control-Allow-Headers "content-type" always; add_header Access-Control-Max-Age 86400 always; return 204; }
    proxy_hide_header Access-Control-Allow-Origin;
    add_header Access-Control-Allow-Origin "*" always;
    proxy_pass http://127.0.0.1:$API_LOCAL_PORT;
  }
  # M22: other nodes forward sellers' presignatures here (batches of at most 32, about 130 KB). Node to node, so no
  # CORS; its own limit, so forwarding and the wallets' API traffic do not share one budget.
  location /peer/ {
    limit_req zone=zsat_peer burst=5 nodelay;
    client_max_body_size 256k;
    proxy_pass http://127.0.0.1:$API_LOCAL_PORT;
  }
  location / {
    limit_req zone=zsat_api burst=40 nodelay;
    if (\$request_method = OPTIONS) { add_header Access-Control-Allow-Origin "*" always; add_header Access-Control-Allow-Methods "GET, POST, OPTIONS" always; add_header Access-Control-Allow-Headers "content-type" always; add_header Access-Control-Max-Age 86400 always; return 204; }
    proxy_hide_header Access-Control-Allow-Origin;
    add_header Access-Control-Allow-Origin "*" always;
    proxy_pass http://127.0.0.1:$API_LOCAL_PORT;
  }
}
EOF
} > /etc/nginx/sites-available/zsat
ln -sfn /etc/nginx/sites-available/zsat /etc/nginx/sites-enabled/zsat
rm -f /etc/nginx/sites-enabled/default
nginx -t -q
systemctl enable nginx >/dev/null 2>&1
systemctl reload nginx 2>/dev/null || systemctl restart nginx

TLS_STATE="self-signed (browsers will warn; wallets will not use this node)"
TLS_TRUSTED=0
if [[ "$TLS" == letsencrypt ]]; then
  # With DOMAIN: a normal 90-day certificate for the name. Without: an IP-address certificate, which needs
  # Certbot >= 5.4 and the 6-day "shortlived" profile. The snap's timer renews either automatically.
  snap list certbot >/dev/null 2>&1 || snap install --classic certbot >/dev/null
  CERTBOT=/snap/bin/certbot
  if [[ -n "$DOMAIN" ]]; then
    CERT_NAME=zsat-domain; CERT_ARGS=(--domain "$DOMAIN"); CERT_KIND="Let's Encrypt certificate for $DOMAIN"
  else
    CERT_NAME=zsat-ip; CERT_ARGS=(--preferred-profile shortlived --ip-address "$PUBLIC_IP")
    CERT_KIND="Let's Encrypt IP certificate (6-day, auto-renewed)"
  fi
  if "$CERTBOT" certonly --non-interactive --agree-tos --register-unsafely-without-email --keep-until-expiring \
      --cert-name "$CERT_NAME" --webroot --webroot-path "$ACME_ROOT" "${CERT_ARGS[@]}" \
      --deploy-hook "systemctl reload nginx" >/dev/null 2>"$DEPLOY_STATE/certbot.err"; then
    ln -sfn "/etc/letsencrypt/live/$CERT_NAME/fullchain.pem" "$ETC/tls/fullchain.pem"
    ln -sfn "/etc/letsencrypt/live/$CERT_NAME/privkey.pem" "$ETC/tls/privkey.pem"
    nginx -t -q && systemctl reload nginx
    TLS_STATE="$CERT_KIND"; TLS_TRUSTED=1
  else
    TLS_STATE="self-signed: Let's Encrypt failed ($(tail -1 "$DEPLOY_STATE/certbot.err")); is port 80 open in the provider's panel${DOMAIN:+, and does $DOMAIN point at $PUBLIC_IP}?"
  fi
fi

# The node announces public_api_url in its DIGESTs so wallets can find it on chain. Only a trusted certificate counts:
# a browser refuses self-signed https, so an untrusted address is left empty rather than announced.
PUBLIC_API_URL=""
if [[ $TLS_TRUSTED == 1 ]]; then PUBLIC_API_URL="$API_ORIGIN"; fi
sed -i '/^ZSAT_PUBLIC_API_URL=/d' "$ETC/node.env"
echo "ZSAT_PUBLIC_API_URL=$PUBLIC_API_URL" >> "$ETC/node.env"
if ! cmp -s "$ETC/node.env" "$DEPLOY_STATE/node.env.applied" 2>/dev/null && systemctl is-active --quiet zsat-node; then
  systemctl restart zsat-node
fi
install -o root -g root -m 0600 "$ETC/node.env" "$DEPLOY_STATE/node.env.applied"

# ---------------------------------------------------------------------------------------------------- summary
CONFIG_HOT="$(jq -r '.. | objects | .voucher_hot_payout_script? // empty' "$APP/e2e1/config.signet.json" | head -1)"
step "done ($ROLE)"
if [[ "$ROLE" == official ]]; then note "website:        https://$PUBLIC_IP/"; fi
note "node API:       $API_ORIGIN/status"
note "TLS:            $TLS_STATE"
if [[ -n "$PUBLIC_API_URL" ]]; then
  note "public_api_url: $PUBLIC_API_URL (announced in this node's DIGESTs)"
else
  note "public_api_url: NOT SET: no trusted certificate, so wallets cannot use this node; fix TLS and re-run"
fi
note "bitcoind:       v$BITCOIN_VERSION, blocks $BLOCKS / headers $HEADERS, Tor mode $TOR_MODE"
note "Zerosats node:  $NODE_STATE"
if [[ -n "$ONION_HOST" ]]; then note "SSH over Tor:   $ONION_HOST (port 22)"; fi
if [[ $RELAY_SUPPORTED == 1 ]]; then
  note "relay wallet:   fund with signet coins (at least 2 UTXOs): $RELAY_FUND_ADDRESS"
else
  note "relay wallet:   created; node code in this bundle has no relay yet (M5 3a not merged)"
fi
if [[ $DIGEST_SUPPORTED == 1 ]]; then
  printf '\n  ================================================================================\n'
  printf '  nodeSignPk: %s\n' "$NODE_SIGN_PK"
  if [[ "$NODE_KEY_ORIGIN" == wallet-v1 ]]; then
    printf '  节点 #%s 公钥 %s（指纹 %s）。\n' "$NODE_KEY_INDEX" "$NODE_SIGN_PK" "$(node_key_fingerprint "$NODE_SIGN_PK")"
    printf '  和质押页面上的指纹核对一致后即可质押。这把密钥可以随时在质押页面重新导出。\n'
    printf '  Node #%s, fingerprint %s: check it matches the staking page, then stake.\n' \
      "$NODE_KEY_INDEX" "$(node_key_fingerprint "$NODE_SIGN_PK")"
    printf '  The key can be exported again from the staking page at any time. DIGEST fees come from the relay wallet.\n'
  else
    printf '  Paste it into the staking page. DIGEST fees come from the relay wallet.\n'
    printf '  请备份 /var/lib/zsat/node-sign.key，丢失后这笔质押将永远无法解除。\n'
    printf '  Back it up (README: "节点签名密钥：备份和恢复") and copy it off before any OS reinstall.\n'
  fi
  printf '  ================================================================================\n\n'
else
  note "auto DIGEST:    not in this node version"
fi
note "node payout:    $PAYOUT_ADDRESS (voucher settlements for relayed transactions are paid here)"
if [[ "$ROLE" == official ]]; then note "hot wallet:     $HOT_ADDRESS"; fi
if [[ "$ROLE" == official && -n "$CONFIG_HOT" && "$CONFIG_HOT" != "$HOT_SCRIPT" ]]; then
  note "ATTENTION:      config.signet.json voucher_hot_payout_script ($CONFIG_HOT) is not this server's hot wallet"
  note "                ($HOT_SCRIPT). Settlement from this server only counts after the config uses this script."
fi
install -m 0755 "$BUNDLE/deploy/status.sh" /usr/local/sbin/zsat-status
note "status any time: sudo zsat-status"
if [[ "${NODE_FAILED:-0}" == 1 ]]; then echo "STOP: the Zerosats node did not start (see the Zerosats node line above)" >&2; exit 1; fi
