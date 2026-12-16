import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { TITAN, titanLandmarkCell, titanLandmarkCellKnown, type TitanLandmarkSite } from '../../terrain/titans/gen';
import { bridgeCrest, bridgeRadius, KIND_BRIDGE, KIND_GATE, KIND_STUMP, LANDMARK_KINDS, ROOTGATE, roadY, STUMP, type LandmarkKind } from '../../terrain/titans/landmarks';
import type { DestructibleHandle, DamageHit } from '../damage/types';
import { TITANS } from './config';
import { buildBridge, BRIDGE_DECK } from './lmBridge';
import { buildRootGate } from './lmGate';
import { LandmarkModel, type LmPart, type PartSpec } from './lmModel';
import { buildStump, stumpShape, STUMP_SECTIONS } from './lmStump';
import { Piece, placeWreck, type PieceDef, type PieceHost } from './lmWreck';

/**
 * B16-b · The titan forest's landmarks, live (owned by the titans system): the fallen titan bridge, the hollow stump
 * arena and the Root Gate (pure sites: src/terrain/titans/landmarks.ts + gen.ts `titanLandmarkCell`). The titans'
 * sliced lattice scan reports every landmark in reach (`scanCell`); the nearest ones within `lmNear` get a model built
 * in a sliced job (geometry in steps, then the BatchedMesh, then the colliders: no frame does it all), disposed beyond
 * `lmKeep`. Their ground (gorge, benches, floor, road) is the terrain's (the B16 def); their road ends are R01 spur
 * gates (src/terrain/titans/spurs.ts), so the network leads into each of them.
 */

/** What the landmarks need from the titans system: its big-moment effects. */
export interface LmHost {
  /** A heavy mass hits the ground (LOCAL point): dust, crush, trees, sound, shake, debris. `owner` = the crush's
   * source (a landmark never crushes itself: D01 skips the handle it owns). */
  landShow(pos: THREE.Vector3, size: number, k: number, owner?: unknown): void;
  sfx(kind: 'groan' | 'crack' | 'land', pos: THREE.Vector3, size: number): void;
  dustAt(pos: THREE.Vector3, size: number, up: number): void;
  leafBurst(pos: THREE.Vector3, radius: number, k: number): void;
}

declare module '../../core/events' {
  interface GameEvents {
    /** B16-b: a titan forest landmark breaks (`what`: the bridge's span, a stump wall section, the Root Gate's crown;
     * LOCAL point). */
    'titans.landmark': { key: string; name: string; kind: 'bridge' | 'stump' | 'gate'; what: 'span' | 'section' | 'crown'; position: THREE.Vector3 };
  }
}

export interface LmRec {
  site: TitanLandmarkSite;
  /** Horizontal distance from the focus (m, refreshed 4×/s). */
  d: number;
  model: LandmarkModel | null;
  building: boolean;
  /** Seconds it stays built whatever the distance (teleports, commands). */
  pin: number;
  /** Scan generation that last saw it. */
  seen: number;
  /** D01 (the bridge's span, the stump's 28 wall sections, the Root Gate). */
  handle: DestructibleHandle | null;
}

export const KIND_LABEL: Record<LandmarkKind, string> = { 0: 'Fallen titan bridge', 1: 'Hollow stump arena', 2: 'Root Gate' };
export const KIND_ICON: Record<LandmarkKind, string> = { 0: '🌉', 1: '🏟️', 2: '⛩️' };

/** A kind word → kind ('bridge', 'fallen', 'stump', 'arena', 'hollow', 'gate', 'rootgate', 'root'). */
export function kindOfWord(w: string | undefined): LandmarkKind | -1 {
  if (!w) return -1;
  if (w === 'bridge' || w === 'fallen' || w === 'fall' || w === 'log') return KIND_BRIDGE;
  if (w === 'stump' || w === 'arena' || w === 'hollow' || w === 'bowl') return KIND_STUMP;
  if (w === 'gate' || w === 'rootgate' || w === 'root' || w === 'arch') return KIND_GATE;
  return -1;
}

const _o = new THREE.Vector3();

export class TitanLandmarks {
  readonly recs = new Map<string, LmRec>();
  private material: THREE.Material | null = null;
  private building: LmRec | null = null;
  private nearT = 0;
  private readonly want: LmRec[] = [];

