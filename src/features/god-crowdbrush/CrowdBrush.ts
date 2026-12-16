import * as THREE from 'three';
import { G, groups, RAPIER } from '../../core/Physics';
import type { CommandTarget, ICommands } from '../../game/commands';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { Brush } from './Brush';
import { CB } from './config';
import { PaintedCrowd, SRC_HERO, type MemberPose, type StrokeRt } from './Crowd';
import { normalizeWord } from './font';
import { CrowdHits } from './Hits';
import { Placements, placeStroke, strokeCap, textCount } from './Shapes';
import { CrowdSound } from './Sound';
import type { Behaviour, Facing, LookMode, Shape, StrokeDef } from './types';

/** Saved brush settings (ctx.save.feature('crowdbrush')). */
export interface BrushSave {
  shape: Shape;
  beh: Behaviour;
  look: LookMode;
  count: number;
  spacing: number;
  density: number;
  radius: number;
  sprayR: number;
  cell: number;
  /** Circle rows (1–3) or 0 = a filled disc. */
  rows: number;
  /** Facing: 0 auto · 1 toward you · 2 along the shape · 3 random · 4 in · 5 out (V cycles). */
  face: number;
  word: string;
  slowmo: boolean;
}

export const BRUSH_DEFAULTS: BrushSave = {
  shape: 'block',
  beh: 'cheer',
  look: 'random',
  count: 150,
  spacing: 1.1,
  density: 0.8,
  radius: 12,
  sprayR: 6,
  cell: 2.5,
  rows: 2,
  face: 0,
  word: 'HI MOM',
  slowmo: true,
};

const _o = new THREE.Vector3();
const _d = new THREE.Vector3();
const _pose: MemberPose = { x: 0, y: 0, z: 0, yaw: 0 };
const DOWN = new THREE.Vector3(0, -1, 0);

/**
 * G05 · Crowd brush (feature 'crowdbrush'): owns the painted crowd (Crowd.ts), what knocks it over (Hits.ts), the
 * strokes (ABSOLUTE defs in paint order + a 20-deep undo / redo), the modal brush (Brush.ts) and its sounds.
 * Painted people are content: Reset never removes them, `crowd clear` does.
 */
export class CrowdBrush implements FeatureSystem {
  readonly name = 'crowdbrush';
  readonly crowd: PaintedCrowd;
  readonly hits: CrowdHits;
  readonly sound: CrowdSound;
  readonly brush: Brush;
  /** Live strokes, oldest first (the crowd's runtime strokes mirror them). */
  readonly live: StrokeDef[] = [];
  private undoIds: number[] = [];
  private redoDefs: StrokeDef[] = [];
  private seq = 0;
  private readonly pl = new Placements();
  private saveH: { data: BrushSave; update(fn: (d: BrushSave) => void): void } | null = null;
  private offs: (() => void)[] = [];
  // domino slow-mo pulse (real time)
  private slowT = -1;
  private slowOn = false;
  version = 0;
  painted = 0;

  constructor(private readonly ctx: GameContext) {
    this.crowd = new PaintedCrowd(ctx);
    this.hits = new CrowdHits(ctx, this.crowd);
    this.sound = new CrowdSound(ctx);
    this.brush = new Brush(ctx, this);
  }

  get settings(): BrushSave {
    return this.saveH?.data ?? BRUSH_DEFAULTS;
  }

  setting<K extends keyof BrushSave>(k: K, v: BrushSave[K]): void {
    if (!this.saveH) return;
    this.saveH.update((d) => {
      d[k] = v;
    });
  }

