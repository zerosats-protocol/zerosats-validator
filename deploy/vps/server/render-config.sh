# shellcheck shell=bash disable=SC2034
# What install.sh does differently per network, and the configuration files it writes. Sourced by install.sh; every
# render_* function only prints, so e2e1/test/deploy-render-config.test.mjs runs them on a developer machine and compares
# the signet files with the ones both signet servers run on. Written for bash 3.2 as well.
# Needs from install.sh: die, note, cli, and the variables each function names.

# The rehearsal runs mainnet's rules on Bitcoin signet. So what a file says about Bitcoin follows CORE_CHAIN, the chain
# bitcoind is on, and what the Zerosats node needs follows mainnet_rules; nothing asks whether NETWORK is signet to
# tell the two chains apart.
mainnet_rules() { [[ "$NETWORK" == mainnet || "$NETWORK" == rehearsal ]]; }

# The Bitcoin Core release a new server gets, on every network. Fixed here, as Node.js is in install.sh: the newest one
# listed on bitcoincore.org is nobody's choice, and may be listed before it can be downloaded.
PINNED_BITCOIN_VERSION=32.1

# network_profile <network>: ports, paths and limits of one network. Signet's values are those of the running servers.
network_profile() {
  case "$1" in
    signet)
      DATADIR=/var/lib/bitcoind-signet; RPC_PORT=38332; BITCOIND_UNIT=bitcoind-signet
      CHAIN_DIR=signet; CORE_CHAIN=signet; COINS="signet coins"
      DEFAULT_ORIGIN_INDEX=off; DEFAULT_RELAY=on
      PINNED_BITCOIN_SHA256=""
      ;;
    rehearsal)
      DATADIR=/var/lib/bitcoind-signet; RPC_PORT=38332; BITCOIND_UNIT=bitcoind-signet
      CHAIN_DIR=signet; CORE_CHAIN=signet; COINS="signet coins"
      DEFAULT_ORIGIN_INDEX=on; DEFAULT_RELAY=off
      PINNED_BITCOIN_SHA256=""
      ;;
    mainnet)
      DATADIR=/var/lib/bitcoind-mainnet; RPC_PORT=8332; BITCOIND_UNIT=bitcoind-mainnet
      CHAIN_DIR=.; CORE_CHAIN=main; COINS="BTC"
      DEFAULT_ORIGIN_INDEX=on; DEFAULT_RELAY=off
      # sha256 of bitcoin-32.1-x86_64-linux-gnu.tar.gz. Filled in by a person who checked the builder signatures on
      # another machine; while it is empty install.sh refuses mainnet.
      PINNED_BITCOIN_SHA256=""
      ;;
    *) die "NETWORK must be signet, rehearsal or mainnet, not '$1'" ;;
  esac
  NODE_CONFIG="config.$1.json"
}

# choose_network <deploy.conf path> <requested network or "">: the network this server runs. A server never changes
# network: its keys, wallets and chain data belong to one. A deploy.conf without NETWORK was written for signet.
choose_network() {
  local settings=$1 requested=$2 installed=""
  if [[ -f "$settings" ]]; then installed="$(sed -n 's/^NETWORK=//p' "$settings" | tail -1)"; installed="${installed:-signet}"; fi
  NETWORK="${requested:-${installed:-signet}}"
  [[ "$NETWORK" == signet || "$NETWORK" == rehearsal || "$NETWORK" == mainnet ]] \
    || die "NETWORK must be signet, rehearsal or mainnet, not '$NETWORK'"
  [[ -z "$installed" || "$NETWORK" == "$installed" ]] \
    || die "this server is installed for $installed; it cannot become a $NETWORK server. Install $NETWORK on a fresh one"
}

# network_settings: ORIGIN_INDEX and RELAY with the network's defaults, refusing what its nodes cannot run with.
network_settings() {
  ORIGIN_INDEX="${ORIGIN_INDEX:-$DEFAULT_ORIGIN_INDEX}"; RELAY_MODE="${RELAY:-$DEFAULT_RELAY}"
  [[ "$ORIGIN_INDEX" == off || "$ORIGIN_INDEX" == on ]] || die "ORIGIN_INDEX must be off or on"
  [[ "$RELAY_MODE" == off || "$RELAY_MODE" == on ]] || die "RELAY must be off or on"
  if mainnet_rules; then
    [[ "$ORIGIN_INDEX" == on ]] || die "ORIGIN_INDEX=off: a $NETWORK node does not start without the on-disk origin index"
    [[ "$RELAY_MODE" == off ]] || die "RELAY=on: $NETWORK launches with the relay off, and the node refuses to start with it on"
  fi
}

