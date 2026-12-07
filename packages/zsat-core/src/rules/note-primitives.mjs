import { Field } from "@noble/curves/abstract/modular.js";
import { poseidon as poseidonPermutation } from "@noble/curves/abstract/poseidon.js";
import {
  BN254_SCALAR_MODULUS,
  POSEIDON_FULL_ROUNDS,
  POSEIDON_PARTIAL_ROUNDS_BY_INPUT_COUNT,
  POSEIDON_SBOX_POWER,
} from "../params/consensus.mjs";
import { POSEIDON_CONSTANTS_BY_INPUT_COUNT } from "../params/poseidon-constants.mjs";

// circomlib's BN254 Poseidon on @noble/curves, so Node and the browser share one implementation with no Node APIs.
const scalarField = Field(BN254_SCALAR_MODULUS);
const permutationsByWidth = new Map();

function permutationForWidth(width) {
  if (!permutationsByWidth.has(width)) {
    const inputCountIndex = width - 2;
    const constants = POSEIDON_CONSTANTS_BY_INPUT_COUNT[inputCountIndex];
    if (!constants) throw new RangeError(`Poseidon supports 1 to ${POSEIDON_CONSTANTS_BY_INPUT_COUNT.length} inputs`);
    const flat = constants.roundConstants.map(BigInt);
    const roundConstants = [];
    for (let offset = 0; offset < flat.length; offset += width) {
      roundConstants.push(flat.slice(offset, offset + width));
    }
    permutationsByWidth.set(
      width,
      poseidonPermutation({
        Fp: scalarField,
        t: width,
        roundsFull: POSEIDON_FULL_ROUNDS,
        roundsPartial: POSEIDON_PARTIAL_ROUNDS_BY_INPUT_COUNT[inputCountIndex],
        sboxPower: POSEIDON_SBOX_POWER,
        mds: constants.mds.map((row) => row.map(BigInt)),
        roundConstants,
      }),
    );
  }
  return permutationsByWidth.get(width);
}

// Same contract as circomlibjs: inputs are reduced into the field, the state starts with a zero capacity element,
// and the hash is the first state element.
function poseidon(inputs) {
  if (!Array.isArray(inputs) || inputs.length === 0) throw new RangeError("Poseidon needs at least one input");
  const state = [0n, ...inputs.map((input) => scalarField.create(BigInt(input)))];
  return permutationForWidth(state.length)(state)[0];
}
// circomlibjs callers read results through poseidon.F.toObject; results are already plain field bigints here.
poseidon.F = Object.freeze({ toObject: (value) => value });

export function getPoseidon() {
  return Promise.resolve(poseidon);
}

export function canonicalField(value, label) {
  let field;
  try {
    field = BigInt(value);
  } catch {
    throw new TypeError(`${label} is not a canonical field`);
  }
  if (field < 0n || field >= BN254_SCALAR_MODULUS) throw new RangeError(`${label} is not a canonical field`);
  return field;
}

export function txidHalves(txid, label = "txid") {
  const value = String(txid).toLowerCase().replace(/^0x/, "");
  if (!/^[0-9a-f]{64}$/.test(value)) throw new TypeError(`${label} must be 32-byte displayed hex`);
  return [BigInt(`0x${value.slice(0, 32)}`), BigInt(`0x${value.slice(32)}`)];
}

export async function poseidonFieldHash(values) {
  const poseidon = await getPoseidon();
  return poseidon.F.toObject(poseidon(values.map(BigInt)));
}

export async function poseidonHash(values) {
  return (await poseidonFieldHash(values)).toString();
}
