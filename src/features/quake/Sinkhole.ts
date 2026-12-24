import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { sharedMaterial } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { CELL, RAMP } from '../../fx/textures';
import { clamp, fxKit, groundAt, rr } from '../meteors/util';
import { QC } from './config';
import { flatZone } from './Fault';
import type { QuakeSound } from './sound';
import type { SinkPhase } from './types';

/**
 * F13 · sinkholes. 0–1.5 s: a ring of cracks (D04 marks + fx gouges), dust puffs, rumble; 1.5–3 s: the disc sags
 * (a dark void grows, everything inside slides toward the centre); 3 s: the collapse (dust plume, rim slabs thrown
 * out, rim buildings fall, windows burst). Then:
 *  - open terrain with W06 modifiers → a REAL bowl (6 crater cuts over the sag, 0.45 r deep: drive out of it);
 *  - everywhere else (streets, the city, towns) → the FAKE PIT: a black void disc over the ground, and every dynamic
 *    body inside the radius stops colliding with G.WORLD (its filter loses the WORLD bit; the player car through
 *    `vehicle.groundless`), so it drops below the street, where the street itself hides it. Bodies 25 m down go
 *    (disabled where they are; the player: reset). Bodies that leave the radius above the street get the bit back.
 * Centres ABSOLUTE; the void discs are one InstancedMesh (noOriginShift, matrices from ABSOLUTE each frame).
 */

export interface Pit {
  id: number;
  ax: number;
  az: number;
  r: number;
  /** Ground height at the centre when it opened (y never shifts). */
  y0: number;
  depth: number;
  t: number;
  phase: SinkPhase;
  real: boolean;
  sagCuts: number;
  scanT: number;
  swallowed: number;
  playerIn: boolean;
  source: string;
}

/** Swallowed bodies: handle, pit id, state (1 = falling, 2 = gone), first collider slot + count. */
const MAXB = 96;
const MAXC = 256;

const CAND = 96;
const qH = new Float64Array(CAND);
let qN = 0;
const qK = new Float64Array(32);
let qKN = 0;
const qF = new Float64Array(32);
let qFN = 0;
function qVisit(col: RAPIER_T.Collider): boolean {
  const b = col.parent();
  if (b && b.isDynamic()) {
    const h = b.handle;
    for (let i = 0; i < qN; i++) if (qH[i] === h) return true;
    if (qN < CAND) qH[qN++] = h;
  } else if (b && b.isKinematic()) {
    if (qKN < qK.length) qK[qKN++] = col.handle;
  } else if (qFN < qF.length) qF[qFN++] = col.handle;
  return true;
}

const _p = new THREE.Vector3();
const _q = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _imp = { x: 0, y: 0, z: 0 };
const _t = { x: 0, y: 0, z: 0 };
const _m = new THREE.Matrix4();
const _s = new THREE.Vector3();
const _qI = new THREE.Quaternion();
const _hidden = new THREE.Matrix4().makeScale(0, 0, 0);
const _bt = new THREE.Vector3();
const _dir = new THREE.Vector3();

/** The void disc: black core → dark wall → brown lip → transparent jagged edge (RGBA vertex colours, unit radius). */
function voidGeometry(): THREE.BufferGeometry {
  const SEG = 56;
  const rings = [0, 0.78, 1.0, 1.1, 1.3];
  const cols: [number, number, number, number][] = [
    [0, 0, 0, 1],
    [0.004, 0.003, 0.003, 1],
    [0.02, 0.016, 0.013, 1],
    [0.07, 0.055, 0.042, 0.95],
    [0.1, 0.085, 0.07, 0],
  ];
  const pos: number[] = [];
  const col: number[] = [];
  const nrm: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];
  pos.push(0, 0, 0);
  col.push(...cols[0]);
  nrm.push(0, 1, 0);
  uv.push(0.5, 0.5);
  for (let k = 1; k < rings.length; k++) {
    for (let s = 0; s < SEG; s++) {
      const a = (s / SEG) * Math.PI * 2;
      const jag = k >= 3 ? 1 + (Math.random() - 0.5) * 0.14 * k : 1 + (Math.random() - 0.5) * 0.05;
      const r = rings[k] * jag;
      pos.push(Math.sin(a) * r, 0, Math.cos(a) * r);
      col.push(...cols[k]);
      nrm.push(0, 1, 0);
      uv.push(0.5 + Math.sin(a) * 0.5 * rings[k] / 1.3, 0.5 + Math.cos(a) * 0.5 * rings[k] / 1.3);
    }
  }
  for (let s = 0; s < SEG; s++) idx.push(0, 1 + s, 1 + ((s + 1) % SEG));
  for (let k = 1; k < rings.length - 1; k++) {
    const a0 = 1 + (k - 1) * SEG, b0 = 1 + k * SEG;
    for (let s = 0; s < SEG; s++) {
      const s1 = (s + 1) % SEG;
      idx.push(a0 + s, b0 + s, a0 + s1, a0 + s1, b0 + s, b0 + s1);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 4));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  return g;
}