  init(): void {
    const h = this.ctx.save.feature<BrushSave>('crowdbrush', { ...BRUSH_DEFAULTS });
    this.saveH = h;
    this.crowd.init();
    this.hits.init();
    this.crowd.onTopple = (x, y, z, k) => this.sound.clack(x, y, z, k);
    this.crowd.onChainStart = (x, y, z, rt) => {
      if (this.settings.slowmo && CB.domino.slowmo) this.slowPulse();
      // the director films the row going down (a wide on the whole stroke)
      const r = rt ? Math.sqrt((rt.x1 - rt.x0) ** 2 + (rt.z1 - rt.z0) ** 2) / 2 : 20;
      this.ctx.events.emit('bigMoment', { position: new THREE.Vector3(rt ? (rt.x0 + rt.x1) / 2 : x, y, rt ? (rt.z0 + rt.z1) / 2 : z), score: 1.7, kind: 'crowd.domino', radius: Math.max(12, r) });
    };
    this.crowd.onPlow = (x, y, z, n) => {
      this.ctx.events.emit('bigMoment', { position: new THREE.Vector3(x, y, z), score: Math.min(2.2, 1 + n / 40), kind: 'crowd.plow', radius: 14 });
    };
    this.brush.init();
    this.wrapTargets();
    this.offs.push(
      this.ctx.events.on('originShift', (e) => {
        this.crowd.shift(e.delta.x, e.delta.z);
        this.brush.shift(e.delta.x, e.delta.z);
      }),
    );
  }

  fixedUpdate(dt: number): void {
    this.hits.fixedUpdate(dt);
  }

  update(): void {
    this.crowd.update();
  }

  uiUpdate(realDt: number): void {
    this.hits.update(realDt);
    this.brush.uiUpdate(realDt);
    this.stepSlow(realDt);
    this.ambience(realDt);
  }

  private screamT = 0;
  /** Panicking strokes near the camera keep screaming (the audio's crowd reactions), a few times a minute. */
  private ambience(realDt: number): void {
    this.screamT -= realDt;
    if (this.screamT > 0) return;
    this.screamT = 2.2 + Math.random() * 1.6;
    if (this.ctx.game.state !== 'driving') return;
    const cam = this.ctx.engine.camera.position;
    for (const s of this.crowd.strokes) {
      if (s.gone || s.def.beh !== 'panic') continue;
      const x = (s.x0 + s.x1) / 2;
      const z = (s.z0 + s.z1) / 2;
      if ((x - cam.x) ** 2 + (z - cam.z) ** 2 > 110 * 110) continue;
      _o.set(x, (s.y0 + s.y1) / 2, z);
      this.ctx.events.emit('npcStartled', { position: _o, count: Math.min(24, Math.max(4, Math.round(s.count / 6))), scream: true, level: 0.55 });
      return;
    }
  }

  // ───────────────────────────── strokes ─────────────────────────────
  /** A new stroke def with fresh id + seed (ABSOLUTE points). */
  makeDef(shape: Shape, beh: Behaviour, look: LookMode, n: number, pts: number[], w: number, d: number, rot: number, face: Facing, word: string, seed?: number): StrokeDef {
    const cam = this.ctx.engine.camera.position;
    const off = this.ctx.origin.offset;
    return {
      id: ++this.seq,
      shape,
      beh,
      look,
      seed: seed ?? ((Math.random() * 0x7fffffff) | 0) + 1,
      n: Math.max(1, Math.min(strokeCap(), Math.round(n))),
      pts,
      w,
      d,
      rot,
      face,
      word,
      fx: cam.x + off.x,
      fz: cam.z + off.z,
    };
  }

  /**
   * The surface people stand on at (x, z) LOCAL: null = refused (deep water, inside a building). refY = the height the
   * brush touched (a roof / a deck when well above the ground): people stay on that surface and don't spill off it.
   */
  groundFn(refY: number | null, solidCheck: boolean): (x: number, z: number) => number | null {
    const w = this.ctx.world;
    const phys = this.ctx.physics;
    return (x: number, z: number) => {
      let g = w.groundHeightAt(x, z);
      if (!Number.isFinite(g)) return null;
      if (refY !== null && refY - g > 1.5) {
        // painting up there: the deck under the brush height (viaducts), else a ray onto the roof
        const near = w.groundHeightNear?.(x, refY, z);
        if (near !== undefined && Number.isFinite(near) && Math.abs(near - refY) < 2.5) g = near;
        else {
          _o.set(x, refY + 3, z);
          let hit: ReturnType<typeof phys.raycast> = null;
          try {
            hit = phys.raycast(_o, DOWN, 6, groups(G.ALL, G.WORLD));
          } catch {
            hit = null;
          }
          if (!hit) return null;
          const y = refY + 3 - hit.toi;
          if (Math.abs(y - refY) > 2.5) return null;
          return y;
        }
      }
      if (w.isDeepWater(x, z)) return null;
      if (solidCheck && this.insideSolid(x, g + 1, z)) return null;
      return g;
    };
  }

