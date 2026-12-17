// The rule documents a node ships with (docs/rules), read and checked against the code before it starts.
import { readFile } from "node:fs/promises";
import { assertRuleDocuments, ruleDocumentHashesFor } from "../../packages/zsat-core/src/rules/rule-documents.mjs";

const readDocument = (name) => readFile(new URL(`../../docs/rules/${name}.md`, import.meta.url), "utf8");

export async function readRuleDocuments(network, read = readDocument) {
  const names = ["zsat-rules-v4", "zsat-encoding-v4-phase1", `zsat-params-v4-${network}`];
  const [rules, encoding, parameters] = await Promise.all(names.map((name) => read(name)));
  return { rules, encoding, parameters };
}

export async function assertNodeRuleDocuments(network) {
  if (ruleDocumentHashesFor(network) === null) return;
  assertRuleDocuments(network, await readRuleDocuments(network));
}
