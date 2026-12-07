# Security

Zerosats is running on Bitcoin **signet** only. Mainnet has not launched, and no mainnet funds are at risk yet.

## Reporting a vulnerability (signet / test-network phase)

During the test-network phase, please report security issues in the public Zerosats Telegram group:
TODO: add the Telegram group link.

Include the commit you tested, the network (signet or regtest), and the steps or transactions that reproduce the
problem. If the issue could let someone create ZSAT, spend notes they do not own, or split nodes onto different state
roots, say so in the first line.

## Before mainnet

A private reporting channel will be set up before mainnet launch and announced in this file. Until then, do not
assume any report is confidential.

## Scope

In scope: consensus rules (`packages/zsat-core`), the node and its HTTP API (`e2e1/node-api`), the wallet library
(`e2e1/wallet-api`), the circuits (`e2e1/circuits`) and the deployment scripts (`deploy/`). The circuit keys in the
current build are single-machine test keys; a multi-party trusted-setup ceremony (`e2e1/ceremony`) will produce the
mainnet keys.
