import * as THREE from 'three';
import type { GameContext } from '../../../game/contracts';
import { SHIP_SPECS, SHIPS_CFG } from '../config';
import { NPART } from '../models/material';
import type { ShipTemplate } from '../models/template';
import type { ShipFloat } from '../ShipFloat';
import type { ShipRec, ShipsSystem } from '../Ships';
import type { Flooding } from './Flooding';
import { HullBeam } from './HullBeam';
import { Lifeboats } from './Lifeboats';
import { Crowd } from './People';
import { OilSpill } from './OilSpill';
import { directorTake, splitSetPiece } from './ShipBreakup';
import { ShipDamage } from './ShipDamage';
import { SinkSound } from './sound';
import { Whirlpool } from './Whirlpool';
import { Spill } from '../vs/Spill';
import './events';

const DEG = 180 / Math.PI;
const _p = new THREE.Vector3();
const _w = new THREE.Vector3();
const _x = new THREE.Vector3();
const _v = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);

/** SH03 state of one ship / piece (on ShipRec.sink, created at the first hole / fire / flooding). */
export interface SinkState {
  beam: HullBeam | null;
  beamFor: ShipFloat | null;
  beamT: number;
  /** explosions so far (root z): a beam built later is weakened there too */
  blastZ: number[];
  groanCd: number;
  /** seconds each template part has burned (0 = not burning) */
  burn: Float32Array;
  spreadT: number;
  fireCheckT: number;
  /** oil leak timers per compartment of `oilFl` */
  oilT: Float32Array | null;
  oilFl: Flooding | null;
  /** own blast window: D01's bridge of our own planeExplosion is ignored while > 0 */
  selfT: number;
  engine: boolean;
  /** cargo tank compartments that blew (bits) */
  tanks: number;
  /** lifeboats: 0 none · 1 lowering · 2 away; people over the side */
  boats: number;
  jumped: number;
  jumpT: number;
  abandon: boolean;
  under: boolean;
  /** deg, bow down +: the highest so far, at the split (NaN = none) */
  trimMax: number;
  splitTrim: number;
  age: number;
  /** a piece of a broken hull, seconds since */
  split: boolean;
  splitAge: number;
  /** the torn-off stern falling back: watch its aft end for the slam (s left) */
  slamT: number;
  slamWet: number;
  lit: number;
  blinkT: number;
  blink: number;
  /** SH03-b: the director was asked to film this stern standing up */
  hangShot: boolean;
}

function newState(): SinkState {
  return {
    beam: null, beamFor: null, beamT: 0, blastZ: [], groanCd: 0, burn: new Float32Array(NPART), spreadT: 9, fireCheckT: 0,
    oilT: null, oilFl: null, selfT: 0, engine: false, tanks: 0, boats: 0, jumped: 0, jumpT: 0, abandon: false, under: false,
    trimMax: 0, splitTrim: NaN, age: 0, split: false, splitAge: 0, slamT: 0, slamWet: 1, lit: 1, blinkT: 0, blink: 1,
    hangShot: false,
  };
}

/** Fire neighbours per template part (hull sections either side, what stands on a section, the section under it). */
const NBRS = new WeakMap<ShipTemplate, number[][]>();
function neighbours(tpl: ShipTemplate): number[][] {
  let n = NBRS.get(tpl);
  if (n) return n;
  const hulls = tpl.parts.filter((p) => p.kind === 'hull' || p.kind === 'cargo').sort((a, b) => a.z0 - b.z0);
  n = tpl.parts.map(() => [] as number[]);
  for (let i = 0; i < hulls.length; i++) {
    const h = hulls[i];
    if (i > 0) n[h.index].push(hulls[i - 1].index);
    if (i < hulls.length - 1) n[h.index].push(hulls[i + 1].index);
  }
  for (const p of tpl.parts) {
    if (p.kind === 'hull' || p.kind === 'cargo') continue;
    for (const h of hulls) {
      if (p.z1 < h.z0 || p.z0 > h.z1) continue;
      n[p.index].push(h.index);
      n[h.index].push(p.index);
    }
    // superstructure blocks touching each other
    for (const o of tpl.parts) {
      if (o === p || o.kind === 'hull' || o.kind === 'cargo') continue;
      if (Math.abs(o.boxCenter.z - p.boxCenter.z) < (o.halfExtents.z + p.halfExtents.z) * 1.05 && Math.abs(o.boxCenter.y - p.boxCenter.y) < (o.halfExtents.y + p.halfExtents.y) * 1.2) n[p.index].push(o.index);
    }
  }
  NBRS.set(tpl, n);
  return n;
}

