// Test-only loader (never used by a running node). It sets, in memory, the launch parameters of mainnet and of its
// rehearsal to scripts nobody has keys for, pins the development keys for both, skips the check that refuses them, and
// sets the hashes of the rule documents, both parameter documents and both phase two opening heights. Both networks
// then also read the development key files, unless ZSAT_TEST_MAINNET_KEY_FILES is set.
// Each value is set whatever the source has there, empty now or the real one at release: the roots pinned in
// fixtures/mainnet-phase-one-chain.json depend on the values set here and must outlive the release that fills them in.
// ZSAT_TEST_PHASE_TWO_HEIGHT is the opening height (none without it), ZSAT_TEST_NO_PHASE_TWO_BLOCKERS empties the list
// that forbids one, and ZSAT_TEST_REHEARSAL_ON_REGTEST runs the rehearsal on Bitcoin regtest.
// ZSAT_TEST_OTHER_PARAMETER_DOCUMENT gives the node parameter documents with another mint start height than the code's.
// Two settings make the node a release of its own, with other launch values and so other hashes, which starts normally:
// ZSAT_TEST_OTHER_NO_REFERRER (another no-referrer script on the rehearsal) and ZSAT_TEST_OTHER_RULES (other rules).
// Everything else is the source as it is.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { encodeSegwitAddress } from "../../../packages/zsat-core/src/encoding/bech32.mjs";

function replaceOnce(source, from, to) {
  if (source.split(from).length !== 2) throw new Error(`test loader expected exactly one: ${from}`);
  return source.replace(from, () => to);
}

/**
 * Sets `name`, which has a literal value `count` times, once per network and in the source's order. `values` has the
 * new value by position.
 */
export function setLaunchValues(source, name, count, values) {
  let position = 0;
  const literal = new RegExp(`\\b${name}:\\s*(null|"[0-9a-z]*"|[0-9_]+)(?=[,\\s])`, "g");
  const filled = source.replace(literal, (text) => {
    const value = values[position++];
    return value === undefined ? text : `${name}: ${JSON.stringify(value)}`;
  });
  if (position !== count) throw new Error(`test loader expected ${count} values of ${name}, not ${position}`);
  return filled;
}

function launchValues(hrp, [treasury, voucherPool, hotPayout, noReferrer, anchor]) {
  const script = (byte) => `5120${byte.repeat(32)}`;
  const address = (byte) => encodeSegwitAddress(hrp, script(byte));
  return {
    mintStartHeight: 1,
    treasuryAddress: address(treasury),
    voucherPoolAddress: address(voucherPool),
    voucherHotPayoutAddress: address(hotPayout),
    noReferrerPayoutScriptHex: script(noReferrer),
    anchorNodeSignPkHex: anchor.repeat(32),
  };
}

const MAINNET_BYTES = ["01", "02", "04", "03", "05"];
export const OTHER_NO_REFERRER_BYTE = "a6";
const REHEARSAL_NO_REFERRER = process.env.ZSAT_TEST_OTHER_NO_REFERRER ? OTHER_NO_REFERRER_BYTE : "a3";
const REHEARSAL_BYTES = ["a1", "a2", "a4", REHEARSAL_NO_REFERRER, "a5"];
const MAINNET_VALUES = launchValues("bc", MAINNET_BYTES);
const REHEARSAL_VALUES = launchValues("tb", REHEARSAL_BYTES);
// In consensus.mjs mainnet's value comes first, then those of regtest and signet, and the rehearsal's last.
const fillConsensus = (source) =>
  Object.keys(MAINNET_VALUES).reduce(
    (text, name) => setLaunchValues(text, name, 4, { 0: MAINNET_VALUES[name], 3: REHEARSAL_VALUES[name] }),
    source,
  );

const LAUNCH_KEY_PINS =
  /((?:MAINNET|REHEARSAL)_(VERIFICATION_KEY_(?:CANONICAL_)?SHA256)) = Object\.freeze\(\{[^}]*\}\)/g;
function pinDevelopmentKeys(source) {
  if (source.match(LAUNCH_KEY_PINS)?.length !== 2) throw new Error("test loader could not find the launch key pins");
  return source.replace(LAUNCH_KEY_PINS, "$1 = $2");
}

