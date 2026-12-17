# Running an observer node on the rehearsal network

The `rehearsal` network is the public rehearsal of the mainnet launch. It runs the rules mainnet will start with (rule
version 4, [`docs/rules/zsat-rules-v4.md`](rules/zsat-rules-v4.md)) on **Bitcoin signet**, with a MINT of 1,008 blocks
(about 7 days). An observer node replays those rules from the MINT start height and needs no ZSAT, no keys and no
permission.

## What the rehearsal is not

- **It has no value.** Rehearsal tokens and signet coins are worth nothing, and nothing carries over to mainnet.
- **The project can forge proofs on it.** The project made the rehearsal's proof keys alone, without other
  contributors. Whoever knows the secrets behind such a key can make proofs of false statements, and every node would
  accept them. Mainnet refuses these keys (`packages/zsat-core/src/params/refused-proof-keys.mjs`). You can check that
  the keys belong to the published circuits ([below](#check-the-keys-against-the-circuits)); that does not change this
  point.

What an observer node does show: every node that runs this code with these keys computes the same state from the Bitcoin
chain, and the rules are the ones in this repository.

## Heights and version

| | |
|---|---|
| MINT start height | signet block 336,130 |
| Last block in which a MINT is valid | 337,138, or the block in which the supply sells out if that comes first |
| Version of this repository | tag `rehearsal-1` |
| SHA-256 of the rules, `ruleHash` | `a3dab257cb859fb10b00c25f3ca616996989ad39e4fb76e6a09acd8666aee540` |
| SHA-256 of the rehearsal's parameters, `parameterHash` | `07571388d20c459c555f5d7a9f7f1fa6ba10ab201c0f9c55334e8ecb41e3895e` |

The heights are in the parameter document, [`zsat-params-v4-rehearsal.md`](rules/zsat-params-v4-rehearsal.md). A node
installed before the start height waits for it and answers most requests with `NODE_SYNCING` until then.

## Install on Ubuntu 24.04

You need about 20 GB of disk and 4 GB of memory (8 GB recommended). Run the commands as root.

### 1. Bitcoin Core on signet

Follow all four steps of [`deploy/signet/BITCOIND.md`](../deploy/signet/BITCOIND.md). They give you the service
`bitcoind-signet` and the file `/etc/zsat/bitcoind-rpc.credentials`. Wait until `"initialblockdownload"` is `false`.

### 2. Packages and Node.js 22.23.5

```bash
apt-get update && apt-get install -y git curl xz-utils python3-venv
ARCH=linux-x64                                   # linux-arm64 on an ARM server
cd /tmp
curl -fsSLO "https://nodejs.org/dist/v22.23.5/node-v22.23.5-$ARCH.tar.xz"
curl -fsSLO "https://nodejs.org/dist/v22.23.5/SHASUMS256.txt"
sha256sum --ignore-missing --check SHASUMS256.txt   # must print "OK"
tar -xJf "node-v22.23.5-$ARCH.tar.xz" -C /usr/local --strip-components=1
node --version                                      # must print v22.23.5
```

### 3. Code, dependencies and verification keys

```bash
git clone https://github.com/zerosats-protocol/zerosats-validator.git /opt/zsat-rehearsal
cd /opt/zsat-rehearsal
git checkout rehearsal-1
npm ci --omit=dev
python3 -m venv /opt/zsat-rehearsal-venv
/opt/zsat-rehearsal-venv/bin/python -m pip install -r e2e1/requirements.txt
mkdir -p e2e1/build/rehearsal && cp -R e2e1/keys/rehearsal/. e2e1/build/rehearsal/
sha256sum e2e1/build/rehearsal/*/verification_key.json
```

The two hashes must be:

```
836179b72ef1864c4aaaa3d0a4bec2f81578cab0fc7014eacd1f11528cca0274  claim-owner
7136eab76b45b4b12c0a01b3c4e8c4ded2dc2ac0a85ebd89bcdd0ca5c8c9de4d  transfer2x2-referral
```

The node checks the same hashes when it starts, and refuses any other key.

Check that the version can start at all:

```bash
cd e2e1
node scripts/check-launch-parameters.mjs --network rehearsal < config.rehearsal.json && echo ready
```

### 4. The service

```bash
useradd --system --home /var/lib/zsat-rehearsal --shell /usr/sbin/nologin zsat
install -d -o zsat -g zsat -m 0700 /var/lib/zsat-rehearsal
chown root:zsat /etc/zsat/bitcoind-rpc.credentials && chmod 0640 /etc/zsat/bitcoind-rpc.credentials
cat > /etc/systemd/system/zsat-rehearsal.service <<'UNIT'
[Unit]
Description=Zerosats rehearsal observer node
After=bitcoind-signet.service
Requires=bitcoind-signet.service

[Service]
User=zsat
Group=zsat
WorkingDirectory=/opt/zsat-rehearsal/e2e1
Environment=PATH=/opt/zsat-rehearsal-venv/bin:/usr/local/bin:/usr/bin:/bin
Environment=NODE_OPTIONS=--max-old-space-size=1600
Environment=ZSAT_NETWORK=rehearsal
Environment=ZSAT_CONFIG=/opt/zsat-rehearsal/e2e1/config.rehearsal.json
Environment=ZSAT_API_HOST=127.0.0.1
Environment=ZSAT_API_PORT=8081
Environment=ZSAT_BITCOIND_RPC_URL=http://127.0.0.1:38332
Environment=ZSAT_BITCOIND_CREDENTIALS=/etc/zsat/bitcoind-rpc.credentials
Environment=ZSAT_POLL_SECONDS=15
Environment=ZSAT_RELAY_ENABLED=false
Environment=ZSAT_PRESIGN_FORWARDING=off
Environment=ZSAT_ORIGIN_INDEX_FILE=/var/lib/zsat-rehearsal/origin-index.sqlite
ExecStart=/usr/local/bin/node node-api/main.mjs
Restart=on-failure
RestartSec=30
PrivateTmp=true
ProtectSystem=full
NoNewPrivileges=true
MemoryMax=2400M

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now zsat-rehearsal
journalctl -u zsat-rehearsal -f
```

- `ZSAT_ORIGIN_INDEX_FILE` is required on this network; signet can do without it.
- The node has no signing key and no wallet, so it never sends a Bitcoin transaction.
- The same Bitcoin Core can serve a signet Zerosats node too. Give each node its own API port.

## Compare the state roots

`curl -s http://127.0.0.1:8081/status` shows `height`, `stateRoot` and, under `ruleDocuments`, the hashes of the rules
(`ruleHash`) and of the network's parameters (`parameterHash`). They must equal the ones in the table above, and the
SHA-256 of the two files in your checkout:

```bash
sha256sum /opt/zsat-rehearsal/docs/rules/zsat-rules-v4.md /opt/zsat-rehearsal/docs/rules/zsat-params-v4-rehearsal.md
```

Then compare `localRoot` with the public rehearsal node. Choose heights from the MINT start height on, at least 6 blocks
below your tip:

```bash
MINE=http://127.0.0.1:8081
PUBLIC=https://preview.zerosats.com:8443
for h in <height> <height> <height>; do
  a=$(curl -s "$MINE/digests/$h"); b=$(curl -s "$PUBLIC/digests/$h")
  if [ -n "$a" ] && [ "$a" = "$b" ]; then echo "$h same"; else echo "$h DIFFERENT"; echo " mine:   $a"; echo " public: $b"; fi
  sleep 1
done
```

`digests` is an empty list for the whole rehearsal unless phase two opens, because staking is part of phase two; the
comparison is the one of `localRoot`. If it differs, check first that both nodes report the same `ruleDocuments`.

## Check the keys against the circuits

This shows that the circuit sources in this repository are the ones behind the rehearsal's keys. A node does not need it.
Do it in a second checkout: it needs the development dependencies, which step 3 leaves out. It takes about 190 MB of
downloads and a minute or two of computing. Run everything in one shell.

Versions, fixed by `package-lock.json`: circom2 0.2.23 (circom compiler 2.2.3), circomlib 2.0.5, snarkjs 0.7.6.

```bash
git clone https://github.com/zerosats-protocol/zerosats-validator.git ~/zsat-circuit-check
cd ~/zsat-circuit-check
git checkout rehearsal-1
npm ci
cd e2e1 && mkdir check
```

**1. Compile the circuits.**

```bash
npx circom2 circuits/claim_owner.circom --O2 --r1cs --wasm -l node_modules -o check
npx circom2 circuits/transfer2x2-referral.circom --O2 --r1cs --wasm -l node_modules -o check
sha256sum check/*.r1cs check/*_js/*.wasm
```

| File | SHA-256 |
|---|---|
| `claim_owner.r1cs` | `e59975dfc448ba0d66fe8e021213a20dd5d3866eb868473abc0ff4a0698e9995` |
| `transfer2x2-referral.r1cs` | `90988f78c85a1231fb2fd2a9634ddd77a9a3325002a2d6ba1ff3b8c6f4f53d80` |
| `claim_owner.wasm` | `dd43fc7e499d8c2f7ab03928d2b06a6dc3afb245bea163d8dd9b472e15f35edc` |
| `transfer2x2-referral.wasm` | `00ecd49773cb677d4977a8b438199aa71417d76704e12dd9ac9bc370f5a1fbf7` |

The wasm hashes are the ones pinned in `REHEARSAL_PROOF_ARTIFACTS`
(`packages/zsat-core/src/params/proof-artifacts.mjs`).

**2. Get the proving keys and the public phase-1 file.** The rehearsal's website serves the proving keys. The phase-1 file
is the Hermez powers of tau for circuits of up to 2^17 constraints, from the table in the
[snarkjs README](https://github.com/iden3/snarkjs#7-prepare-phase-2), which also gives its BLAKE2b hash. Where you get the
files does not matter if the hashes are right.

```bash
curl -fo check/claim_owner.zkey https://preview.zerosats.com/proof-assets/claim-owner.zkey
curl -fo check/transfer2x2-referral.zkey https://preview.zerosats.com/proof-assets/transfer2x2-referral.zkey
curl -fo check/phase1.ptau https://circom.info/powersOfTau28_hez_final_17.ptau
sha256sum check/*.zkey check/phase1.ptau
b2sum check/phase1.ptau
```

| File | Hash |
|---|---|
| `claim_owner.zkey` | SHA-256 `333d88b8bdb0fa5bcfa184214790dd0cd810d340ea8a345788bba6e3cceeae72` |
| `transfer2x2-referral.zkey` | SHA-256 `d04e9bfc42c497d570ef27df87334c9d22f6a02d46dfb45ae38eeda9d6ee05b2` |
| `phase1.ptau` (151,078,040 bytes) | SHA-256 `6b662a324867139fb1a20a324d90b6ff61856dfb23f59326909f14b0e2483ae0` |
| `phase1.ptau` | BLAKE2b `6247a3433948b35fbfae414fa5a9355bfb45f56efa7ab4929e669264a0258976741dfbe3288bfb49828e5df02c2e633df38d2245e30162ae7e3bcca5b8b49345` |

**3. Check each proving key against its circuit, and the verification key against the proving key.**

```bash
for c in claim_owner:claim-owner transfer2x2-referral:transfer2x2-referral; do
  file=${c%%:*}; key=${c##*:}
  npx snarkjs zkey verify check/$file.r1cs check/phase1.ptau check/$file.zkey | tail -1
  npx snarkjs zkey export verificationkey check/$file.zkey check/$file.vk.json > /dev/null
  echo >> check/$file.vk.json   # the published files end with a newline, which snarkjs leaves out
  cmp check/$file.vk.json keys/rehearsal/$key/verification_key.json && echo "$key: same verification key"
done
```

Both keys must give `ZKey Ok!` and `same verification key`. `ZKey Ok!` means that the proving key was made for exactly this
R1CS, from exactly this phase-1 file. A key of another circuit gives `INVALID`.

What this does not show:

- **That nobody can forge proofs.** snarkjs lists two contributions, and the project made both. The one named
  `Bitcoin block 432` is no block: it is a step the tool requires, filled with the hash of a fixed text, and adds no
  randomness.
- **That the circuits are right.** It shows which circuits the keys belong to. Whether those enforce the rules is a matter
  of reading them.
- **The same for signet's keys.** `npm run check:circuit-freeze` shows that
  `circuits/development/transfer2x2-referral.circom` and `circuits/claim_owner.circom` compile to the wasm files signet
  pins. But signet's proving keys come from a phase-1 file made on one machine for testing, which is not published, so
  `zkey verify` with the public file gives `INVALID` for them.

## With the installer instead

[`deploy/vps`](../deploy/vps/README.md) installs the same network on a **freshly installed** server from a workstation.
It refuses a server that already runs another Zerosats network:

```bash
mkdir -p e2e1/build/rehearsal && cp -R e2e1/keys/rehearsal/. e2e1/build/rehearsal/
cd deploy/vps
NETWORK=rehearsal NODE_KEY_SOURCE=random ROLE=node ZSAT_SSH_HOST=<ssh host> \
  VALIDATOR_DIR="$(cd ../.. && pwd)" VALIDATOR_REF=HEAD ./deploy.sh
```

This gives a full node with a random signing key and a wallet without coins, not a strict observer.