  /** Persistent destruction (until a world restore): landmark key → part name → its rest→final matrix. */
  readonly wrecked = new Map<string, Map<string, number[]>>();
  private readonly pieces: { r: LmRec; piece: Piece }[] = [];
  private slowT = 0;

  constructor(private ctx: GameContext, private host: LmHost) {}

  init(material: THREE.Material): void {
    this.material = material;
  }

  // ─────────────────────────────── scan (inside the titans' sliced scan) ───────────────────────────────
  /** A titan-less lattice cell within the scan: its landmark, if any (true = it cost a fresh biome / water test). */
  scanCell(i: number, j: number, x: number, z: number, reach: number, gen: number): boolean {
    const seed = CONFIG.game.seed;
    const fresh = titanLandmarkCellKnown(i, j, seed) === undefined;
    const L = titanLandmarkCell(i, j, seed);
    if (!L) return fresh;
    const d = Math.hypot(L.ax - x, L.az - z);
    if (d > reach) return fresh;
    let r = this.recs.get(L.key);
    if (!r || r.site !== L) {
      if (r) this.unbuild(r);
      r = { site: L, d, model: null, building: false, pin: 0, seen: gen, handle: null };
      this.recs.set(L.key, r);
    }
    r.d = d;
    r.seen = gen;
    return fresh;
  }

  /** The scan finished: drop what it no longer saw (unless built near you or pinned). */
  endScan(gen: number): void {
    for (const [k, r] of this.recs) {
      if (r.seen === gen || r.pin > 0 || r.model || r.building) continue;
      this.recs.delete(k);
    }
  }

