/**
 * FR-0027 · a seeded film take (`gca.film.seed(n)`, the recorder's `--seed N`): the rehearsal and the take of one scene
 * must end with the same things broken. Live play never comes here: Math.random stays the browser's own.
 *
 *  - ONE seeded Math.random for the page was not enough: a spark more or a chunk that streams in a frame later shifted
 *    every number after it. While a take is seeded, Math.random hands out a stream per (sync point, game tick, owner):
 *    what one system draws never moves what another one, or the next tick, gets. A scene command has a stream of its own
 *    (n-th command of the scene), whenever it runs. Sync points = every scene command and every teleport arrival, so
 *    loading that took longer does not shift what comes after it.
 *  - `outcomeRng(kind, a, b, c)`: a stream that depends only on WHAT is decided (this building, this slab): the order
 *    or the tick of the hits does not matter. For everything that decides which parts break and how things fall.
 *  - `takeSeeded()`: work that is sliced by real milliseconds (ctx.tasks, collider streaming, spawn batches) runs in
 *    full instead, so how fast the machine is does not decide what exists on a tick.
 */
import { hash32, hashString } from './rng';

interface Stream {
  s: number;
  /** Tick serial it was started for. */
  at: number;
  hash: number;
}

let seed: number | null = null;
let native: (() => number) | null = null;
let ownerOf: () => string = () => '';
const streams = new Map<string, Stream>();
const command: Stream = { s: 0, at: -1, hash: 0 };
let inCommand = false;
/** Scene commands that ran, arrivals since the last one, ticks since the sync point, tick serial (never repeats). */
let ordinal = 0;
let arrivals = 0;
let tick = 0;
let serial = 0;

function next(st: Stream): number {
  let t = (st.s = (st.s + 0x6d2b79f5) | 0);
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

function takeRandom(): number {
  if (inCommand) return next(command);
  const owner = ownerOf();
  let st = streams.get(owner);
  if (st === undefined) streams.set(owner, (st = { s: 0, at: -1, hash: hashString(owner) | 0 }));
  if (st.at !== serial) {
    st.at = serial;
    st.s = hash32(seed ?? 0, st.hash, ordinal, arrivals, tick);
  }
  return next(st);
}

function sync(): void {
  tick = 0;
  serial++;
}

/** Start a seeded take (again): every counter at 0. `owner` = the system / feature that runs right now. */
export function beginTake(n: number, owner: () => string): void {
  if (native === null) native = Math.random;
  seed = n | 0;
  ownerOf = owner;
  inCommand = false;
  ordinal = arrivals = 0;
  sync();
  Math.random = takeRandom;
}

/** The browser's own Math.random again. */
export function endTake(): void {
  if (native !== null) Math.random = native;
  native = null;
  seed = null;
  inCommand = false;
  streams.clear();
}

/** A game tick of a seeded take starts. */
export function takeTick(): void {
  inCommand = false; // a command that threw
  tick++;
  serial++;
}

/** A teleport arrived: how many ticks it loaded no longer counts. */
export function takeArrival(): void {
  arrivals++;
  sync();
}

/** A scene command starts (true) / is done (false). */
export function takeCommand(on: boolean): void {
  if (seed === null) return;
  if (on) {
    command.s = hash32(seed, 0xc0de, ordinal);
    inCommand = true;
    return;
  }
  inCommand = false;
  ordinal++;
  arrivals = 0;
  sync();
}

export function takeSeeded(): boolean {
  return seed !== null;
}

export function takeSeed(): number | null {
  return seed;
}

/** 32 bits for one decision of a thing (whole numbers; round positions, ABSOLUTE ones). Live: the same without a seed. */
export function outcomeHash(kind: string, a = 0, b = 0, c = 0): number {
  return hash32(seed ?? 0, hashString(kind) | 0, a, b, c);
}

/** The random numbers of one decision of one thing. Live = Math.random. Allocates: for rare events, not per frame. */
export function outcomeRng(kind: string, a = 0, b = 0, c = 0): () => number {
  if (seed === null) return Math.random;
  const st: Stream = { s: outcomeHash(kind, a, b, c), at: 0, hash: 0 };
  return () => next(st);
}
