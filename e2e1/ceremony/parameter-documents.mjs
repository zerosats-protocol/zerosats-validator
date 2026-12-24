// The parameter documents (docs/rules/zsat-params-v4-<network>.md) when a value is fixed: pin.mjs fills in the sealed
// claim-owner key, verify-all.mjs checks it, and fix-parameters.mjs writes the rest and the document's hash.
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { NETWORK_PROOF_KEY_SET } from "../../packages/zsat-core/src/params/consensus.mjs";
import { GENESIS_PARAMETER_HASHES } from "../../packages/zsat-core/src/params/upgrade-rule-hashes.mjs";
import { documentSha256, readParameterTable } from "../../packages/zsat-core/src/rules/rule-documents.mjs";

export const CLAIM_OWNER_KEY_PARAMETER = "Claim-owner verification key, SHA-256 of its canonical JSON";
// The paragraph that explains **TBD**; it goes with the last open value.
const OPEN_VALUES_NOTE = /^A value marked \*\*TBD\*\* [^]*?\n\n/m;

/** The networks that use a set of proof keys and have a parameter document. */
export const networksWithKeySet = (keySet) =>
  Object.keys(GENESIS_PARAMETER_HASHES).filter((network) => NETWORK_PROOF_KEY_SET[network] === keySet);

export const parameterDocumentPath = (root, network) => resolve(root, `docs/rules/zsat-params-v4-${network}.md`);

/** The value of one parameter in a document's table. */
export function parameterIn(text, name) {
  const values = readParameterTable(text).filter((row) => row[0] === name);
  if (values.length !== 1) throw new Error(`${name}: expected one row in the parameter document`);
  return values[0][1];
}

/** Refuse a checkout whose parameter documents name another claim-owner key than the final one. */
export async function assertClaimOwnerKeyInDocuments(root, canonicalSha256, keySet = "mainnet") {
  for (const network of networksWithKeySet(keySet)) {
    const text = await readFile(parameterDocumentPath(root, network), "utf8");
    if (parameterIn(text, CLAIM_OWNER_KEY_PARAMETER) !== `\`${canonicalSha256}\``) {
      throw new Error(`claim-owner: the parameter document of ${network} has a different verification key`);
    }
  }
}

/** The document with another value for one parameter. */
export function replaceParameter(text, name, value) {
  const row = `| ${name} | ${parameterIn(text, name)} |\n`;
  if (text.split(row).length !== 2) throw new Error(`${name}: the parameter document's row cannot be replaced`);
  return text.replace(row, () => `| ${name} | ${value} |\n`);
}

/**
 * The document with the code's values (`rows`, from parameterDocumentRows), the parameters still open, and its hash.
 * While one is open the note stays and the hash is "", because such a document is not final.
 */
export function parameterDocumentWith(text, rows) {
  const filled = rows.reduce((current, [name, value]) => replaceParameter(current, name, value), text);
  const open = rows.filter(([, value]) => /\bTBD\b/.test(value)).map(([name]) => name);
  if (open.length > 0) {
    if (!OPEN_VALUES_NOTE.test(filled)) throw new Error("a value is open again in a document that was final");
    return { text: filled, open, hash: "" };
  }
  const final = filled.replace(OPEN_VALUES_NOTE, "");
  if (/\bTBD\b/.test(final)) throw new Error("the parameter document says TBD outside its table");
  return { text: final, open, hash: documentSha256(final) };
}

/** upgrade-rule-hashes.mjs with the hash of one network's parameter document. */
export function replaceParameterHash(source, network, hash) {
  const block = /export const GENESIS_PARAMETER_HASHES = Object\.freeze\(\{([^}]*)\}\)/.exec(source);
  if (!block) throw new Error("GENESIS_PARAMETER_HASHES block not found");
  const entries = [...block[1].matchAll(/([a-z]+): "([0-9a-f]*)"/g)].map(([, name, value]) => [name, value]);
  if (entries.filter(([name]) => name === network).length !== 1) {
    throw new Error(`${network}: expected one entry in GENESIS_PARAMETER_HASHES`);
  }
  const lines = entries.map(([name, value]) => `  ${name}: "${name === network ? hash : value}",\n`);
  return source.replace(block[0], () => `export const GENESIS_PARAMETER_HASHES = Object.freeze({\n${lines.join("")}})`);
}
