import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { G, groups } from '../../core/Physics';
import { libMaterial } from '../../core/materials';
import type { DestructibleHandle, DamageHit } from '../damage/types';
import type { GlassPaneGroup, PaneDef } from '../glass/types';
import { townsInRect, type TownSite } from '../towns/gen';
import { CRASHLAB } from './config';
import { Geo } from './Geo';

/**
 * T6-N02 · the Crash Lab site: a straight rail on a concrete plinth (a straight grade line over the ground: the
 * W06 flatten modifier is circular and capped, so the fallback of the spec is THE design), timing gates every 100 m,
 * camera booths, the open-sided impact hall (steel frame, checker panels = ONE D01 destructible with 48 parts, glass
 * skylights + the spectators' blast glass through D06), a 60-person stand, a launch ramp. Everything static is one
 * merged vertex-colour mesh in the LAB frame (X = left of the rail, Y = world height, Z = metres along the rail);
 * the group is a top-level scene child (core shifts it), colliders are parentless (core shifts them).
 * The frame is ABSOLUTE (rail start ax / az, heading yaw): local = absolute − origin.offset at use time.
 */

export interface LabFrame {
  ax: number;
  az: number;
  yaw: number;
  /** Rail length to the target face (m). */
  L: number;
  /** Rail top height = a + b · s (world y). */
  a: number;
  b: number;
  hall: boolean;
  portable: boolean;
}

/** Opposing (head-on) rail beyond the face, m. */
export const FAR_RAIL = 420;
/** Hall extent along the rail relative to the face. */
export const HALL_S0 = -15;
export const HALL_S1 = 45;
export const HALL_W = 20;
export const HALL_H = 24;
export const BACK_S = 40;

const C = {
  concrete: 0xc9c2b4, plinth: 0xb9b2a6, rail: 0x6c7078, sleeper: 0x5a4d44, steel: 0x3a3f4a, yellow: 0xf2c230,
  black: 0x1d1e22, white: 0xf4f1ea, floor: 0xd8d2c6, booth: 0x2b3038, lens: 0x0e1116, stand: 0x9aa3b4, seat: 0x5cc8d6,
  ramp: 0x8a8f99, coral: 0xff7a6b,
};

export function groundAbs(ctx: GameContext, ax: number, az: number): number {
  const off = ctx.origin.offset;
  try {
    const g = ctx.world.groundHeightAt(ax - off.x, az - off.z);
    return Number.isFinite(g) ? g : 0;
  } catch {
    return 0;
  }
}

/** Fit the straight grade line: rail ≥ ground + clearance everywhere along [s0, s1]. */
export function fitGrade(ctx: GameContext, f: { ax: number; az: number; yaw: number }, s0: number, s1: number, clear = 0.7): { a: number; b: number; rough: number; water: boolean } {
  const ux = Math.sin(f.yaw), uz = Math.cos(f.yaw);
  const n = Math.max(4, Math.ceil((s1 - s0) / 40));
  const gs: number[] = [];
  let water = false;
  for (let i = 0; i <= n; i++) {
    const s = s0 + ((s1 - s0) * i) / n;
    const ax = f.ax + ux * s, az = f.az + uz * s;
    const g = groundAbs(ctx, ax, az);
    if (g < CONFIG.world.waterLevel + 0.8) water = true;
    gs.push(g);
  }
  const b = (gs[n] - gs[0]) / (s1 - s0);
  let up = -Infinity, rough = 0;
  for (let i = 0; i <= n; i++) {
    const s = s0 + ((s1 - s0) * i) / n;
    const d = gs[i] - (gs[0] + b * (s - s0));
    if (d > up) up = d;
    rough = Math.max(rough, Math.abs(d));
  }
  const a = gs[0] - b * s0 + up + clear;
  return { a, b, rough, water };
}

interface Ranked {
  ax: number;
  az: number;
  yaw: number;
  a: number;
  b: number;
  score: number;
}

/** Town footprint radius (m) around its centre: the layout's square + streets (as the G12 landmarks keep clear). */
function townReach(t: TownSite): number {
  return Math.max(400, t.len * 0.6) + 60;
}

/**
 * Sliced survey of the flattest strip NE of the city (deterministic: ABSOLUTE samples only).
 * Pass 1 fits the grade of every candidate (water / city / quarry out), pass 2 walks them best first and asks S05
 * (`townsInRect`, one candidate per slice: a cold area builds R01 junctions) until one keeps clear of every town.
 */