  private solidHit = false;
  private readonly onSolid = (c: { handle: number }): boolean => {
    const tag = this.ctx.physics.tagOf(c.handle);
    const k = tag?.kind as string | undefined;
    if (k === 'ground' || k === 'road' || k === 'water' || k === 'terrain') return true;
    this.solidHit = true;
    return false;
  };

  /** Is (x, y, z) inside a static world collider (a building, a wall, a trunk)? */
  private insideSolid(x: number, y: number, z: number): boolean {
    this.solidHit = false;
    try {
      this.ctx.physics.world.intersectionsWithPoint({ x, y, z }, this.onSolid, RAPIER.QueryFilterFlags.ONLY_FIXED | RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, groups(G.ALL, G.WORLD));
    } catch {
      return false;
    }
    return this.solidHit;
  }

  /** Paint a stroke now (people pop in along it). Returns the runtime stroke or null (nothing placeable). */
  paint(def: StrokeDef, refY: number | null = null, opts: { quiet?: boolean; history?: boolean } = {}): StrokeRt | null {
    const off = this.ctx.origin.offset;
    placeStroke(def, off.x, off.z, this.pl);
    if (!this.pl.n) return null;
    // over the cap: the oldest strokes fade out (whole strokes, dithered)
    const cap = this.crowd.liveCap();
    let total = this.crowd.painted();
    while (total + this.pl.n > cap && this.live.length) {
      const old = this.live.shift()!;
      const rt = this.crowd.strokeById(old.id);
      if (rt) {
        total -= this.countOf(rt);
        this.crowd.removeStroke(rt, true);
      }
      const u = this.undoIds.indexOf(old.id);
      if (u >= 0) this.undoIds.splice(u, 1);
    }
    const rt = this.crowd.addStroke(def, this.pl, this.groundFn(refY, true));
    if (!rt) return null;
    this.live.push(def);
    if (opts.history !== false) {
      this.undoIds.push(def.id);
      while (this.undoIds.length > Math.max(1, Math.round(CB.undoDepth))) this.undoIds.shift();
      this.redoDefs.length = 0;
    }
    if (!opts.quiet) this.sound.pop(rt.count);
    this.version++;
    this.painted = this.crowd.painted();
    return rt;
  }

  private countOf(rt: StrokeRt): number {
    return rt.count;
  }

  undo(): string {
    const id = this.undoIds.pop();
    if (id === undefined) return 'error: nothing to undo';
    const k = this.live.findIndex((d) => d.id === id);
    if (k < 0) return this.undo();
    const def = this.live[k];
    this.live.splice(k, 1);
    const rt = this.crowd.strokeById(id);
    if (rt) this.crowd.removeStroke(rt, true);
    this.redoDefs.push(def);
    while (this.redoDefs.length > Math.max(1, Math.round(CB.undoDepth))) this.redoDefs.shift();
    this.sound.tick(false);
    this.version++;
    this.painted = this.crowd.painted();
    return `undid a ${def.shape} of ${rt?.count ?? def.n} (${this.painted} painted)`;
  }

  redo(): string {
    const def = this.redoDefs.pop();
    if (!def) return 'error: nothing to redo';
    const rt = this.paint(def, null, { history: false, quiet: true });
    if (rt) this.undoIds.push(def.id);
    this.sound.tick(true);
    return rt ? `redid a ${def.shape} of ${rt.count} (${this.painted} painted)` : 'error: that stroke has no ground here any more';
  }

