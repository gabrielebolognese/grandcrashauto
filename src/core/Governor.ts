import { CONFIG, type QualityPreset } from '../config';

/**
 * Z10 · auto quality governor (owner: T1, driven by `Quality`). Keeps the frame at the preset's target fps by
 * lowering the cheapest-to-lose knobs one step at a time (and raising them back in reverse order when there is
 * headroom). Render scale (Quality's dynamic resolution) is ladder step 1; this class owns steps 2–8:
 *
 *   effects (gpu)  particleScale · debrisChunks · trails          × 0.7   (frozen during a spectacle)
 *   crowd   (cpu)  npcCount · crowdCap · trafficCap · ragdolls     × 0.7
 *   far     (both) terrainViewDistance · farViewKm · lodBias       × 0.85
 *   shadow  (gpu)  shadowMapSize halved (≥ 512) · shadowDistance   × 0.7   (render-target resize, no recompile)
 *   lights  (gpu)  realtimeLights halved (pooled lights go dark)
 *   post    (gpu)  bloom + god-ray passes skipped (Engine.postLite; the composer keeps its target: no recompile), postFx
 *                  off (turbo blur, heat haze, live portal view) (frozen during a spectacle)
 *   bodies  (cpu)  maxActiveBodies                                 × 0.75  (Z05 freezes more)
 *
 * Never: shadows on/off, fog, material defines, lights added/removed. The governed copy is a pure function of the
 * base preset + the step stack (`write`), so it is reproducible and undoable. No per-frame allocation.
 */

export type GovBound = 'cpu' | 'gpu';
type GroupKind = 'cpu' | 'gpu' | 'both';
type Field = keyof QualityPreset;

interface Knob {
  field: Field;
  /** multiply per step (halve = 0.5) */
  mul: number;
  /** integer field (rounded) */
  int: boolean;
  /** absolute minimum (beside the low-preset floor) */
  min: number;
}

interface Group {
  id: string;
  label: string;
  kind: GroupKind;
  max: number;
  /** not lowered during the spectacle window after a big blast near the camera */
  spectacle: boolean;
  knobs: Knob[];
}

const k = (field: Field, mul: number, int = true, min = 0): Knob => ({ field, mul, int, min });

const GROUPS: Group[] = [
  { id: 'effects', label: 'effects', kind: 'gpu', max: 3, spectacle: true, knobs: [k('particleScale', 0.7, false, 0.15), k('debrisChunks', 0.7, true, 64), k('trails', 0.7, true, 4)] },
  { id: 'crowd', label: 'crowds', kind: 'cpu', max: 3, spectacle: false, knobs: [k('npcCount', 0.7, true, 6), k('crowdCap', 0.7, true, 8), k('trafficCap', 0.7, true, 4), k('ragdolls', 0.7, true, 4)] },
  { id: 'far', label: 'far view', kind: 'both', max: 3, spectacle: false, knobs: [k('terrainViewDistance', 0.85, true, 700), k('farViewKm', 0.85, false, 2), k('lodBias', 0.85, false, 0.5)] },
  { id: 'shadow', label: 'shadows', kind: 'gpu', max: 2, spectacle: false, knobs: [k('shadowMapSize', 0.5, true, 512), k('shadowDistance', 0.7, true, 0)] },
  { id: 'lights', label: 'lights', kind: 'gpu', max: 2, spectacle: false, knobs: [k('realtimeLights', 0.5, true, 1)] },
  { id: 'post', label: 'post fx', kind: 'gpu', max: 1, spectacle: true, knobs: [] },
  { id: 'bodies', label: 'bodies', kind: 'cpu', max: 3, spectacle: false, knobs: [k('maxActiveBodies', 0.75, true, 48)] },
];
const G_POST = 5;

/** Ladder order per bound (indices into GROUPS): the GPU ladder skips simulation knobs, the CPU one pixel knobs. */
const LADDER: Record<GovBound, number[]> = {
  gpu: [0, 2, 3, 4, 5],
  cpu: [1, 2, 6],
};

const STACK = 32;
const LOG = 32;

export interface GovLogEntry {
  /** seconds since page load */
  t: number;
  step: number;
  dir: 'down' | 'up' | 'reset';
  knob: string;
  bound: GovBound;
  frameMs: number;
  why: string;
}

export class Governor {
  /** steps taken, in order (group indices); length = −step */
  private readonly stack = new Int8Array(STACK);
  private len = 0;
  readonly counts = new Int8Array(GROUPS.length);
  bound: GovBound = 'gpu';
  /** last knob changed (label) */
  lastKnob = '';
  private slowT = 0;
  private fastT = 0;
  private gapT = 99;
  /** seconds of governed play (back-off clock), when the last raise happened, × upAfter after failed raises */
  private clock = 0;
  private upAt = -1e9;
  private upWait = 1;
  /** ladder group of the last change ('all' = reset): the `knob` of the qualityChanged event */
  lastGroup = 'all';
  /** seconds of quiet left (boot, teleport, Become, origin shift: streaming spikes) */
  private quietT = 5;
  /** real-time (performance.now ms) until which spectacle groups are frozen */
  spectacleUntil = 0;
  private readonly log: GovLogEntry[] = [];
  private logHead = 0;
  /** transitions so far (ever) */
  transitions = 0;

