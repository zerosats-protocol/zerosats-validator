# shellcheck shell=bash
# Node signing key setup (M6), sourced by install.sh after its lock is taken. Two phases:
#   node_key_preflight   before packages and builds: decide where a new key comes from and read the activation code,
#                        so a missing code stops the run before anything changes;
#   node_key_install     after the validator package is installed: write the key (or keep the existing one) and set
#                        NODE_SIGN_PK, NODE_KEY_ORIGIN (wallet-v1 | random | unknown) and NODE_KEY_INDEX.
# An existing non-empty $STATE/node-sign.key is never read for a code, rewritten or replaced unless
# NODE_KEY_REPLACE=1; then the old file is kept as node-sign.key.replaced-<UTC time> (it may still be needed to unstake).
# New keys come from a wallet activation code (NODE_KEY_FILE=<path>, or pasted on the terminal), or are random only
# when NODE_KEY_SOURCE=random says so. The code is read from a file or /dev/tty, never from the environment or the
# command line, and reaches the validator tool on stdin only.
# Needs from install.sh: STATE, ETC, NETWORK, APP, die, note.
# Test hooks: NODE_BIN, NODE_KEY_TTY (read), NODE_KEY_TTY_OUT (prompts), NODE_KEY_RUN_AS (empty: run as this user).
# Written for bash 3.2 as well (no ${x,,}), so e2e1/test/node-key-setup.test.mjs runs it on a developer machine.

NODE_KEY_META="$ETC/node-key.meta"
NODE_KEY_FILE="${NODE_KEY_FILE:-}"
NODE_KEY_SOURCE="${NODE_KEY_SOURCE:-}"
NODE_KEY_REPLACE="${NODE_KEY_REPLACE:-}"
NODE_BIN="${NODE_BIN:-/usr/local/bin/node}"
NODE_KEY_TTY="${NODE_KEY_TTY:-/dev/tty}"
NODE_KEY_TTY_OUT="${NODE_KEY_TTY_OUT:-$NODE_KEY_TTY}"
NODE_KEY_RUN_AS="${NODE_KEY_RUN_AS-sudo -u zsat}"
NODE_KEY_MODE=""      # keep | import | random
NODE_KEY_CODE=""      # the activation code line, only between preflight and install
NODE_KEY_ORIGIN=""; NODE_KEY_INDEX=""; NODE_SIGN_PK=""
_NK_BECH32_CHARSET="qpzry9x8gf2tvdw0s3jn54khce6mua7l"

case "$NETWORK" in
  mainnet) _NK_HRP=zsnodesecret ;;
  signet) _NK_HRP=tzsnodesecret ;;
  rehearsal) _NK_HRP=pzsnodesecret ;;
  regtest) _NK_HRP=rzsnodesecret ;;
  *) die "node key setup: unknown network $NETWORK" ;;
esac

# Secrets never reach a `bash -x` trace: tracing is off while the code is in hand and restored afterwards.
_nk_quiet() { case $- in *x*) _NK_TRACE=1; set +x ;; *) _NK_TRACE=0 ;; esac; }
_nk_loud() { if [[ ${_NK_TRACE:-0} == 1 ]]; then set -x; fi; }

_nk_lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }
_nk_upper() { printf '%s' "$1" | tr '[:lower:]' '[:upper:]'; }

_nk_stat() {  # _nk_stat <GNU format> <BSD format> <path>
  stat -c "$1" -- "$3" 2>/dev/null || stat -f "$2" -- "$3"
}

