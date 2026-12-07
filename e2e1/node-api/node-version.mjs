// The exact Node.js release the node is built, tested and deployed with (the VPS runs the same). The node refuses to
// start on any other release: node:sqlite and the RPC parsing it relies on are pinned to this one.
export const REQUIRED_NODE_VERSION = "v22.23.5";

export function assertRequiredNodeVersion(version = process.version) {
  if (version !== REQUIRED_NODE_VERSION) {
    throw new Error(`zerosats node requires Node.js ${REQUIRED_NODE_VERSION}, but this is ${version}`);
  }
}
