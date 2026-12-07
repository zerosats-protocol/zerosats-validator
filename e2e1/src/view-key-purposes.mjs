// These labels identify derivation call sites; the operational view secret is derived from seed and index.
export const VIEW_KEY_PURPOSES = Object.freeze({
  noteScan: "note scan",
  transferChange: "TRANSFER change note",
  referralTransferChange: "referral TRANSFER change note",
  stakeChange: "STAKE change note",
  listingStakeChange: "LIST or STAKE change note",
  refundScan: "refund scan",
  refundRecognition: "refund recognition",
  refundRecognitionScan: "refund recognition scan",
  stakeRefundRecognition: "STAKE refund recognition",
  unstakeRefundRecipient: "unstake refund recipient",
});

export const CHANGE_VIEW_KEY_PURPOSES = Object.freeze([
  VIEW_KEY_PURPOSES.transferChange,
  VIEW_KEY_PURPOSES.referralTransferChange,
  VIEW_KEY_PURPOSES.stakeChange,
  VIEW_KEY_PURPOSES.listingStakeChange,
]);