  /** Everything is new (seed / forced biome change, a far teleport out of the forest). */
  clear(): void {
    for (const r of this.recs.values()) this.unbuild(r);
    this.recs.clear();
    this.ctx.tasks.cancel('titans.lm');
    this.building = null;
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  private hidden = false;
  /** G07 flat worlds: nothing stands in the void (models kept, hidden). */
  hide(on: boolean): void {
    if (on === this.hidden) return;
    this.hidden = on;
    for (const r of this.recs.values()) if (r.model) r.model.mesh.visible = !on;
  }

  update(dt: number): void {
    this.hide(false);
    for (const r of this.recs.values()) if (r.pin > 0) r.pin -= dt;
    // pieces coming down
    const P = this.pieces;
    for (let i = P.length - 1; i >= 0; i--) {
      const e = P[i];
      if (!e.r.model || e.r.model !== this.recs.get(e.r.site.key)?.model) {
        P.splice(i, 1);
        continue;
      }
      if (!e.piece.step(dt)) P.splice(i, 1);
    }
    // the slow-mo of a big break close to you (real time)
    if (this.slowT > 0) {
      this.slowT -= this.ctx.engine.realDt ?? dt;
      if (this.slowT <= 0) this.ctx.game.holdTimeScale('titans.lm', null);
    }
    this.nearT -= dt;
    if (this.nearT > 0) return;
    this.nearT = 0.25;
    const f = this.focusAbs();
    const q = this.ctx.quality.level ?? 'medium';
    const near = TITANS.lmNear[q] ?? TITANS.lmNear.medium;
    const keep = near * 1.3;
    const want = this.want;
    want.length = 0;
    for (const r of this.recs.values()) {
      r.d = Math.hypot(r.site.ax - f.x, r.site.az - f.z);
      if (r.model && r.d > keep && r.pin <= 0 && !this.moving(r)) {
        this.unbuild(r);
        continue;
      }
      if (!r.model && !r.building && (r.d < near || r.pin > 0)) want.push(r);
    }
    if (this.building || !want.length || !this.material) return;
    want.sort((a, b) => (b.pin > 0 ? 1 : 0) - (a.pin > 0 ? 1 : 0) || a.d - b.d);
    this.build(want[0], false);
  }

  private readonly fAbs = { x: 0, z: 0 };
  /** Focus (ABSOLUTE x/z, a reused object: read it before the next call). */
  private focusAbs(): { x: number; z: number } {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    this.fAbs.x = f.x + this.ctx.origin.offset.x;
    this.fAbs.z = f.z + this.ctx.origin.offset.z;
    return this.fAbs;
  }

  /** Build a landmark's model (sliced; `now` = drain it this frame: teleports / commands). */
  build(r: LmRec, now: boolean): LandmarkModel | null {
    if (r.model) return r.model;
    if (r.building) {
      if (now) this.ctx.tasks.flush('titans.lm');
      return r.model;
    }
    const mat = this.material;
    if (!mat) return null;
    r.building = true;
    this.building = r;
    const job = this.buildJob(r, mat);
    const step = (): boolean => {
      if (this.recs.get(r.site.key) !== r) {
        job.return(undefined);
        r.building = false;
        if (this.building === r) this.building = null;
        return true;
      }
      const t0 = performance.now();
      for (;;) {
        let done = false;
        try {
          done = !!job.next().done;
        } catch (err) {
          console.error('[titans] landmark build failed', r.site.key, err);
          done = true;
        }
        if (done) {
          r.building = false;
          if (this.building === r) this.building = null;
          return true;
        }
        if (!now && performance.now() - t0 > 1.5) return false;
      }
    };
    if (now) step();
    else this.ctx.tasks.enqueue('titans.lm', step, 1);
    return r.model;
  }

  private *buildJob(r: LmRec, mat: THREE.Material): Generator<void, void, void> {
    const L = r.site;
    const specs: PartSpec[] = L.kind === KIND_BRIDGE ? yield* buildBridge(L) : L.kind === KIND_STUMP ? yield* buildStump(L) : yield* buildRootGate(L);
    yield;
    const o = this.ctx.origin.offset;
    const m = new LandmarkModel(this.ctx, mat, _o.set(L.ax - o.x, L.y0, L.az - o.z), specs, L.key);
    let ok = false;
    try {
      yield;
      // colliders a few parts per step (a stump has ~30 wall hulls); wrecked parts lie where they fell
      const wreck = this.wrecked.get(L.key);
      for (let k = 0; k < m.parts.length; k++) {
        const p = m.parts[k];
        const mat = wreck?.get(p.spec.name);
        if (mat) placeWreck(m, p, mat);
        else m.addColliders(p);
        if (k % 6 === 5) yield;
      }
      r.model = m;
      this.registerDamage(r, m);
      ok = true;
    } finally {
      if (!ok) m.dispose();
    }
  }

  /** Drop a record's model, its D01 handle and its moving pieces. */
  private unbuild(r: LmRec): void {
    r.handle?.unregister();
    r.handle = null;
    for (let i = this.pieces.length - 1; i >= 0; i--) if (this.pieces[i].r === r) this.pieces.splice(i, 1);
    r.model?.dispose();
    r.model = null;
  }

  private moving(r: LmRec): boolean {
    for (const e of this.pieces) if (e.r === r && e.piece.moving) return true;
    return false;
  }

  // ─────────────────────────────── destruction ───────────────────────────────
  private registerDamage(r: LmRec, m: LandmarkModel): void {
    const dmg = this.ctx.damage;
    if (!dmg) return;
    const L = r.site;
    const o = m.mesh.position;
    const wreck = this.wrecked.get(L.key);
    const onHit = (_h: DestructibleHandle, hit: DamageHit) => {
      if (hit.amount < 3000 || Math.random() > 0.35) return;
      this.host.dustAt(hit.point, 20 + Math.min(80, hit.amount * 0.002), 6);
      if (hit.amount > 12000) this.host.sfx('crack', hit.point, 120);
    };
    try {
      if (L.kind === KIND_BRIDGE) {
        if (wreck?.has('spanA')) return;
        const rG = bridgeRadius(L, 0);
        r.handle = dmg.register({
          kind: 'structure', material: 'wood', center: new THREE.Vector3(o.x, o.y - rG, o.z), half: new THREE.Vector3(rG * 1.1, rG * 1.1, L.wg),
          yaw: L.yaw, hp: TITANS.lm.bridgeHp, resist: { impact: TITANS.impactResist, fire: 0.02 }, owner: m, height: rG * 2, minAmount: 5,
          onHit, onDestroyed: () => queueMicrotask(() => this.breakBridge(r)),
          onRestore: () => queueMicrotask(() => this.restoreRec(r)),
        });
      } else if (L.kind === KIND_STUMP) {
        const W = stumpShape(L);
        const parts = [];
        const dTh = (Math.PI * 2) / STUMP_SECTIONS;
        const R = (STUMP.ri + L.ro) / 2;
        for (let c = 0; c < STUMP_SECTIONS; c++) {
          const th = c * dTh;
          const h = W.top(th);
          // offsets in the spec's yawed frame: local x = r (across), z = f (forward)
          parts.push({ offset: new THREE.Vector3(Math.sin(th) * R, h / 2 - L.hw / 2, Math.cos(th) * R), half: new THREE.Vector3(24, h / 2, 24), hp: wreck?.has(`wall${c}`) ? 0 : TITANS.lm.sectionHp, material: 'wood' as const });
        }
        r.handle = dmg.register({
          kind: 'structure', material: 'wood', center: new THREE.Vector3(o.x, o.y + L.hw / 2, o.z), half: new THREE.Vector3(L.ro, L.hw / 2 + 60, L.ro),
          yaw: L.yaw, hp: Infinity, parts, resist: { impact: TITANS.impactResist, fire: 0.02 }, owner: m, height: L.hw, minAmount: 5,
          onHit, onPartDestroyed: (_h, part, hit) => {
            const inside = Math.hypot(hit.input.position.x - o.x, hit.input.position.z - o.z) < STUMP.ri;
            queueMicrotask(() => this.toppleSection(r, part, inside));
          },
          onRestore: () => queueMicrotask(() => this.restoreRec(r)),
        });
      } else {
        if (wreck?.has('archA')) return;
        r.handle = dmg.register({
          kind: 'structure', material: 'wood', center: new THREE.Vector3(o.x, o.y + L.apex / 2, o.z), half: new THREE.Vector3(ROOTGATE.span / 2 + ROOTGATE.rFoot, L.apex / 2 + 10, ROOTGATE.rFoot * 1.4),
          yaw: L.yaw, hp: TITANS.lm.gateHp, resist: { impact: TITANS.impactResist, fire: 0.02 }, owner: m, height: L.apex, minAmount: 5,
          onHit, onDestroyed: () => queueMicrotask(() => this.breakGate(r)),
          onRestore: () => queueMicrotask(() => this.restoreRec(r)),
        });
      }
    } catch {
      r.handle = null;
    }
  }

  /** A record's landmark is broken somewhere (its pieces are moving or lying). */
  wreckedOf(key: string): Map<string, number[]> {
    let w = this.wrecked.get(key);
    if (!w) this.wrecked.set(key, (w = new Map()));
    return w;
  }

  private readonly pieceHost: PieceHost = {
    landed: (piece, pos, size, k) => {
      for (const e of this.pieces) {
        if (e.piece !== piece) continue;
        const w = this.wreckedOf(e.r.site.key);
        for (const p of piece.def.parts) w.set(p.spec.name, piece.matrixArray());
      }
      let owner: unknown = null;
      for (const e of this.pieces) if (e.piece === piece) owner = e.r.model;
      this.host.landShow(pos, size, k, owner);
      this.host.sfx('land', pos, size * 1.5);
      if (k > 0.6) this.ctx.events.emit('bigMoment', { position: pos.clone(), score: 2.2, kind: 'titans.landmark', radius: size * 2 });
    },
  };

  private start(r: LmRec, def: PieceDef): void {
    const m = r.model;
    if (!m) return;
    const piece = new Piece(this.ctx, m, def, this.pieceHost);
    this.pieces.push({ r, piece });
    // remember the parts as wrecked at once (a dispose mid-fall keeps them down: they lie at rest-pose until it
    // lands; `landed` stores the real final pose)
    const w = this.wreckedOf(r.site.key);
    for (const p of def.parts) if (!w.has(p.spec.name)) w.set(p.spec.name, piece.matrixArray());
  }

  /** A big moment near you: slow-mo for a moment, the director's eye. */
  private moment(pos: THREE.Vector3, radius: number, eta: number, kind: string): void {
    const cam = this.ctx.engine.camera.position;
    if (cam.distanceTo(pos) < 700) {
      this.ctx.game.holdTimeScale('titans.lm', 0.4);
      this.slowT = 1.6;
    }
    this.ctx.director?.request({ position: pos.clone(), kind, prefer: 'wide', score: 2.2, radius, predictedAt: eta, duration: 6 });
  }

  private local(L: TitanLandmarkSite, s: number, q: number, y: number, out = new THREE.Vector3()): THREE.Vector3 {
    return out.set(L.fx * s + L.rx * q, y, L.fz * s + L.rz * q);
  }

  /** The bridge's span snaps at the gorge centre: both halves sag about their rims, tear free and crash into the gorge
   * (whatever is on the deck goes down with them). */
  breakBridge(r: LmRec): boolean {
    const m = r.model;
    const L = r.site;
    if (!m || L.kind !== KIND_BRIDGE || this.wrecked.get(L.key)?.has('spanA')) return false;
    r.handle?.unregister();
    r.handle = null;
    const rG = bridgeRadius(L, 0);
    const yAx = -rG;
    for (const side of [-1, 1]) {
      const span = m.part(side < 0 ? 'spanA' : 'spanB'), deck = m.part(side < 0 ? 'deckA' : 'deckB');
      if (!span || !deck) continue;
      const sP = side * (L.wg - 6);
      const rP = bridgeRadius(L, sP);
      const ax = new THREE.Vector3(L.rx, 0, L.rz).multiplyScalar(side < 0 ? 1 : -1);
      this.start(r, {
        name: span.spec.name, parts: [span, deck], pivot: this.local(L, sP, 0, yAx - rP * 0.92), axis: ax, rod: L.wg, theta0: Math.PI / 2,
        om0: 0.02 + Math.random() * 0.02, release: 0.28 + Math.random() * 0.16,
        probes: [this.local(L, 0, 0, yAx - rG), this.local(L, 0, 0, 0), this.local(L, side * L.wg * 0.5, 0, yAx - rG), this.local(L, side * L.wg * 0.25, rG * 0.8, yAx)],
        c0: this.local(L, side * L.wg * 0.5, 0, yAx), size: rG * 2.6,
      });
    }
    const o = m.mesh.position;
    const at = new THREE.Vector3(o.x, o.y - rG * 0.3, o.z);
    this.host.sfx('crack', at, 400);
    this.host.sfx('groan', at, 300);
    this.host.dustAt(at, rG * 1.6, 10);
    this.host.leafBurst(at, 120, 0.5);
    try {
      this.ctx.damage?.debris.burst(at, { count: 14, size: 5, look: 'wood', speed: 26 });
    } catch {
      /* pool full */
    }
    this.moment(at, L.wg * 2, 3, 'titans.bridge');
    this.ctx.events.emit('titans.landmark', { key: L.key, name: L.name, kind: 'bridge', what: 'span', position: at.clone() });
    this.ctx.features.chaos?.news?.(`${L.name}: the fallen titan bridge gives way`, 'BREAKING');
    return true;
  }

  /** A stump wall section topples (outward when the blast came from inside the arena, else inward; the entrance's
   * lintel drops into the tunnel). */
  toppleSection(r: LmRec, c: number, outward: boolean): boolean {
    const m = r.model;
    const L = r.site;
    const part = m?.part(`wall${c}`);
    if (!m || !part || L.kind !== KIND_STUMP || this.wrecked.get(L.key)?.has(part.spec.name)) return false;
    const W = stumpShape(L);
    const dTh = (Math.PI * 2) / STUMP_SECTIONS;
    const th = c * dTh;
    const ex = L.fx * Math.cos(th) + L.rx * Math.sin(th), ez = L.fz * Math.cos(th) + L.rz * Math.sin(th);
    const tx = L.fx * -Math.sin(th) + L.rx * Math.cos(th), tz = L.fz * -Math.sin(th) + L.rz * Math.cos(th);
    const top = W.top(th);
    const roB = W.outer(th, 0), roT = W.outer(th, top);
    const ri = STUMP.ri;
    const probes = [new THREE.Vector3(ex * ri, top, ez * ri), new THREE.Vector3(ex * roT, top, ez * roT), new THREE.Vector3(ex * (ri + roT) / 2, top * 0.55, ez * (ri + roT) / 2)];
    if (c === 0) {
      // the lintel over the entrance drops into the tunnel
      this.start(r, {
        name: part.spec.name, parts: [part], pivot: new THREE.Vector3(), axis: new THREE.Vector3(tx, 0, tz), rod: 1, theta0: 0, om0: 0, release: 0,
        probes: [new THREE.Vector3(ex * ri, STUMP.doorH, ez * ri), new THREE.Vector3(ex * roB, STUMP.doorH, ez * roB)],
        c0: new THREE.Vector3(ex * (ri + roB) / 2, (STUMP.doorH + top) / 2, ez * (ri + roB) / 2), size: 90, drop: true,
      });
    } else {
      const piv = outward ? roB : ri;
      this.start(r, {
        name: part.spec.name, parts: [part], pivot: new THREE.Vector3(ex * piv, 0, ez * piv), axis: new THREE.Vector3(tx, 0, tz).multiplyScalar(outward ? 1 : -1),
        rod: top, theta0: outward ? 0.06 : 0.02, om0: 0.22 + Math.random() * 0.08, release: Infinity, probes,
        c0: new THREE.Vector3(ex * (ri + roB) / 2, top / 2, ez * (ri + roB) / 2), size: Math.max(60, top * 0.7),
      });
    }
    const o = m.mesh.position;
    const at = new THREE.Vector3(o.x + ex * (ri + roB) / 2, o.y + top * 0.3, o.z + ez * (ri + roB) / 2);
    this.host.sfx('crack', at, top * 2);
    this.host.dustAt(at, 40, 8);
    this.moment(at, top * 1.5, 3, 'titans.stump');
    this.ctx.events.emit('titans.landmark', { key: L.key, name: L.name, kind: 'stump', what: 'section', position: at.clone() });
    return true;
  }

  /** The Root Gate snaps at its crown: both halves topple about their feet, across the road. */
  breakGate(r: LmRec): boolean {
    const m = r.model;
    const L = r.site;
    if (!m || L.kind !== KIND_GATE || this.wrecked.get(L.key)?.has('archA')) return false;
    r.handle?.unregister();
    r.handle = null;
    const half = ROOTGATE.span / 2;
    const A = L.apex;
    for (const side of [0, 1]) {
      const part = m.part(side === 0 ? 'archA' : 'archB');
      if (!part) continue;
      const sg = side === 0 ? -1 : 1; // its foot's side (q)
      const ax = new THREE.Vector3(L.fx, 0, L.fz).multiplyScalar(side === 0 ? -1 : 1);
      this.start(r, {
        name: part.spec.name, parts: [part], pivot: this.local(L, 0, sg * half, 0), axis: ax, rod: Math.hypot(half, A),
        theta0: Math.atan2(half * 0.5, A * 0.6), om0: 0.04 + Math.random() * 0.03, release: Infinity,
        probes: [this.local(L, 0, 0, A), this.local(L, 0, sg * half * 0.5, A * 0.86), this.local(L, 0, sg * half * 0.8, A * 0.5)],
        c0: this.local(L, 0, sg * half * 0.5, A * 0.6), size: 140,
      });
    }
    const o = m.mesh.position;
    const at = new THREE.Vector3(o.x, o.y + A, o.z);
    this.host.sfx('crack', at, 300);
    this.host.dustAt(at, 40, 4);
    this.host.leafBurst(at, 60, 0.4);
    try {
      this.ctx.damage?.debris.burst(at, { count: 12, size: 4, look: 'wood', speed: 22 });
    } catch {
      /* pool full */
    }
    this.moment(at, 260, 4, 'titans.rootgate');
    this.ctx.events.emit('titans.landmark', { key: L.key, name: L.name, kind: 'gate', what: 'crown', position: at.clone() });
    this.ctx.features.chaos?.news?.(`${L.name} has fallen across the road`, 'BREAKING');
    return true;
  }

  /** Command / chaos: break the landmark (bridge span, Root Gate crown) or topple `n` stump sections near a point. */
  smash(L: TitanLandmarkSite, n = 3, near?: THREE.Vector3): string {
    const m = this.prepare(L, 60);
    const r = this.recs.get(L.key);
    if (!m || !r) return 'error: it is still loading, try again in a second';
    if (L.kind === KIND_BRIDGE) return this.breakBridge(r) ? 'broken' : 'already down';
    if (L.kind === KIND_GATE) return this.breakGate(r) ? 'broken' : 'already down';
    // the stump: the sections nearest the point (else spread round), alternately out and in
    const o = m.mesh.position;
    const dTh = (Math.PI * 2) / STUMP_SECTIONS;
    const order: number[] = [];
    for (let c = 1; c < STUMP_SECTIONS; c++) order.push(c);
    if (near) {
      const a = Math.atan2((near.x - o.x) * L.rx + (near.z - o.z) * L.rz, (near.x - o.x) * L.fx + (near.z - o.z) * L.fz);
      const da = (c: number) => Math.abs(Math.atan2(Math.sin(c * dTh - a), Math.cos(c * dTh - a)));
      order.sort((x, y) => da(x) - da(y));
    } else order.sort(() => Math.random() - 0.5);
    let k = 0;
    for (const c of order) {
      if (k >= n) break;
      if (this.toppleSection(r, c, k % 2 === 0)) {
        if (r.handle?.partHp) r.handle.partHp[c] = 0;
        k++;
      }
    }
    return k ? `${k} wall section${k > 1 ? 's' : ''} coming down` : 'every section is already down';
  }

  /** Stand a landmark up again (D01 restore / `titans restore`): rebuilt whole on the next update. */
  restoreRec(r: LmRec): void {
    if (!this.wrecked.delete(r.site.key)) return;
    this.unbuild(r);
  }

  /** Every landmark whole again (optionally only within `radius` of a LOCAL point). */
  restoreAll(near: THREE.Vector3 | null = null, radius = Infinity): number {
    let n = 0;
    const o = this.ctx.origin.offset;
    for (const r of this.recs.values()) {
      if (!this.wrecked.has(r.site.key)) continue;
      if (near && Math.hypot(r.site.ax - o.x - near.x, r.site.az - o.z - near.z) > radius + 800) continue;
      this.restoreRec(r);
      n++;
    }
    if (!near) this.wrecked.clear();
    return n;
  }

  /** Is this landmark (partly) broken? */
  isWrecked(key: string): boolean {
    return (this.wrecked.get(key)?.size ?? 0) > 0;
  }

  /** Make sure a landmark's model exists now (teleports, commands). */
  prepare(L: TitanLandmarkSite, pin = 30): LandmarkModel | null {
    let r = this.recs.get(L.key);
    if (!r || r.site !== L) {
      if (r) this.unbuild(r);
      const f = this.focusAbs();
      r = { site: L, d: Math.hypot(L.ax - f.x, L.az - f.z), model: null, building: false, pin: 0, seen: -1, handle: null };
      this.recs.set(L.key, r);
    }
    r.pin = Math.max(r.pin, pin);
    return this.build(r, true);
  }

  // ─────────────────────────────── queries ───────────────────────────────
  /** Known landmarks, nearest first (kind -1 = any). */
  list(kind: LandmarkKind | -1 = -1, n = 12): LmRec[] {
    const f = this.focusAbs();
    const out: LmRec[] = [];
    for (const r of this.recs.values()) {
      if (kind >= 0 && r.site.kind !== kind) continue;
      r.d = Math.hypot(r.site.ax - f.x, r.site.az - f.z);
      out.push(r);
    }
    out.sort((a, b) => a.d - b.d);
    if (out.length > n) out.length = n;
    return out;
  }

  /**
   * The nearest landmark of a kind to an ABSOLUTE point: scanned records first, else a ring search of the titan lattice
   * around it (commands only: may test a few dozen cells).
   */
  nearest(kind: LandmarkKind | -1, x: number, z: number, maxKm = 40): TitanLandmarkSite | null {
    let best: TitanLandmarkSite | null = null;
    let bd = Infinity;
    for (const r of this.recs.values()) {
      if (kind >= 0 && r.site.kind !== kind) continue;
      const d = Math.hypot(r.site.ax - x, r.site.az - z);
      if (d < bd) {
        bd = d;
        best = r.site;
      }
    }
    if (best && bd < 12000) return best;
    const search = (cx: number, cz: number, km: number): TitanLandmarkSite | null => {
      const C = TITAN.cell;
      const seed = CONFIG.game.seed;
      const R = Math.ceil((km * 1000) / C);
      const ci = Math.floor(cx / C), cj = Math.floor(cz / C);
      let b: TitanLandmarkSite | null = null;
      let bdd = Infinity;
      for (let ring = 0; ring <= R; ring++) {
        for (let i = ci - ring; i <= ci + ring; i++)
          for (let j = cj - ring; j <= cj + ring; j++) {
            if (Math.max(Math.abs(i - ci), Math.abs(j - cj)) !== ring) continue;
            const L = titanLandmarkCell(i, j, seed);
            if (!L || (kind >= 0 && L.kind !== kind)) continue;
            const d = Math.hypot(L.ax - cx, L.az - cz);
            if (d < bdd) {
              bdd = d;
              b = L;
            }
          }
        if (b && bdd < (ring - 1) * C) break;
      }
      return b;
    };
    const near = search(x, z, Math.min(maxKm, 40));
    if (near) return near;
    // far from the forest: the nearest titans biome, then around it
    const site = this.ctx.terrain.findBiome?.('titans', x, z);
    return site ? search(site.ax, site.az, maxKm) ?? best : best;
  }

  /**
   * Where a car arrives at a landmark (ABSOLUTE x/z, height y, heading deg 0 = north): bridge = on the deck at the
   * base-side end facing across; stump = on the entrance road facing in; gate = on the road 120 m before the arch.
   */
  carPose(L: TitanLandmarkSite, inside = false): { x: number; y: number; z: number; heading: number } {
    const hd = (dx: number, dz: number) => (((Math.atan2(dx, -dz) * 180) / Math.PI) + 360) % 360;
    if (L.kind === KIND_BRIDGE) {
      const s = -(L.sD - 20);
      return { x: L.ax + L.fx * s, y: bridgeCrest(L, s) + BRIDGE_DECK.lift + 0.7, z: L.az + L.fz * s, heading: hd(L.fx, L.fz) };
    }
    if (L.kind === KIND_STUMP) {
      if (inside) {
        // on the floor by the bowl, facing round it (counter-clockwise): the wall ride
        const th = Math.PI * 0.75, R = STUMP.ri - STUMP.bowl - 18;
        const dx = L.fx * Math.cos(th) + L.rx * Math.sin(th), dz = L.fz * Math.cos(th) + L.rz * Math.sin(th);
        const tx = L.fx * -Math.sin(th) + L.rx * Math.cos(th), tz = L.fz * -Math.sin(th) + L.rz * Math.cos(th);
        return { x: L.ax + dx * R, y: L.y0 + 0.8, z: L.az + dz * R, heading: hd(tx, tz) };
      }
      const s = L.ro + STUMP.keyhole - 60;
      return { x: L.ax + L.fx * s, y: roadY(L) + 0.7, z: L.az + L.fz * s, heading: hd(-L.fx, -L.fz) };
    }
    const s = -(ROOTGATE.road - 20);
    return { x: L.ax + L.fx * s, y: roadY(L) + 0.7, z: L.az + L.fz * s, heading: hd(L.fx, L.fz) };
  }

  /** A viewpoint in the air facing the landmark (ABSOLUTE x/z, AGL, heading). */
  airPose(L: TitanLandmarkSite): { x: number; z: number; agl: number; heading: number } {
    const hd = (dx: number, dz: number) => (((Math.atan2(dx, -dz) * 180) / Math.PI) + 360) % 360;
    // from the side (across r) for the bridge and the gate, from the entrance side for the stump
    const back = L.kind === KIND_STUMP ? 1500 : 1300;
    const ux = L.kind === KIND_STUMP ? L.fx : L.rx, uz = L.kind === KIND_STUMP ? L.fz : L.rz;
    const x = L.ax + ux * back, z = L.az + uz * back;
    const agl = L.kind === KIND_BRIDGE ? 140 : L.kind === KIND_STUMP ? 260 : 220;
    return { x, z, agl, heading: hd(L.ax - x, L.az - z) };
  }

  /** Aim point (ABSOLUTE x/z + height): the span's middle, the arena's centre over its walls, the arch's crown. */
  aim(L: TitanLandmarkSite): { x: number; y: number; z: number } {
    if (L.kind === KIND_BRIDGE) return { x: L.ax, y: L.y0 - L.R0 * 0.4, z: L.az };
    if (L.kind === KIND_STUMP) return { x: L.ax + L.fx * STUMP.ri, y: L.y0 + L.hw * 0.5, z: L.az + L.fz * STUMP.ri };
    return { x: L.ax, y: L.y0 + L.apex * 0.85, z: L.az };
  }

  describe(L: TitanLandmarkSite): string {
    if (L.kind === KIND_BRIDGE) return `a ${Math.round(L.R0 * 0.9)} m-thick fallen trunk spanning a ${Math.round(L.wg * 2)} m gorge ${Math.round(L.dg)} m deep, a road on its spine`;
    if (L.kind === KIND_STUMP) return `a hollow stump ${Math.round(STUMP.ri * 2)} m across inside, walls ${Math.round(L.hw)} m, a wall-ride bowl`;
    return `a ${ROOTGATE.span} m root arch ${Math.round(L.apex)} m high over a forest road`;
  }

  get counts(): Record<string, number> {
    const c: Record<string, number> = { bridge: 0, stump: 0, gate: 0, built: 0 };
    for (const r of this.recs.values()) {
      c[LANDMARK_KINDS[r.site.kind]]++;
      if (r.model) c.built++;
    }
    return c;
  }

  dispose(): void {
    this.clear();
    if (this.slowT > 0) this.ctx.game.holdTimeScale('titans.lm', null);
    this.slowT = 0;
  }
}