# bitcoin_release <version>: the name its download has, "32.1" for 32.1.0.
bitcoin_release() { if [[ "$1" =~ ^[0-9]+\.[0-9]+\.0$ ]]; then echo "${1%.0}"; else echo "$1"; fi; }

# installed_bitcoin_version: the release of the bitcoind on this server as its download is named ("v32.1.0" is 32.1), or
# nothing when there is none. BITCOIND is for the tests.
installed_bitcoin_version() {
  local bitcoind="${BITCOIND:-/usr/local/bin/bitcoind}" first
  [[ -x "$bitcoind" ]] || return 0
  first="$("$bitcoind" -version 2>/dev/null)" || true
  first="${first%%$'\n'*}"
  [[ "$first" =~ version\ v([0-9]+\.[0-9]+(\.[0-9]+)?)(\ |$) ]] || { echo unknown; return 0; }
  bitcoin_release "${BASH_REMATCH[1]}"
}

# bitcoind_versions: the release of the bitcoind that answers, and the installed one when that is another: a replaced
# program file changes nothing until the next restart.
bitcoind_versions() {
  local answer running="?"
  answer="$(cli getnetworkinfo 2>/dev/null)" || true
  if [[ "$answer" =~ /Satoshi:([0-9]+(\.[0-9]+)+) ]]; then running="$(bitcoin_release "${BASH_REMATCH[1]}")"; fi
  if [[ "$running" == "$BITCOIN_VERSION" ]]; then echo "v$running"; return 0; fi
  echo "v$running is running, v$BITCOIN_VERSION is installed. Change over with: sudo systemctl restart $BITCOIND_UNIT" \
    "(the Zerosats node restarts with it)"
}

# bitcoin_version_check <BITCOIN_VERSION given for this run or "">: sets BITCOIN_VERSION, the release this server has
# after the run. Only a version given for this run replaces an installed bitcoind: an update of the website or the node
# changes nothing about it, upwards or downwards. A mainnet server installs only the pinned release.
bitcoin_version_check() {
  local given installed
  [[ -z "$1" || "$1" =~ ^[0-9]+\.[0-9]+(\.[0-9]+)?$ ]] || die "BITCOIN_VERSION $1 is not a release such as $PINNED_BITCOIN_VERSION"
  given="$(bitcoin_release "$1")"
  if [[ "$NETWORK" == mainnet ]]; then
    [[ -z "$given" || "$given" == "$PINNED_BITCOIN_VERSION" ]] \
      || die "BITCOIN_VERSION $1: mainnet installs the pinned $PINNED_BITCOIN_VERSION"
    [[ "$PINNED_BITCOIN_SHA256" =~ ^[0-9a-f]{64}$ ]] \
      || die "the sha256 of Bitcoin Core $PINNED_BITCOIN_VERSION is not pinned yet (PINNED_BITCOIN_SHA256 in render-config.sh)"
  fi
  installed="$(installed_bitcoin_version)"
  BITCOIN_VERSION="${given:-${installed:-$PINNED_BITCOIN_VERSION}}"
  [[ "$BITCOIN_VERSION" != unknown ]] \
    || die "cannot tell which version the installed bitcoind is; BITCOIN_VERSION=$PINNED_BITCOIN_VERSION replaces it"
}

# bitcoin_version_note: what to tell the operator when an installed bitcoind of another release was kept.
bitcoin_version_note() {
  [[ "$BITCOIN_VERSION" == "$PINNED_BITCOIN_VERSION" ]] \
    || note "kept as it is; a new server gets v$PINNED_BITCOIN_VERSION. Changing it is a step of its own: README, 升级 Bitcoin Core"
}

