// The node program on the rehearsal network, as its own process, for slow regtest tests. filled-mainnet-loader.mjs
// fills in the launch values and lets the network run on regtest; `env` adds that loader's settings.
import { spawn } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { waitForApi } from "./regtest-processes.mjs";

const LOADER = new URL("./filled-mainnet-loader.mjs", import.meta.url);
const E2E1 = new URL("../..", import.meta.url).pathname;

const REGISTER_LOADER = ['import { register } from "node:module"', `register(${JSON.stringify(LOADER.href)})`].join(
  "\n",
);

/** Arguments that make a Node.js process load every module through the loader. */
export const LOADER_ARGUMENTS = ["--import", `data:text/javascript,${encodeURIComponent(REGISTER_LOADER)}`];

/** Starts the node; its files go to a new directory in `workspace`. */
export async function startRehearsalNode({ workspace, config, credentialsPath, rpcPort, apiPort, env = {} }) {
  const directory = await mkdtemp(join(workspace, "node-"));
  const configPath = join(directory, "config.json");
  await writeFile(configPath, JSON.stringify(config));
  let stderr = "";
  const child = spawn(process.execPath, [...LOADER_ARGUMENTS, "node-api/main.mjs"], {
    cwd: E2E1,
    env: {
      ...process.env,
      ZSAT_TEST_REHEARSAL_ON_REGTEST: "1",
      ZSAT_NETWORK: "rehearsal",
      ZSAT_CONFIG: configPath,
      ZSAT_PUBLIC_API_URL: "",
      ZSAT_START_HEIGHT: "",
      ZSAT_POLL_SECONDS: "1",
      ZSAT_API_PORT: String(apiPort),
      ZSAT_API_HOST: "127.0.0.1",
      ZSAT_BITCOIND_RPC_URL: `http://127.0.0.1:${rpcPort}`,
      ZSAT_BITCOIND_CREDENTIALS: credentialsPath,
      ZSAT_RELAY_ENABLED: "false",
      ZSAT_ORIGIN_INDEX_FILE: join(directory, "origin-index.sqlite"),
      ...env,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const closed = new Promise((resolve) => child.once("close", resolve));
  const get = async (path, accept = (status) => status === 200) =>
    (await waitForApi(apiPort, path, accept, { child, stderr: () => stderr, timeoutMs: 300_000 })).body;
  return {
    process: child,
    url: `http://127.0.0.1:${apiPort}`,
    get,
    statusAt: (height) =>
      get("/status", (status, body) => status === 200 && body.height === height && Boolean(body.stateRoot)),
    /** Waits until the node stops by itself; its exit code and what it wrote. */
    stopped: async () => ({ exitCode: await closed, stderr }),
  };
}