export class Survey {
  done = false;
  best: LabFrame | null = null;
  /** Towns the chosen strip had to dodge (lab status / notes). */
  dodged = 0;
  private i = 0;
  private readonly cands: { ax: number; az: number; yaw: number }[] = [];
  private readonly ranked: Ranked[] = [];
  private k = 0;
  private readonly towns: TownSite[] = [];
  private fallback: Ranked | null = null;
  private fallbackClear = -Infinity;

  constructor(private ctx: GameContext) {
    const S = CRASHLAB.site;
    const len = S.rail + FAR_RAIL + 20;
    for (let k = 0; k < 5; k++) {
      const r = S.minR + ((S.maxR - S.minR) * (k + 0.5)) / 5;
      for (let j = 0; j < 5; j++) {
        const phi = ((25 + j * 15) * Math.PI) / 180; // bearing from north toward east
        const cx = Math.sin(phi) * r, cz = -Math.cos(phi) * r;
        for (let h = 0; h < 4; h++) {
          const yaw = (h * Math.PI) / 4 + Math.PI / 8;
          // the strip centred on (cx, cz), the hall at the far end
          this.cands.push({ ax: cx - Math.sin(yaw) * len * 0.5, az: cz - Math.cos(yaw) * len * 0.5, yaw });
        }
      }
    }
  }

  /** Evaluate up to n candidates (pass 1) or one town check (pass 2). Returns true when the site is chosen. */
  step(n = 6): boolean {
    if (this.done) return true;
    const S = CRASHLAB.site;
    if (this.i < this.cands.length) {
      for (let k = 0; k < n && this.i < this.cands.length; k++, this.i++) {
        const c = this.cands[this.i];
        const fit = fitGrade(this.ctx, c, -30, S.rail + FAR_RAIL);
        if (fit.water) continue;
        // keep clear of the city and of the Colossus quarry
        const cb = CONFIG.world.cityBounds;
        let bad = false;
        for (let s = 0; s <= S.rail + FAR_RAIL; s += 100) {
          const x = c.ax + Math.sin(c.yaw) * s, z = c.az + Math.cos(c.yaw) * s;
          if (x > cb.minX - 300 && x < cb.maxX + 300 && z > cb.minZ - 300 && z < cb.maxZ + 300) bad = true;
          if ((x - 1900) ** 2 + (z + 950) ** 2 < 450 * 450) bad = true;
        }
        if (bad) continue;
        const score = fit.rough + Math.max(0, Math.abs(fit.b) - S.maxSlope) * 4000;
        this.ranked.push({ ax: c.ax, az: c.az, yaw: c.yaw, a: fit.a, b: fit.b, score });
      }
      if (this.i >= this.cands.length) this.ranked.sort((p, q) => p.score - q.score);
      return false;
    }
    // pass 2: best first, the first one clear of every S05 town wins
    if (this.k < this.ranked.length) {
      const r = this.ranked[this.k++];
      const clear = this.townClearance(r);
      if (clear >= 0) return this.choose(r);
      if (clear > this.fallbackClear) {
        this.fallbackClear = clear;
        this.fallback = r;
      }
      this.dodged++;
      return false;
    }
    // every strip touches a town (or nothing dry and flat at all): the least crowded one, else due east of the city
    if (this.fallback) return this.choose(this.fallback);
    const c = { ax: 2600, az: -1400, yaw: Math.PI / 2 };
    const fit = fitGrade(this.ctx, c, -30, S.rail + FAR_RAIL);
    return this.choose({ ...c, a: fit.a, b: fit.b, score: 0 });
  }

  private choose(r: Ranked): boolean {
    this.best = { ax: r.ax, az: r.az, yaw: r.yaw, L: CRASHLAB.site.rail, a: r.a, b: r.b, hall: true, portable: false };
    this.done = true;
    return true;
  }

  /**
   * Metres between the strip (rail + hall + stand, a capsule ~45 m wide) and the nearest town's footprint: < 0 = it
   * runs through a town. A lattice that is not ready yet = no towns known there (the lab stands).
   */
  private townClearance(r: Ranked): number {
    const S = CRASHLAB.site;
    const s0 = -60, s1 = S.rail + FAR_RAIL + 20;
    const ux = Math.sin(r.yaw), uz = Math.cos(r.yaw);
    const x0 = r.ax + ux * s0, z0 = r.az + uz * s0, x1 = r.ax + ux * s1, z1 = r.az + uz * s1;
    const pad = 900;
    const T = this.towns;
    try {
      townsInRect(Math.min(x0, x1) - pad, Math.min(z0, z1) - pad, Math.max(x0, x1) + pad, Math.max(z0, z1) + pad, T);
    } catch {
      return Infinity;
    }
    let best = Infinity;
    for (const t of T) {
      // distance from the town centre to the strip segment
      const dx = t.ax - r.ax, dz = t.az - r.az;
      const s = Math.min(s1, Math.max(s0, dx * ux + dz * uz));
      const ex = t.ax - (r.ax + ux * s), ez = t.az - (r.az + uz * s);
      const d = Math.sqrt(ex * ex + ez * ez) - townReach(t) - 45;
      if (d < best) best = d;
    }
    T.length = 0;
    return best;
  }
}