/**
 * SH03 · ships die like ships. Owns the per-ship sinking state and runs every frame (ships feature update):
 *  - the hull beam of intact long hulls (HullBeam, every 0.2 s): groans past 80 % (deep steel groan, creaks, shake,
 *    `shipGroan`), snaps past 100 % (or a flooding hull past `breakTrimDeg` trim: the Titanic moment) → Ships.split;
 *  - fires: one trail per burning section (≤ 6 a ship, 12 in all), spreading to a neighbour every 8–15 s (p 0.4), soot
 *    to 1 over 60 s (windows go dark), put out when the section goes under (steam);
 *  - oil: holed tanker tanks leak burning slicks (OilSpill);
 *  - the hotel lights flicker as she floods, die after the split / when she goes under;
 *  - the torn-off stern falling back slams the sea (splash ring);
 *  - going under: `shipSink`, the roar of air, a whirlpool for big hulls (Whirlpool), the boilers' blast 6–10 s later.
 * ShipDamage turns hits into holes; ShipBreakup stages the split (slow-mo + break camera).
 */
export class SinkSystem {
  readonly dmg: ShipDamage;
  readonly sound: SinkSound;
  readonly whirl: Whirlpool;
  readonly oil: OilSpill;
  readonly boats: Lifeboats;
  readonly crowd: Crowd;
  /** SH03-b / SH05: loose containers (split holds, heeling decks, decks going under) */
  readonly spill: Spill;
  private clock = 0;
  private readonly timers: { t: number; fn: () => void }[] = [];
  readonly counts = { groans: 0, breaks: 0, sunk: 0, whirlpools: 0, fires: 0, slicks: 0, jumpers: 0, boats: 0, boilers: 0, dirTakes: 0 };
  /** the last split: trim at the break, linear momentum error (%) of the pieces vs the hull before */
  lastSplit: { id: string; pieces: string[]; trim: number; momentumErr: number; pBefore: number; pAfter: number } | null = null;
  private perf = -1;

  constructor(private ctx: GameContext, private sys: ShipsSystem) {
    this.sound = new SinkSound(ctx);
    this.whirl = new Whirlpool(ctx);
    this.oil = new OilSpill(ctx);
    this.boats = new Lifeboats(ctx, this.whirl);
    this.crowd = new Crowd(ctx);
    this.spill = new Spill(ctx, sys);
    this.dmg = new ShipDamage(ctx, sys, this);
  }

  init(): void {
    this.perf = this.ctx.perf.id('ships.sink');
    this.dmg.init();
    try {
      this.whirl.init();
    } catch (err) {
      console.warn('[ships] whirlpool init failed', err);
    }
    const mat = this.sys.factory?.cargoMat;
    if (mat) {
      try {
        this.boats.init(mat);
      } catch (err) {
        console.warn('[ships] lifeboats init failed', err);
      }
      try {
        this.spill.init(this.sys.factory!.boxGeo, mat);
      } catch (err) {
        console.warn('[ships] container spill init failed', err);
      }
    }
    this.ctx.events.on('originShift', ({ delta }) => {
      this.whirl.shift(delta.x, delta.z);
      this.boats.shift(delta.x, delta.z);
      this.crowd.shift(delta.x, delta.z);
      this.spill.shift(delta.x, delta.z);
    });
  }

  dispose(): void {
    this.whirl.dispose();
    this.boats.dispose();
    this.crowd.dispose();
    this.spill.dispose();
    this.timers.length = 0;
  }

  /** Fixed step (Ships.fixedUpdate): the loose boxes' buoyancy. */
  fixedUpdate(dt: number): void {
    this.spill.fixedUpdate(dt);
  }

  /** After the physics step (Ships.postStep): the loose boxes' interpolation samples. */
  postStep(): void {
    this.spill.postStep();
  }

  state(r: ShipRec): SinkState {
    return (r.sink ??= newState());
  }

  /** Run fn after s seconds of game time. */
  later(s: number, fn: () => void): void {
    this.timers.push({ t: this.clock + s, fn });
  }

  /** The player's ship or near the camera: shake, and a slow-mo beat for the player's own / very near ones. */
  near(r: ShipRec, at: THREE.Vector3, shake: number, slowS: number): void {
    const ctx = this.ctx;
    const d = ctx.engine.camera.position.distanceTo(at);
    const L = SHIP_SPECS[r.type].L;
    const mine = this.sys.player.rec === r;
    if (mine || d < 900 + L) ctx.cameraRig.shake(Math.min(1, shake * (mine ? 1 : Math.max(0.3, 1 - d / (1200 + L)))), 1.2);
    if (slowS > 0 && (mine || d < 350 + L * 0.5)) ctx.game.slowMo(0.35, slowS);
  }

