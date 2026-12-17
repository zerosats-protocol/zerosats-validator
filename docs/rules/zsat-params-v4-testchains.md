# Zerosats rule version 4 — parameters of the published test chains

This document gives the values of the network parameters defined in §2 of "Zerosats rule version 4 — rules". It
contains nothing else. Its hash is the SHA-256 of the exact bytes of this file.

These values are for testing only. No network uses them.

- Rule version: `4`.

| Parameter | Value |
|---|---|
| Network name | `mainnet` |
| Bitcoin chain | none: the blocks are given with the test chains |
| Asset id | 0 |
| Mint start height `M` | 1 |
| Mint duration `D`, in blocks | 12,096 |
| Treasury script | `5120` followed by 32 bytes `01` |
| Voucher script | `5120` followed by 32 bytes `02` |
| Voucher hot script | `5120` followed by 32 bytes `04` |
| No-referrer payout script | `5120` followed by 32 bytes `03` |
| Claim-owner verification key, SHA-256 of its canonical JSON | `bc9dc8380f5987d910743ac76693a540823ffa0c692330cf27377e23fc56192a` (the development key of the reference implementation) |