function voidMaterial(): THREE.MeshBasicMaterial {
  return sharedMaterial('quake.void', () => {
    const m = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -8, fog: true });
    m.name = 'quake.void';
    return m;
  });
}

export class SinkSystem {
  readonly pits: Pit[] = [];
  private nextId = 1;
  private mesh: THREE.InstancedMesh | null = null;
  private geo: THREE.BufferGeometry | null = null;
  private ball: RAPIER_T.Ball | null = null;
  private ballR = 0;
  // swallowed bodies
  private bH = new Float64Array(MAXB);
  private bPit = new Float64Array(MAXB);
  private bState = new Uint8Array(MAXB);
  private bC0 = new Uint16Array(MAXB);
  private bCN = new Uint8Array(MAXB);
  private bPl = new Uint8Array(MAXB);
  private bN = 0;
  private cH = new Float64Array(MAXC);
  private cG = new Float64Array(MAXC);
  private cN = 0;
  /** Rim buildings waiting to fall (set name, lot id). */
  readonly rimQueue: { set: string; lot: number }[] = [];

  constructor(private ctx: GameContext, private sound: QuakeSound) {}

  init(): void {
    this.geo = voidGeometry();
    const m = new THREE.InstancedMesh(this.geo, voidMaterial(), QC.sinkhole.max);
    m.name = 'quake.voids';
    m.userData.owner = 'quake';
    m.userData.noOriginShift = true;
    m.frustumCulled = false;
    m.renderOrder = 2;
    for (let i = 0; i < m.count; i++) m.setMatrixAt(i, _hidden);
    m.instanceMatrix.needsUpdate = true;
    m.visible = false;
    this.ctx.engine.scene.add(m);
    this.mesh = m;
    warmMaterials(this.ctx, [{ material: voidMaterial(), instanced: true, geometry: this.geo }]);
  }

  /** Open one at a LOCAL point. −1 = refused (water / no room). */
  open(p: THREE.Vector3, r: number, source: string): number {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    try {
      const w = ctx.terrain?.waterAt(p.x, p.z);
      const g0 = groundAt(ctx, p.x, p.z);
      if (w !== null && w !== undefined && Number.isFinite(w) && w > g0 + 0.3) return -1;
    } catch {
      /* no terrain */
    }
    if (this.pits.length >= QC.sinkhole.max) this.close(this.pits[0]);
    const ax = p.x + o.x, az = p.z + o.z;
    let surf = 'grass';
    try {
      surf = ctx.world.surfaceAt(p.x, p.z);
    } catch {
      /* off the map */
    }
    const paved = surf === 'asphalt' || surf === 'concrete';
    const real = !!ctx.terrain?.addModifier && !flatZone(ax, az) && !paved;
    const pit: Pit = {
      id: this.nextId++,
      ax,
      az,
      r,
      y0: groundAt(ctx, p.x, p.z),
      depth: real ? QC.sinkhole.bowlK * r : QC.sinkhole.depthK * r,
      t: 0,
      phase: 'crack',
      real,
      sagCuts: 0,
      scanT: 0,
      swallowed: 0,
      playerIn: false,
      source,
    };
    this.pits.push(pit);
    this.crackRing(pit);
    _p.set(p.x, pit.y0, p.z);
    ctx.events.emit('sinkhole', { position: _p, radius: r, phase: 'crack' });
    this.sound.tear(_p, clamp(r / 50, 0.3, 1.2));
    ctx.features.traffic?.panic(_p, r * 4 + 60);
    return pit.id;
  }

  private local(pit: Pit, out: THREE.Vector3): THREE.Vector3 {
    const o = this.ctx.origin.offset;
    return out.set(pit.ax - o.x, pit.y0, pit.az - o.z);
  }

