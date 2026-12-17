// The documents of rule version 4 (docs/rules): the rules, which name the hash of the encoding document, and one
// parameter document per network. A network is identified by two hashes, that of the rules and that of its parameters;
// neither is in a block or a state root. Nodes check the files against the code at start and report both hashes, and
// wallets leave out a node whose hashes are not their own. Pure: browser entry safe.
import { sha256 } from "@noble/hashes/sha2.js";
import { CIRCUIT_ASSET_ID, NETWORK_MINT_PARAMETERS, verificationKeyCanonicalSha256For } from "../params/consensus.mjs";
import { ruleVersionsFor } from "../params/rule-versions.mjs";
import {
  GENESIS_PARAMETER_HASHES,
  MAINNET_GENESIS_ENCODING_HASH,
  MAINNET_GENESIS_RULE_HASH,
} from "../params/upgrade-rule-hashes.mjs";
import { protocolDestinations } from "./protocol-destinations.mjs";

const OPEN_VALUE = "**TBD**";
const ENCODING_HASH_LINE = /^- Encoding document SHA-256: `([0-9a-f]{64})`$/gm;
const BITCOIN_CHAIN_NAMES = Object.freeze({ mainnet: "Bitcoin mainnet", rehearsal: "Bitcoin signet" });

const documentError = (code, field) => Object.assign(new Error(`${code}: ${field}`), { code, field });
const hex = (bytes) => [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
export const documentSha256 = (text) => hex(sha256(new TextEncoder().encode(text)));

/** The hashes a network's documents must have, "" while one is not pinned; null on a network without documents. */
export function ruleDocumentHashesFor(network) {
  if (!Object.hasOwn(GENESIS_PARAMETER_HASHES, network)) return null;
  return { ruleHash: MAINNET_GENESIS_RULE_HASH, parameterHash: GENESIS_PARAMETER_HASHES[network] };
}

/** The `ruleDocuments` field of a node's status, as object fields; none on a network without documents. */
export function ruleDocumentsStatusField(network) {
  const ruleDocuments = ruleDocumentHashesFor(network);
  return ruleDocuments === null ? {} : { ruleDocuments };
}

/** True when `reported`, a node's ruleDocuments status, has both hashes of `own`. */
export function areSameRuleDocuments(own, reported) {
  return own === null || (reported?.ruleHash === own.ruleHash && reported?.parameterHash === own.parameterHash);
}

const code = (text) => `\`${text}\``;
const grouped = (number) => String(number).replace(/\B(?=(\d{3})+$)/g, ",");
const orOpen = (value, write) => (value === null || value === "" ? OPEN_VALUE : write(value));

/** The table of the network's parameter document as the code has it: [name, value] rows, with open values as TBD. */
export function parameterDocumentRows(network) {
  const { mintStartHeight, durationBlocks } = NETWORK_MINT_PARAMETERS[network];
  const scripts = protocolDestinations(network);
  return [
    ["Network name", code(network)],
    ["Bitcoin chain", BITCOIN_CHAIN_NAMES[network]],
    ["Asset id", String(CIRCUIT_ASSET_ID)],
    ["Mint start height `M`", orOpen(mintStartHeight, grouped)],
    ["Mint duration `D`, in blocks", grouped(durationBlocks)],
    ["Treasury script", orOpen(scripts.treasuryScriptHex, code)],
    ["Voucher script", orOpen(scripts.voucherPayoutScriptHex, code)],
    ["Voucher hot script", orOpen(scripts.voucherHotPayoutScriptHex, code)],
    ["No-referrer payout script", orOpen(scripts.noReferrerPayoutScriptHex, code)],
    [
      "Claim-owner verification key, SHA-256 of its canonical JSON",
      orOpen(verificationKeyCanonicalSha256For(network).claimOwner, code),
    ],
  ];
}

/** The [name, value] rows of a parameter document's one table. */
export function readParameterTable(text) {
  const [header, rule, ...rows] = text.split("\n").filter((line) => line.startsWith("|"));
  if (header !== "| Parameter | Value |" || rule !== "|---|---|") throw documentError("RULE_DOCUMENT_INVALID", "table");
  return rows.map((row) => {
    const cells = row.split("|").map((cell) => cell.trim());
    if (cells.length !== 4 || cells[0] !== "" || cells[3] !== "") throw documentError("RULE_DOCUMENT_INVALID", row);
    return [cells[1], cells[2]];
  });
}

/** Refuse a parameter document that does not have exactly the code's values, in order. Open values may agree. */
export function assertParameterDocumentMatchesCode(text, network) {
  const expected = parameterDocumentRows(network);
  const actual = readParameterTable(text);
  expected.forEach(([name, value], index) => {
    if (actual[index]?.[0] !== name || actual[index][1] !== value) throw documentError("RULE_DOCUMENT_MISMATCH", name);
  });
  if (actual.length !== expected.length) {
    throw documentError("RULE_DOCUMENT_MISMATCH", actual[expected.length][0]);
  }
  const versionLines = text.split("\n").filter((line) => line.startsWith("- Rule version: "));
  if (versionLines.join("\n") !== `- Rule version: \`${ruleVersionsFor(network).genesisVersion}\`.`) {
    throw documentError("RULE_DOCUMENT_MISMATCH", "Rule version");
  }
}

/** Refuse an encoding document that is not the one the rules document names. */
export function assertRulesNameEncoding(rules, encoding) {
  const named = [...rules.matchAll(ENCODING_HASH_LINE)].map(([, digest]) => digest);
  if (named.length !== 1 || named[0] !== documentSha256(encoding)) {
    throw documentError("RULE_DOCUMENT_MISMATCH", "encoding document");
  }
}

/**
 * Refuse to run `network` unless its three documents are final, fit together and the code, and have the pinned hashes.
 * A network without documents passes; `documents` is then not needed.
 */
export function assertRuleDocuments(network, documents, pinned = ruleDocumentHashesFor(network)) {
  if (pinned === null) return;
  const { rules, encoding, parameters } = documents;
  for (const [name, text] of Object.entries({ rules, encoding, parameters })) {
    if (/\bTBD\b/.test(text)) throw documentError("RULE_DOCUMENT_UNSET", name);
  }
  assertRulesNameEncoding(rules, encoding);
  assertParameterDocumentMatchesCode(parameters, network);
  if (documentSha256(encoding) !== MAINNET_GENESIS_ENCODING_HASH) {
    throw documentError("RULE_DOCUMENT_HASH_MISMATCH", "encodingHash");
  }
  if (documentSha256(rules) !== pinned.ruleHash) throw documentError("RULE_DOCUMENT_HASH_MISMATCH", "ruleHash");
  if (documentSha256(parameters) !== pinned.parameterHash) {
    throw documentError("RULE_DOCUMENT_HASH_MISMATCH", "parameterHash");
  }
}