const _v = new THREE.Vector3();
const _fw = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _m = new THREE.Matrix4();
const _s1 = new THREE.Vector3(1, 1, 1);
const _sc = new THREE.Vector3(1, 1, 1);

/** Panel layout: 32 on the back wall (8 × 4 of 5 × 6 m), 8 on each side wall (4 × 2). Lab frame, relative to the face. */
interface PanelDef {
  x: number;
  y: number;
  z: number;
  ry: number;
}

export class LabSite {
  readonly group = new THREE.Group();
  private statics: THREE.Mesh | null = null;
  private glow: THREE.Mesh | null = null;
  private panels: THREE.InstancedMesh | null = null;
  private crowd: THREE.InstancedMesh | null = null;
  private colliders: RAPIER.Collider[] = [];
  private panelCols: (RAPIER.Collider | null)[] = [];
  readonly panelDefs: PanelDef[] = [];
  readonly panelDead: Uint8Array;
  private handle: DestructibleHandle | null = null;
  private skylights: GlassPaneGroup | null = null;
  private blastGlass: GlassPaneGroup | null = null;
  panesBroken = 0;
  panelsLost = 0;
  private readonly crowdBase = new Float32Array(60 * 3);
  private crowdRest = true;
  private geos: THREE.BufferGeometry[] = [];

  constructor(private ctx: GameContext, readonly f: LabFrame) {
    this.group.name = 'crashlab';
    this.group.userData.owner = 'crashlab';
    if (f.hall) {
      for (let c = 0; c < 8; c++) for (let r = 0; r < 4; r++) this.panelDefs.push({ x: -HALL_W + 2.5 + c * 5, y: 3 + r * 6, z: BACK_S + 0.15, ry: 0 });
      for (const side of [1, -1]) for (let c = 0; c < 4; c++) for (let r = 0; r < 2; r++) this.panelDefs.push({ x: side * (HALL_W - 0.15), y: 3 + r * 6, z: 22.5 + c * 5, ry: side > 0 ? Math.PI / 2 : -Math.PI / 2 });
    }
    this.panelDead = new Uint8Array(this.panelDefs.length);
  }

  // ── frame helpers ──
  railY(s: number): number {
    return this.f.a + this.f.b * s;
  }
  get pitch(): number {
    return -Math.atan(this.f.b);
  }
  /** Lab (x = left, y = world height, z = s) → LOCAL scene point. */
  toLocal(x: number, y: number, s: number, out: THREE.Vector3): THREE.Vector3 {
    const f = this.f;
    const off = this.ctx.origin.offset;
    const c = Math.cos(f.yaw), sn = Math.sin(f.yaw);
    out.set(f.ax - off.x + c * x + sn * s, y, f.az - off.z - sn * x + c * s);
    return out;
  }
  /** LOCAL → lab s (along the rail) and x (left). */
  toLab(p: THREE.Vector3, out: { s: number; x: number }): { s: number; x: number } {
    const f = this.f;
    const off = this.ctx.origin.offset;
    const dx = p.x + off.x - f.ax, dz = p.z + off.z - f.az;
    const c = Math.cos(f.yaw), sn = Math.sin(f.yaw);
    out.s = dx * sn + dz * c;
    out.x = dx * c - dz * sn;
    return out;
  }
  /** World rotation of the lab frame (yaw + grade pitch). */
  quat(out: THREE.Quaternion, pitch = true): THREE.Quaternion {
    _e.set(pitch ? this.pitch : 0, this.f.yaw, 0, 'YXZ');
    return out.setFromEuler(_e);
  }
  /** Rail direction (LOCAL = ABSOLUTE axes, unit, flat). Shared vector: copy it before calling other site methods. */
  get forward(): THREE.Vector3 {
    return _fw.set(Math.sin(this.f.yaw), 0, Math.cos(this.f.yaw));
  }
  /** ABSOLUTE centre of the hall (or the target). */
  centerAbs(out: { x: number; z: number }): { x: number; z: number } {
    const s = this.f.L + 10;
    out.x = this.f.ax + Math.sin(this.f.yaw) * s;
    out.z = this.f.az + Math.cos(this.f.yaw) * s;
    return out;
  }