  /** An explosion at a root z of the ship: the joints within 0.25 B are weakened for good. */
  blastAt(r: ShipRec, z: number, B: number): void {
    const st = this.state(r);
    st.blastZ.push(z);
    st.beam?.blast(z, B);
  }

  /** Set a section burning (trail at its top or at `at`, LOCAL). */
  ignite(r: ShipRec, part: number, at: THREE.Vector3 | null): void {
    const rail = r.rail;
    if (!rail || part < 0 || part >= NPART || !rail.partIdx.includes(part)) return;
    const st = this.state(r);
    if (st.burn[part] > 0) return;
    st.burn[part] = 0.001;
    this.trail(r, part, at);
    const P = rail.tpl.parts[part];
    rail.toWorld(_x.copy(P.boxCenter).setY(P.boxCenter.y + P.halfExtents.y), _w);
    this.ctx.events.emit('shipFire', { shipId: r.id, part: P.name, position: _w });
    this.counts.fires++;
  }

  /** A fire + smoke trail on a burning part (caps: per ship / in all). */
  private trail(r: ShipRec, part: number, at: THREE.Vector3 | null): void {
    const rail = r.rail;
    const fx = this.ctx.fx;
    if (!rail || !fx.attachTrail) return;
    const C = SHIPS_CFG;
    if (r.fires.length >= C.firesPerShip || this.sys.fireCount() >= C.firesMax) return;
    if (r.fires.some((f) => f.part === part)) return;
    const P = rail.visual.parts[part];
    if (!P) return;
    const spec = SHIP_SPECS[r.type];
    const top = P.boxCenter.y + P.halfExtents.y;
    const off = new THREE.Vector3(0, top - P.boxCenter.y, 0);
    if (at) {
      rail.frame(at, _x);
      off.set(
        Math.max(-P.halfExtents.x, Math.min(P.halfExtents.x, _x.x - P.boxCenter.x)),
        Math.min(Math.max(_x.y, rail.tpl.waterlineY + 1), top) - P.boxCenter.y,
        Math.max(-P.halfExtents.z, Math.min(P.halfExtents.z, _x.z - P.boxCenter.z)),
      );
    }
    const k = P.kind === 'hull' || P.kind === 'cargo' ? 0.2 : P.kind === 'funnel' ? 0.1 : 0.15;
    const size = Math.max(2, Math.min(14, spec.B * k));
    try {
      r.fires.push({ h: fx.attachTrail(P.object, off, { fire: 1, smoke: 1, size }), part });
    } catch (err) {
      console.warn('[ships] fire failed', err);
    }
  }

  /** Ships.split → the pieces' states + the set piece. */
  onSplit(a: ShipRec, b: ShipRec, zCut: number, secY: number, at: THREE.Vector3, vel: THREE.Vector3, trim: number, pBefore: number, pAfter: number): void {
    const sa = this.state(a);
    const sb = this.state(b);
    sa.split = sb.split = true;
    sa.splitAge = sb.splitAge = 0;
    sa.splitTrim = sb.splitTrim = trim;
    sa.beam = sb.beam = null;
    sa.beamFor = sb.beamFor = null;
    sa.hangShot = sb.hangShot = false;
    // blast-weakened joints stay weak in the halves (SH03-b: their beams bend on)
    sb.blastZ = sa.blastZ.slice();
    sb.engine = sa.engine;
    sb.tanks = sa.tanks;
    sb.abandon = sa.abandon;
    sb.trimMax = sa.trimMax;
    // the stern half falls back: watch its aft end for the slam
    sa.slamT = 8;
    sa.slamWet = 1;
    // burning parts that left with the bow keep burning there
    const ra = a.rail;
    const rb = b.rail;
    for (let p = 0; p < NPART; p++) {
      if (sa.burn[p] <= 0) continue;
      if (rb?.partIdx.includes(p)) {
        sb.burn[p] = sa.burn[p];
        this.trail(b, p, null);
      }
      if (!ra?.partIdx.includes(p)) sa.burn[p] = 0;
    }
    this.counts.breaks++;
    const err = Math.abs(pAfter - pBefore) / Math.max(1, Math.abs(pBefore)) * 100;
    this.lastSplit = { id: a.id, pieces: [a.id, b.id], trim, momentumErr: err, pBefore, pAfter };
    const cam = this.ctx.engine.camera.position;
    const L = SHIP_SPECS[a.type].L;
    const mine = this.sys.player.rec === a || this.sys.player.rec === b;
    const cinematic = mine || cam.distanceTo(at) < SHIPS_CFG.splitCamReach + L;
    const nth = Math.max(1, this.piecesOf(a) - 1);
    splitSetPiece(this.ctx, { a, b, zCut, secY, at, vel, trim, cinematic, nth }, this.sound);
    // SH05 slice: the bays either side of the tear empty into the gap
    try {
      this.spill.onSplit(a, b, zCut);
    } catch (err) {
      console.warn('[ships] spill failed', err);
    }
  }

