import { len2 } from '../../core/math';
import type { FilmSubject } from './Log';

/**
 * FR-0018 · who dropped which bomb. Every `bombs` command is one run (round); every bomb in the air is remembered with
 * the spot it falls to (it drops straight down), so a landing is booked on ITS command and target however many
 * commands overlap in time or space. Counts with or without a recorder (`bombs count`, `bombs expect`).
 */
export interface BombRun {
  round: number;
  /** Bombs asked for. */
  N: number;
  landed: number;
  /** Never landed (projectile pool full, or gone in the air). */
  lost: number;
  subject: FilmSubject;
  name: string;
  /** Event cause: the command. */
  cause: string;
  /** Target circle, ABSOLUTE. */
  cx: number;
  cz: number;
  r: number;
  /** Things in the bombed batch, and how many of them died. */
  things: number;
  destroyed: number;
}

interface Falling {
  run: BombRun;
  /** ABSOLUTE. */
  ax: number;
  az: number;
  until: number;
}

/** A landing farther than this (m) from every falling bomb's spot is not one of ours. */
const MATCH_R = 30;
/** Rounds remembered in live play (a take starts empty). */
const KEEP = 200;

export class BombTally {
  runs: BombRun[] = [];
  private falling: Falling[] = [];
  private rounds = 0;

  start(o: Omit<BombRun, 'round' | 'landed' | 'lost' | 'destroyed'>): BombRun {
    const run: BombRun = { ...o, round: ++this.rounds, landed: 0, lost: 0, destroyed: 0 };
    this.runs.push(run);
    if (this.runs.length > KEEP) this.runs.shift();
    return run;
  }

  /** A bomb of `run` left for (ax, az); `until` = the game clock by which it must have landed. */
  release(run: BombRun, ax: number, az: number, until: number): void {
    if (this.runs.includes(run)) this.falling.push({ run, ax, az, until });
  }

  /** A bomb landed at (ax, az) ABSOLUTE: its run (landed counted), null = not one of ours. */
  land(ax: number, az: number): BombRun | null {
    let at = -1;
    let best = MATCH_R;
    for (let i = 0; i < this.falling.length; i++) {
      const f = this.falling[i];
      const d = len2(f.ax - ax, f.az - az);
      if (d < best) {
        best = d;
        at = i;
      }
    }
    if (at < 0) return null;
    const run = this.falling[at].run;
    this.falling.splice(at, 1);
    run.landed++;
    return run;
  }

  expire(clock: number): void {
    for (let i = this.falling.length - 1; i >= 0; i--) {
      if (this.falling[i].until > clock) continue;
      this.falling[i].run.lost++;
      this.falling.splice(i, 1);
    }
  }

  /** The run whose target circle (+12 m) holds (ax, az) best; ties → the newest. */
  at(ax: number, az: number): BombRun | null {
    let out: BombRun | null = null;
    let best = 1;
    for (const b of this.runs) {
      const k = len2(ax - b.cx, az - b.cz) / (b.r + 12);
      if (k < 1 && k <= best) {
        best = k;
        out = b;
      }
    }
    return out;
  }

  clear(): void {
    this.runs.length = 0;
    this.falling.length = 0;
    this.rounds = 0;
  }

  /** `bombs count`: totals and one entry per target. */
  summary(): { asked: number; landed: number; lost: number; targets: { id: string; name: string; asked: number; landed: number; lost: number; rounds: number[] }[] } {
    const by = new Map<FilmSubject, { id: string; name: string; asked: number; landed: number; lost: number; rounds: number[] }>();
    let asked = 0, landed = 0, lost = 0;
    for (const b of this.runs) {
      let t = by.get(b.subject);
      if (!t) by.set(b.subject, (t = { id: b.subject.id, name: b.name, asked: 0, landed: 0, lost: 0, rounds: [] }));
      t.asked += b.N;
      t.landed += b.landed;
      t.lost += b.lost;
      t.rounds.push(b.round);
      asked += b.N;
      landed += b.landed;
      lost += b.lost;
    }
    return { asked, landed, lost, targets: [...by.values()] };
  }

  count(): string {
    if (!this.runs.length) return 'no bombs yet: "bombs 10 on spawned"';
    const s = this.summary();
    const air = s.asked - s.landed - s.lost;
    return `💣 ${s.landed} of ${s.asked} bombs landed${air ? `, ${air} still to land` : ''}${s.lost ? `, ${s.lost} lost` : ''} · ` +
      s.targets.map((t) => `${t.id} (${t.name}) ${t.landed}/${t.asked}`).join(' · ');
  }

  /** `bombs expect N [target-K | round R]`: an error unless exactly N landed. */
  expect(args: string[]): string {
    const n = Number(args[0]);
    const usage = 'error: bombs expect <N> [target-<K> | round <R>] — e.g. "bombs expect 30", "bombs expect 10 target-2"';
    if (!args.length || !Number.isInteger(n) || n < 0) return usage;
    let landed = 0;
    let what = 'in all';
    if (args.length === 1) for (const b of this.runs) landed += b.landed;
    else {
      const k = args[1] === 'round' || args[1] === 'target' ? Number(args[2]) : Number(/^target-(\d+)$/.exec(args[1])?.[1] ?? NaN);
      if (!Number.isInteger(k)) return usage;
      const byRound = args[1] === 'round';
      what = byRound ? `in round ${k}` : `on target-${k}`;
      const runs = this.runs.filter((b) => (byRound ? b.round === k : b.subject.id === `target-${k}`));
      if (!runs.length) return `error: no bombs ${what} — ${this.count()}`;
      for (const b of runs) landed += b.landed;
    }
    return landed === n ? `ok: ${n} bombs landed ${what}` : `error: expected ${n} bombs ${what}, ${landed} landed — ${this.count()}`;
  }
}