  build(): void {
    const ctx = this.ctx;
    const f = this.f;
    const L = f.L;
    const P = this.pitch;
    const g = new Geo();
    const glow = new Geo();
    const ground = (s: number, x = 0) => {
      const c = Math.cos(f.yaw), sn = Math.sin(f.yaw);
      return groundAbs(ctx, f.ax + c * x + sn * s, f.az - sn * x + c * s);
    };
    const sEnd = L + FAR_RAIL;
    // plinth: 20 m segments down to the ground
    for (let s = -2; s < sEnd; s += 20) {
      const sm = s + 10;
      const top = this.railY(sm) - 0.22;
      const low = Math.min(ground(s), ground(s + 10), ground(s + 20)) - 0.8;
      const hy = Math.max(0.3, (top - low) / 2);
      const inHall = f.hall && sm > L + HALL_S0 && sm < L + HALL_S1;
      if (!inHall) g.box(0, top - hy, sm, 1.8, hy, 10.05, C.plinth, P);
    }
    // rails (both sides of the face: the far one carries the head-on sled), sleepers
    for (let s = 0; s < sEnd; s += 100) {
      const len = Math.min(100, sEnd - s);
      const sm = s + len / 2;
      for (const x of [0.75, -0.75]) g.box(x, this.railY(sm) - 0.09, sm, 0.07, 0.09, len / 2, C.rail, P);
    }
    for (let s = 1; s < sEnd; s += 2.2) g.box(0, this.railY(s) - 0.24, s, 1.4, 0.07, 0.15, C.sleeper, P, 0, 0b111111, 1);
    // launch ramp up to the sled deck (s −24 … −1)
    {
      const top = this.railY(0) + CRASHLAB.sled.deck;
      const g0 = ground(-26);
      const len = 23;
      const rise = top - g0;
      const pr = -Math.atan2(rise, len);
      const sm = -1 - len / 2;
      g.box(0, g0 + rise / 2 - 0.2, sm, 1.9, 0.2, Math.sqrt(len * len + rise * rise) / 2, C.ramp, pr);
      for (const x of [2.1, -2.1]) g.box(x, g0 + rise / 2 + 0.3, sm, 0.12, 0.3, len / 2, C.yellow, pr);
      this.addBox(0, g0 + rise / 2 - 0.2, sm, 1.9, 0.2, Math.sqrt(len * len + rise * rise) / 2, pr, 'asphalt');
    }
    // plinth colliders (per 100 m: debris, dummies and a dropped payload land on the track)
    for (let s = 0; s < sEnd; s += 100) {
      const len = Math.min(100, sEnd - s);
      this.addBox(0, this.railY(s + len / 2) - 0.6, s + len / 2, 1.8, 0.6, len / 2, P, 'concrete');
    }
    // timing gates every 100 m (+ the big one 6 m before the face) and camera booths beside them
    for (let s = 100; s < L - 20; s += 100) this.gate(g, glow, s, 4.2, 5.5, 0x9ee0c8);
    this.gate(g, glow, L - 6, 3.6, 6.5, 0xff4a3a);
    for (let s = 200; s < L - 20; s += 200) {
      const x = s % 400 === 0 ? 9 : -9;
      const y = ground(s, x);
      g.box(x, y + 1.5, s, 1.3, 1.5, 1.3, C.booth).box(x - Math.sign(x) * 1.32, y + 2.1, s, 0.02, 0.4, 0.45, C.lens);
    }
    if (f.hall) this.hall(g, glow);
    else {
      // portable: a slab under the target and a scale board
      const y = this.railY(L);
      g.box(0, y - 0.3, L + 10, 14, 0.3, 26, C.floor, P);
      this.addBox(0, y - 0.3, L + 10, 14, 0.3, 26, P, 'concrete');
      for (let i = 0; i < 12; i++) g.box(-6, y + 0.5 + i, L - 4, 0.15, 0.5, 0.1, i % 2 ? C.black : C.white);
    }
    // meshes
    const mat = libMaterial('vc.flat', ctx);
    const geo = g.build();
    this.geos.push(geo);
    const m = new THREE.Mesh(geo, mat);
    m.name = 'crashlab.statics';
    m.castShadow = false;
    m.receiveShadow = true;
    m.frustumCulled = false; // one 1.8 km mesh: its sphere covers the view anyway
    this.statics = m;
    this.group.add(m);
    const gg = glow.build();
    this.geos.push(gg);
    const gm = new THREE.Mesh(gg, libMaterial('emissive.neon'));
    gm.name = 'crashlab.glow';
    gm.frustumCulled = false;
    this.glow = gm;
    this.group.add(gm);
    this.place();
    ctx.engine.scene.add(this.group);
  }