  /** 0–1.5 s: the ring of cracks. */
  private crackRing(pit: Pit): void {
    const ctx = this.ctx;
    const c = this.local(pit, _a);
    const n = Math.round(clamp(pit.r / 2.5, 10, 30));
    let a = Math.random() * Math.PI * 2;
    const da = (Math.PI * 2) / n;
    for (let i = 0; i < n; i++) {
      const r0 = pit.r * rr(0.95, 1.08), r1 = pit.r * rr(0.95, 1.08);
      _p.set(c.x + Math.sin(a) * r0, 0, c.z + Math.cos(a) * r0);
      _p.y = groundAt(ctx, _p.x, _p.z) + 0.05;
      _q.set(c.x + Math.sin(a + da) * r1, 0, c.z + Math.cos(a + da) * r1);
      _q.y = groundAt(ctx, _q.x, _q.z) + 0.05;
      ctx.fx.gouge?.(_p, _q, clamp(pit.r * 0.03, 0.4, 1.6));
      if (i % 3 === 0) ctx.craters?.mark(_p, clamp(pit.r * 0.09, 1.2, 4), 'crater', 600);
      // radial cracks toward the centre
      if (i % 4 === 1) {
        _q.lerpVectors(_p, c, rr(0.25, 0.5));
        _q.y = groundAt(ctx, _q.x, _q.z) + 0.05;
        ctx.fx.gouge?.(_p, _q, clamp(pit.r * 0.02, 0.3, 1));
      }
      a += da;
    }
  }

  update(dt: number): void {
    const S = QC.sinkhole;
    let anyVoid = false;
    for (let i = this.pits.length - 1; i >= 0; i--) {
      const pit = this.pits[i];
      const t0 = pit.t;
      pit.t += dt;
      if (pit.phase === 'crack') {
        // dust puffs through the cracks
        if (Math.floor(pit.t * 5) !== Math.floor(t0 * 5)) this.puff(pit, 0.6);
        if (pit.t >= S.sagS) {
          pit.phase = 'sag';
          this.ctx.events.emit('sinkhole', { position: this.local(pit, _a), radius: pit.r, phase: 'sag' });
          this.ctx.cameraRig.shake(clamp(0.1 + pit.r / 150, 0.1, 0.5) * this.near(pit), 1.4);
        }
      }
      if (pit.phase === 'sag') {
        const u = clamp((pit.t - S.sagS) / Math.max(0.1, S.collapseS - S.sagS), 0, 1);
        if (pit.real) {
          // the bowl deepens in 6 cuts
          const want = Math.min(6, Math.floor(u * 6) + 1);
          while (pit.sagCuts < want) {
            pit.sagCuts++;
            this.ctx.terrain?.addModifier?.({ kind: 'crater', ax: pit.ax, az: pit.az, r: pit.r, depth: pit.depth / 6, rim: pit.sagCuts === 6 ? Math.min(3, pit.r * 0.05) : 0, source: 'quake sinkhole' });
          }
        }
        if (Math.floor(pit.t * 4) !== Math.floor(t0 * 4)) this.puff(pit, 1);
        if (pit.t >= S.collapseS) this.collapse(pit);
      }
      if (!pit.real && (pit.phase === 'sag' || pit.phase === 'open')) anyVoid = true;
      if (pit.phase === 'sag' || pit.phase === 'open') {
        pit.scanT -= dt;
        if (pit.scanT <= 0) {
          pit.scanT = S.scanS;
          this.scan(pit);
        }
      }
      if (pit.phase === 'open' && pit.t > S.collapseS + S.life && !pit.playerIn) this.close(pit);
    }
    this.updateVoids(anyVoid);
    this.tickBodies();
  }

  private near(pit: Pit): number {
    const cam = this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    const d = Math.sqrt((cam.x + o.x - pit.ax) ** 2 + (cam.z + o.z - pit.az) ** 2);
    return clamp(1 - d / (300 + pit.r * 8), 0, 1);
  }

