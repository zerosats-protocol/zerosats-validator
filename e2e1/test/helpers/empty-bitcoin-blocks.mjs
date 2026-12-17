// Raw Bitcoin blocks with only a coinbase, linked to `genesisHash`, for a stand-in for bitcoind. They have regtest's
// difficulty, which a few nonces reach; the chain extractor checks no more than that.
import { createHash } from "node:crypto";

const doubleSha = (bytes) => createHash("sha256").update(createHash("sha256").update(bytes).digest()).digest();
const shown = (hash) => Buffer.from(hash).reverse().toString("hex");
const u32 = (value) => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
};

function mined(headerWithoutNonce) {
  for (let nonce = 0; ; nonce += 1) {
    const header = Buffer.concat([headerWithoutNonce, u32(nonce)]);
    const hash = shown(doubleSha(header));
    if (hash < "7fffff") return { header, hash };
  }
}

/** A Map from height (1 to `count`) to { hash, hex, verbose }; `verbose` is what getblock verbosity 3 would answer. */
export function chainOfEmptyBlocks(genesisHash, count) {
  const blocks = new Map();
  let previousHash = genesisHash;
  for (let height = 1; height <= count; height += 1) {
    const heightPush = Buffer.concat([Buffer.from([4]), u32(height)]);
    const coinbase = Buffer.concat([
      u32(1),
      Buffer.from([1]),
      Buffer.alloc(32),
      Buffer.alloc(4, 0xff),
      Buffer.from([heightPush.length]),
      heightPush,
      Buffer.alloc(4, 0xff),
      Buffer.from([1]),
      Buffer.alloc(8),
      Buffer.from([1, 0x51]),
      u32(0),
    ]);
    const txid = doubleSha(coinbase);
    const previous = Buffer.from(previousHash, "hex").reverse();
    const { header, hash } = mined(Buffer.concat([u32(1), previous, txid, u32(height), u32(0x207fffff)]));
    const tx = [{ txid: shown(txid), vin: [{ coinbase: heightPush.toString("hex") }] }];
    blocks.set(height, {
      hash,
      hex: Buffer.concat([header, Buffer.from([1]), coinbase]).toString("hex"),
      verbose: { hash, previousblockhash: previousHash, tx },
    });
    previousHash = hash;
  }
  return blocks;
}