  /** Re-place the group from the ABSOLUTE frame (after build; core shifts it afterwards). */
  place(): void {
    const off = this.ctx.origin.offset;
    this.group.position.set(this.f.ax - off.x, 0, this.f.az - off.z);
    this.group.rotation.set(0, this.f.yaw, 0);
    this.group.updateMatrixWorld(true);
  }

  private gate(g: Geo, glow: Geo, s: number, w: number, h: number, light: number): void {
    const y0 = this.railY(s) - 0.3;
    for (const x of [w, -w]) g.box(x, y0 + h / 2, s, 0.22, h / 2, 0.22, C.steel);
    g.box(0, y0 + h, s, w + 0.22, 0.25, 0.25, C.yellow);
    glow.box(0, y0 + h - 0.3, s, w - 0.3, 0.05, 0.08, light);
    for (const x of [w, -w]) glow.box(x - Math.sign(x) * 0.25, y0 + h * 0.5, s, 0.03, 0.12, 0.12, light);
  }

  private hall(g: Geo, glow: Geo): void {
    const L = this.f.L;
    const P = this.pitch;
    const yF = this.railY(L);
    const s0 = L + HALL_S0, s1 = L + HALL_S1;
    const sm = (s0 + s1) / 2;
    // floor slab (pitched with the grade) down to the ground
    const gmin = Math.min(groundAbs(this.ctx, ...this.absXZ(0, s0)), groundAbs(this.ctx, ...this.absXZ(0, s1)), groundAbs(this.ctx, ...this.absXZ(HALL_W, sm)), groundAbs(this.ctx, ...this.absXZ(-HALL_W, sm)));
    const depth = Math.max(1, this.railY(sm) - gmin + 1.5);
    g.box(0, this.railY(sm) - 0.25 - depth / 2 + 0.25, sm, HALL_W + 4, depth / 2, (s1 - s0) / 2 + 2, C.floor, P);
    this.addBox(0, this.railY(sm) - 0.25, sm, HALL_W + 4, 0.25, (s1 - s0) / 2 + 2, P, 'concrete');
    // floor markings: scale bars along both edges, a yellow impact box
    for (let s = s0; s < L + BACK_S; s += 1) for (const x of [HALL_W - 1, -(HALL_W - 1)]) g.box(x, this.railY(s + 0.5) + 0.01, s + 0.5, 0.4, 0.01, 0.5, Math.floor(s) % 2 ? C.black : C.white, P, 0, 4);
    for (const x of [4, -4]) g.box(x, this.railY(L) + 0.01, L, 0.12, 0.01, 6, C.yellow, P, 0, 4);
    // steel frame: columns, roof trusses, purlins
    for (let s = s0; s <= s1 + 0.1; s += 10) {
      for (const x of [HALL_W, -HALL_W]) g.box(x, yF + HALL_H / 2, s, 0.35, HALL_H / 2, 0.35, C.steel);
      g.box(0, yF + HALL_H, s, HALL_W, 0.5, 0.25, C.steel);
      g.box(0, yF + HALL_H - 1.4, s, HALL_W, 0.12, 0.12, C.steel);
      for (let k = -3; k <= 3; k++) g.box(k * 5.7, yF + HALL_H - 0.7, s, 0.1, 0.7, 0.1, C.steel);
    }
    for (const x of [HALL_W, 0, -HALL_W]) g.box(x, yF + HALL_H + 0.1, sm, 0.25, 0.3, (s1 - s0) / 2, C.steel);
    // vertical scale bars on the front columns + a strip light under each truss
    for (let i = 0; i < 12; i++) for (const x of [HALL_W - 0.4, -(HALL_W - 0.4)]) g.box(x, yF + 0.5 + i, s0 + 0.4, 0.05, 0.5, 0.1, i % 2 ? C.black : C.yellow);
    for (let s = s0 + 5; s < s1; s += 10) glow.box(0, yF + HALL_H - 1.6, s, HALL_W - 2, 0.05, 0.15, 0xfff4e0);
    // camera booths: side (right of the face) and the overhead gantry
    const xb = -CRASHLAB.cam.booth;
    g.box(xb, yF + 1.6, L - 2, 1.4, 1.6, 1.4, C.booth).box(xb + 1.42, yF + 2.1, L - 2, 0.02, 0.45, 0.5, C.lens);
    g.box(xb, yF + 3.3, L - 2, 1.6, 0.1, 1.6, C.yellow);
    g.box(0, yF + CRASHLAB.cam.overheadH, L + 1, HALL_W, 0.35, 0.35, C.yellow).box(0, yF + CRASHLAB.cam.overheadH - 0.9, L + 1, 0.8, 0.55, 0.8, C.booth);
    glow.box(xb + 1.43, yF + 2.75, L - 2, 0.02, 0.06, 0.06, 0xff3030);
    // back wall frame (panels are the instanced destructible)
    g.box(0, yF + HALL_H / 2, L + BACK_S + 0.6, HALL_W, HALL_H / 2, 0.15, C.black, 0, 0, 0b110000);
    // spectator stand outside the right wall + its blast glass
    const xs = -(HALL_W + 9);
    for (let r = 0; r < 5; r++) {
      const y = yF + 0.4 + r * 0.7;
      const bot = gmin - 0.5, top = y - 0.05;
      g.box(xs - r * 1.2, (top + bot) / 2, L + 5, 0.6, (top - bot) / 2, 15, C.stand);
      g.box(xs - r * 1.2 + 0.25, y + 0.15, L + 5, 0.3, 0.12, 14.8, C.seat);
    }
    g.box(xs - 3, yF + 6.5, L + 5, 4, 0.12, 15.5, C.coral);
    for (let s = L - 10; s <= L + 20; s += 10) g.box(xs + 2.3, yF + 2, s, 0.12, 2, 0.12, C.steel);
    // ── the 48 checker panels (instanced) + their colliders + ONE D01 destructible
    this.buildPanels();
    // ── glass: 12 skylights, 3 blast-glass panes in front of the stand
    const glass = this.ctx.glass;
    if (glass) {
      const sky: PaneDef[] = [];
      for (let s = s0 + 5; s < s1; s += 10) {
        for (const x of [HALL_W / 2, -HALL_W / 2]) {
          sky.push({ center: this.toLocal(x, yF + HALL_H + 0.45, s, new THREE.Vector3()), normal: new THREE.Vector3(0, 1, 0), up: this.forward.clone(), w: HALL_W - 1.2, h: 9 });
        }
      }
      this.skylights = glass.registerPanes({ panes: sky, tint: 0xbfe0ff, render: true, owner: 'crashlab', onBreak: () => this.panesBroken++ });
      const right = new THREE.Vector3(-Math.cos(this.f.yaw), 0, Math.sin(this.f.yaw));
      const blast: PaneDef[] = [];
      for (let s = L - 5; s <= L + 15; s += 10) blast.push({ center: this.toLocal(xs + 2.3, yF + 2, s + 0, new THREE.Vector3()), normal: right.clone().negate(), up: new THREE.Vector3(0, 1, 0), w: 9.6, h: 3.8 });
      this.blastGlass = glass.registerPanes({ panes: blast, tint: 0xd8f0ff, render: true, owner: 'crashlab', onBreak: () => this.panesBroken++ });
    }
    // crowd (60, instanced colours)
    this.buildCrowd(xs, yF);
  }

