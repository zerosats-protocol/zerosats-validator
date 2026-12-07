// Note selection for spends: a spend takes at most two real notes, so a larger amount is reached by merging notes
// with self-transfers first. Only the next step is planned; the wallet builds, confirms and signs it, rescans, and
// asks again, so the frontend never holds several unsigned transactions at once.

function nonNegative(value, label) {
  const valid =
    typeof value === "bigint" ||
    (typeof value === "number" && Number.isSafeInteger(value)) ||
    (typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value));
  if (!valid || BigInt(value) < 0n) throw new TypeError(`${label} must be a non-negative integer`);
  return BigInt(value);
}

function byValueDescending(left, right) {
  if (left.value !== right.value) return left.value > right.value ? -1 : 1;
  // Equal values: order by commitment so the choice is the same on every run.
  const leftCommitment = String(left.note.commitment);
  const rightCommitment = String(right.note.commitment);
  if (leftCommitment === rightCommitment) return 0;
  return leftCommitment < rightCommitment ? -1 : 1;
}

/**
 * Plans the next step towards spending `amountAtomic`. Only notes with `spent === false` are used.
 * - `{ step: "SPEND", inputs }`: one or two notes cover the amount; `inputs` is what the target spend takes.
 * - `{ step: "MERGE", inputs, stepsAfterThis }`: merge these two notes into one with a self-transfer
 *   (createTransferProofInBrowser with recipient null), then call selectNotes again with the rescanned notes.
 * `creditsNeeded` (privacy credits the spend pays) must be covered by the chosen inputs too. Credits may sit in a
 * note that holds no ZSAT (bought or received vouchers); such a note is used only to bring credits, as the second
 * input next to a note that carries the amount.
 * Throws { code: "INSUFFICIENT_ZSAT" } or { code: "INSUFFICIENT_CREDITS" } when all unspent notes together fall short.
 */
export function selectNotes({ notes, amountAtomic, creditsNeeded = 0 }) {
  if (!Array.isArray(notes)) throw new TypeError("notes must be an array");
  const amount = nonNegative(amountAtomic, "amountAtomic");
  if (amount <= 0n) throw new RangeError("amountAtomic must be positive");
  const credits = nonNegative(creditsNeeded, "creditsNeeded");
  // A note listed twice (for example from two overlapping scans) is one note: keep the first by commitment.
  const seenCommitments = new Set();
  const usable = notes
    .filter((note) => note?.spent === false)
    .filter((note) => {
      const commitment = String(note.commitment);
      if (seenCommitments.has(commitment)) return false;
      seenCommitments.add(commitment);
      return true;
    })
    .map((note) => ({
      note,
      value: nonNegative(note.valueAtomic ?? note.value, "note valueAtomic"),
      credits: nonNegative(note.credits ?? 0, "note credits"),
    }))
    // A note without ZSAT takes part only when the spend pays credits and the note has some.
    .filter((row) => row.value > 0n || (credits > 0n && row.credits > 0n))
    .sort(byValueDescending);
  const total = usable.reduce((sum, row) => sum + row.value, 0n);
  if (total < amount) {
    throw Object.assign(new RangeError("unspent notes do not cover the amount"), {
      code: "INSUFFICIENT_ZSAT",
      availableAtomic: total.toString(),
    });
  }
  const totalCredits = usable.reduce((sum, row) => sum + row.credits, 0n);
  if (totalCredits < credits) {
    throw Object.assign(new RangeError("unspent notes do not hold the credits the spend needs"), {
      code: "INSUFFICIENT_CREDITS",
      availableCredits: totalCredits.toString(),
    });
  }
  // The smallest single note that covers the amount and the credits, so larger notes stay whole.
  const single = [...usable].reverse().find((row) => row.value >= amount && row.credits >= credits);
  if (single) return { step: "SPEND", inputs: [single.note], stepsAfterThis: 0 };
  // The two largest notes first, as always; when they do not cover the amount and the credits, any pair that does
  // (for example the note that carries the amount with a note that holds only vouchers).
  const largestTwo = usable.length >= 2 ? [usable[0], usable[1]] : null;
  const largestTwoCover =
    largestTwo !== null &&
    largestTwo[0].value + largestTwo[1].value >= amount &&
    largestTwo[0].credits + largestTwo[1].credits >= credits;
  const pair = largestTwoCover ? largestTwo : smallestCoveringPair(usable, amount, credits);
  if (pair) return { step: "SPEND", inputs: [pair[0].note, pair[1].note], stepsAfterThis: 0 };
  return {
    step: "MERGE",
    inputs: [usable[0].note, usable[1].note],
    stepsAfterThis: mergesBeforeSpend(usable, amount, credits),
  };
}

// Two notes that together cover the amount and the credits, for when the two largest do not. Of all such pairs the
// one with the least ZSAT is taken
// (larger notes stay whole), then the one with the fewest credits; `rows` is sorted, so ties resolve the same way on
// every run. Null when no two notes are enough.
function smallestCoveringPair(rows, amount, credits) {
  let best = null;
  for (let first = 0; first < rows.length; first += 1) {
    for (let second = first + 1; second < rows.length; second += 1) {
      const value = rows[first].value + rows[second].value;
      const pairCredits = rows[first].credits + rows[second].credits;
      if (value < amount || pairCredits < credits) continue;
      if (best === null || value < best.value || (value === best.value && pairCredits < best.credits)) {
        best = { rows: [rows[first], rows[second]], value, credits: pairCredits };
      }
    }
  }
  return best === null ? null : best.rows;
}

// Each merge joins the two largest notes, so after k merges the largest note holds the top k + 1 notes. The spend
// can then take it alone or with one other note: the count is the first k at which that covers amount and credits.
function mergesBeforeSpend(rows, amount, credits) {
  let mergedValue = rows[0].value;
  let mergedCredits = rows[0].credits;
  for (let merges = 1; merges < rows.length; merges += 1) {
    mergedValue += rows[merges].value;
    mergedCredits += rows[merges].credits;
    const rest = rows.slice(merges + 1);
    const coveredAlone = mergedValue >= amount && mergedCredits >= credits;
    const coveredWithOne = rest.some(
      (row) => mergedValue + row.value >= amount && mergedCredits + row.credits >= credits,
    );
    if (coveredAlone || coveredWithOne) return merges;
  }
  // All notes merged into one always covers both totals (checked above).
  return rows.length - 1;
}
