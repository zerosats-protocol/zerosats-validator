// Stopping the node on SIGTERM or SIGINT. Node's server.close() only drops connections idle at that moment, so a
// client polling over one keep-alive connection kept the node running until systemd's stop timeout. Shutdown now
// closes every connection, and a grace timer bounds the wait. Every state file is written atomically
// (temporary file, then rename), so leaving in the middle of a block replay loses nothing on disk.

// Upper bound between the first signal and exit; well below systemd's default TimeoutStopSec of 90 seconds.
export const SHUTDOWN_GRACE_MILLISECONDS = 5_000;

/**
 * Returns the signal handler for the node process. Until attach() is called the node is still initializing and a
 * signal exits at once. After attach(), the first signal stops polling, closes the API server and all of its
 * connections, and exits when the server has closed or the grace period ends; a second signal exits at once.
 */
export function createNodeShutdown({
  exit = (code) => process.exit(code),
  setTimer = setTimeout,
  graceMilliseconds = SHUTDOWN_GRACE_MILLISECONDS,
} = {}) {
  let running = null;
  let stopping = false;
  return {
    get stopping() {
      return stopping;
    },
    // flush (optional) saves node state, such as the presignature snapshot, before the process exits.
    attach({ server, clearPoll, flush = async () => {} }) {
      running = { server, clearPoll, flush };
    },
    handleSignal() {
      if (stopping || running === null) {
        stopping = true;
        exit(0);
        return;
      }
      stopping = true;
      running.clearPoll();
      const timer = setTimer(() => exit(0), graceMilliseconds);
      timer?.unref?.();
      // Exit once the server has closed and the flush has settled; the grace timer bounds both. A failed flush is
      // logged by the persistence layer, so it does not hold the exit.
      const flushed = Promise.resolve()
        .then(() => running.flush())
        .catch(() => {});
      running.server.close(() => {
        flushed.then(() => exit(0));
      });
      running.server.closeAllConnections();
    },
  };
}