  clear(fade = true): string {
    const n = this.crowd.painted();
    this.crowd.clearAll(fade);
    this.live.length = 0;
    this.undoIds.length = 0;
    this.redoDefs.length = 0;
    this.version++;
    this.painted = 0;
    return `cleared ${n} painted people`;
  }

  /** Everyone back in formation: every live stroke rebuilt (dominoes stand up again, marchers restart). */
  restore(): string {
    const defs = this.live.slice();
    for (const d of defs) {
      const rt = this.crowd.strokeById(d.id);
      if (rt) this.crowd.removeStroke(rt, false);
    }
    this.live.length = 0;
    let n = 0;
    for (const d of defs) {
      const rt = this.paint(d, null, { history: false, quiet: true });
      if (rt) n += rt.count;
    }
    this.sound.pop(n);
    this.version++;
    return `restored ${defs.length} strokes (${n} people back in place)`;
  }

  /** Push the first (or last) standing domino of the newest domino row: the chain starts. */
  poke(last = false): string {
    const i = this.crowd.firstDomino(-1, last);
    if (i < 0) return 'error: no standing domino row (paint one: crowd line … domino)';
    const p = this.crowd.poseOf(i, _pose);
    const dir = last ? -1 : 1;
    this.crowd.take(i, Math.sin(p.yaw) * 2.6 * dir, 0.4, Math.cos(p.yaw) * 2.6 * dir, SRC_HERO);
    return 'poked the domino row';
  }

  private readonly waveOut = [0];
  /** C04's stadium wave on every painted stroke within 3 km of the camera (`crowd wave`, `people wave`). '' = none. */
  wave(): string {
    const c = this.ctx.engine.camera.position;
    const n = this.crowd.wave(c.x, c.z, 3000, this.waveOut);
    if (!n) return '';
    this.hits.cheerSound(this.crowd.reactAt, Math.min(400, n), 6);
    const k = this.waveOut[0];
    return `${n} painted people do the wave (${k} crowd${k > 1 ? 's' : ''}, there and back)`;
  }

  /** C04 reactions on the painted crowd alone, round a LOCAL point: phones up / cheer / the panic wave. */
  react(kind: 'film' | 'cheer' | 'panic', at: THREE.Vector3): number {
    if (kind === 'film') return this.crowd.filmAt(at.x, at.y, at.z, 4, 600, 0.9, 6, 12);
    if (kind === 'panic') return this.crowd.scareAt(at.x, at.y, at.z, 250, 9);
    const n = this.crowd.cheerAt(at.x, at.z, 0, 3000, 5, 0.35);
    if (n) this.hits.cheerSound(this.crowd.reactAt, Math.min(400, n), 5);
    return n;
  }

  count(): { painted: number; standing: number; down: number; strokes: number; cap: number } {
    const j = this.crowd.json();
    return { painted: j.painted, standing: j.standing, down: j.down, strokes: j.strokes, cap: j.cap };
  }

  /** People a stroke would place with the current settings (the panel's live number). */
  estimate(def: StrokeDef): number {
    if (def.shape === 'text') return textCount(def.word, def.w, def.n);
    const off = this.ctx.origin.offset;
    placeStroke(def, off.x, off.z, this.pl);
    return this.pl.n;
  }

  /** Bookmark lines (G14): every live stroke as an exact `crowd stroke …` command (ABSOLUTE, seeded). */
  serialize(): string {
    if (!this.live.length) return '';
    const r = (v: number) => Math.round(v * 10) / 10;
    const lines = ['crowd clear now'];
    for (const d of this.live) {
      const word = d.shape === 'text' ? ` word ${normalizeWord(d.word, 12).replace(/\s+/g, '_').replace(/♥/g, '<3')}` : '';
      lines.push(
        `crowd stroke ${d.shape} ${d.beh} ${d.look} seed ${d.seed} n ${d.n} w ${r(d.w)} d ${r(d.d)} rot ${Math.round(d.rot * 1000) / 1000} face ${d.face} focus ${r(d.fx)} ${r(d.fz)}${word} pts ${d.pts.map(r).join(' ')}`,
      );
    }
    return lines.join('; ');
  }

