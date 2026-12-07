import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { PAYLOAD_TYPES, RESERVED_PAYLOAD_TYPES } from "../../packages/zsat-core/src/encoding/payload-envelope.mjs";

const fixturePath = resolve(import.meta.dirname, "../fixtures/encoding-v1/golden-vectors.json");
const vectors = JSON.parse(await readFile(fixturePath, "utf8"));
const reservedNames = new Set(
  Object.entries(PAYLOAD_TYPES)
    .filter(([, typeId]) => RESERVED_PAYLOAD_TYPES.includes(typeId))
    .map(([name]) => name),
);
const activeTypes = Object.keys(PAYLOAD_TYPES).filter((name) => !reservedNames.has(name));
const failures = [];

for (const type of activeTypes) {
  if (!vectors.some((vector) => vector.type === type)) failures.push(`${type}: missing golden vector`);
}

const buyVectors = vectors.filter((vector) => vector.type === "BUY");
if (buyVectors.length < 3) failures.push(`BUY: expected at least 3 vectors, found ${buyVectors.length}`);
if (!buyVectors.some((vector) => vector.input?.anchors?.length === 1)) failures.push("BUY: missing 1-anchor vector");
if (!buyVectors.some((vector) => vector.input?.anchors?.length === 20)) failures.push("BUY: missing 20-anchor vector");
if (
  !buyVectors.some(
    (vector) =>
      Array.isArray(vector.input?.anchors) &&
      new Set(vector.input.anchors.map((anchor) => anchor.listingTxid)).size > 1,
  )
)
  failures.push("BUY: missing multi-seller vector");

if (failures.length) {
  process.stderr.write(`${failures.join("\n")}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(`golden vector coverage passed (${activeTypes.length} types, ${buyVectors.length} BUY cases)\n`);
}
