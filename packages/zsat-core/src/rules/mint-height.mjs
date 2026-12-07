/** Shared height gate for rules that depend on the recorded MINT close height. */
export function mintHeightStatus(height, closeHeight) {
  const closeHeightKnown = Number.isSafeInteger(closeHeight);
  const currentHeightKnown = Number.isSafeInteger(height);
  return {
    closeHeightKnown,
    currentHeightKnown,
    closed: closeHeightKnown && currentHeightKnown && height >= closeHeight,
    afterClose: closeHeightKnown && currentHeightKnown && height > closeHeight,
  };
}

export function isMintClosedAtHeight(height, closeHeight) {
  return mintHeightStatus(height, closeHeight).closed;
}

export function isMintClosedAfterHeight(height, closeHeight) {
  return mintHeightStatus(height, closeHeight).afterClose;
}