  /** Pieces of r's hull still afloat / sinking (an intact hull = 1). */
  piecesOf(r: ShipRec): number {
    const root = r.root || r.id;
    let n = 0;
    for (const x of this.sys.recs) if (!x.dead && (x.root || x.id) === root) n++;
    return n;
  }

  /** Ships.manageFree: a body slid under (its top below the surface). */
  onSunk(r: ShipRec, f: ShipFloat): void {
    const st = this.state(r);
    if (st.under) return;
    st.under = true;
    const C = SHIPS_CFG;
    const spec = SHIP_SPECS[r.type];
    const massT = f.massKg / 1000;
    const lvl = f.surface === f.surface ? f.surface : r.level;
    const at = new THREE.Vector3(f.pos.x, lvl, f.pos.z);
    this.ctx.events.emit('shipSink', { shipId: r.id, position: at, size: f.L, massT });
    this.counts.sunk++;
    this.sound.roar(at, Math.min(1, f.L / 300));
    try {
      this.ctx.fx.splash?.({ position: at, velocity: _v.set(0, 8, 0), size: Math.max(3, spec.B * 0.5) });
    } catch {
      /* fx gone */
    }
    if (massT >= C.whirlMinT) {
      this.whirl.spawn(at, C.whirlR * f.L, C.whirlS, true);
      this.counts.whirlpools++;
    }
    // F03: the director films a big hull going under (an orbit round the whirlpool)
    if (f.L >= 40 && directorTake(this.ctx, 'shipSink', at, f.L, null)) this.counts.dirTakes++;
    // the boilers go 6–10 s after the engine room went under
    let eng = false;
    for (let c = 0; c < f.fl.nc; c++) if (f.fl.engine[c]) eng = true;
    if (eng || !st.split) {
      const p = at.clone();
      const B = spec.B;
      this.later(6 + Math.random() * 4, () => this.boilers(p, B, r.type));
    }
  }

  /** The underwater boiler blast: the sea domes white, steam, a muffled boom; floating things are thrown. */
  private boilers(p: THREE.Vector3, B: number, type: string): void {
    const ctx = this.ctx;
    this.counts.boilers++;
    try {
      ctx.fx.splash?.({ position: p, velocity: _v.set(0, 38, 0), size: Math.max(6, B * 1.1) });
      ctx.fx.splash?.({ position: _w.copy(p).add(_x.set(B * 0.4, 0, -B * 0.3)), velocity: _v.set(0, 24, 0), size: Math.max(4, B * 0.6) });
      ctx.fx.steam?.(p, Math.max(6, B * 0.9));
      ctx.fx.bubbles?.(p, Math.max(6, B * 0.8));
      _w.copy(p).setY(p.y - 6);
      ctx.damage?.apply({ position: _w, radius: Math.max(20, B * 1.2), impulse: 30, kind: 'explosion', source: 'ships.boilers', falloff: 'smooth' });
    } catch {
      /* fx gone */
    }
    this.sound.boom(p, 1);
    const d = ctx.engine.camera.position.distanceTo(p);
    if (d < 1500) ctx.cameraRig.shake(Math.min(0.9, 0.25 + 400 / (d + 400) * 0.6), 1.6);
    void type;
  }

  /** R: whirlpools, slicks (fx.clearAll puts the fires out), lifeboats, the crowd, loose boxes and pending blasts go. */
  clearAll(): void {
    this.whirl.clear();
    this.oil.clear();
    this.boats.clear();
    this.crowd.detach();
    this.spill.clear();
    this.timers.length = 0;
  }

