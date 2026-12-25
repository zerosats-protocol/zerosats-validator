// What an outside participant says in public about their own contribution. The coordinator writes the record, so only
// this ties a contribution to a person who is not the coordinator. Either kind is on record with the round:
//   ssh-signature  the participant's attestation.txt, signed with a key they have published (README, step 5a)
//   public-post    the address of a post of theirs that has both contribution hashes; a person has to look at it
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CIRCUITS } from "./lib.mjs";

export const SIGNATURE_NAMESPACE = "zsat-ceremony";
// Every field of a statement on record, by its kind. One with another field, or without one of these, is refused: a
// post with a key beside it would count as another person's.
export const STATEMENT_FIELDS = Object.freeze({
  "public-post": Object.freeze(["kind", "url"]),
  "ssh-signature": Object.freeze(["kind", "message", "signature", "publicKey", "publicKeyUrl"]),
});
const PUBLIC_KEY = /^(?:ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)|sk-[a-z0-9@.-]+) [A-Za-z0-9+/]+=*$/;

// What ssh-keygen -Y sign writes, and nothing before or after it: ssh-keygen -Y verify ignores what follows the block.
const SIGNATURE =
  /^-----BEGIN SSH SIGNATURE-----\r?\n[A-Za-z0-9+/=\r\n]{1,16384}\n-----END SSH SIGNATURE-----(?:\r?\n)?$/;

/**
 * attestation.txt, the one text that a contribution has. contribute.mjs writes it, and a signed statement is taken only
 * with exactly this text, made again from the record's round: nothing that a participant adds gets on record.
 */
export function attestationText({ participant, previousRound, contributionHashes, zkeys }) {
  const lines = ["ZSAT ceremony contribution", `participant: ${participant}`, `previous round: ${previousRound}`, ""];
  for (const { id } of CIRCUITS) {
    lines.push(`${id} contribution hash: ${contributionHashes[id]}`, `${id} output zkey sha256: ${zkeys[id]}`);
  }
  return lines.join("\n") + "\n";
}

/** Refuse a signed text that is not the round's attestation.txt, and say where it differs. */
function requireAttestation({ round, participant, contributionHashes, zkeys }, message) {
  const previousRound = String(Number(round) - 1).padStart(4, "0");
  const expected = attestationText({ participant, previousRound, contributionHashes, zkeys });
  if (message === expected) return;
  const [needed, given] = [expected, message].map((text) => text.split("\n"));
  const index = needed.findIndex((line, i) => line !== given[i]);
  const at = index === -1 ? needed.length : index;
  // The file is a stranger's: shown short, and in printable ASCII only.
  const shown = (line) =>
    line === undefined ? "no line" : JSON.stringify(line.slice(0, 200).replace(/[^\x20-\x7e]/g, "?"));
  throw new Error(
    `CEREMONY_STATEMENT: round ${round}: the signed text is not this contribution's attestation.txt. Line ${at + 1} ` +
      `must be ${shown(needed[at])}, and is ${shown(given[at])}`,
  );
}

/** A public key as published, without its comment. */
export function normalizePublicKey(text) {
  const key = text.trim().split(/\s+/).slice(0, 2).join(" ");
  if (!PUBLIC_KEY.test(key)) throw new TypeError("not an SSH public key");
  return key;
}

export function assertHttpsUrl(text) {
  const url = URL.canParse(text) ? new URL(text) : null;
  if (url?.protocol !== "https:" || /\s/.test(text)) throw new TypeError(`not an https address: ${text}`);
  return text;
}

/** The site of an address: other spellings of its host are one site. URL writes the host in lower case. */
export const siteOf = (url) =>
  new URL(assertHttpsUrl(url)).host
    .replace(/\.(?=:|$)/, "")
    .replace(/^(?:www|m|mobile)\./, "")
    .replace(/^twitter\.com$/, "x.com");

/**
 * Who made a statement, as far as a program can tell: the key, or the account that a post's address names. On the usual
 * sites the account is the first part of the path, so two posts with the same host and first part are one person's, and
 * one post is the same however its address is written. Where that part names no account, a second participant is
 * refused too and signs instead.
 */
export function statementIdentity({ kind, publicKey, url }) {
  if (kind === "ssh-signature") return publicKey;
  const [first = ""] = new URL(assertHttpsUrl(url)).pathname.split("/").filter(Boolean);
  let account;
  try {
    account = decodeURIComponent(first);
  } catch {
    throw new Error(`CEREMONY_STATEMENT: ${url} is not a well-formed address`);
  }
  return `${siteOf(url)}/${account.replace(/^@/, "").toLowerCase()}`;
}

const signatureIsValid = ({ message, signature, publicKey }) => {
  const directory = mkdtempSync(join(tmpdir(), "zsat-statement-"));
  try {
    const signers = join(directory, "signers");
    writeFileSync(signers, `participant ${normalizePublicKey(publicKey)}\n`);
    writeFileSync(join(directory, "signature"), signature);
    const result = spawnSync(
      "ssh-keygen",
      [
        "-Y",
        "verify",
        "-f",
        signers,
        "-I",
        "participant",
        "-n",
        SIGNATURE_NAMESPACE,
        "-s",
        join(directory, "signature"),
      ],
      { input: message, encoding: "utf8" },
    );
    if (result.error) throw new Error(`ssh-keygen is needed to check signatures: ${result.error.message}`);
    return result.status === 0;
  } finally {
    rmSync(directory, { recursive: true });
  }
};

/** Refuse a statement that is not about this round (a row of the record): `row` has all that attestation.txt says. */
export function verifyStatement(row, statement) {
  const { round } = row;
  if (statement.kind === "public-post") {
    assertHttpsUrl(statement.url);
    return;
  }
  if (statement.kind !== "ssh-signature") throw new Error(`round ${round}: unknown statement ${statement.kind}`);
  assertHttpsUrl(statement.publicKeyUrl);
  requireAttestation(row, statement.message);
  if (!SIGNATURE.test(statement.signature)) {
    throw new Error(`CEREMONY_STATEMENT: round ${round}: the signature file is not one SSH signature and nothing else`);
  }
  if (!signatureIsValid(statement)) throw new Error(`CEREMONY_STATEMENT: round ${round}: the signature is not valid`);
}

export function verifyStatements(state) {
  for (const [round, statement] of state.statements) {
    verifyStatement(
      state.rounds.find((row) => row.round === round),
      statement,
    );
  }
}