  private absXZ(x: number, s: number): [number, number] {
    const c = Math.cos(this.f.yaw), sn = Math.sin(this.f.yaw);
    return [this.f.ax + c * x + sn * s, this.f.az - sn * x + c * s];
  }

  private buildPanels(): void {
    const g = new Geo();
    // 5 × 6 m, 0.3 thick: dark back box + a 1 m checker on the front (−Z) face
    g.box(0, 0, 0.02, 2.5, 3, 0.13, C.black, 0, 0, 0b011111);
    for (let i = 0; i < 5; i++) for (let j = 0; j < 6; j++) g.quadZ(-2 + i, -2.5 + j, -0.15, 0.5, 0.5, -1, (i + j) % 2 ? C.black : C.yellow);
    const geo = g.build();
    this.geos.push(geo);
    const n = this.panelDefs.length;
    const im = new THREE.InstancedMesh(geo, libMaterial('vc.flat', this.ctx), n);
    im.name = 'crashlab.panels';
    im.frustumCulled = false;
    im.castShadow = true;
    im.receiveShadow = true;
    this.panels = im;
    this.group.add(im);
    this.writePanels();
    // colliders + destructible
    const yF = this.railY(this.f.L);
    const parts = [];
    for (let i = 0; i < n; i++) {
      const p = this.panelDefs[i];
      const s = this.f.L + p.z;
      const side = p.ry !== 0;
      const col = this.addBox(p.x, yF + p.y, s, side ? 0.15 : 2.5, 3, side ? 2.5 : 0.15, 0, 'metal');
      this.panelCols.push(col);
      // D01 parts: offsets in the spec's yawed frame (+Z = along the rail, +X = left)
      parts.push({ offset: new THREE.Vector3(p.x, p.y - HALL_H / 2, p.z - (BACK_S - 10)), half: new THREE.Vector3(side ? 0.3 : 2.5, 3, side ? 2.5 : 0.3), hp: 260, material: 'metal' as const });
    }
    const dmg = this.ctx.damage;
    if (dmg) {
      const center = this.toLocal(0, yF + HALL_H / 2, this.f.L + BACK_S - 10, new THREE.Vector3());
      this.handle = dmg.register({
        kind: 'structure', material: 'metal', center, half: new THREE.Vector3(HALL_W + 1, HALL_H / 2, 13), yaw: this.f.yaw, hp: Infinity, parts,
        resist: { fire: 0.1, shake: 0.4 }, colliders: this.panelCols.filter((c): c is RAPIER.Collider => !!c).map((c) => c.handle), owner: this,
        onHit: () => undefined,
        onPartDestroyed: (_h, part, hit) => this.killPanel(part, hit),
        onRestore: () => this.restorePanels(),
      });
    }
  }