  update(dt: number, alpha = 1): void {
    const ctx = this.ctx;
    this.spill.update(dt, alpha);
    ctx.perf.begin(this.perf);
    this.clock += dt;
    for (let i = this.timers.length - 1; i >= 0; i--) {
      const t = this.timers[i];
      if (t.t > this.clock) continue;
      this.timers.splice(i, 1);
      try {
        t.fn();
      } catch (err) {
        console.warn('[ships] sink timer failed', err);
      }
    }
    this.oil.update(dt);
    this.whirl.update(dt);
    this.boats.update(dt);
    const recs = this.sys.recs;
    let crowdR: ShipRec | null = null;
    let crowdD = Infinity;
    const cam = ctx.engine.camera.position;
    for (let i = 0; i < recs.length; i++) {
      const r = recs[i];
      if (r.dead) continue;
      const rail = r.rail;
      const f = rail?.float ?? null;
      let st = r.sink;
      if (!st) {
        if (!rail || rail.mode !== 'free' || !f || (f.floodFrac < 0.002 && f.holes === 0)) continue;
        st = this.state(r);
      }
      st.age += dt;
      if (st.selfT > 0) st.selfT -= dt;
      if (st.groanCd > 0) st.groanCd -= dt;
      if (st.split) st.splitAge += dt;
      if (!rail) continue;
      this.fires(r, st, dt);
      if (!f || rail.mode !== 'free') continue;
      const trim = -f.pitch * DEG;
      if (trim > st.trimMax) st.trimMax = trim;
      if (this.beamStep(r, st, f, dt, trim)) continue;
      // F03: a stern piece standing up against the sky (its hang) is a director take
      if (f.phase === 3 && !st.hangShot) {
        st.hangShot = true;
        if (directorTake(ctx, 'shipStern', _p.set(f.pos.x, r.level + f.L * 0.25, f.pos.z), f.L, rail.visual.root)) this.counts.dirTakes++;
      }
      this.oilStep(r, st, f, dt);
      this.lights(r, st, f, dt);
      if (st.slamT > 0) this.slam(r, st, f, dt);
      // lifeboats: ABANDON SHIP, 30 % flooded, a heavy list / trim
      const listDeg = f.roll * DEG;
      if (st.boats === 0 && (st.abandon || f.floodFrac >= SHIPS_CFG.boatsAt || Math.abs(listDeg) > 12 || trim > 8 || st.split)) {
        st.boats = this.boats.launch(r) ? 1 : 2;
        if (st.boats === 1) this.counts.boats++;
      }
      // the deck crowd goes to the nearest sinking big ship in view
      if ((f.floodFrac > 0.03 || st.abandon || st.split) && f.under < -2 && SHIP_SPECS[r.type].L >= 60) {
        const d = rail.visual.root.position.distanceTo(cam) - SHIP_SPECS[r.type].L;
        if (d < 900 && d < crowdD) {
          crowdD = d;
          crowdR = r;
        }
      }
    }
    this.crowdStep(dt, crowdR);
    ctx.perf.end(this.perf);
  }

  /** The deck crowd: attach to the chosen ship, run uphill, jump. */
  private crowdStep(dt: number, r: ShipRec | null): void {
    const c = this.crowd;
    if (!r) {
      if (c.rec && (c.rec.dead || !c.rec.rail)) c.detach();
      else if (c.rec) {
        // keep falling people going after she slid under / left the view
        c.update(dt, 0, 0, false);
      }
      return;
    }
    if (c.rec !== r) {
      // a piece of the same hull keeps the crowd it had
      if (!c.rec || (c.rec.root || c.rec.id) !== (r.root || r.id) || c.rec.dead) c.attach(r);
    }
    const st = r.sink;
    const f = r.rail?.float;
    if (!st || !f) return;
    const list = f.roll * DEG;
    const trim = -f.pitch * DEG;
    const jump = Math.abs(list) > SHIPS_CFG.jumpListDeg || st.split || (st.abandon && st.age > 3) || trim > 10;
    const before = c.jumped;
    c.update(dt, list, trim, jump);
    if (c.jumped !== before) {
      st.jumped += c.jumped - before;
      this.counts.jumpers += c.jumped - before;
    }
  }