# bech32m checksum over the HRP and data characters (BIP-350); returns 0 when it verifies.
_nk_bech32m_ok() {
  local hrp=$1 data=$2 chk=1 top value index character
  local -a gen=(0x3b6a57b2 0x26508e6d 0x1ea119fa 0x3d4233dd 0x2a1462b3) values=()
  for ((index = 0; index < ${#hrp}; index++)); do
    printf -v character '%d' "'${hrp:index:1}"; values+=($((character >> 5)))
  done
  values+=(0)
  for ((index = 0; index < ${#hrp}; index++)); do
    printf -v character '%d' "'${hrp:index:1}"; values+=($((character & 31)))
  done
  for ((index = 0; index < ${#data}; index++)); do
    character="${_NK_BECH32_CHARSET%%"${data:index:1}"*}"
    [[ ${#character} -lt 32 ]] || return 1
    values+=(${#character})
  done
  for value in "${values[@]}"; do
    top=$((chk >> 25))
    chk=$((((chk & 0x1ffffff) << 5) ^ value))
    for index in 0 1 2 3 4; do
      if (((top >> index) & 1)); then chk=$((chk ^ gen[index])); fi
    done
  done
  ((chk == 0x2bc830a3))
}

# The one activation code line of a file's text (BOM, CR, surrounding space, blank and # lines dropped), lowercased,
# in _NK_LINE; returns 1 with _NK_REASON when the text does not hold exactly one well-formed code for this network.
_nk_code_line() {
  local text=$1 line found="" count=0
  _NK_LINE=""; _NK_REASON=""
  text="${text#$'\xEF\xBB\xBF'}"
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line//$'\r'/}"
    line="${line#"${line%%[![:space:]]*}"}"; line="${line%"${line##*[![:space:]]}"}"
    [[ -z "$line" || "$line" == \#* ]] && continue
    found=$line; count=$((count + 1))
  done <<<"$text"
  if ((count != 1)); then _NK_REASON="expected exactly one activation code line, found $count"; return 1; fi
  local lower; lower="$(_nk_lower "$found")"
  if [[ "$found" != "$lower" && "$found" != "$(_nk_upper "$found")" ]]; then
    _NK_REASON="mixed upper and lower case"; return 1
  fi
  found=$lower
  if [[ "$found" != *1* ]]; then _NK_REASON="not an activation code"; return 1; fi
  local hrp="${found%1*}" data="${found##*1}"
  if [[ "$hrp" != "$_NK_HRP" ]]; then
    case "$hrp" in
      zsnodesecret | tzsnodesecret | rzsnodesecret | pzsnodesecret) _NK_REASON="this activation code is for another network (this server runs $NETWORK)" ;;
      *) _NK_REASON="not a node activation code (it must start with ${_NK_HRP}1)" ;;
    esac
    return 1
  fi
  # 37 data bytes are 60 characters, plus 6 checksum characters.
  if ((${#data} != 66)) || ! _nk_bech32m_ok "$hrp" "$data"; then
    _NK_REASON="the activation code is damaged or incomplete (checksum does not match); copy it again"
    return 1
  fi
  _NK_LINE=$found
}

# A file named by NODE_KEY_FILE: a regular file (not a symlink), owned by root or the sudo caller, mode 600 or stricter.
_nk_check_source_file() {
  local path=$1 owner mode
  [[ ! -L "$path" ]] || die "NODE_KEY_FILE $path is a symlink; give the file itself"
  [[ -f "$path" ]] || die "NODE_KEY_FILE $path is not a regular file"
  owner="$(_nk_stat %u %u "$path")"; mode="$(_nk_stat %a %Lp "$path")"
  [[ "$owner" == 0 || "$owner" == "${SUDO_UID:-0}" ]] || die "NODE_KEY_FILE $path must be owned by root or by you"
  (((8#$mode & 8#077) == 0)) || die "NODE_KEY_FILE $path is readable by others: chmod 600 $path"
}

node_key_preflight() {
  local key="$STATE/node-sign.key"
  [[ -z "$NODE_KEY_SOURCE" || "$NODE_KEY_SOURCE" == random ]] || die "NODE_KEY_SOURCE must be random or unset"
  [[ -z "$NODE_KEY_REPLACE" || "$NODE_KEY_REPLACE" == 1 ]] || die "NODE_KEY_REPLACE must be 1 or unset"
  [[ -z "$NODE_KEY_FILE" || -z "$NODE_KEY_SOURCE" ]] || die "give NODE_KEY_FILE or NODE_KEY_SOURCE=random, not both"
  # install.sh changes to / before the key is imported: a relative path would no longer name the file to delete
  # (Fable review 18 M-4), so it is made absolute here, in the directory install.sh was started from.
  if [[ -n "$NODE_KEY_FILE" && "$NODE_KEY_FILE" != /* ]]; then NODE_KEY_FILE="$PWD/$NODE_KEY_FILE"; fi
  if [[ -s "$key" && "$NODE_KEY_REPLACE" != 1 ]]; then
    NODE_KEY_MODE=keep
    if [[ -n "$NODE_KEY_FILE$NODE_KEY_SOURCE" ]]; then
      note "node key: $key exists and is kept; NODE_KEY_FILE / NODE_KEY_SOURCE are ignored (NODE_KEY_REPLACE=1 replaces the key)"
    fi
    return 0
  fi
  if [[ "$NODE_KEY_SOURCE" == random ]]; then NODE_KEY_MODE=random; return 0; fi
  if [[ -n "$NODE_KEY_FILE" ]]; then
    _nk_check_source_file "$NODE_KEY_FILE"
    _nk_quiet
    if ! _nk_code_line "$(<"$NODE_KEY_FILE")"; then _nk_loud; die "NODE_KEY_FILE: $_NK_REASON"; fi
    NODE_KEY_CODE=$_NK_LINE; _NK_LINE=""; NODE_KEY_MODE=import
    _nk_loud
    return 0
  fi
  if { : <"$NODE_KEY_TTY"; } 2>/dev/null; then
    local attempt=0 skipped=0 prompt=1 input trimmed
    exec 8<"$NODE_KEY_TTY"
    # Five codes may be refused. Blank lines and # comment lines (pasting the whole downloaded file starts with one)
    # are not attempts (Fable review 18 L-7); at most 20 of them are skipped, and the end of input stops at once.
    while ((attempt < 5)); do
      if ((prompt)); then
        printf '\n   Paste the node activation code from the staking page (%s1...; input is hidden), then Enter:\n   ' \
          "$_NK_HRP" >>"$NODE_KEY_TTY_OUT"
      fi
      prompt=1
      _nk_quiet
      if ! IFS= read -rs -u 8 input && [[ -z "$input" ]]; then
        _nk_loud; exec 8<&-
        die "no node activation code was entered (end of input)"
      fi
      printf '\n' >>"$NODE_KEY_TTY_OUT"
      if [[ "$input" == RANDOM ]]; then input=""; _nk_loud; exec 8<&-; NODE_KEY_MODE=random; return 0; fi
      trimmed="${input//$'\r'/}"; trimmed="${trimmed#$'\xEF\xBB\xBF'}"; trimmed="${trimmed#"${trimmed%%[![:space:]]*}"}"
      if [[ -z "$trimmed" || "$trimmed" == \#* ]]; then
        input=""; _nk_loud
        skipped=$((skipped + 1))
        ((skipped <= 20)) || { exec 8<&-; die "no node activation code after 20 blank or comment lines"; }
        if [[ -z "$trimmed" ]]; then
          note "nothing pasted. Paste the code again, or type RANDOM for a random key that can never be recovered."
        else
          prompt=0  # a pasted file: its code line follows, read on without a new prompt
        fi
        trimmed=""
        continue
      fi
      trimmed=""
      attempt=$((attempt + 1))
      if _nk_code_line "$input"; then
        NODE_KEY_CODE=$_NK_LINE; _NK_LINE=""; input=""; NODE_KEY_MODE=import
        _nk_loud; exec 8<&-
        return 0
      fi
      input=""; _nk_loud
      note "not accepted: $_NK_REASON (attempt $attempt of 5)"
    done
    exec 8<&-
    die "no valid node activation code after 5 attempts"
  fi
  die "a new node needs its activation code: NODE_KEY_FILE=<path to the downloaded file>, or run install.sh in a terminal to paste it; advanced: NODE_KEY_SOURCE=random"
}

node_key_read_meta() {  # strict line-by-line parse, never sourced; sets _NK_META_* and returns 1 when unusable
  local line
  _NK_META_SOURCE=""; _NK_META_NETWORK=""; _NK_META_INDEX=""; _NK_META_PUBKEY=""
  [[ -f "$NODE_KEY_META" && ! -L "$NODE_KEY_META" ]] || return 1
  while IFS= read -r line || [[ -n "$line" ]]; do
    if [[ "$line" =~ ^source=(wallet-v1|random|unknown)$ ]]; then _NK_META_SOURCE=${BASH_REMATCH[1]}
    elif [[ "$line" =~ ^network=(mainnet|signet|regtest|rehearsal)$ ]]; then _NK_META_NETWORK=${BASH_REMATCH[1]}
    elif [[ "$line" =~ ^index=([0-9]{1,10})?$ ]]; then _NK_META_INDEX=${BASH_REMATCH[1]}
    elif [[ "$line" =~ ^pubkey=([0-9a-f]{64})$ ]]; then _NK_META_PUBKEY=${BASH_REMATCH[1]}
    else return 1
    fi
  done <"$NODE_KEY_META"
  [[ -n "$_NK_META_SOURCE" && "$_NK_META_NETWORK" == "$NETWORK" && -n "$_NK_META_PUBKEY" ]] || return 1
  [[ "$_NK_META_SOURCE" != wallet-v1 || -n "$_NK_META_INDEX" ]]
}

_nk_write_meta() {  # _nk_write_meta <source> <index or empty> <pubkey>; root-owned, 0644, replaced atomically
  local temporary
  temporary="$(mktemp "$ETC/.node-key.meta.XXXXXX")"
  printf 'source=%s\nnetwork=%s\nindex=%s\npubkey=%s\n' "$1" "$NETWORK" "$2" "$3" >"$temporary"
  chmod 0644 "$temporary"
  sync "$temporary" 2>/dev/null || sync
  mv -f -- "$temporary" "$NODE_KEY_META"
}

_nk_tool() {  # runs the validator's node-sign-key tool as the node user; stdin passes through
  (cd "$APP/e2e1" && $NODE_KEY_RUN_AS "$NODE_BIN" node-api/node-sign-key.mjs "$@")
}

# node_key_check <validator directory>: what node_key_install would stop on, asked of the version about to be installed
# while the old one still runs.
node_key_check() {
  local APP=$1 status=0  # _nk_tool runs the tool in APP
  [[ -e "$APP/e2e1/node-api/node-sign-key.mjs" ]] || return 0
  case "$NODE_KEY_MODE" in
    keep) _nk_tool pubkey --in "$STATE/node-sign.key" >/dev/null || die "could not read the node signing key" ;;
    import)
      grep -q '"import"' "$APP/e2e1/node-api/node-sign-key.mjs" \
        || die "this validator package cannot import a node activation code; deploy a newer validator"
      _nk_quiet
      printf '%s\n' "$NODE_KEY_CODE" | _nk_tool inspect --network "$NETWORK" >/dev/null || status=1
      _nk_loud
      ((status == 0)) || die "the activation code was not accepted by the validator tool (error above)"
      ;;
  esac
}

# A failed replacement puts the old key back where it was (Fable review 18 M-3), unless a new key file appeared anyway.
_nk_restore_replaced() {  # _nk_restore_replaced <key> <set-aside path or empty>
  [[ -n "$2" ]] || return 0
  if [[ -e "$1" ]]; then
    note "the old node signing key stays at $2 because $1 exists; check both before restarting the node"
  elif mv -- "$2" "$1"; then
    note "old node signing key restored to $1"
  else
    note "could not restore the old node signing key; it is at $2"
  fi
}

node_key_install() {
  local key="$STATE/node-sign.key" tool="$APP/e2e1/node-api/node-sign-key.mjs" out pk index replaced
  if [[ "$NODE_KEY_MODE" == keep ]]; then
    out="$(_nk_tool pubkey --in "$key")" || die "could not read the node signing key"
    NODE_SIGN_PK="$(tail -1 <<<"$out" | tr -d '[:space:]')"
    NODE_KEY_ORIGIN=unknown; NODE_KEY_INDEX=""
    if node_key_read_meta; then
      if [[ "$_NK_META_PUBKEY" == "$NODE_SIGN_PK" ]]; then
        NODE_KEY_ORIGIN=$_NK_META_SOURCE; NODE_KEY_INDEX=$_NK_META_INDEX
      else
        note "warning: $NODE_KEY_META names another public key; rewriting it from the key file (origin unknown)"
        _nk_write_meta unknown "" "$NODE_SIGN_PK"
      fi
    fi
    return 0
  fi
  if [[ "$NODE_KEY_MODE" == import ]] && ! grep -q '"import"' "$tool"; then
    die "this validator package cannot import a node activation code; deploy a newer validator"
  fi
  # The code is checked before the old key is touched (Fable review 18 M-3): a code the tool refuses leaves it in place.
  if [[ "$NODE_KEY_MODE" == import ]]; then
    _nk_quiet
    out="$(printf '%s\n' "$NODE_KEY_CODE" | _nk_tool inspect --network "$NETWORK")" || {
      NODE_KEY_CODE=""; _nk_loud; die "the activation code was not accepted by the validator tool (error above)"
    }
    index="${out%% *}"; pk="${out##* }"
    _nk_loud
  fi
  replaced=""
  if [[ -s "$key" ]]; then  # NODE_KEY_REPLACE=1: keep the old key beside the new one
    replaced="$key.replaced-$(date -u +%Y%m%dT%H%M%SZ)"
    [[ ! -e "$replaced" ]] || die "$replaced already exists"
    mv -- "$key" "$replaced" || die "could not set the old node signing key aside"
    note "old node signing key kept as $replaced (needed to unstake its stake)"
  fi
  if [[ "$NODE_KEY_MODE" == random ]]; then
    out="$(_nk_tool generate --out "$key")" || {
      _nk_restore_replaced "$key" "$replaced"; die "could not generate the node signing key"
    }
    NODE_SIGN_PK="$(tail -1 <<<"$out" | tr -d '[:space:]')"
    NODE_KEY_ORIGIN=random; NODE_KEY_INDEX=""
    _nk_write_meta random "" "$NODE_SIGN_PK"
    return 0
  fi
  _nk_quiet
  out="$(printf '%s\n' "$NODE_KEY_CODE" | _nk_tool import --network "$NETWORK" --out "$key")" || {
    NODE_KEY_CODE=""; _nk_loud; _nk_restore_replaced "$key" "$replaced"; die "could not import the node activation code"
  }
  NODE_KEY_CODE=""
  _nk_loud
  NODE_SIGN_PK="$(tail -1 <<<"$out" | tr -d '[:space:]')"
  [[ "$NODE_SIGN_PK" == "$pk" && "$index" =~ ^[0-9]+$ ]] || die "the imported key does not match its activation code"
  NODE_KEY_ORIGIN=wallet-v1; NODE_KEY_INDEX=$index
  _nk_write_meta wallet-v1 "$index" "$NODE_SIGN_PK"
  if [[ -n "$NODE_KEY_FILE" ]]; then
    rm -f -- "$NODE_KEY_FILE" 2>/dev/null || true
    if [[ -e "$NODE_KEY_FILE" || -L "$NODE_KEY_FILE" ]]; then
      note "WARNING: the activation code file $NODE_KEY_FILE could not be deleted and still holds the node secret;"
      note "WARNING: delete it by hand now: rm -f -- '$NODE_KEY_FILE'"
    else
      note "activation code file $NODE_KEY_FILE deleted"
    fi
  fi
}

# ZSAT_NODE_STAKE_TXID in $ETC/node.env (M6, set by hand: the stakes this node signs DIGESTs for) survives a redeploy
# exactly as the node reads it, or the run stops (Fable review 18 M-2): dropping it silently would fall back to the
# earliest stake with this key, which may be a stranger's. Rules of parseServedStakeTxids (digest-automations.mjs):
# blank means unset; otherwise comma-separated entries, each trimmed and lowercased, 64 hex digits, no repeats, at most
# 8. The value may hold only hex digits, commas, spaces and tabs, optionally inside one pair of quotes, so systemd
# hands the node the same text this checks. Sets NODE_SERVED_STAKES_LINE to the normalized line, or empty.
NODE_SERVED_STAKES_LINE=""
node_served_stakes_preflight() {
  local env_file="$ETC/node.env" lines value entry normalized="" count=0 seen=","
  NODE_SERVED_STAKES_LINE=""
  [[ -f "$env_file" ]] || return 0
  lines="$(grep -E '^[[:space:]]*ZSAT_NODE_STAKE_TXID[[:space:]]*=' "$env_file" || true)"
  [[ -n "$lines" ]] || return 0
  [[ "$(grep -cE '^[[:space:]]*ZSAT_NODE_STAKE_TXID[[:space:]]*=' "$env_file")" == 1 ]] \
    || die "$env_file sets ZSAT_NODE_STAKE_TXID more than once; keep one line"
  [[ "$lines" == ZSAT_NODE_STAKE_TXID=* ]] \
    || die "$env_file: write the line as ZSAT_NODE_STAKE_TXID=<txid>[,<txid>...] at the start of the line"
  value="${lines#ZSAT_NODE_STAKE_TXID=}"
  if [[ "$value" =~ ^\"(.*)\"$ || "$value" =~ ^\'(.*)\'$ ]]; then value=${BASH_REMATCH[1]}; fi
  [[ "$value" =~ ^[0-9A-Fa-f,\ $'\t']*$ ]] \
    || die "ZSAT_NODE_STAKE_TXID in $env_file may hold only stake txids (hex), commas and spaces"
  [[ -n "${value//[ $'\t']/}" ]] || return 0  # blank: unset, the node serves the earliest stake with its key
  value="$value,"  # split like String.split(","): "a," is "a" and an empty entry
  while [[ -n "$value" ]]; do
    entry="${value%%,*}"; value="${value#*,}"
    entry="${entry#"${entry%%[!$' \t']*}"}"; entry="${entry%"${entry##*[!$' \t']}"}"
    [[ "$entry" =~ ^[0-9A-Fa-f]{64}$ ]] \
      || die "ZSAT_NODE_STAKE_TXID in $env_file must be comma-separated 64-hex stake txids (found '${entry}')"
    entry="$(_nk_lower "$entry")"
    [[ "$seen" != *",$entry,"* ]] || die "ZSAT_NODE_STAKE_TXID in $env_file lists a stake twice"
    seen="$seen$entry,"; count=$((count + 1))
    normalized="${normalized:+$normalized,}$entry"
  done
  ((count <= 8)) || die "ZSAT_NODE_STAKE_TXID in $env_file lists more than 8 stakes"
  NODE_SERVED_STAKES_LINE="ZSAT_NODE_STAKE_TXID=$normalized"
}

node_key_fingerprint() { printf '%s…%s' "${1:0:8}" "${1: -8}"; }
