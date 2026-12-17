// ZSAT receiving-address parameters (wallet encoding, not consensus state). One definition only.
export const ADDRESS_HRP = Object.freeze({
  mainnet: "zsat",
  signet: "tzsat",
  regtest: "rzsat",
  rehearsal: "pzsat",
});

export const REFERRAL_CODE_HRP = Object.freeze({
  mainnet: "zref",
  signet: "tzref",
  regtest: "rzref",
  rehearsal: "pzref",
});

export const ADDRESS_VERSION_V1 = 0x00;

// Bitcoin segwit address prefixes, used to show configured payout scripts as addresses.
export const BITCOIN_ADDRESS_HRP = Object.freeze({
  mainnet: "bc",
  signet: "tb",
  regtest: "bcrt",
  rehearsal: "tb", // It runs on Bitcoin signet.
});

// Payload length in bytes per address version: version byte, ownerPk, viewPk.
export const ADDRESS_PAYLOAD_BYTES = Object.freeze({
  [ADDRESS_VERSION_V1]: 1 + 32 + 32,
});

// FROZEN_BEFORE_MINT: changing these domains changes every wallet's signature-derived keys.
export const SIGNING_DOMAIN = Object.freeze({
  mainnet: "zerosats.com",
  signet: "zerosats.com",
  regtest: "localhost",
  rehearsal: "zerosats.com",
});

// FROZEN_BEFORE_MINT: changing a message changes every wallet's signature-derived keys. Mainnet starts at key-v1;
// any future message change must use key-v2. Signet switched to the English message at its 2026-11-11 reset.
export const DERIVATION_SIGNING_MESSAGE_V1 = Object.freeze({
  mainnet: [
    `Zerosats - sign only on ${SIGNING_DOMAIN.mainnet}`,
    "This signature creates your ZSAT private keys. Any other website asking you to sign this text is phishing.",
    "network: mainnet - key-v1",
  ].join("\n"),
  signet: [
    `Zerosats - sign only on ${SIGNING_DOMAIN.signet}`,
    "This signature creates your ZSAT private keys. Any other website asking you to sign this text is phishing.",
    "network: signet - key-v1",
  ].join("\n"),
  regtest: [
    `Zerosats - sign only on ${SIGNING_DOMAIN.regtest}`,
    "This signature creates your ZSAT private keys. Any other website asking you to sign this text is phishing.",
    "network: regtest - key-v1",
  ].join("\n"),
  rehearsal: [
    `Zerosats - sign only on ${SIGNING_DOMAIN.rehearsal}`,
    "This signature creates your ZSAT private keys. Any other website asking you to sign this text is phishing.",
    "network: rehearsal - key-v1",
  ].join("\n"),
});

export const OFFICIAL_ORIGINS = Object.freeze({
  mainnet: Object.freeze(["https://zerosats.com", "https://www.zerosats.com"]),
  signet: Object.freeze(["https://zerosats.com", "https://www.zerosats.com"]),
  regtest: Object.freeze([]),
  // The rehearsal site never takes a main domain: its origin is named at build time (isOfficialOrigin).
  rehearsal: Object.freeze([]),
});

// FROZEN_BEFORE_MINT: changing scrypt settings makes passphrase protected wallets unrecoverable.
export const PASSPHRASE_KDF_PARAMS = Object.freeze({ N: 2 ** 15, r: 8, p: 4, dkLen: 32, name: "scrypt-v1" });