  /** The hull girder: groans, creaks, the snap. true = it split (the record's rail changed). */
  private beamStep(r: ShipRec, st: SinkState, f: ShipFloat, dt: number, trim: number): boolean {
    const C = SHIPS_CFG;
    const rail = r.rail!;
    if (r.lineage >= C.maxPieces) return false;
    const spec = SHIP_SPECS[r.type];
    const piece = rail.piece;
    if (piece) {
      // SH03-b: a long piece of a hull that breaks into 3 (tankers, box ships) keeps bending: it snaps once more
      if (f.L < C.beamPieceMinL || this.piecesOf(r) >= (C.types?.[r.type]?.breakInto ?? 2)) return false;
    } else if (spec.L < C.beamMinL) return false;
    if (f.floodFrac < 0.003 && f.holes === 0 && !st.engine) return false;
    st.beamT -= dt;
    if (st.beamT > 0) return false;
    const step = C.beamEvery;
    st.beamT = step;
    if (!st.beam || st.beamFor !== f) {
      st.beam = new HullBeam(f, rail.tpl, rail.partIdx, piece ? C.pieceWeak : 1);
      st.beamFor = f;
      for (const z of st.blastZ) st.beam.blast(z, spec.B);
    }
    const beam = st.beam;
    if (!beam.nj) return false;
    if (f.grounded > 0.05) {
      beam.over.fill(0);
      return false;
    }
    let brk = beam.evaluate(f, step, st.burn);
    const k = beam.worstRatio;
    const j = beam.worst;
    if (j >= 0 && k > C.groanAt && st.groanCd <= 0) {
      const kk = Math.max(0, Math.min(1, (k - C.groanAt) / (1 - C.groanAt)));
      rail.toWorld(_x.set(0, rail.tpl.deckY, beam.zj[j]), _w);
      this.ctx.events.emit('shipGroan', { shipId: r.id, position: _w, intensity: kk, length: f.L });
      this.sound.groan(_w, kk);
      this.counts.groans++;
      st.groanCd = 3.2 - 1.8 * kk + Math.random();
      this.near(r, _w, 0.12 + 0.3 * kk, 0);
      try {
        this.ctx.fx.sparks(_w, UP, 0.4 + kk);
      } catch {
        /* fx gone */
      }
    } else if (j >= 0 && k > 0.5 && Math.random() < step * k) {
      rail.toWorld(_x.set((Math.random() - 0.5) * spec.B, rail.tpl.deckY * Math.random(), beam.zj[j]), _w);
      this.sound.creak(_w, k);
    }
    if (piece) {
      // SH03-b: a broken half holds for pieceBreakMinS after its break (the beat between the snaps), then lets go when
      // the girder gives, or anyway near its own middle once it trims past pieceBreakTrimDeg (either end down)
      if (st.splitAge < C.pieceBreakMinS) return false;
      if (brk < 0 && Math.abs(trim) > C.pieceBreakTrimDeg && f.floodFrac > 0.05) {
        const tpl = rail.tpl;
        brk = beam.snapJoint(((f.z[0] + f.z[f.n - 1]) / 2 - tpl.sternZ) / Math.max(1, tpl.bowZ - tpl.sternZ));
      }
    } else if (brk < 0 && trim > C.breakTrimDeg && f.floodFrac > 0.05) {
      // the Titanic moment: a flooding hull past breakTrimDeg lets go at its most loaded joint
      brk = beam.snapJoint();
    }
    if (brk < 0) return false;
    const pieces = this.sys.split(r.id, beam.u[brk]);
    return !!pieces;
  }

  /** Burning sections: soot, spread, drowned fires. */
  private fires(r: ShipRec, st: SinkState, dt: number): void {
    const rail = r.rail!;
    const tpl = rail.tpl;
    const vis = rail.visual;
    const C = SHIPS_CFG;
    let any = -1;
    let nb = 0;
    const np = Math.min(NPART, tpl.parts.length);
    for (let p = 0; p < np; p++) {
      const b = st.burn[p];
      if (b <= 0) continue;
      st.burn[p] = b + dt;
      vis.setCharred(p, Math.min(1, 0.3 + (b + dt) / C.charS));
      nb++;
      if (Math.random() * nb < 1) any = p;
    }
    if (any < 0) return;
    // drowned fires go out (2 Hz)
    st.fireCheckT -= dt;
    if (st.fireCheckT <= 0) {
      st.fireCheckT = 0.5;
      for (let p = 0; p < np; p++) {
        if (st.burn[p] <= 0) continue;
        const P = tpl.parts[p];
        rail.toWorld(_x.copy(P.boxCenter).setY(P.boxCenter.y + P.halfExtents.y * 0.6), _w);
        if (_w.y > r.level - 0.5) continue;
        st.burn[p] = 0;
        for (let i = r.fires.length - 1; i >= 0; i--) {
          if (r.fires[i].part !== p) continue;
          try {
            r.fires[i].h.stop();
          } catch {
            /* gone */
          }
          r.fires.splice(i, 1);
        }
        try {
          _w.y = r.level;
          this.ctx.fx.steam?.(_w, Math.max(2, SHIP_SPECS[r.type].B * 0.2));
        } catch {
          /* fx gone */
        }
      }
    }
    // spread to a neighbour
    st.spreadT -= dt;
    if (st.spreadT > 0) return;
    st.spreadT = C.fireSpreadS * (0.65 + Math.random() * 0.7);
    if (Math.random() >= C.fireSpreadP) return;
    const list = neighbours(tpl)[any];
    if (!list?.length) return;
    const cand = list[(Math.random() * list.length) | 0];
    if (st.burn[cand] > 0 || !rail.partIdx.includes(cand)) return;
    this.ignite(r, cand, null);
  }