# node_config_check <config file>: a mainnet or rehearsal bundle carries that network's configuration, filled in.
node_config_check() {
  local found
  mainnet_rules || return 0
  found="$(jq -r '.. | objects | .network? // empty' "$1" | head -1)"
  [[ "$found" == "$NETWORK" ]] || die "$NODE_CONFIG is for '${found:-no network}', not $NETWORK"
  [[ "$(config_hot_script "$1")" =~ ^5120[0-9a-f]{64}$ ]] || die "$NODE_CONFIG has no voucher_hot_payout_script"
}

config_hot_script() { jq -r '.. | objects | .voucher_hot_payout_script? // empty' "$1" | head -1; }

# hot_wallet_check <script in the config> <script of this server's address> <can the wallet spend it: true|false>: on
# mainnet and the rehearsal the address is frozen in the code, so a server with another wallet, or with the right address
# but without its key, stops before it publishes anything. Signet only prints a warning at the end.
hot_wallet_check() {
  mainnet_rules || return 0
  [[ "$1" != "$2" || "$3" != true ]] || return 0
  [[ "$1" != "$2" ]] || die "the zsat-hot wallet on this server does not hold the key of the voucher hot address in $NODE_CONFIG: move it away and restore the right backup (README)"
  die "the zsat-hot wallet on this server ($2) is not the voucher hot wallet of $NODE_CONFIG ($1): move it away and restore the right backup (README)"
}

# Wallets of this server's bitcoind. Both use install.sh's cli.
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

# The voucher hot wallet of an official server. Uses HOT_WALLET, NODE_CONFIG and install.sh's cli; sets HOT_ADDRESS and HOT_SCRIPT.
# set_up_hot_wallet <validator directory>
set_up_hot_wallet() {
  local info spendable=unchecked
  ensure_wallet "$HOT_WALLET"
  HOT_ADDRESS="$(wallet_address "$HOT_WALLET" voucher-hot)"
  info="$(cli -rpcwallet="$HOT_WALLET" getaddressinfo "$HOT_ADDRESS")"
  HOT_SCRIPT="$(jq -r .scriptPubKey <<<"$info")"
  if mainnet_rules; then  # both: a wallet without private keys can own the address too
    spendable="$(cli -rpcwallet="$HOT_WALLET" getwalletinfo | jq --argjson info "$info" '.private_keys_enabled and $info.ismine')"
  fi
  hot_wallet_check "$(config_hot_script "$1/e2e1/$NODE_CONFIG")" "$HOT_SCRIPT" "$spendable"
}

# phase_two_height <validator directory>: the height at which that code opens phase two, or "none". The code runs as a
# user without rights, from a copy that this user can read.
phase_two_height() {
  local copy answer
  copy="$(mktemp -d)"
  mkdir -p "$copy/packages/zsat-core" "$copy/e2e1/scripts"
  cp -R "$1/packages/zsat-core/src" "$copy/packages/zsat-core/"
  cp "$1/e2e1/scripts/phase-two-height.mjs" "$copy/e2e1/scripts/" || true
  chmod -R a+rX "$copy"
  answer="$(sudo -u nobody /usr/local/bin/node "$copy/e2e1/scripts/phase-two-height.mjs" --network "$NETWORK")" || answer=""
  rm -rf "$copy"
  [[ "$answer" == none || "$answer" =~ ^[1-9][0-9]*$ ]] \
    || die "this validator version cannot say when phase two opens (scripts/phase-two-height.mjs)"
  echo "$answer"
}

# staged_hot_wallet <validator directory> <its phase_two_height>: mainnet and the rehearsal pay nobody for vouchers
# before phase two, so the hot wallet's key has no business on the server until then. A release that names the opening
# height is not installed without the wallet. Its address is frozen in the code, so it is restored and never made here.
staged_hot_wallet() {
  if [[ "$2" == none ]]; then HOT_WALLET=""; return 0; fi
  if [[ ! -s "$ETC/voucher-hot.address" ]] \
    || ! cli listwalletdir | jq -e --arg n "$HOT_WALLET" '.wallets | map(.name) | index($n) != null' >/dev/null; then
    die "this version opens phase two and bitcoind has no $HOT_WALLET wallet: restore the voucher hot wallet from its backup (README)"
  fi
  set_up_hot_wallet "$1"
}