  constructor() {
    for (let i = 0; i < LOG; i++) this.log.push({ t: 0, step: 0, dir: 'down', knob: '', bound: 'gpu', frameMs: 0, why: '' });
  }

  /** 0 = preset, negative = lowered */
  get step(): number {
    return -this.len;
  }

  /** bloom pass skipped */
  get postLite(): boolean {
    return this.counts[G_POST] > 0;
  }

  get spectacle(): boolean {
    return performance.now() < this.spectacleUntil;
  }

  /** Ignore the next `s` seconds (streaming spikes after boot / teleport / Become / origin shift). */
  quiet(s: number): void {
    this.quietT = Math.max(this.quietT, s);
    this.slowT = 0;
    this.fastT = 0;
  }

  /** Streaming spikes are being ignored right now (dynamic resolution, ladder step 1, waits too). */
  get isQuiet(): boolean {
    return this.quietT > 0;
  }

  /** CPU-bound with simulation knobs left: pixels would not help, dynamic resolution stays where it is. */
  cpuFirst(base: QualityPreset): boolean {
    return this.bound === 'cpu' && this.pick('cpu', base) >= 0;
  }

  /** Dynamic resolution (ladder step 1) moved: one knob at a time, so the governor's own timers start again. */
  noteResolution(dir: 'down' | 'up', frameMs: number, scale: number): void {
    this.slowT = 0;
    this.fastT = 0;
    this.record(dir, 'resolution', frameMs, `render scale ${scale.toFixed(2)}`);
  }

  /** A big blast near the camera: protect it (effects + bloom are not lowered) for CONFIG…spectacleS. */
  onSpectacle(): void {
    this.spectacleUntil = performance.now() + CONFIG.quality.governor.spectacleS * 1000;
  }

  /**
   * Write the governed copy of `base` into `out` (all governed fields; the rest is left as is). Pure: depends only
   * on base + counts. Floors: the low preset's value (half of it when the base IS at / under it), and each knob's min.
   */
  write(base: QualityPreset, out: QualityPreset): void {
    const low = CONFIG.quality.presets.low as unknown as Record<string, number>;
    const b = base as unknown as Record<string, number>;
    const o = out as unknown as Record<string, number>;
    for (let g = 0; g < GROUPS.length; g++) {
      const n = this.counts[g];
      const knobs = GROUPS[g].knobs;
      for (let i = 0; i < knobs.length; i++) {
        const kn = knobs[i];
        const bv = b[kn.field];
        if (typeof bv !== 'number') continue;
        if (n <= 0 || bv <= 0) {
          o[kn.field] = bv;
          continue;
        }
        const lv = low[kn.field] ?? bv;
        const floor = Math.min(bv, Math.max(kn.min, bv <= lv ? bv * 0.5 : lv));
        let v = bv;
        for (let s = 0; s < n; s++) v *= kn.mul;
        v = Math.max(floor, v);
        o[kn.field] = kn.int ? Math.round(v) : Math.round(v * 100) / 100;
      }
    }
    out.postFx = base.postFx && this.counts[G_POST] === 0;
  }

  /** Can group g take one more step from `base` (some knob still above its floor)? */
  private room(g: number, base: QualityPreset): boolean {
    const grp = GROUPS[g];
    if (this.counts[g] >= grp.max) return false;
    if (g === G_POST) return base.bloom || base.postFx;
    if (grp.id === 'shadow' && !base.shadows) return false; // nothing to gain: no sun shadow map in use
    const low = CONFIG.quality.presets.low as unknown as Record<string, number>;
    const b = base as unknown as Record<string, number>;
    for (let i = 0; i < grp.knobs.length; i++) {
      const kn = grp.knobs[i];
      const bv = b[kn.field];
      if (typeof bv !== 'number' || bv <= 0) continue;
      const lv = low[kn.field] ?? bv;
      const floor = Math.min(bv, Math.max(kn.min, bv <= lv ? bv * 0.5 : lv));
      let v = bv;
      for (let s = 0; s < this.counts[g]; s++) v *= kn.mul;
      if (v > floor * 1.02) return true;
    }
    return false;
  }

  /** Next group to lower for this bound (spread: every knob once before any twice), -1 = none left. */
  private pick(bound: GovBound, base: QualityPreset): number {
    const ladder = LADDER[bound];
    const spec = this.spectacle;
    for (let r = 0; r < 3; r++) {
      for (let i = 0; i < ladder.length; i++) {
        const g = ladder[i];
        if (this.counts[g] !== r) continue;
        if (spec && GROUPS[g].spectacle) continue;
        if (this.room(g, base)) return g;
      }
    }
    return -1;
  }

