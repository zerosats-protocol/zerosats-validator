import { readFile, writeFile } from "node:fs/promises";

export async function readJsonFixture(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

export async function writeJsonFixture(path, value, options = {}) {
  const serialized = `${JSON.stringify(value, null, 2)}\n`;
  await writeFile(path, serialized, options);
}