  private puff(pit: Pit, k: number): void {
    const ctx = this.ctx;
    const c = this.local(pit, _a);
    const n = Math.round(clamp(pit.r / 10, 2, 6));
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2, r = pit.r * rr(0.85, 1.05);
      _p.set(c.x + Math.sin(a) * r, 0, c.z + Math.cos(a) * r);
      _p.y = groundAt(ctx, _p.x, _p.z) + 0.4;
      ctx.fx.dust(_p, (1.2 + pit.r * 0.03) * k, 0x8a7d6c);
    }
  }

  /** 3 s: the street falls away. */
  private collapse(pit: Pit): void {
    const ctx = this.ctx;
    pit.phase = 'open';
    const c = this.local(pit, _a);
    const big = pit.r >= 25;
    ctx.events.emit('sinkhole', { position: c, radius: pit.r, phase: 'open' });
    ctx.events.emit('bigMoment', { position: c.clone(), score: clamp(1.2 + pit.r / 40, 1.2, 3), kind: 'sinkhole', radius: pit.r });
    this.sound.crunch(c, clamp(pit.r / 40, 0.4, 1.5));
    this.sound.tear(c, clamp(pit.r / 40, 0.4, 1.5));
    ctx.cameraRig.shake(clamp(0.25 + pit.r / 100, 0.25, 0.9) * this.near(pit), 1.6);
    ctx.events.emit('vibrate', { pattern: [60, 40, 140, 40, 220] });
    // what stands inside is crushed / dropped; windows round it burst
    ctx.damage?.apply({ position: c.clone(), radius: pit.r * 1.15, impulse: 2, damage: 900 + pit.r * 40, kind: 'crush', source: 'quake.sinkhole', push: false, falloff: 'none' });
    ctx.glass?.shatterSphere(c, pit.r * 1.5);
    if (pit.real) ctx.craters?.mark(c, pit.r * 0.7, 'dirt', 900);
    // wake what sleeps or freezes there; traffic in the disc turns physical; people are thrown off their feet
    ctx.physicsBudget.thawNear(c.x, c.y, c.z, pit.r * 1.3 + 4, Infinity);
    ctx.features.traffic?.dropCars?.(c, pit.r, 0.4);
    ctx.npcs.knockNearest?.(c, Math.round(clamp(pit.r / 4, 2, 14)), 3.5);
    // rim slabs thrown out (D01 debris pool), grit pouring in (fx), the dust plume
    const D = ctx.damage;
    const q = ctx.quality.isMobile || ctx.quality.level === 'low' ? 0.5 : ctx.quality.level === 'medium' ? 0.75 : 1;
    if (D) {
      const n = Math.round(clamp(pit.r / 3, 4, 16) * q);
      for (let i = 0; i < n; i++) {
        const a = Math.random() * Math.PI * 2, r = pit.r * rr(1.02, 1.15);
        const x = c.x + Math.sin(a) * r, z = c.z + Math.cos(a) * r;
        const s = clamp(pit.r * 0.04, 0.6, 2.4) * rr(0.7, 1.3);
        const up = rr(3, 7) + pit.r * 0.06;
        D.debris.spawn({
          position: new THREE.Vector3(x, groundAt(ctx, x, z) + 0.6 + s * 0.3, z),
          half: new THREE.Vector3(s, s * 0.18, s * rr(0.6, 1)),
          shape: 'slab',
          look: 'concrete',
          color: pit.real ? 0x6e5a44 : 0x4a4d57,
          velocity: new THREE.Vector3(Math.sin(a) * rr(1.5, 4), up, Math.cos(a) * rr(1.5, 4)),
          angular: new THREE.Vector3(rr(-3, 3), rr(-1, 1), rr(-3, 3)),
          mass: 200 * s,
          life: 40,
          collide: 'full',
          settle: 'rubble',
        });
      }
    }
    this.plume(pit, c, big);
    // rim buildings lean in and fall (the system pops one every collapseGap s)
    const cd = ctx.cityDamage;
    if (cd && !pit.real) {
      const seen = new Set<string>();
      cd.forEachSection(c, pit.r * 2.5, (set, lot, s) => {
        const key = set + ':' + lot;
        if (seen.has(key)) return;
        const dx = s.cx - c.x, dz = s.cz - c.z;
        const reach = pit.r + 0.5 * Math.max(s.w, s.d);
        if (dx * dx + dz * dz > reach * reach) return;
        seen.add(key);
        this.rimQueue.push({ set, lot });
      });
    }
    // fixed props in the disc topple in
    this.scan(pit, true);
  }

  /** The dust plume (fx main pool): big+ rise in a column, small ones a puff ring. */
  private plume(pit: Pit, c: THREE.Vector3, big: boolean): void {
    const ctx = this.ctx;
    const kit = fxKit(ctx);
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2;
      _p.set(c.x + Math.sin(a) * pit.r * 0.9, c.y + 0.5, c.z + Math.cos(a) * pit.r * 0.9);
      ctx.fx.dust(_p, 2 + pit.r * 0.06, 0x8a7d6c);
    }
    if (!kit) return;
    const n = Math.round((big ? 46 : 18) * kit.q);
    for (let i = 0; i < n; i++) {
      const s = kit.s.reset();
      const a = Math.random() * Math.PI * 2, r = Math.sqrt(Math.random()) * pit.r;
      s.x = c.x + Math.sin(a) * r;
      s.y = c.y - 1;
      s.z = c.z + Math.cos(a) * r;
      s.delay = Math.random() * (big ? 1.2 : 0.5);
      s.vx = Math.sin(a) * rr(0.5, 2.5);
      s.vy = rr(4, big ? 14 : 7) * clamp(pit.r / 30, 0.5, 1.6);
      s.vz = Math.cos(a) * rr(0.5, 2.5);
      s.air(0.6, kit.wind, 0);
      s.life = rr(5, big ? 14 : 7);
      s.size0 = rr(3, 6) * clamp(pit.r / 30, 0.5, 2);
      s.size1 = s.size0 * rr(3, 5);
      s.rot = rr(0, 6.28);
      s.spin = rr(-0.3, 0.3);
      s.cell = Math.random() < 0.5 ? CELL.BILLOW : CELL.DUST;
      s.ramp = RAMP.DUST;
      s.tint(0.72, 0.64, 0.54, 0.9);
      kit.main.emit(s, kit.time);
    }
  }

  /** Bodies in and round the disc: pull in (sag), swallow (open), topple fixed props (collapse). */
  private scan(pit: Pit, collapse = false): void {
    const ctx = this.ctx;
    const world = ctx.physics.world;
    const c = this.local(pit, _a);
    const R = pit.r + 4;
    if (!this.ball || Math.abs(this.ballR - R) > 0.5) {
      this.ball = new RAPIER.Ball(R);
      this.ballR = R;
    }
    qN = qKN = qFN = 0;
    _t.x = c.x;
    _t.y = c.y;
    _t.z = c.z;
    try {
      world.intersectionsWithShape(_t, _rot, this.ball, qVisit, undefined, groups(G.ALL, G.PROP | G.PARKED | G.PLAYER | G.NPC | G.DEBRIS));
    } catch {
      return;
    }
    const traffic = ctx.features.traffic;
    if (pit.phase === 'open' && qKN) traffic?.dropCars?.(c, pit.r, 0.2);
    else for (let i = 0; i < qKN && i < 6; i++) traffic?.wake(qK[i]);
    if (collapse && ctx.props.topple) {
      for (let i = 0; i < qFN; i++) {
        const tag = ctx.physics.tagOf(qF[i]);
        if (!tag || tag.kind !== 'prop' || tag.id === undefined) continue;
        const col = world.getCollider(qF[i]);
        if (!col) continue;
        const t = col.translation();
        const dx = c.x - t.x, dz = c.z - t.z;
        const d = Math.sqrt(dx * dx + dz * dz) || 1;
        if (d > pit.r + 1) continue;
        _dir.set(dx / d, -0.2, dz / d);
        ctx.props.topple(tag.id, _dir, 3);
      }
    }
    const chassis = ctx.game.mode === 'car' && ctx.vehicle.active ? ctx.vehicle.chassis : null;
    const ch = chassis ? chassis.handle : NaN;
    const sw = pit.phase === 'open' && !pit.real;
    const pull = pit.phase === 'sag' || (pit.phase === 'open' && pit.real && pit.t < QC.sinkhole.collapseS + 2);
    for (let i = 0; i < qN; i++) {
      const b = world.getRigidBody(qH[i]);
      if (!b || !b.isDynamic()) continue;
      const t = b.translation(_bt);
      const dx = c.x - t.x, dz = c.z - t.z;
      const d = Math.sqrt(dx * dx + dz * dz);
      if (d > pit.r) continue;
      const m = b.mass();
      if (pull && d > 0.5) {
        // the floor tilts in: a shove toward the centre, stronger at the rim, a spin to make it swirl
        const k = QC.sinkhole.pull * (0.3 + 0.7 * d / pit.r) * QC.sinkhole.scanS * m;
        _imp.x = (dx / d) * k - (dz / d) * k * 0.25;
        _imp.y = -0.15 * k;
        _imp.z = (dz / d) * k + (dx / d) * k * 0.25;
        b.applyImpulse(_imp, true);
      }
      if (sw && t.y < pit.y0 + 4 && this.indexOf(b.handle) < 0) this.swallow(pit, b, b.handle === ch, dx / (d || 1), dz / (d || 1));
    }
  }

  private indexOf(h: number): number {
    for (let i = 0; i < this.bN; i++) if (this.bH[i] === h) return i;
    return -1;
  }

  private swallow(pit: Pit, b: RAPIER_T.RigidBody, player: boolean, nx: number, nz: number): void {
    if (this.bN >= MAXB || this.bN >= QC.sinkhole.bodiesMax) return;
    const nc = b.numColliders();
    if (!player && this.cN + nc > MAXC) return;
    const i = this.bN++;
    this.bH[i] = b.handle;
    this.bPit[i] = pit.id;
    this.bState[i] = 1;
    this.bC0[i] = this.cN;
    this.bCN[i] = 0;
    this.bPl[i] = player ? 1 : 0;
    if (player) {
      this.ctx.vehicle.groundless?.(true);
      pit.playerIn = true;
      this.ctx.events.emit('vibrate', { pattern: [120, 60, 240] });
    } else {
      for (let k = 0; k < nc && this.cN < MAXC; k++) {
        const col = b.collider(k);
        if (!col) continue;
        const g = col.collisionGroups();
        this.cH[this.cN] = col.handle;
        this.cG[this.cN] = g;
        this.cN++;
        this.bCN[i]++;
        col.setCollisionGroups(g & ~G.WORLD);
      }
    }
    pit.swallowed++;
    // down the spiral
    const v = b.linvel();
    const m = b.mass();
    _imp.x = (nx * 2.5 - nz * 2 - v.x * 0.3) * m;
    _imp.y = -2 * m;
    _imp.z = (nz * 2.5 + nx * 2 - v.z * 0.3) * m;
    b.applyImpulse(_imp, true);
    _imp.x = (Math.random() - 0.5) * m * 1.5;
    _imp.y = 0;
    _imp.z = (Math.random() - 0.5) * m * 1.5;
    b.applyTorqueImpulse(_imp, true);
  }

  /** Swallowed bodies: gone 25 m down, restored if they got out above the street. */
  private tickBodies(): void {
    if (!this.bN) return;
    const ctx = this.ctx;
    const world = ctx.physics.world;
    const o = ctx.origin.offset;
    for (let i = this.bN - 1; i >= 0; i--) {
      if (this.bState[i] !== 1) continue;
      const pit = this.pitById(this.bPit[i]);
      const b = world.getRigidBody(this.bH[i]);
      if (!b || !pit) {
        this.release(i, false);
        continue;
      }
      const t = b.translation(_bt);
      const player = this.bPl[i] === 1;
      if (t.y < pit.y0 - QC.sinkhole.removeDepth) {
        if (player) {
          // gone: the reset gives the car its ground back (vehicle.reset → groundless(false)); the slot goes now
          pit.playerIn = false;
          this.bState[i] = 0;
          this.compact();
          ctx.game.requestReset({ keepScene: true }); // T4 hook (FR-0019)
        } else {
          this.bState[i] = 2;
          try {
            b.setLinvel({ x: 0, y: 0, z: 0 }, false);
            b.setEnabled(false);
          } catch {
            /* body gone */
          }
        }
        continue;
      }
      const dx = t.x + o.x - pit.ax, dz = t.z + o.z - pit.az;
      if (dx * dx + dz * dz > (pit.r + 2) * (pit.r + 2) && t.y > pit.y0 - 1.5) {
        if (player) pit.playerIn = false;
        this.release(i, true);
      }
    }
  }

  private pitById(id: number): Pit | null {
    for (const p of this.pits) if (p.id === id) return p;
    return null;
  }

  /** Give a body its WORLD bit back (and the player car its ground), drop the slot. */
  private release(i: number, restore: boolean): void {
    const world = this.ctx.physics.world;
    if (this.bPl[i]) this.ctx.vehicle.groundless?.(false);
    if (restore || this.bState[i] === 1) {
      for (let k = 0; k < this.bCN[i]; k++) {
        const c = world.getCollider(this.cH[this.bC0[i] + k]);
        if (c) c.setCollisionGroups(this.cG[this.bC0[i] + k]);
      }
    }
    this.bState[i] = 0;
    this.compact();
  }

  /** Drop finished slots (keeps the collider pool contiguous). */
  private compact(): void {
    let w = 0, cw = 0;
    for (let i = 0; i < this.bN; i++) {
      if (this.bState[i] === 0) continue;
      const c0 = this.bC0[i], cn = this.bCN[i];
      for (let k = 0; k < cn; k++) {
        this.cH[cw + k] = this.cH[c0 + k];
        this.cG[cw + k] = this.cG[c0 + k];
      }
      this.bH[w] = this.bH[i];
      this.bPit[w] = this.bPit[i];
      this.bState[w] = this.bState[i];
      this.bPl[w] = this.bPl[i];
      this.bC0[w] = cw;
      this.bCN[w] = cn;
      cw += cn;
      w++;
    }
    this.bN = w;
    this.cN = cw;
  }

  private updateVoids(any: boolean): void {
    const m = this.mesh;
    if (!m) return;
    m.visible = any;
    if (!any) return;
    const o = this.ctx.origin.offset;
    const S = QC.sinkhole;
    for (let i = 0; i < m.count; i++) {
      const pit = this.pits[i];
      if (!pit || pit.real || (pit.phase !== 'sag' && pit.phase !== 'open')) {
        m.setMatrixAt(i, _hidden);
        continue;
      }
      // the void grows while the floor sags, snaps open at the collapse
      const u = pit.phase === 'open' ? 1 : 0.15 + 0.55 * clamp((pit.t - S.sagS) / Math.max(0.1, S.collapseS - S.sagS), 0, 1);
      const r = pit.r * u;
      _s.set(r, 1, r);
      _m.compose(_b.set(pit.ax - o.x, pit.y0 + 0.1, pit.az - o.z), _qI, _s);
      m.setMatrixAt(i, _m);
    }
    m.instanceMatrix.needsUpdate = true;
  }

  /** Close a pit: its swallowed bodies come back up on the street (released), the void goes. */
  close(pit: Pit): void {
    const idx = this.pits.indexOf(pit);
    if (idx < 0) return;
    const world = this.ctx.physics.world;
    for (let i = this.bN - 1; i >= 0; i--) {
      if (this.bPit[i] !== pit.id || this.bState[i] === 0) continue;
      const b = world.getRigidBody(this.bH[i]);
      if (b && !this.bPl[i]) {
        try {
          const t = b.translation(_bt);
          const g = groundAt(this.ctx, t.x, t.z);
          b.setEnabled(true);
          b.setTranslation({ x: t.x, y: g + 1.5, z: t.z }, true);
          b.setLinvel({ x: 0, y: 0, z: 0 }, true);
        } catch {
          /* body gone */
        }
      }
      this.release(i, true);
    }
    pit.phase = 'closed';
    pit.playerIn = false;
    this.pits.splice(idx, 1);
  }

  clear(): number {
    const n = this.pits.length;
    while (this.pits.length) this.close(this.pits[0]);
    this.rimQueue.length = 0;
    return n;
  }

  /** The player car after a reset: never respawn inside an open fake pit. LOCAL point or null. */
  escapePoint(x: number, z: number, out: THREE.Vector3): THREE.Vector3 | null {
    const o = this.ctx.origin.offset;
    for (const pit of this.pits) {
      if (pit.real || pit.phase === 'crack') continue;
      const dx = x + o.x - pit.ax, dz = z + o.z - pit.az;
      const d = Math.sqrt(dx * dx + dz * dz);
      if (d > pit.r + 3) continue;
      const nx = d > 0.1 ? dx / d : 1, nz = d > 0.1 ? dz / d : 0;
      out.set(pit.ax - o.x + nx * (pit.r + 10), 0, pit.az - o.z + nz * (pit.r + 10));
      out.y = groundAt(this.ctx, out.x, out.z) + 0.6;
      return out;
    }
    return null;
  }

  dispose(): void {
    this.clear();
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.dispose();
    }
    this.geo?.dispose();
    this.mesh = null;
    this.geo = null;
  }
}