# Checks of the version about to be published, in <validator directory>, before the running node is stopped.

# relay_index_check <validator directory>: a relay key that has been used has its carrier index beside it.
relay_index_check() {
  grep -q 'ZSAT_RELAY_ENABLED' "$1/e2e1/node-api/main.mjs" || return 0
  [[ -s "$STATE/relay-carrier.key" && ! -e "$STATE/relay-carrier-index.json" ]] || return 0
  [[ "$(head -1 "$STATE/relay-carrier.key")" == zsat-relay-carrier-v1 ]] \
    || die "$STATE/relay-carrier-index.json is missing but the relay key is not a fresh v1 file: restore the index from the backup (README: 恢复), do not create a new one"
}

# The build took at most 270 MB (npm ci; pip 43 MB), measured on a Mac 2026-12-13, so not on the servers' Linux. Its
# limit leaves room above that, and the memory asked for leaves some for the node and bitcoind as well.
BUILD_MEMORY_MAX_MB=768
BUILD_MEMORY_NEEDED_MB=1024
# build_memory_check: whether a server that has a node can build beside it. Swap does not count: what is swapped out
# then is the running node. MEMINFO is for the tests.
build_memory_check() {
  local available swap
  if [[ "${STOP_NODE_FIRST:-}" == 1 || ! -e /etc/systemd/system/zsat-node.service ]]; then return 0; fi
  available="$(awk '$1 == "MemAvailable:" { print int($2 / 1024) }' "${MEMINFO:-/proc/meminfo}")"
  swap="$(awk '$1 == "SwapFree:" { print int($2 / 1024) }' "${MEMINFO:-/proc/meminfo}")"
  [[ "$available" =~ ^[0-9]+$ ]] || die "cannot read how much memory is available; STOP_NODE_FIRST=1 builds without asking"
  (( available >= BUILD_MEMORY_NEEDED_MB )) || die "$available MB of memory are available and building beside the running node \
needs $BUILD_MEMORY_NEEDED_MB MB (free swap, ${swap:-0} MB, does not count: it would slow the node down). The node was left alone. Either free \
some memory, or run this again with STOP_NODE_FIRST=1: the node is then stopped during the build as well"
}

# running_node_check <validator directory>: a server that has a node gets only a version that can start, as far as that
# can be told without its data, and only with room for its files and the website's next to the old ones.
running_node_check() {
  local start needed available problem
  start="$(cd "$1/e2e1" && sudo -u zsat /usr/local/bin/node node-api/print-mint-start-height.mjs --network "$NETWORK" 2>&1)" \
    || die "this validator version cannot start on $NETWORK ($(tail -1 <<<"$start")); the installed node was left alone"
  [[ "$(tail -1 <<<"$start")" =~ ^[0-9]+$ ]] || die "print-mint-start-height.mjs printed no block height: $start"
  if mainnet_rules; then
    problem="$(cd "$1/e2e1" && sudo -u zsat /usr/local/bin/node scripts/check-launch-parameters.mjs --network "$NETWORK" \
      2>&1 < "$NODE_CONFIG")" || die "this version would not start on $NETWORK ($problem); the installed node was left alone"
  fi
  needed="$(du -sk "$1" | cut -f1)"
  if [[ "$ROLE" == official ]]; then needed=$((needed + $(du -sk "$BUNDLE/web" | cut -f1))); fi
  available="$(df -Pk "$APP" | awk 'NR == 2 { print $4 }')"
  (( available > needed + 102400 )) \
    || die "$APP has $((available / 1024)) MB free and the new version needs $((needed / 1024 + 100)) MB; the installed node was left alone"
}

