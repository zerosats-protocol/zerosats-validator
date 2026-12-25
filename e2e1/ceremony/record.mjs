// The ceremony's record, transcript.json: a chain of entries, one for each step, and nothing else. Each entry holds the
// hash of the one before, so the hash of the newest stands for the whole history: whoever changes or removes an
// entry gets other hashes from there on. The coordinator publishes the newest hash after every step, and the public
// audit compares. The file itself proves nothing: its keeper can write another chain, but not one with those hashes.
// All rules on the order of steps are in RULES below, and hold for an entry when it is written and whenever it is read.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  BEACON_ITERATIONS_EXP,
  BEACON_SOURCE,
  CIRCUITS,
  DRY_RUN,
  isLaunchPurpose,
  isParticipantName,
  jsonText,
  LAUNCH_PHASE1,
  MIN_LAUNCH_TIP,
  PARTICIPANT_NAME_RULE,
  PURPOSES,
  REHEARSAL_ONLY,
  requireLaunchBlockHash,
  writeJson,
} from "./lib.mjs";
import { STATEMENT_FIELDS, statementIdentity } from "./statements.mjs";

export const FORMAT = "ZSAT-CEREMONY-v3";
// The format before a record had to say what it is for. Its dry runs look like a launch ceremony's record, so none of
// them is read any more. Only a record that says rehearsal-only still is: the rehearsal network's keys are on record in
// this format (ceremony/rehearsal-only/transcript.json), and their columns are never mainnet's.
const FORMAT_BEFORE_PURPOSES = "ZSAT-CEREMONY-v2";
// The launch ceremony needs this many contributions from outside the project (README, step 5b).
export const MIN_EXTERNAL_CONTRIBUTIONS = 3;
const LAUNCH_CEREMONY = "ZSAT-LAUNCH-CEREMONY";
const PURPOSE_MARKS = Object.freeze([REHEARSAL_ONLY, DRY_RUN]);
const frozenR1cs = () => Object.fromEntries(CIRCUITS.map(({ id, r1csSha256 }) => [id, r1csSha256]));

/**
 * What the first entry of a launch ceremony's record must say, all of it: that it is one, for which network, how many
 * outside participants it needs, the phase-1 file, the circuits and where its beacon comes from. Every value is this
 * code's, so a record made with other values, or without one of them, is no launch ceremony's.
 */
export function launchBinding(network) {
  return {
    ceremony: LAUNCH_CEREMONY,
    network,
    minExternalContributions: MIN_EXTERNAL_CONTRIBUTIONS,
    phase1Sha256: LAUNCH_PHASE1.sha256,
    phase1Blake2b: LAUNCH_PHASE1.blake2b,
    r1csSha256: frozenR1cs(),
    beacon: { source: BEACON_SOURCE, iterationsExp: BEACON_ITERATIONS_EXP },
  };
}
// About 3 days: nobody can know the beacon block's hash when its height is announced.
export const MIN_BLOCKS_AHEAD = 432;
export const MAX_BLOCKS_AHEAD = 4_320; // About 30 days: an announced height stays, so no typing error may pass.
const FIRST_PREVIOUS = "0".repeat(64);
// Every field an entry of each kind may have, besides type, previous and hash. An entry with any other is refused:
// nothing is on record that these rules do not read.
const ENTRY_FIELDS = Object.freeze({
  start: ["purpose", "note", "binding", "build", "phase1"],
  round: ["round", "participant", "external", "contributionHashes", "zkeys"],
  statement: ["round", "statement"],
  "beacon-height": ["height", "atTip"],
  "contributions-discounted": ["discountedRounds", "atTip", "reason"],
  "beacon-height-voided": ["voidedHeight", "blockAlreadyKnown", "atTip", "reason"],
  seal: ["beacon", "final"],
});
const BEACON_FIELDS = ["blockHeight", "blockHash", "iterationsExp"];

/** SHA-256 of an entry as JSON.stringify writes it, without its own hash. */
export function entryHash({ hash: unused, ...entry }) {
  return createHash("sha256").update(JSON.stringify(entry)).digest("hex");
}