  private writePanels(): void {
    const im = this.panels;
    if (!im) return;
    const yF = this.railY(this.f.L);
    for (let i = 0; i < this.panelDefs.length; i++) {
      const p = this.panelDefs[i];
      _e.set(0, p.ry, 0);
      _q.setFromEuler(_e);
      if (this.panelDead[i]) _m.makeScale(0, 0, 0);
      else _m.compose(_v.set(p.x, yF + p.y, this.f.L + p.z), _q, _s1);
      im.setMatrixAt(i, _m);
    }
    im.instanceMatrix.needsUpdate = true;
  }

  /** A panel torn out: hidden, collider off, a burst of yellow / black sheet debris along the hit. */
  killPanel(i: number, hit: DamageHit | null): void {
    if (i < 0 || i >= this.panelDefs.length || this.panelDead[i]) return;
    this.panelDead[i] = 1;
    this.panelsLost++;
    const c = this.panelCols[i];
    if (c && this.ctx.physics.world.getCollider(c.handle)) c.setEnabled(false);
    this.writePanels();
    const p = this.panelDefs[i];
    const at = this.toLocal(p.x, this.railY(this.f.L) + p.y, this.f.L + p.z, new THREE.Vector3());
    const vel = hit ? hit.dir.clone().multiplyScalar(Math.min(60, 8 + hit.amount * 0.05)) : new THREE.Vector3(0, 4, 0);
    const deb = this.ctx.damage?.debris;
    if (deb) {
      for (let k = 0; k < 4; k++) {
        deb.spawn({
          position: _v.copy(at).set(at.x + (Math.random() - 0.5) * 3, at.y + (Math.random() - 0.5) * 4, at.z + (Math.random() - 0.5) * 3).clone(),
          half: new THREE.Vector3(1.1 + Math.random(), 1.3 + Math.random(), 0.08), shape: 'slab', look: 'paint', color: k % 2 ? C.yellow : C.black,
          velocity: vel.clone().add(new THREE.Vector3((Math.random() - 0.5) * 6, 2 + Math.random() * 4, (Math.random() - 0.5) * 6)),
          angular: new THREE.Vector3((Math.random() - 0.5) * 8, (Math.random() - 0.5) * 8, (Math.random() - 0.5) * 8), mass: 120, settle: 'rubble',
        });
      }
    }
    this.ctx.fx.sparks(at, _v.set(0, 1, 0), 0.8);
  }

  /** Every panel within r (LOCAL) of a point goes (the payload punching through at Mach 1). */
  tearAround(p: THREE.Vector3, r: number, dir: THREE.Vector3): number {
    const yF = this.railY(this.f.L);
    let n = 0;
    for (let i = 0; i < this.panelDefs.length; i++) {
      if (this.panelDead[i]) continue;
      const d = this.panelDefs[i];
      this.toLocal(d.x, yF + d.y, this.f.L + d.z, _v);
      if (_v.distanceToSquared(p) > r * r) continue;
      this.killPanel(i, { dir, amount: 400 } as unknown as DamageHit);
      n++;
    }
    return n;
  }

  restorePanels(): void {
    for (let i = 0; i < this.panelDefs.length; i++) {
      const c = this.panelCols[i];
      if (c && this.ctx.physics.world.getCollider(c.handle)) c.setEnabled(true);
    }
    this.panelDead.fill(0);
    this.writePanels();
  }

  /** Reset: panels, panes, counters. */
  restore(): void {
    this.handle?.restore();
    this.restorePanels();
    this.skylights?.restore();
    this.blastGlass?.restore();
    this.panesBroken = 0;
    this.panelsLost = 0;
  }