# Uses DATADIR, RPC_PORT, TOR_MODE, CORE_CHAIN, ETC.
render_bitcoin_conf() {
  echo "# Managed by Zerosats install.sh: changes here are overwritten. Put local additions (addnode=...) in extra.conf."
  if [[ "$CORE_CHAIN" == signet ]]; then
    cat <<'CONF'
signet=1
server=1
txindex=0
prune=10000
# 300 MB: raising it OOM-killed bitcoind in a 4 GB container (2026-11-03); keep it.
dbcache=300
# signet often has no fee estimate; the relay wallet (DIGESTs, relayed txs) then pays 2 sat/vB.
fallbackfee=0.00002
CONF
  else
    cat <<'CONF'
server=1
txindex=0
# Not pruned: the node replays every block from the protocol start height each time it starts.
prune=0
dbcache=300
# No fallbackfee: without a fee estimate the wallet must fail rather than send a transaction that never confirms.
CONF
  fi
  cat <<CONF
maxconnections=24
listen=0
includeconf=extra.conf

[$CORE_CHAIN]
rpcbind=127.0.0.1
rpcallowip=127.0.0.1
rpcport=$RPC_PORT
$(cat "$ETC/bitcoind-rpcauth.line")
CONF
  if [[ "$TOR_MODE" == all ]]; then
    echo "# TOR_MODE=all: every peer connection and every broadcast goes through Tor (the server IP is not seen)."
    echo "proxy=127.0.0.1:9050"
  elif [[ "$TOR_MODE" == onion ]]; then
    echo "# TOR_MODE=onion: clearnet peers direct, onion peers through Tor. Use TOR_MODE=all to hide the server IP."
    echo "onion=127.0.0.1:9050"
  fi
}

# Uses DATADIR, TOR_MODE, NETWORK.
render_bitcoind_unit() {
  local tor="" purpose="Bitcoin Core (mainnet) for Zerosats"
  if [[ "$TOR_MODE" != off ]]; then tor=" tor.service"; fi
  if [[ "$NETWORK" == signet ]]; then purpose="Bitcoin Core (signet) for the Zerosats internal test"; fi
  if [[ "$NETWORK" == rehearsal ]]; then purpose="Bitcoin Core (signet) for the Zerosats rehearsal"; fi
  cat <<UNIT
[Unit]
Description=$purpose
After=network-online.target$tor
Wants=network-online.target$tor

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
UNIT
}

# Settings install.sh decides itself on every run. ZSAT_START_HEIGHT and the carrier seed are never valid next to what it
# writes, so an old line is dropped as before.
MANAGED_NODE_SETTINGS=" ZSAT_NETWORK ZSAT_CONFIG ZSAT_API_HOST ZSAT_API_PORT ZSAT_BITCOIND_RPC_URL ZSAT_BITCOIND_CREDENTIALS \
ZSAT_POLL_SECONDS ZSAT_CLIENT_ADDRESS_HEADER ZSAT_RELAY_ENABLED ZSAT_RELAY_NODE_PAYOUT_SCRIPT_HEX \
ZSAT_RELAY_CARRIER_KEY_FILE ZSAT_RELAY_CARRIER_INDEX_FILE ZSAT_RELAY_CARRIER_SEED_HEX ZSAT_RELAY_QUOTES_FILE \
ZSAT_NODE_SIGN_KEY_FILE ZSAT_DIGEST_STATE_FILE ZSAT_PRESIGN_STATE_FILE ZSAT_ORIGIN_INDEX_FILE \
ZSAT_PAYOUT_BITCOIND_WALLET ZSAT_START_HEIGHT ZSAT_PUBLIC_API_URL ZSAT_DIGEST_UPGRADE_SIGNAL ZSAT_NODE_STAKE_TXID "

# hand_set_node_settings <node.env>: the other ZSAT_ lines, set by the operator: DIGEST fee caps, relay loss limits and
# so on. Dropping one would silently return the node to the default.
hand_set_node_settings() {
  local line name
  [[ -f "$1" ]] || return 0
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ "$line" =~ ^(ZSAT_[A-Z0-9_]+)= ]] || continue
    name="${BASH_REMATCH[1]}"
    if [[ "$MANAGED_NODE_SETTINGS" != *" $name "* ]]; then printf '%s\n' "$line"; fi
  done <"$1"
}

