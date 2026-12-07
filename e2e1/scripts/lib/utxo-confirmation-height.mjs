export function confirmedHeightFromTip(tipHeight, confirmations) {
  if (!Number.isSafeInteger(tipHeight) || tipHeight < 0) {
    throw new TypeError("tip height must be a non-negative safe integer");
  }
  if (!Number.isSafeInteger(confirmations) || confirmations < 1) {
    throw new TypeError("confirmations must be a positive safe integer");
  }
  const confirmedHeight = tipHeight - confirmations + 1;
  if (confirmedHeight < 0) {
    throw new TypeError("confirmations cannot exceed the available chain height");
  }
  return confirmedHeight;
}