const isHeight = (value) => Number.isSafeInteger(value) && value >= 0;
const roundName = (number) => String(number).padStart(4, "0");
const requireThat = (condition, message) => {
  if (!condition) throw new Error(message);
};
const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
function requireOnlyFields(value, allowed, what) {
  const extra = isObject(value) ? Object.keys(value).filter((name) => !allowed.includes(name)) : ["(not an object)"];
  requireThat(extra.length === 0, `CEREMONY_RECORD: ${what} has a field that no rule reads: ${extra.join(", ")}`);
}

/** The contribution rounds, in the order of the keys' contributions. */
export const contributionRounds = (state) => state.rounds.filter((row) => row.round !== "0000");

/**
 * The outside contributions that count: marked so, not discounted since, with the participant's own public statement on
 * record, one for each participant. The first contribution of a ceremony is the project's whatever its mark says.
 * Announcing a height, voiding it and sealing all count the same way, so no step can pass and leave the next stuck.
 */
export function countedExternalRounds(state) {
  const discounted = new Set(state.deviations.flatMap((entry) => entry.discountedRounds ?? []));
  const seen = new Set();
  return contributionRounds(state)
    .slice(1)
    .filter((row) => row.external === true && !discounted.has(row.round))
    .filter((row) => state.statements.has(row.round))
    .filter((row) => !seen.has(row.participant) && seen.add(row.participant));
}

/**
 * Refuse a ceremony with too few outside contributions. Rehearsal-only keys have none, and say so; a dry run has
 * stand-ins, so that it walks through the same steps.
 */
export function requireExternalContributions(state) {
  if (state.purpose === REHEARSAL_ONLY) return;
  const { length } = countedExternalRounds(state);
  requireThat(
    length >= MIN_EXTERNAL_CONTRIBUTIONS,
    `CEREMONY_EXTERNAL_CONTRIBUTIONS: ${length} outside participants with a statement count, ` +
      `${MIN_EXTERNAL_CONTRIBUTIONS} are needed`,
  );
}

/** Refuse a record whose rounds are not exactly the contributions in the keys, in their order. */
export function requireRoundsInKeys(state, contributions) {
  const rounds = contributionRounds(state);
  for (const { id } of CIRCUITS) {
    const inKey = contributions[id].filter((entry) => !entry.beaconHash);
    const isSame =
      inKey.length === rounds.length &&
      rounds.every((row, i) => row.participant === inKey[i].name && row.contributionHashes[id] === inKey[i].hash);
    requireThat(isSame, `CEREMONY_ROUNDS: the recorded rounds are not the contributions in the ${id} key`);
  }
}