  /** Holed tanker tanks leak burning oil (a slick every 4–6 s per tank). */
  private oilStep(r: ShipRec, st: SinkState, f: ShipFloat, dt: number): void {
    const fl = f.fl;
    if (r.type !== 'tanker' || f.under > 2) return;
    if (st.oilFl !== fl || !st.oilT) {
      st.oilFl = fl;
      st.oilT = new Float32Array(fl.nc);
      for (let c = 0; c < fl.nc; c++) st.oilT[c] = Math.random() * 1.5;
    }
    const rail = r.rail!;
    const C = SHIPS_CFG;
    for (let c = 0; c < fl.nc; c++) {
      if (!fl.tank[c] || fl.hole[c] <= 0) continue;
      st.oilT[c] -= dt;
      if (st.oilT[c] > 0) continue;
      st.oilT[c] = C.oilEvery - 1 + Math.random() * 2;
      // just off the holed side, at the water
      rail.toWorld(_x.set(fl.side[c] * (fl.hb[c] + 5 + Math.random() * 8), fl.hy[c], fl.hz[c] + (Math.random() - 0.5) * 20), _p);
      _p.y = r.level;
      if (this.oil.leak(_p, rail.vel, 8 + Math.random() * 12)) this.counts.slicks++;
    }
  }

  /** The hotel lights: flicker as she floods, fail after the split / under water. */
  private lights(r: ShipRec, st: SinkState, f: ShipFloat, dt: number): void {
    if (f.floodFrac < 0.05 && !st.split && st.lit >= 1) return;
    let target = st.split ? Math.max(0, 1 - st.splitAge / 24) : 1 - Math.min(0.55, f.floodFrac * 0.9);
    if (f.under > -1.5) target = 0;
    st.blinkT -= dt;
    if (st.blinkT <= 0) {
      const dying = st.split || f.floodFrac > 0.35;
      st.blinkT = 0.06 + Math.random() * (st.blink < 1 ? 0.12 : dying ? 0.9 : 2.8);
      st.blink = st.blink < 1 ? 1 : Math.random() < (dying ? 0.6 : 0.35) ? 0.08 + Math.random() * 0.25 : 1;
    }
    const lit = target * st.blink;
    if (Math.abs(lit - st.lit) > 0.01) {
      st.lit = lit;
      r.rail!.visual.setLit(lit);
    }
  }

  /** The torn-off stern falls back onto the sea: a splash ring along its aft end + a shake. */
  private slam(r: ShipRec, st: SinkState, f: ShipFloat, dt: number): void {
    st.slamT -= dt;
    const w = f.imm[0];
    if (st.slamWet < 0.15 && w > 0.4 && f.vel.y < 1) {
      st.slamT = 0;
      const rail = r.rail!;
      const spec = SHIP_SPECS[r.type];
      for (let i = 0; i < 5; i++) {
        const u = i / 4 - 0.5;
        rail.toWorld(_x.set(u * spec.B * 1.2, 0, f.z[0] + Math.abs(u) * 10), _p);
        _p.y = r.level;
        try {
          this.ctx.fx.splash?.({ position: _p, velocity: _v.set(0, 9 + Math.random() * 6, 0), size: Math.max(4, spec.B * 0.45) });
        } catch {
          /* fx gone */
        }
      }
      this.sound.boom(_p, 0.5);
      this.near(r, _p, 0.6, 0);
    }
    st.slamWet = Math.min(st.slamWet, w);
  }

  // ─────────────────────────────── actions (keys, phone, commands, god menu) ───────────────────────────────

  /** SCUTTLE: open the bow seacocks. Report ('error: …' on failure). */
  scuttle(r: ShipRec, fast = false): string {
    const spec = SHIP_SPECS[r.type];
    const A = this.dmg.scuttle(r, fast);
    if (A < 0) return 'error: that ship is not ready';
    const mins = (SHIPS_CFG.scuttleS * 6) / Math.max(0.1, SHIPS_CFG.sinkSpeed) / (fast ? 4 : 1) / 60;
    return `🕳️ ${spec.name}: bow seacocks open (${A < 1 ? A.toFixed(2) : Math.round(A)} m²) · she settles by the head · ~${mins < 1 ? '<1' : Math.round(mins)} min at sinkspeed ${SHIPS_CFG.sinkSpeed}`;
  }

  /** SPLIT now: at the most loaded joint (else between the funnels / midships). */
  splitNow(r: ShipRec): string {
    const rail = this.sys.realRail(r);
    if (!rail) return 'error: that ship is not ready';
    const spec = SHIP_SPECS[r.type];
    let u = 0.42;
    const st = r.sink;
    if (st?.beam && st.beam.worst >= 0 && st.beam.worstRatio > 0.3) u = st.beam.u[st.beam.worst];
    else if (rail.piece) {
      const f = rail.float;
      if (f) u = ((f.z[0] + f.z[f.n - 1]) / 2 - rail.tpl.sternZ) / Math.max(1, rail.tpl.bowZ - rail.tpl.sternZ);
    }
    const p = this.sys.split(r.id, u);
    return p ? `💥 ${spec.name} snapped in two: pieces #${p.join(' #')}` : `error: ${spec.name} is too short to snap (or already in ${SHIPS_CFG.maxPieces} pieces)`;
  }