  /**
   * Per frame (Quality.update, simulating, not filming). Returns true when the step changed (the caller re-writes
   * `current` and emits qualityChanged { governed: true }).
   * @param frameMs smoothed real frame time · @param jsMs smoothed JS time of the frame · @param budget target ms
   * @param dynResLeft render scale can still drop (GPU-bound: dynamic resolution acts first)
   * @param pinned the frame sits at the display's refresh with JS time to spare (vsync hides the headroom)
   */
  update(realDt: number, frameMs: number, jsMs: number, budget: number, dynResLeft: boolean, base: QualityPreset, pinned: boolean): boolean {
    const cfg = CONFIG.quality.governor;
    this.gapT += realDt;
    this.clock += realDt;
    if (this.quietT > 0) {
      this.quietT -= realDt;
      return false;
    }
    this.bound = jsMs > cfg.cpuShare * frameMs ? 'cpu' : 'gpu';
    if (frameMs > budget * cfg.downRatio) {
      this.slowT += realDt;
      this.fastT = 0;
    } else if (pinned || frameMs < budget * cfg.upRatio) {
      this.fastT += realDt;
      this.slowT = 0;
    } else {
      this.slowT = Math.max(0, this.slowT - realDt);
      this.fastT = Math.max(0, this.fastT - realDt);
    }
    if (this.gapT < cfg.minGap) return false;
    if (this.slowT > cfg.downAfter) {
      if (this.bound === 'gpu' && dynResLeft) return false; // ladder step 1: dynamic resolution goes first
      let g = this.pick(this.bound, base);
      if (g < 0) {
        if (this.bound === 'cpu' && dynResLeft) return false; // over to the pixel ladder: its step 1 first
        g = this.pick(this.bound === 'gpu' ? 'cpu' : 'gpu', base); // nothing left on its ladder: the other one
      }
      if (g < 0 || this.len >= STACK) return false;
      // the last raise did not hold: wait longer before the next one
      this.upWait = this.clock - this.upAt < cfg.retryS ? Math.min(cfg.upWaitMax, this.upWait * 2) : 1;
      this.stack[this.len++] = g;
      this.counts[g]++;
      this.done('down', g, frameMs, `${frameMs.toFixed(1)} ms > ${(budget * cfg.downRatio).toFixed(1)}`);
      return true;
    }
    if (this.fastT > cfg.upAfter * this.upWait && this.len > 0) {
      const g = this.stack[--this.len];
      this.counts[g]--;
      this.upAt = this.clock;
      this.done('up', g, frameMs, pinned ? `${frameMs.toFixed(1)} ms = display refresh` : `${frameMs.toFixed(1)} ms < ${(budget * cfg.upRatio).toFixed(1)}`);
      return true;
    }
    return false;
  }

  /** Back to the preset (film mode, Auto quality off, preset change). Returns true when something was lowered. */
  reset(why: string): boolean {
    if (this.len === 0) return false;
    this.len = 0;
    this.counts.fill(0);
    this.upWait = 1;
    this.upAt = -1e9;
    this.done('reset', -1, 0, why);
    return true;
  }

  private done(dir: GovLogEntry['dir'], g: number, frameMs: number, why: string): void {
    this.gapT = 0;
    this.slowT = 0;
    this.fastT = 0;
    this.lastKnob = g >= 0 ? GROUPS[g].label : '';
    this.lastGroup = g >= 0 ? GROUPS[g].id : 'all';
    this.record(dir, this.lastGroup, frameMs, why);
  }

  private record(dir: GovLogEntry['dir'], knob: string, frameMs: number, why: string): void {
    this.transitions++;
    const e = this.log[this.logHead];
    this.logHead = (this.logHead + 1) % LOG;
    e.t = Math.round(performance.now()) / 1000;
    e.step = -this.len;
    e.dir = dir;
    e.knob = knob;
    e.bound = this.bound;
    e.frameMs = Math.round(frameMs * 10) / 10;
    e.why = why;
    console.info(`[quality] governor ${dir} ${e.knob} → step ${e.step} (${this.bound}, ${why})`);
  }

  /** Debug chip text, e.g. "Q −3 (gpu)". */
  chip(): string {
    return this.len === 0 ? 'Q 0' : `Q −${this.len} (${this.bound}${this.lastKnob ? ' · ' + this.lastKnob : ''})`;
  }

  /** gca.perf().governor / `quality governor json` (allocates: commands only). */
  json(enabled: boolean): {
    enabled: boolean;
    step: number;
    bound: GovBound;
    spectacle: boolean;
    counts: Record<string, number>;
    transitions: number;
    log: GovLogEntry[];
  } {
    const counts: Record<string, number> = {};
    for (let g = 0; g < GROUPS.length; g++) counts[GROUPS[g].id] = this.counts[g];
    const log: GovLogEntry[] = [];
    for (let i = 1; i <= LOG; i++) {
      const e = this.log[(this.logHead - i + LOG) % LOG];
      if (e.t > 0) log.push({ ...e });
    }
    return { enabled, step: this.step, bound: this.bound, spectacle: this.spectacle, counts, transitions: this.transitions, log };
  }
}