# Uses NETWORK, APP, STATE, ROLE, RPC_URL, CREDENTIALS, API_LOCAL_PORT, NODE_PAYOUT_SCRIPT, HOT_WALLET, ORIGIN_INDEX,
# RELAY_MODE, CLIENT_ADDRESS_SUPPORTED, RELAY_SUPPORTED, DIGEST_SUPPORTED, PRESIGN_SUPPORTED, the PREVIOUS_*_LINE values
# and HAND_SET_LINES.
render_node_env() {
  cat <<ENV
# Managed by Zerosats install.sh (re-run it to change). The node never logs client addresses.
ZSAT_NETWORK=$NETWORK
ZSAT_CONFIG=$APP/e2e1/$NODE_CONFIG
ZSAT_API_HOST=127.0.0.1
ZSAT_API_PORT=$API_LOCAL_PORT
ZSAT_BITCOIND_RPC_URL=$RPC_URL
ZSAT_BITCOIND_CREDENTIALS=$CREDENTIALS
ZSAT_POLL_SECONDS=15
ENV
  # nginx (install.sh) terminates TLS on this host and sets X-Real-IP; with this the node counts relay limits per client
  # instead of once for the proxy. Only validators that have node-api/client-address.mjs read it.
  if [[ $CLIENT_ADDRESS_SUPPORTED == 1 ]]; then echo "ZSAT_CLIENT_ADDRESS_HEADER=x-real-ip"; fi
  if [[ $RELAY_SUPPORTED == 1 ]]; then
    if [[ "$RELAY_MODE" == on ]]; then
      echo "ZSAT_RELAY_ENABLED=true"
      echo "ZSAT_RELAY_NODE_PAYOUT_SCRIPT_HEX=$NODE_PAYOUT_SCRIPT"
    else
      echo "ZSAT_RELAY_ENABLED=false"
    fi
    # The carrier key also signs this node's DIGESTs, so it is configured with the relay off too.
    echo "ZSAT_RELAY_CARRIER_KEY_FILE=$STATE/relay-carrier.key"
    echo "ZSAT_RELAY_CARRIER_INDEX_FILE=$STATE/relay-carrier-index.json"
    if [[ "$RELAY_MODE" == on ]]; then echo "ZSAT_RELAY_QUOTES_FILE=$STATE/relay-quotes.json"; fi
  fi
  if [[ $DIGEST_SUPPORTED == 1 ]]; then
    echo "ZSAT_NODE_SIGN_KEY_FILE=$STATE/node-sign.key"
    echo "ZSAT_DIGEST_STATE_FILE=$STATE/digest-state.json"
  fi
  if [[ $PRESIGN_SUPPORTED == 1 ]]; then echo "ZSAT_PRESIGN_STATE_FILE=$STATE/presign-state.json"; fi
  # The node recreates this file empty at every start and replays into it; with off it keeps the index in memory and
  # an old file is left unused (delete it by hand to free the disk).
  if [[ "$ORIGIN_INDEX" == on ]]; then echo "ZSAT_ORIGIN_INDEX_FILE=$STATE/origin-index.sqlite"; fi
  # Voucher auto-pay (M5 3b, official server only) is not in the node yet; when it lands it reads its wallet here.
  # HOT_WALLET is empty before phase two (staged_hot_wallet).
  if [[ "$ROLE" == official && -n "$HOT_WALLET" ]]; then echo "ZSAT_PAYOUT_BITCOIND_WALLET=$HOT_WALLET"; fi
  if [[ -n "$PREVIOUS_PUBLIC_API_LINE" ]]; then echo "$PREVIOUS_PUBLIC_API_LINE"; fi
  if [[ -n "$PREVIOUS_UPGRADE_SIGNAL_LINE" ]]; then echo "$PREVIOUS_UPGRADE_SIGNAL_LINE"; fi
  if [[ -n "$PREVIOUS_SERVED_STAKES_LINE" ]]; then echo "$PREVIOUS_SERVED_STAKES_LINE"; fi
  if [[ -n "$HAND_SET_LINES" ]]; then printf '%s\n' "$HAND_SET_LINES"; fi
}

# Uses NETWORK, BITCOIND_UNIT, APP, ETC, VENV, STATE.
render_node_unit() {
  local purpose="$NETWORK"
  if [[ "$NETWORK" == signet ]]; then purpose="signet internal test"; fi
  cat <<UNIT
[Unit]
Description=Zerosats node data API ($purpose)
After=$BITCOIND_UNIT.service
Requires=$BITCOIND_UNIT.service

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
UNIT
}