// The documents that go with the values above: each network's parameter document with its values, and the hashes of
// these and of the rules as they are.
const DEVELOPMENT_KEY = "bc9dc8380f5987d910743ac76693a540823ffa0c692330cf27377e23fc56192a";
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const ruleDocument = (name) => readFileSync(new URL(`../../../docs/rules/${name}.md`, import.meta.url), "utf8");
const OTHER_RULES = process.env.ZSAT_TEST_OTHER_RULES ? "\nA sentence only another release has.\n" : "";
const RULES = `${ruleDocument("zsat-rules-v4")}${OTHER_RULES}`;
function filledParameters(name, values) {
  const withoutNote = ruleDocument(name).replace(/^A value marked [^]*?\n\n/m, "");
  return Object.entries(values).reduce((text, [parameter, value]) => {
    const row = text.split("\n").find((line) => line.startsWith(`| ${parameter} | `));
    return replaceOnce(text, `${row}\n`, `| ${parameter} | ${value} |\n`);
  }, withoutNote);
}
const filledDocument = (name, [treasury, voucherPool, hotPayout, noReferrer]) =>
  filledParameters(name, {
    "Mint start height `M`": "1",
    "Treasury script": `\`5120${treasury.repeat(32)}\``,
    "Voucher script": `\`5120${voucherPool.repeat(32)}\``,
    "Voucher hot script": `\`5120${hotPayout.repeat(32)}\``,
    "No-referrer payout script": `\`5120${noReferrer.repeat(32)}\``,
    "Claim-owner verification key, SHA-256 of its canonical JSON": `\`${DEVELOPMENT_KEY}\``,
  });
const FILLED_DOCUMENTS = {
  "zsat-rules-v4": RULES,
  "zsat-params-v4-mainnet": filledDocument("zsat-params-v4-mainnet", MAINNET_BYTES),
  "zsat-params-v4-rehearsal": filledDocument("zsat-params-v4-rehearsal", REHEARSAL_BYTES),
};

/** The source of the module at `url` with the values above; undefined for a module that has none. */
export function filledSource(url, source) {
  if (url.endsWith("/packages/zsat-core/src/params/consensus.mjs")) {
    return pinDevelopmentKeys(fillConsensus(source));
  }
  if (url.endsWith("/packages/zsat-core/src/params/verification-key-files.mjs")) {
    return pinDevelopmentKeys(source);
  }
  if (url.endsWith("/e2e1/src/proof-key-files.mjs") && !process.env.ZSAT_TEST_MAINNET_KEY_FILES) {
    return replaceOnce(source, '{ mainnet: "mainnet", rehearsal: "rehearsal" }', "{}");
  }
  if (url.endsWith("/packages/zsat-core/src/params/mainnet-launch-guard.mjs")) {
    return replaceOnce(source, "  assertMainnetProofKeys(tables.proofKeys, NETWORK_PROOF_KEY_SET[network]);\n", "");
  }
  if (url.endsWith("/packages/zsat-core/src/params/upgrade-rule-hashes.mjs")) {
    const hash = source.match(/MAINNET_GENESIS_RULE_HASH =\s*"[0-9a-f]*"/)?.[0];
    const ruleHash = `MAINNET_GENESIS_RULE_HASH = "${sha256(RULES)}"`;
    return ["mainnet", "rehearsal"].reduce(
      (text, network) => {
        const parameterHash = text.match(new RegExp(`\\b${network}: "[0-9a-f]*"`))?.[0];
        return replaceOnce(
          text,
          parameterHash,
          `${network}: "${sha256(FILLED_DOCUMENTS[`zsat-params-v4-${network}`])}"`,
        );
      },
      replaceOnce(source, hash, ruleHash),
    );
  }
  if (url.endsWith("/e2e1/node-api/rule-document-files.mjs")) {
    const from = "const readDocument = (name) => readFile(";
    const isOther = Boolean(process.env.ZSAT_TEST_OTHER_PARAMETER_DOCUMENT);
    const text = JSON.stringify(FILLED_DOCUMENTS);
    const filled = `const FILLED = ${isOther ? text.replaceAll("height `M` | 1 |", "height `M` | 2 |") : text};\n`;
    return replaceOnce(source, from, `${filled}const readDocument = async (name) => FILLED[name] ?? readFile(`);
  }
  if (url.endsWith("/packages/zsat-core/src/params/launch-phase.mjs")) {
    const height = process.env.ZSAT_TEST_PHASE_TWO_HEIGHT ? Number(process.env.ZSAT_TEST_PHASE_TWO_HEIGHT) : null;
    // The first is that of the networks without phases.
    const text = setLaunchValues(source, "phaseTwoOpeningHeight", 3, { 1: height, 2: height });
    if (!process.env.ZSAT_TEST_NO_PHASE_TWO_BLOCKERS) return text;
    return replaceOnce(text, "blockers = PHASE_TWO_BLOCKERS", "blockers = []");
  }
  if (url.endsWith("/node-api/bitcoin-chain.mjs") && process.env.ZSAT_TEST_REHEARSAL_ON_REGTEST) {
    const chains = replaceOnce(source, "  rehearsal: BITCOIN_SIGNET,\n", "");
    return replaceOnce(chains, "  regtest: ", "  get rehearsal() {\n    return this.regtest;\n  },\n  regtest: ");
  }
  return undefined;
}

export async function load(url, context, nextLoad) {
  const loaded = await nextLoad(url, context);
  if (loaded.source === null || loaded.source === undefined) return loaded;
  const source = typeof loaded.source === "string" ? loaded.source : Buffer.from(loaded.source).toString("utf8");
  const filled = filledSource(url, source);
  return filled === undefined ? loaded : { ...loaded, source: filled };
}
