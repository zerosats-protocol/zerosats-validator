// The one record whose keys this release pins for each launch ceremony: the hash of its seal entry, which stands for
// the whole record and which the coordinator published when the ceremony was sealed. pin.mjs writes it here, from the
// hash it is given on the command line and only if that is the hash of the record it is pinning; verify-all.mjs then
// takes no other record for this release. Empty until the pin. Only launch ceremonies are named here: the rehearsal's
// own keys are no ceremony's (ceremony/rehearsal-only/transcript.json).
export const SEALED_RECORD_HASH = Object.freeze({
  mainnet: "",
});
