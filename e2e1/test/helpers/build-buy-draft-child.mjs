import { buildBuy, setWalletNetwork } from "../../wallet-api/index.mjs";
import { chooseUnusedBuyerKeyIndex } from "../../src/buyer-index-wallet.mjs";
import { deserialize } from "node:v8";

try {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  const { options: requestedOptions, buyerPk } = deserialize(Buffer.from(input, "base64"));
  setWalletNetwork("regtest");
  const buyerKeyIndex = chooseUnusedBuyerKeyIndex(() => BigInt(requestedOptions.buyerKeyIndex));
  const options = { ...requestedOptions, buyerKeyIndex };
  if (buyerPk !== undefined) options.buyerPk = buyerPk;
  const draft = await buildBuy(options);
  const serialized = JSON.stringify(draft, (key, value) => (typeof value === "bigint" ? value.toString() : value));
  process.stdout.write(JSON.stringify({ serialized }));
} catch (error) {
  process.stdout.write(JSON.stringify({ error: { name: error.name, message: error.message, code: error.code } }));
}