  /** X / `ship explode engine|tanks`. */
  explode(r: ShipRec, what: 'engine' | 'tanks'): string {
    const spec = SHIP_SPECS[r.type];
    if (what === 'tanks') {
      const e = this.dmg.tanks(r);
      return e || `🔥 ${spec.name}: the cargo tanks go up (120 m fireballs): burning oil spreads around her`;
    }
    const e = this.dmg.engineRoom(r);
    return e || `💥 ${spec.name}: the engine room explodes (30 m² below the waterline, the joints there weakened)`;
  }

  /** `ship fire <section>`: set a section burning ('' = the engine-room section). */
  fire(r: ShipRec, section: string): string {
    const rail = this.sys.realRail(r);
    if (!rail) return 'error: that ship is not ready';
    const tpl = rail.tpl;
    const want = section.toLowerCase();
    let part = -1;
    if (want) {
      const U: Record<string, number> = { stern: 0.06, aft: 0.25, mid: 0.5, midships: 0.5, fwd: 0.72, forward: 0.72, bow: 0.93 };
      const byName = tpl.parts.find((p) => p.name.toLowerCase() === want || p.name.toLowerCase().startsWith(want));
      if (byName && rail.partIdx.includes(byName.index)) part = byName.index;
      else if (U[want] !== undefined) part = this.sys.partAt(rail, _x.set(0, tpl.waterlineY + 1, tpl.sternZ + (tpl.bowZ - tpl.sternZ) * U[want]));
    } else part = this.sys.partAt(rail, this.dmg.engineRoot(rail, _x).setY(tpl.waterlineY + 1));
    if (part < 0) return `error: no section "${section}" · ${tpl.parts.filter((p) => rail.partIdx.includes(p.index)).map((p) => p.name).join(' | ')}`;
    if (rail.mode === 'rail') this.sys.cripple(r);
    this.ignite(r, part, null);
    return `🔥 ${SHIP_SPECS[r.type].name}: fire in the ${tpl.parts[part].name} (it spreads to the next sections every 8–15 s)`;
  }

  /** ABANDON SHIP: the general alarm (7 short + 1 long), lifeboats swing out, people go over the side. */
  abandon(r: ShipRec): string {
    const st = this.state(r);
    const spec = SHIP_SPECS[r.type];
    if (st.abandon) return `${spec.name}: already abandoning ship`;
    st.abandon = true;
    this.sys.blow(r, false, 7);
    this.later(7 * 2.0 + 0.5, () => !r.dead && this.sys.blow(r, true, 1));
    this.ctx.events.emit('shipAbandon', { shipId: r.id, jumpers: st.jumped, boats: st.boats });
    return `🛟 ABANDON SHIP on ${spec.name}: the general alarm sounds, lifeboats swing out, people jump`;
  }

  /** SH03 block of the agent state for one ship. */
  info(r: ShipRec): { flooded: number; trim: number; list: number; listSide: string; gm: number; beam: number; pieces: number; sinking: boolean; burning: number; whirlpool: string; splitTrim: number | null; boats: number; jumped: number } | null {
    const f = r.rail?.float;
    const st = r.sink;
    if (!f) return null;
    const pieces = this.piecesOf(r);
    let burning = 0;
    if (st) for (let p = 0; p < NPART; p++) if (st.burn[p] > 0) burning++;
    const wp = this.whirl.nearest(r.rail!.curP);
    const roll = f.roll * DEG;
    return {
      flooded: Math.round(f.floodFrac * 1000) / 10,
      trim: Math.round(-f.pitch * DEG * 10) / 10,
      list: Math.round(Math.abs(roll) * 10) / 10,
      listSide: Math.abs(roll) < 0.5 ? 'upright' : roll < 0 ? 'port' : 'starboard',
      gm: Math.round(f.gmEff * 100) / 100,
      beam: Math.round((st?.beam?.worstRatio ?? 0) * 100),
      pieces,
      sinking: f.floodFrac > 0.02 || f.under > -1,
      burning,
      whirlpool: wp ? `${Math.round(wp.d)} m off (r ${Math.round(wp.R)} m, ${Math.round(wp.t)} s)` : 'none',
      splitTrim: st && st.splitTrim === st.splitTrim ? Math.round(st.splitTrim * 10) / 10 : null,
      boats: this.boats.out,
      jumped: st?.jumped ?? 0,
    };
  }
}
