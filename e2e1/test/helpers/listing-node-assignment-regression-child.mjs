// Child-process replay of the stable regression chain: a fresh Node process with its own module state prints the
// final state root and the assignment list as JSON on stdout.
import { replayStableChain } from "./listing-node-assignment-regression-fixture.mjs";

const { stateRoot, assignments } = await replayStableChain();
process.stdout.write(`${JSON.stringify({ stateRoot, assignments })}\n`);
