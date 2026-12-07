# Upstream reuse and attribution

Zerosats (copied from Umbra Exp5C) reuses the `MerkleRoot(depth)` Circom template from Shielded Ordinals at commit `3cdbdfdf87221e41824eca19c20c2b41a546de31`:

- Upstream: https://github.com/Fl1ntstowned/shielded-ordinals
- License: MIT; the full notice is in `LICENSE.shielded-ordinals`.

Only the Merkle primitive is copied into this project; the 1x1 NFT spend circuit is not reused as the ZSAT 2x2 circuit. The upstream repository documents that its wallet and transaction-building code are not included; later E2E stages therefore use the existing Exp1–Exp4 Bitcoin Core transaction drivers where appropriate.

Local changes to the copied file: the circomlib include paths point to `../node_modules/circomlib/circuits/`, and a comment notes that the template is shared by the spend and holder circuits. The circomlib templates it includes are GPL-3.0 (see the dependency inventory).
