#!/usr/bin/env bash
# Dry run of the whole ceremony on one machine, with any phase-1 file (a throwaway one will do). Its record says
# dry-run from the first entry on and every contribution carries that mark in the keys: pin.mjs and verify-all.mjs
# refuse it for every network. Never use its output anywhere.
# Usage (from e2e1/): bash ceremony/dry-run.sh <phase-1 file> <new work dir>
set -euo pipefail
[[ $# -eq 2 ]] || { echo "usage: bash ceremony/dry-run.sh <phase-1 file> <new work dir>" >&2; exit 1; }
PTAU="$1"
W="$2"
B="$W/build"
C="$W/ceremony"
[[ ! -e "$W" ]] || { echo "$W exists already" >&2; exit 1; }
node ceremony/build.mjs --out="$B" > /dev/null
node ceremony/init.mjs --purpose=dry-run --build="$B" --ptau="$PTAU" --out="$C" | grep "record hash"
node ceremony/verify-round.mjs --ceremony="$C" --build="$B" --ptau="$PTAU" --round=0000
prev=0000
# The project's own contribution, then three that stand in for outside participants.
for i in 1 2 3 4; do
  round=$(printf "%04d" "$i")
  node ceremony/contribute.mjs --in="$C/rounds/$prev" --out="$C/rounds/$round" --name="dry-run participant $i" \
    > /dev/null
  node ceremony/verify-round.mjs --ceremony="$C" --build="$B" --ptau="$PTAU" --round="$round" --prev="$prev" \
    --external="$([[ "$i" == 1 ]] && echo no || echo yes)"
  # What the participants say in public: one signs the attestation, the others post the hashes.
  if [[ "$i" == 2 ]]; then
    ssh-keygen -q -t ed25519 -N "" -C "" -f "$W/signer"
    ssh-keygen -q -Y sign -f "$W/signer" -n zsat-ceremony "$C/rounds/$round/attestation.txt"
    node ceremony/record-statement.mjs --ceremony="$C" --round="$round" --public-key="$W/signer.pub" \
      --signature="$C/rounds/$round/attestation.txt.sig" --public-key-url=https://example.com/keys
  elif [[ "$i" != 1 ]]; then
    node ceremony/record-statement.mjs --ceremony="$C" --round="$round" --url="https://example.com/person-$i/post"
  fi
  prev=$round
done
node ceremony/announce-beacon.mjs --ceremony="$C" --height=900432 --current-tip=900000
# Any 32-byte value stands in for the block hash in a dry run.
node ceremony/beacon.mjs --ceremony="$C" --build="$B" --ptau="$PTAU" --last="$prev" \
  --block-height=900432 --block-hash=00000000000000000001a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f7
echo "Dry run finished in $C. Its keys are for no network."