  private buildCrowd(xs: number, yF: number): void {
    const g = new Geo();
    g.box(0, 0.55, 0, 0.22, 0.42, 0.15, 0xffffff).box(0, 1.12, 0, 0.13, 0.14, 0.13, 0xffe0c8);
    const geo = g.build();
    this.geos.push(geo);
    const n = 60;
    const im = new THREE.InstancedMesh(geo, libMaterial('ic.flat', this.ctx), n);
    im.name = 'crashlab.crowd';
    im.frustumCulled = false;
    const cols = [0xff7a6b, 0xffb38a, 0x9ee0c8, 0x5cc8d6, 0xb8a6e8, 0xffe39a, 0xfff4e0, 0x8fd0ec];
    const col = new THREE.Color();
    for (let i = 0; i < n; i++) {
      const r = i % 5;
      const k = Math.floor(i / 5);
      _e.set(0, -Math.PI / 2, 0);
      _q.setFromEuler(_e);
      _v.set(xs - r * 1.2 + 0.25, yF + 0.4 + r * 0.7 + 0.25, this.f.L - 9 + k * 2.4 + (r % 2) * 1.1);
      this.crowdBase[i * 3] = _v.x;
      this.crowdBase[i * 3 + 1] = _v.y;
      this.crowdBase[i * 3 + 2] = _v.z;
      _m.compose(_v, _q, _s1);
      im.setMatrixAt(i, _m);
      im.setColorAt(i, col.setHex(cols[(i * 7 + r) % cols.length]));
    }
    im.instanceMatrix.needsUpdate = true;
    if (im.instanceColor) im.instanceColor.needsUpdate = true;
    this.crowd = im;
    this.group.add(im);
  }

  /**
   * The stand reacts: t = real seconds since the hit (< 0 = rest). They duck behind the blast glass for the first
   * 0.9 s of a big one (`duck`), then leap and wave for ~4 s, each with its own rhythm.
   */
  cheer(t: number, duck: boolean): void {
    const im = this.crowd;
    if (!im) return;
    const n = im.count;
    const rest = t < 0 || t > 4.5;
    if (rest && this.crowdRest) return;
    this.crowdRest = rest;
    _e.set(0, -Math.PI / 2, 0);
    _q.setFromEuler(_e);
    for (let i = 0; i < n; i++) {
      const b = this.crowdBase;
      let dy = 0;
      let sy = 1;
      if (!rest) {
        if (duck && t < 0.9) {
          sy = 0.55;
          dy = -0.05;
        } else {
          const ph = ((i * 0.618) % 1) * 6.28;
          const fade = Math.min(1, (4.5 - t) / 1.2);
          dy = Math.max(0, Math.sin(t * (6.5 + (i % 4) * 0.6) + ph)) * 0.5 * fade;
        }
      }
      _m.compose(_v.set(b[i * 3], b[i * 3 + 1] + dy, b[i * 3 + 2]), _q, _sc.set(1, sy, 1));
      im.setMatrixAt(i, _m);
    }
    im.instanceMatrix.needsUpdate = true;
  }

  /** A fixed cuboid collider in the lab frame (lab centre, half extents, pitch). */
  addBox(x: number, y: number, s: number, hx: number, hy: number, hz: number, pitch: number, material: 'concrete' | 'metal' | 'asphalt', list: RAPIER.Collider[] = this.colliders): RAPIER.Collider {
    const w = this.ctx.physics.world;
    this.toLocal(x, y, s, _v);
    _e.set(pitch, this.f.yaw, 0, 'YXZ');
    _q.setFromEuler(_e);
    const d = RAPIER.ColliderDesc.cuboid(hx, hy, hz)
      .setTranslation(_v.x, _v.y, _v.z)
      .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
      .setCollisionGroups(groups(G.WORLD, G.ALL))
      .setFriction(0.9);
    const c = w.createCollider(d);
    this.ctx.physics.tag(c, { kind: material === 'metal' ? 'building' : 'ground', material });
    list.push(c);
    return c;
  }

  dispose(): void {
    for (const c of this.colliders) this.ctx.physics.removeCollider(c);
    this.colliders.length = 0;
    this.panelCols.length = 0;
    this.handle?.unregister();
    this.handle = null;
    this.skylights?.unregister();
    this.blastGlass?.unregister();
    this.skylights = this.blastGlass = null;
    this.group.removeFromParent();
    for (const g of this.geos) g.dispose();
    this.geos.length = 0;
    this.statics = this.glow = null;
    this.panels?.dispose();
    this.crowd?.dispose();
    this.panels = this.crowd = null;
  }
}
