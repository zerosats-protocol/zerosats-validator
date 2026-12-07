# Wallet device test checklist

Record the wallet version, device, browser version, network and date for each run. Never record the signature or keys.

| Address type | Wallet surface        | Sign derivation message twice (ECDSA) | Derived address matches | Passphrase off | Passphrase on |
| ------------ | --------------------- | ------------------------------------- | ----------------------- | -------------- | ------------- |
| Legacy       | UniSat extension      | ☐                                     | ☐                       | ☐              | ☐             |
| Segwit       | UniSat extension      | ☐                                     | ☐                       | ☐              | ☐             |
| Taproot      | UniSat extension      | ☐                                     | ☐                       | ☐              | ☐             |
| Legacy       | UniSat in-app browser | ☐                                     | ☐                       | ☐              | ☐             |
| Segwit       | UniSat in-app browser | ☐                                     | ☐                       | ☐              | ☐             |
| Taproot      | UniSat in-app browser | ☐                                     | ☐                       | ☐              | ☐             |
| Legacy       | OKX extension         | ☐                                     | ☐                       | ☐              | ☐             |
| Segwit       | OKX extension         | ☐                                     | ☐                       | ☐              | ☐             |
| Taproot      | OKX extension         | ☐                                     | ☐                       | ☐              | ☐             |
| Legacy       | OKX in-app browser    | ☐                                     | ☐                       | ☐              | ☐             |
| Segwit       | OKX in-app browser    | ☐                                     | ☐                       | ☐              | ☐             |
| Taproot      | OKX in-app browser    | ☐                                     | ☐                       | ☐              | ☐             |

For every row, confirm both signatures use ECDSA and their r || s (bytes 2 to 65) match exactly; the header byte may differ. Confirm the same signed message reproduces the same ZSAT address on a clean wallet restore. Verify both passphrase modes, including passphrase removal by following the migration flow.

## Same key in two wallets

Import one seed phrase into both UniSat and OKX. For each address type, sign the derivation message in both wallets
with the same address: the derived ZSAT address must be identical. The header byte may differ between the wallets;
it does not enter the derivation.

| Address type | UniSat and OKX derive the same ZSAT address |
| ------------ | ------------------------------------------- |
| Legacy       | ☐                                           |
| Segwit       | ☐                                           |
| Taproot      | ☐                                           |

## Different address types are different keys

A wallet normally uses a different private key for its Taproot, Segwit and Legacy addresses, so each address type
derives a different ZSAT key and address. This is expected, not a defect. Confirm the wallet screen tells the user:
"请始终用同一个地址连接" (always connect with the same address).

## 08w 载体脚本路径签名（signet 内测，2026-11-01 加入）
在 UniSat 和 OKX（signet）上各做一遍，并记录钱包版本：
- [ ] 签载体输入：传 `disableTweakSigner: true`（OKX 也可以用 `useTweakedSigner: false`），钱包能否按 PSBT 的 `tapLeafScript` 找到含钱包公钥的叶子，签出 `tapScriptSig`。签完后节点接受 reveal。
- [ ] 对 Taproot 账户，`getPublicKey()` 返回的是不是未 tweak 的内部公钥（去掉前缀字节后，和 PSBT 的 `carrierSigningPubKeyHex` 一致）。
- [ ] 用 `autoFinalized: false` 签名后，返回的 PSBT 保留了 `tapScriptSig`，钱包 API 的 `finalize` 能收尾。
- [ ] UniSat 的 `signPsbts`（批量）在载体输入上传 `useTweakedSigner: false`，结果和单签一致。
- [ ] LIST 的锚点预签名（`sighashTypes: [0x83]`）两家钱包都能签出，节点的 POST /listings/presigs 能验证通过。
