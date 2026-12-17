/** Wraps an async task so that a call made while an earlier one is still running returns at once and does nothing. */
export function skipWhileRunning(task) {
  let isRunning = false;
  return async () => {
    if (isRunning) return;
    isRunning = true;
    try {
      await task();
    } finally {
      isRunning = false;
    }
  };
}