// What each kind of entry needs and does. `state` is what the entries before it add up to.
const RULES = {
  start(state, { purpose, note, build, phase1, binding }) {
    requireThat(state.phase1 === undefined, "the ceremony has started already");
    requireThat(
      purpose !== undefined,
      "CEREMONY_UNMARKED: this record does not say what it is for. It was made before records had to, so it is a " +
        "rehearsal's, and no step takes it",
    );
    requireThat(PURPOSES.includes(purpose), `unknown ceremony purpose ${purpose}`);
    requireBinding(purpose, binding, phase1);
    requireThat(!isLaunchPurpose(purpose) || note === undefined, "CEREMONY_RECORD: a launch ceremony has no note");
    const built = Object.fromEntries((build?.circuits ?? []).map((row) => [row.id, row.r1csSha256]));
    requireThat(isDeepStrictEqual(built, frozenR1cs()), "CEREMONY_R1CS: the record's circuits are not the frozen ones");
    requireThat(/^[0-9a-f]{64}$/.test(phase1?.sha256 ?? ""), "CEREMONY_PHASE1: the record names no phase-1 file");
    Object.assign(state, { purpose, note, build, phase1, binding });
  },
  round(state, { round, participant, external, contributionHashes, zkeys }) {
    requireThat(round === roundName(state.rounds.length), `the next round is ${roundName(state.rounds.length)}`);
    // The announced height closes the contributions. Its entry comes after every round, so its hash, published at
    // least MIN_BLOCKS_AHEAD blocks before the beacon block, stands for all of them: nobody who has seen the block's
    // hash can add a round, or do the last one again, without another hash for the announcement.
    requireThat(
      state.announcedBeaconHeight === undefined,
      `CEREMONY_ROUNDS_CLOSED: beacon height ${state.announcedBeaconHeight} is announced, and no round is added ` +
        "after that. Seal with the rounds on record, or void the height first if too few of them count",
    );
    const row = { round, zkeys };
    if (round === "0000") {
      requireThat(
        [participant, external, contributionHashes].every((value) => value === undefined),
        "CEREMONY_RECORD: round 0000 has no contribution",
      );
    } else {
      requireThat(typeof participant === "string" && participant.length > 0, `round ${round} names no participant`);
      requireThat(
        isParticipantName(participant),
        `CEREMONY_NAME: round ${round}: a participant's name is ${PARTICIPANT_NAME_RULE}`,
      );
      requireNameFitsPurpose(state.purpose, round, participant);
      requireThat(typeof external === "boolean", `round ${round} does not say whether it is from outside the project`);
      requireThat(round !== "0001" || !external, "round 0001 is the project's own contribution");
      const hashes = CIRCUITS.map(({ id }) => contributionHashes?.[id]);
      requireThat(
        hashes.every((hash) => /^[0-9a-f]{128}$/.test(hash ?? "")),
        `round ${round} lacks contribution hashes`,
      );
      Object.assign(row, { participant, external, contributionHashes });
    }
    state.rounds.push(row);
  },
  statement(state, { round, statement }) {
    const row = state.rounds.find((entry) => entry.round === round);
    requireThat(row?.external === true, `round ${round} is not an outside contribution`);
    requireThat(!state.statements.has(round), `round ${round} has a statement already`);
    const fields = STATEMENT_FIELDS[statement?.kind];
    requireThat(fields !== undefined, `round ${round}: unknown statement ${statement?.kind}`);
    requireOnlyFields(statement, fields, `the statement of round ${round}`);
    const lacks = fields.filter((name) => typeof statement[name] !== "string");
    requireThat(lacks.length === 0, `CEREMONY_STATEMENT: the statement of round ${round} lacks ${lacks.join(", ")}`);
    const identity = statementIdentity(statement);
    for (const [other, known] of state.statements) {
      const isTaken = statementIdentity(known) === identity;
      requireThat(!isTaken, `round ${other} has the same public key or account: one person counts once`);
    }
    state.statements.set(round, statement);
  },
  "beacon-height"(state, { height, atTip }) {
    requireThat(state.announcedBeaconHeight === undefined, "a beacon height was already announced");
    requireThat(isHeight(height) && isHeight(atTip), "heights must be integers");
    requireThat(height >= atTip + MIN_BLOCKS_AHEAD, `beacon height must be at least ${MIN_BLOCKS_AHEAD} blocks ahead`);
    requireTip(state, atTip);
    requireThat(
      !isLaunchPurpose(state.purpose) || height <= atTip + MAX_BLOCKS_AHEAD,
      `beacon height must be at most ${MAX_BLOCKS_AHEAD} blocks ahead`,
    );
    requireExternalContributions(state);
    Object.assign(state, { announcedBeaconHeight: height, announcedAtTip: atTip, lastTip: atTip });
  },
  "contributions-discounted"(state, entry) {
    requireDeviation(state, entry);
    const discounted = new Set(state.deviations.flatMap((known) => known.discountedRounds ?? []));
    requireThat(entry.discountedRounds.length > 0, "no round is named");
    for (const round of entry.discountedRounds) {
      const row = state.rounds.find((known) => known.round === round);
      requireThat(row?.external === true, `round ${round} is not an outside contribution`);
      requireThat(!discounted.has(round), `round ${round} was already discounted`);
      discounted.add(round);
    }
    state.deviations.push(entry);
  },
  // Only while too few count: otherwise the coordinator could void a height for a beacon they do not like.
  "beacon-height-voided"(state, entry) {
    requireDeviation(state, entry);
    const { announcedBeaconHeight: height } = state;
    requireThat(height !== undefined, "no beacon height is announced");
    requireThat(entry.voidedHeight === height, `the announced beacon height is ${height}`);
    const { length } = countedExternalRounds(state);
    requireThat(
      length < MIN_EXTERNAL_CONTRIBUTIONS,
      `${length} outside participants still count, so the announced height stands`,
    );
    requireThat(entry.blockAlreadyKnown === entry.atTip >= height, "blockAlreadyKnown differs from the heights");
    Object.assign(state, { announcedBeaconHeight: undefined, announcedAtTip: undefined });
    state.deviations.push(entry);
  },
  seal(state, { beacon, final }) {
    requireOnlyFields(beacon, BEACON_FIELDS, "the seal's beacon");
    requireThat(
      beacon.blockHeight === state.announcedBeaconHeight,
      "CEREMONY_BEACON_HEIGHT: beacon blockHeight must equal announcedBeaconHeight",
    );
    requireThat(
      beacon.iterationsExp === BEACON_ITERATIONS_EXP,
      `CEREMONY_BEACON_ITERATIONS: the beacon must be of 2^${BEACON_ITERATIONS_EXP} iterations`,
    );
    requireLaunchBlockHash(state.purpose, beacon.blockHash);
    requireExternalContributions(state);
    requireRoundsInKeys(state, Object.fromEntries(CIRCUITS.map(({ id }) => [id, final[id].contributions])));
    Object.assign(state, { beacon, final });
  },
};