  /**
   * `fly jumbo target painted` / `target word` / `target dominoes` / `target column`: the newest painted stroke (of that
   * kind) as a target for the homing autopilot, the director and every command that names a target.
   */
  private wrapTargets(): void {
    const cmds = this.ctx.commands as (ICommands & { __g05?: unknown }) | undefined;
    if (!cmds || typeof cmds.findTarget !== 'function' || cmds.__g05 === cmds.findTarget) return;
    const of = cmds.findTarget.bind(cmds);
    const mine = (words: readonly string[]): CommandTarget | null => {
      try {
        const t = this.target(words);
        if (t) return t;
      } catch {
        /* fall through */
      }
      return of(words);
    };
    cmds.findTarget = mine;
    cmds.__g05 = mine;
  }

  target(words: readonly string[]): CommandTarget | null {
    const w = words.join(' ').toLowerCase().trim();
    const m = /^(?:my |the )?(painted(?: crowd| people)?|crowd brush|word|text|dominoes|dominos|domino(?: row)?|column|march(?:ers)?|marching column)$/.exec(w);
    if (!m) return null;
    const k = m[1];
    const want = /^(word|text)$/.test(k) ? 'text' : /^domino/.test(k) ? 'domino' : /^(column|march|marching)/.test(k) ? 'march' : '';
    const off = this.ctx.origin.offset;
    for (let i = this.crowd.strokes.length - 1; i >= 0; i--) {
      const s = this.crowd.strokes[i];
      if (s.gone) continue;
      if (want === 'text' && s.def.shape !== 'text') continue;
      if ((want === 'domino' || want === 'march') && s.def.beh !== want) continue;
      const name = s.def.shape === 'text' ? `the word ${s.def.word}` : `your painted ${want === 'domino' ? 'domino row' : want === 'march' ? 'column' : 'crowd'}`;
      return { x: (s.x0 + s.x1) / 2 + off.x, z: (s.z0 + s.z1) / 2 + off.z, name };
    }
    return null;
  }

  // ───────────────────────────── domino slow-mo ─────────────────────────────
  private slowPulse(): void {
    // bullet time already on: it is slow enough
    if (this.ctx.features.slowmo?.on) return;
    this.slowT = 0;
  }

  private stepSlow(realDt: number): void {
    if (this.slowT < 0) {
      if (this.slowOn) {
        this.ctx.game.holdTimeScale('crowdbrush', null);
        this.slowOn = false;
      }
      return;
    }
    this.slowT += realDt;
    const D = CB.domino;
    const T = Math.max(0.5, D.slowS);
    let k: number;
    if (this.slowT < 0.25) k = this.slowT / 0.25;
    else if (this.slowT < T - 0.6) k = 1;
    else k = Math.max(0, (T - this.slowT) / 0.6);
    const s = 1 - (1 - D.slowScale) * k;
    this.ctx.game.holdTimeScale('crowdbrush', s);
    this.slowOn = true;
    if (this.slowT >= T) this.slowT = -1;
  }

  json(): Record<string, unknown> {
    const j = this.crowd.json();
    const s = this.settings;
    return {
      ...j,
      open: this.brush.isOpen,
      shape: s.shape,
      behaviour: s.beh,
      look: s.look,
      count: s.count,
      hits: this.hits.hits,
      undo: this.undoIds.length,
      redo: this.redoDefs.length,
    };
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    if (this.slowOn) this.ctx.game.holdTimeScale('crowdbrush', null);
    this.brush.dispose();
    this.hits.dispose();
    this.crowd.dispose();
  }
}

/** The camera's ground direction (yaw). */
export function cameraYaw(ctx: GameContext): number {
  ctx.engine.camera.getWorldDirection(_d);
  return Math.atan2(_d.x, _d.z);
}
