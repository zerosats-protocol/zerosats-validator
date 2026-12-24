// What an outside participant says in public about their own contribution. The coordinator writes the record, so only
// this ties a contribution to a person who is not the coordinator. Either kind is on record with the round:
//   ssh-signature  the participant's attestation.txt, signed with a key they have published (README, step 4b)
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

/** Refuse a statement that does not cover this round: its participant, and its hash on every circuit. */
export function verifyStatement({ round, participant, contributionHashes }, statement) {
  if (statement.kind === "public-post") {
    assertHttpsUrl(statement.url);
    return;
  }
  if (statement.kind !== "ssh-signature") throw new Error(`round ${round}: unknown statement ${statement.kind}`);
  assertHttpsUrl(statement.publicKeyUrl);
  const lines = statement.message.split("\n");
  const needed = [
    `participant: ${participant}`,
    ...CIRCUITS.map(({ id }) => `${id} contribution hash: ${contributionHashes[id]}`),
  ];
  for (const line of needed) {
    if (!lines.includes(line)) throw new Error(`CEREMONY_STATEMENT: round ${round}: the signed text lacks "${line}"`);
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
