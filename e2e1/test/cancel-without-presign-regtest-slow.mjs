import test from "node:test";

test("slow regtest CANCEL and payload-free refunds use real node status and scan APIs", async (context) => {
  process.env.ZSAT_CANCEL_WITHOUT_PRESIGN = "module";
  const { runRelayRegtest } = await import("./relay-regtest-slow.mjs");
  await runRelayRegtest(context);
});
