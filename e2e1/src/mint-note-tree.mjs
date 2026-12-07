export function commitmentsForMintNotes(notes) {
  if (!notes?.buyer || typeof notes.buyer.commitment !== "string")
    throw new TypeError("accepted MINT must derive a buyer note commitment");
  const commitments = [notes.buyer.commitment];
  if (notes.referral !== null && notes.referral !== undefined) {
    if (typeof notes.referral.commitment !== "string")
      throw new TypeError("issued referral note must have a commitment");
    commitments.push(notes.referral.commitment);
  }
  return commitments;
}