// A launch ceremony's first entry has the whole binding, and its phase-1 file is the one in it. No other record has a
// binding.
function requireBinding(purpose, binding, phase1) {
  if (!isLaunchPurpose(purpose)) {
    requireThat(binding === undefined, `CEREMONY_BINDING: a ${purpose} record is no launch ceremony's`);
    return;
  }
  const needed = launchBinding(purpose);
  const names = new Set([...Object.keys(needed), ...Object.keys(binding ?? {})]);
  const wrong = [...names].filter((name) => !isDeepStrictEqual(binding?.[name], needed[name]));
  requireThat(
    wrong.length === 0,
    `CEREMONY_BINDING: the record of a ${purpose} launch ceremony lacks, or has another, ${wrong.join(", ")}`,
  );
  requireThat(
    phase1?.sha256 === needed.phase1Sha256 && phase1.blake2b === needed.phase1Blake2b,
    "CEREMONY_PHASE1: the record's phase-1 file is not the launch ceremonies' one",
  );
}

// The mark of a rehearsal-only or dry-run record is in every participant's name, and so in the keys. No name of a
// launch ceremony has either mark, whatever its letters' case.
function requireNameFitsPurpose(purpose, round, participant) {
  const name = participant.toLowerCase();
  const fits = isLaunchPurpose(purpose) ? !PURPOSE_MARKS.some((mark) => name.includes(mark)) : name.includes(purpose);
  requireThat(fits, `the transcript's purpose differs from its contributions: round ${round} is by "${participant}"`);
}

function requireTip(state, tip) {
  requireThat(
    isHeight(tip) && tip >= state.lastTip,
    `the current tip must be an integer, at least ${state.lastTip}, the last recorded one`,
  );
  requireThat(
    !isLaunchPurpose(state.purpose) || tip >= MIN_LAUNCH_TIP,
    `CEREMONY_TIP: ${tip} is not the current height of Bitcoin mainnet, which passed ${MIN_LAUNCH_TIP} in 2025`,
  );
}

function requireDeviation(state, { atTip, reason }) {
  requireThat(state.purpose !== REHEARSAL_ONLY, "rehearsal-only keys have no outside contributions");
  requireTip(state, atTip);
  requireThat(typeof reason === "string" && reason.trim().length >= 10, "the reason must say what happened");
  state.lastTip = atTip;
}

function apply(state, entry) {
  requireThat(Object.hasOwn(RULES, entry.type), `unknown record entry ${entry.type}`);
  requireThat(entry.type === "start" || state.phase1 !== undefined, "the ceremony has not started");
  requireThat(!state.beacon, "this ceremony is already sealed");
  requireOnlyFields(entry, ["type", "previous", "hash", ...ENTRY_FIELDS[entry.type]], `the ${entry.type} entry`);
  RULES[entry.type](state, entry);
}

/** What the entries add up to, after checking every hash and every rule. */
export function replay(entries) {
  const state = { rounds: [], statements: new Map(), deviations: [], lastTip: 0 };
  let previous = FIRST_PREVIOUS;
  for (const [index, entry] of entries.entries()) {
    if (entry.previous !== previous || entry.hash !== entryHash(entry)) {
      throw new Error(`CEREMONY_RECORD: entry ${index} (${entry.type}) was changed, or one before it was removed`);
    }
    apply(state, entry);
    previous = entry.hash;
  }
  return state;
}

