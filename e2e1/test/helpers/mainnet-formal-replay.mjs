// Runs the formal replay of the mainnet network on one block and prints its events and status as JSON; run it with
// filled-mainnet-loader.mjs (mainnet-formal-replay.test.mjs).
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setPayloadRuleVersion } from "../../../packages/zsat-core/src/encoding/payload-envelope.mjs";
import {
  buildStatusView,
  createStatusViewRaw,
  statusRuleState,
} from "../../../packages/zsat-core/src/status-view-raw.mjs";
import { withPayloadHeaderRuleVersion } from "../../wallet-api/payload-rule-guard.mjs";
import { setWalletNetwork } from "../../wallet-api/wallet-network.mjs";
import { validateNodeStartupConfiguration } from "../../node-api/network-safety.mjs";
import { assertNodeRuleDocuments, readRuleDocuments } from "../../node-api/rule-document-files.mjs";
import { assertRuleDocuments, documentSha256 } from "../../../packages/zsat-core/src/rules/rule-documents.mjs";
import { statusView } from "../../node-api/views.mjs";
import { replayMarketBlocks } from "./market-replay-testing.mjs";
import { filledMainnetConfig } from "./filled-mainnet-config.mjs";

const config = await filledMainnetConfig();
validateNodeStartupConfiguration(config);
await assertNodeRuleDocuments("mainnet");
const documents = await readRuleDocuments("mainnet");
const otherEncoding = `${documents.encoding}\n`;
// Texts that fit together and the code, and yet are not the pinned ones; then two that do not fit.
const otherDocuments = [
  { rules: `${documents.rules}\n` },
  { parameters: `${documents.parameters}\n` },
  {
    encoding: otherEncoding,
    rules: documents.rules.replace(documentSha256(documents.encoding), documentSha256(otherEncoding)),
  },
  { encoding: otherEncoding },
  { parameters: documents.parameters.replace("12,096", "12,097") },
];
const documentRefusals = otherDocuments.map((changes) => {
  try {
    assertRuleDocuments("mainnet", { ...documents, ...changes });
    return null;
  } catch (error) {
    return [error.code, error.field];
  }
});
setWalletNetwork("mainnet");
setPayloadRuleVersion(4);
const { payloads } = JSON.parse(
  await readFile(new URL("../fixtures/phase-two-payloads.json", import.meta.url), "utf8"),
);
const funding = `0014${"a9".repeat(20)}`;
const transactions = Object.values(payloads).map(({ payloadHex }, index) => ({
  txid: (index + 1).toString(16).padStart(64, "a"),
  inputs: [
    { txid: (index + 1).toString(16).padStart(64, "b"), vout: 0, prevout: { sats: 10_000, scriptHex: funding } },
  ],
  outputs: [{ sats: 9_000, scriptHex: funding }],
  zsat_payload_hex: withPayloadHeaderRuleVersion(payloadHex, 4),
}));
const { events, ledger, nodeLedger, stateRoot } = await replayMarketBlocks({
  blocks: [{ height: 1, transactions }],
  config,
  claimAware: true,
});
const status = (snapshot) => statusView(snapshot, { network: "mainnet", proofKeySha256: {} });
const raw = createStatusViewRaw({ ledger, nodeLedger, height: 1, stateRoot, network: "mainnet" });
const snapshot = { ledger, nodeLedger, height: 1, stateRoot, blockRecords: new Map([[1, { hash: "11".repeat(32) }]]) };
process.stdout.write(
  JSON.stringify({
    reasons: events.map(({ type, accepted, reason }) => [type, accepted, reason]),
    ruleVersion: statusRuleState(nodeLedger, 1).ruleVersion,
    launchPhase: status(snapshot).launchPhase,
    ruleDocuments: status(snapshot).ruleDocuments,
    rawRuleDocuments: raw.ruleDocuments,
    walletRuleDocuments: buildStatusView(raw, { network: "mainnet", config }).ruleDocuments,
    documentHashes: {
      ruleHash: createHash("sha256").update(documents.rules).digest("hex"),
      parameterHash: createHash("sha256").update(documents.parameters).digest("hex"),
    },
    documentRefusals,
  }),
);
