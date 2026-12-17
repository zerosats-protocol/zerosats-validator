# Zerosats validator

Zerosats is a private token protocol on Bitcoin. ZSAT is minted, transferred, staked and traded with
zero-knowledge proofs carried in ordinary Bitcoin transactions. This repository is the reference validator. It
contains the consensus rules, the node that follows Bitcoin and serves the ZSAT state, the wallet library that builds
transactions, the Groth16 circuits, and the deployment scripts for a node.

Every node computes the same state root from the Bitcoin chain alone. There is no separate ledger or sequencer, and no
server whose answer has to be trusted.

## Status

- **Signet only.** The protocol runs on Bitcoin signet. Mainnet has not launched yet.
- **Rule versions.** Rule version 3 is active on signet since height 334,966. The rules are in
  [`docs/rules`](docs/rules), and the upgrade process is in [`docs/UPGRADE-GUARDIAN.md`](docs/UPGRADE-GUARDIAN.md).
- **Development circuit keys.** Signet runs on development keys made on a single machine. They did **not** come
  from a multi-party trusted-setup ceremony. A public ceremony ([`e2e1/ceremony`](e2e1/ceremony), mainnet
  checklist item M12) will produce the mainnet keys before launch.
- **Rehearsal of the mainnet launch.** The `rehearsal` network runs mainnet's launch rules on Bitcoin signet. Its tokens
  are worth nothing, and the project could forge proofs on it. Read
  [`docs/REHEARSAL-NODE.md`](docs/REHEARSAL-NODE.md) first.
- **Guardian period.** During the guardian period, a genesis anchor node decides upgrade proposals. After it ends,
  upgrades are decided by stake vote.

This software is experimental and has not been audited. Do not use it with funds you cannot afford to lose.

## Layout

| Path | What it is |
|---|---|
| `packages/zsat-core` | Consensus core: parameters, encoding, rules, state and state root. Has no network access. |
| `e2e1/node-api` | The node: follows bitcoind, applies blocks, handles reorgs, serves the read-only HTTP API and the optional relay. |
| `e2e1/wallet-api` | Wallet library: key derivation, note scanning, and PSBT builders for mint, claim, transfer, stake, list, buy and cancel. |
| `e2e1/src` | Shared protocol modules (payload envelopes, proofs, market state) and browser entry points. |
| `e2e1/circuits` | Circom circuits (`claim_owner`, `transfer2x2-referral`, `hold`). |
| `e2e1/ceremony` | Groth16 phase-2 ceremony tooling for the mainnet keys. |
| `e2e1/scripts`, `e2e1/test` | Checks, chain generators, replay tools and tests. |
| `e2e1/fixtures` | Recorded regtest chains and test vectors used by the replay and golden-vector checks. |
| `e2e1/docs` | Encoding specifications (`ENCODING.md`, `GROTH16-PROOF-ENCODING.md`). |
| `docs` | State root design, rule versions, upgrade guardian, frontend notes, benchmarks. |
| `e2e1/keys` | Verification keys of signet and of the rehearsal network. |
| `deploy` | Signet node setup (`deploy/signet`) and a one-command server deployment (`deploy/vps`). |

## Requirements

