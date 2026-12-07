import { mkdir, writeFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { generateFreshChainSchedule } from "../scripts/fresh-chain-schedule.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = Object.fromEntries(
  process.argv
    .slice(2)
    .map((item, i, all) => (item.startsWith("--") ? [item.slice(2), all[i + 1]] : null))
    .filter(Boolean),
);
const schedule = generateFreshChainSchedule({
  seed: args.seed ?? "z1-mini-v1",
  minters: Number(args.minters ?? 5),
  nodes: Number(args.nodes ?? 3),
  operations: Number(args.operations ?? 50),
  params: {
    ...(args.totalSharesCap ? { totalSharesCap: Number(args.totalSharesCap) } : {}),
    ...(args.totalSharesDivisor ? { totalSharesDivisor: Number(args.totalSharesDivisor) } : {}),
    ...(args.endBlocks ? { endBlocks: Number(args.endBlocks) } : {}),
    ...(args.marketOpenNodeGate ? { marketOpenNodeGate: Number(args.marketOpenNodeGate) } : {}),
  },
});
const output = resolve(root, args.output ?? "fixtures/fresh-chain-mini/schedule.json");
await mkdir(dirname(output), { recursive: true });
await writeFile(output, JSON.stringify(schedule, null, 2) + "\n");
console.log(
  JSON.stringify(
    {
      status: "schedule-generated",
      output,
      scale: schedule.scale,
      actionCount: schedule.actionCount,
      operationCount: schedule.operationCount,
      regtestParameters: schedule.regtestParameters,
    },
    null,
    2,
  ),
);