const recordPath = (ceremonyDir) => resolve(ceremonyDir, "transcript.json");

/**
 * The checked record of a ceremony: { entries, state, hash }. The file is taken only as these tools write it, byte for
 * byte: a format, the entries and nothing beside them. Whatever a person or another program reads in the file is then
 * what was checked here (JSON.parse keeps the last of two fields with one name, and would hide the first).
 */
export async function readRecord(ceremonyDir) {
  const text = await readFile(recordPath(ceremonyDir), "utf8");
  let record;
  try {
    record = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `CEREMONY_RECORD: transcript.json is not whole (${error.message}). Take the newest published copy again`,
    );
  }
  const { format, entries } = record ?? {};
  const isKnown = format === FORMAT || format === FORMAT_BEFORE_PURPOSES;
  if (!isKnown || !Array.isArray(entries) || entries.length === 0) {
    throw new Error(`transcript.json is not a ${FORMAT} record`);
  }
  if (text !== jsonText({ format, entries })) {
    throw new Error(
      "CEREMONY_RECORD: transcript.json is not spelled as these tools write it: it has a field beside format and " +
        "entries, a field twice, or other spacing. Take the published file as it is",
    );
  }
  const state = replay(entries);
  if (format === FORMAT_BEFORE_PURPOSES && state.purpose !== REHEARSAL_ONLY) {
    throw new Error(`CEREMONY_UNMARKED: a ${FORMAT_BEFORE_PURPOSES} record is read only if it says ${REHEARSAL_ONLY}`);
  }
  return { entries, state, hash: entries.at(-1).hash };
}

/** Adds entries, all or none, and tells the coordinator the hash to publish. `entries` is empty for a new record. */
export async function appendToRecord(ceremonyDir, entries, additions) {
  const all = [...entries];
  for (const { type, ...fields } of additions) {
    const entry = { type, previous: all.at(-1)?.hash ?? FIRST_PREVIOUS, ...fields };
    // Hashed as it will be read back.
    const written = JSON.parse(JSON.stringify(entry));
    all.push({ ...written, hash: entryHash(written) });
  }
  const state = replay(all);
  await writeJson(recordPath(ceremonyDir), { format: FORMAT, entries: all });
  const { hash } = all.at(-1);
  console.log(`Current record hash (entry ${all.length - 1}, ${all.at(-1).type}): ${hash}`);
  console.log("Publish it in the public ceremony repository, with transcript.json, before the next step.");
  console.log("After the last round, the height announcement and the seal: post it in the second public place too.");
  return { entries: all, state, hash };
}

/**
 * Compare with the hashes the coordinator published, oldest first: each must be in the chain, in that order. A missing
 * one means that the record was rewritten since. Three must be among them. The seal, which is the newest entry: entries
 * cut off the end and replaced leave the older hashes as they were. The beacon height the seal uses: one that was not
 * published in time proves nothing. And the last round: the contributions end before anybody knows the beacon block,
 * and only the time at which that hash was published shows it. Returns the entries whose hash is not among them.
 */
export function requirePublishedHashes(entries, published) {
  if (published.length === 0) throw new Error("CEREMONY_PUBLISHED: the list has no record hash");
  let last = -1;
  for (const hash of published) {
    const index = entries.findIndex((entry) => entry.hash === hash);
    if (index === -1) throw new Error(`CEREMONY_PUBLISHED: ${hash} is not in this record`);
    if (index < last) throw new Error(`CEREMONY_PUBLISHED: ${hash} is out of order`);
    last = index;
  }
  for (const needed of ["round", "beacon-height", "seal"]) {
    const entry = entries.findLast(({ type }) => type === needed);
    if (!published.includes(entry?.hash)) {
      const which = needed === "round" ? "last round's" : needed;
      throw new Error(`CEREMONY_PUBLISHED: your list of published hashes lacks the ${which} entry ${entry?.hash}`);
    }
  }
  return entries.filter((entry) => !published.includes(entry.hash));
}