- Node.js **22.23.5** exactly (the version is pinned in `engines`, and `.npmrc` sets `engine-strict=true`).
- Bitcoin Core (`bitcoind`) on `PATH` for the regtest tests and for running a node.
- Python 3 with `embit` (`e2e1/requirements.txt`) for the older Python regtest scripts.
- The signet circuit keys (see [Circuit keys](#circuit-keys)). You do not need to build the circuits.

## Build and test

```bash
npm ci
cd e2e1
mkdir -p build && cp -R keys/signet/. build/        # verification keys and witness calculator (in this repo)
for c in transfer2x2-referral claim-owner hold; do                             # proving keys and witness wasm
  curl -fsSL -o "build/$c.zkey.download" "https://signet.zerosats.com/proof-assets/$c.zkey"
  curl -fsSL -o "build/$c.wasm.download" "https://signet.zerosats.com/proof-assets/$c.wasm"
done
mv build/transfer2x2-referral.zkey.download build/transfer2x2-referral/transfer2x2-referral-local-test.zkey
mv build/claim-owner.zkey.download build/claim-owner/claim_owner-local-test.zkey
mv build/hold.zkey.download build/hold/hold-local-test.zkey
mkdir -p build/transfer2x2-referral/transfer2x2-referral_js build/claim-owner/claim_owner_js build/hold/hold_js
mv build/transfer2x2-referral.wasm.download build/transfer2x2-referral/transfer2x2-referral_js/transfer2x2-referral.wasm
mv build/claim-owner.wasm.download build/claim-owner/claim_owner_js/claim_owner.wasm
mv build/hold.wasm.download build/hold/hold_js/hold.wasm
shasum -a 256 build/*/verification_key.json build/*/*.zkey build/*/*_js/*.wasm   # compare with the tables below
npm test                           # unit tests (runs check:build-artifacts first)
npm run lint
npm run check:replay-roots         # replays the recorded chains and compares state roots
npm run check:golden-vectors
npm run check                      # everything, including the regtest suites (needs bitcoind)
```

### Running the tests

- **Need nothing else** (besides the [circuit keys](#circuit-keys)): `npm test`, `npm run lint`, `check:golden-vectors`,
  `check:replay-roots` and the other replay checks. Python 3 with `embit` is needed by the block extractor that
  `npm test` and the replay checks call.
- **Need Bitcoin Core (regtest):** the `*-regtest-slow.mjs` suites run by `npm run check` (`check:relay-regtest`,
  `check:cancel-regtest`, `check:outspend-regtest`, `check:cpfp-regtest`, `check:forwarding-regtest`,
  `check:node-key-regtest`, `check:node-startup`). They look for `bitcoind` on `PATH`.
- **Need the website repository checked out next to this one** (`../zerosats_web`, or set `ZSAT_FRONTEND_DIR`):
  the web part of the production-secret scan (`npm test` and `check:production-secrets`), `check:frontend-imports`,
  `check:browser-runtime`, and the esbuild tree-shaking test in `consensus-browser.test.mjs`. Without the website
  checkout, these are skipped and print the reason.
- **Skipped in this repository:** five upgrade differential tests (`upgrade-root-differential.test.mjs` and
  `upgrade-v3-differential.test.mjs`). They compare against code from earlier internal commits, and this repository
  holds snapshots of internal commits (first `c10d5a6dd`, now `395b3bb08`), so its git history does not include those
  commits.
  `npm test` reports them as skipped and gives the reason.

## Circuit keys

Consensus pins every circuit key by hash. Keys you build yourself with fresh randomness get different hashes, so the
node and the tests need the published signet keys. The circuits are in `e2e1/circuits`, and
`npm run build:claim-owner`, `build:referral-transfer` and `build:hold` show how the signet keys were built. There are two
TRANSFER circuits: `circuits/development/transfer2x2-referral.circom` is the one of signet and regtest, and
`circuits/transfer2x2-referral.circom` the one of the rehearsal. It has one constraint more: outside listing mode the
public amount `vPubOut` must be 0. On signet the node checks that itself. `npm run check:circuit-freeze` compiles the
circuits and compares the results with their pinned hashes.

The signet keys are **development keys** made on a single machine. They are not the result of a multi-party trusted
setup. Whoever made them could forge proofs on signet. Mainnet keys will come from a public ceremony
([`e2e1/ceremony`](e2e1/ceremony), mainnet checklist item M12), and the pinned hashes will change with them.

### Verification keys: in this repository

**A signet node needs only these three files.** They are in `e2e1/keys/signet/`. Copy them into `e2e1/build/`
(`mkdir -p e2e1/build && cp -R e2e1/keys/signet/. e2e1/build/`). The node refuses to start if a file differs from its
pin in `VERIFICATION_KEY_SHA256` (`packages/zsat-core/src/params/verification-key-files.mjs`), and
`e2e1/test/published-signet-keys.test.mjs` checks the files in this repository against those pins.

| File | SHA-256 (= `VERIFICATION_KEY_SHA256`) |
|---|---|
| `e2e1/keys/signet/transfer2x2-referral/verification_key.json` | `d4064181ea5a3a04f996b75e7fc416c4607abfc70de23d5cbe190e30d7a20bbe` |
| `e2e1/keys/signet/claim-owner/verification_key.json` | `de394b7123c289c5104a8ee9ff4b38746d926ba83abec8b706f1b1a8c7537582` |
| `e2e1/keys/signet/hold/verification_key.json` | `5c839fc31865cd602c4c14b9323f78b7861ea41e5bd98c4ec1eb2691933f70eb` |

The same copy also installs `transfer2x2-referral/transfer2x2-referral_js/witness_calculator.js`, the generic
JavaScript witness calculator that circom generates alongside the wasm. `referral-transfer.test.mjs` loads it, and the
node does not use it.

### The rehearsal's keys

The `rehearsal` network has its own keys. A rehearsal node needs only these two files, in `e2e1/build/rehearsal/`
(`mkdir -p e2e1/build/rehearsal && cp -R e2e1/keys/rehearsal/. e2e1/build/rehearsal/`):

| File | SHA-256 (= `REHEARSAL_VERIFICATION_KEY_SHA256`) |
|---|---|
| `e2e1/keys/rehearsal/claim-owner/verification_key.json` | `836179b72ef1864c4aaaa3d0a4bec2f81578cab0fc7014eacd1f11528cca0274` |
| `e2e1/keys/rehearsal/transfer2x2-referral/verification_key.json` | `7136eab76b45b4b12c0a01b3c4e8c4ded2dc2ac0a85ebd89bcdd0ca5c8c9de4d` |

- **The project made these keys alone, so it can forge proofs on the rehearsal network.** Rehearsal tokens are worth
  nothing. Mainnet refuses these keys.
- **You can check that they belong to the circuits here**, `e2e1/circuits/claim_owner.circom` and
  `e2e1/circuits/transfer2x2-referral.circom`: see "Check the keys against the circuits" in
  [`docs/REHEARSAL-NODE.md`](docs/REHEARSAL-NODE.md#check-the-keys-against-the-circuits).

### Proving keys and witness wasm: served by the website

The zkey and wasm files are larger (about 78 MB in total) and are not in this repository. Wallets need them to make
proofs. `npm test` needs them because it makes proofs. A node does not need them. The website serves them at
`https://signet.zerosats.com/proof-assets/<circuit>.<zkey|wasm>`, and their sizes and SHA-256 are pinned in
`PROOF_ARTIFACTS` (`packages/zsat-core/src/params/proof-artifacts.mjs`). The commands under
[Build and test](#build-and-test) download them into the paths the tests read.

| URL path | Local path under `e2e1/build/` | Bytes | SHA-256 (= `PROOF_ARTIFACTS`) |
|---|---|---|---|
| `/proof-assets/transfer2x2-referral.zkey` | `transfer2x2-referral/transfer2x2-referral-local-test.zkey` | 15,073,316 | `c8a85fcfffb94e1f9d26fc03a2252964a92a8a0d8d3852cecde1bf7d17d2cc4f` |
| `/proof-assets/transfer2x2-referral.wasm` | `transfer2x2-referral/transfer2x2-referral_js/transfer2x2-referral.wasm` | 4,819,016 | `d7766f64495306fe5b92c65018ffba3f4d9e481259247ddf10609f41f4ea1be3` |
| `/proof-assets/claim-owner.zkey` | `claim-owner/claim_owner-local-test.zkey` | 115,976 | `06ae4746bdb5ecac70c7f6a3aaccc37994c2f0e51d048f8c4e78a3b819ad0bf2` |
| `/proof-assets/claim-owner.wasm` | `claim-owner/claim_owner_js/claim_owner.wasm` | 1,633,194 | `dd43fc7e499d8c2f7ab03928d2b06a6dc3afb245bea163d8dd9b472e15f35edc` |
| `/proof-assets/hold.zkey` | `hold/hold-local-test.zkey` | 52,581,726 | `e540eb15f0c2b64302fc5deccce49f67d973842d28f34a6b62d24ecb9987388b` |
| `/proof-assets/hold.wasm` | `hold/hold_js/hold.wasm` | 4,459,004 | `cddf79d3f598df562afe29b02c483fc27a9f2d62d1b5be00d2701c7b06c439ce` |

## Running a node

- Observer node (no stake), step by step, and how to compare it with the public nodes:
  [`docs/OBSERVER-NODE.md`](docs/OBSERVER-NODE.md).
- Observer node on the rehearsal network, and what nobody outside the project can check there yet:
  [`docs/REHEARSAL-NODE.md`](docs/REHEARSAL-NODE.md).
- Signet node on a Linux server: [`deploy/signet`](deploy/signet) (bitcoind and node systemd units, `node.env.example`).
- One-command deployment from a workstation: [`deploy/vps/README.md`](deploy/vps/README.md).
- Publishing a node endpoint: [`deploy/signet/NODE-ENDPOINTS.md`](deploy/signet/NODE-ENDPOINTS.md).
- Node HTTP API: [`e2e1/node-api/README.md`](e2e1/node-api/README.md).
- Wallet integration: [`e2e1/wallet-api/README.md`](e2e1/wallet-api/README.md) and
  [`docs/FRONTEND-NOTES.md`](docs/FRONTEND-NOTES.md).

Some operator documents are still written in Chinese, and English versions will follow.

## Contributing

Consensus code has to give byte-identical results on every node. Amounts use BigInt. Every constant lives in
`packages/zsat-core/src/params`. Every rule is implemented once and shared by the node, the wallet and the tests. Any
change to the state must be part of the state root and must be able to roll back. A change to a rule or an encoding
needs a new rule version (see [`docs/UPGRADE-GUARDIAN.md`](docs/UPGRADE-GUARDIAN.md)).

## Security

See [SECURITY.md](SECURITY.md).

## License

Copyright (C) 2026 Zerosats contributors.

Licensed under the GNU General Public License, version 3 only (`GPL-3.0-only`); see [LICENSE](LICENSE).
Third-party code and attributions are listed in [NOTICE](NOTICE).
