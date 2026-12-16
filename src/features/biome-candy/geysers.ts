import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { SODA } from '../../terrain/candy/kit';
import { Acc, lathe } from '../../terrain/models/candyGeo';
import { CC } from './config';
import { SODA_ERUPT_SLOTS, type SodaLake, type SodaLakes } from './soda';
import type { CandySound } from './sound';

/**
 * B18 · soda geysers. Anything that falls into a soda lake (a car, a bomb, a plane: O01 `waterEntry`) or a blast on it
 * sets the lake off: 5–12 foam columns 80–200 m high burst across it over ~1.5 s and stand for the 8 s eruption
 * (rise in 0.5 s, churn, collapse into a falling skirt), each crowned with `fx.splash` bursts, the lake surface boils
 * (soda.ts `uErupt`), and every body within 15 m of a column during its first 2 s is thrown up at 25–40 m/s (boats,
 * cars, planes). Columns: ONE InstancedMesh (≤ 24, a lathe with a foam crown; streaks scroll up in the shader),
 * positions ABSOLUTE (made LOCAL every frame: the mesh is `noOriginShift` at the origin). Cooldown 45 s per lake for the
 * automatic triggers.
 */

const MAXC = 24;
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _y = new THREE.Vector3(0, 1, 0);
const _c = new THREE.Color();
const _imp = { x: 0, y: 0, z: 0 };
const _bt = { x: 0, y: 0, z: 0 };
const _lv = { x: 0, y: 0, z: 0 };
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _bp = { x: 0, y: 0, z: 0 };

interface Column {
  on: boolean;
  /** ABSOLUTE base x / z, water level. */
  ax: number;
  az: number;
  y0: number;
  H: number;
  r: number;
  /** Age (s; negative = waiting for its start). */
  t: number;
  life: number;
  push: number;
  seed: number;
  splashT: number;
  slot: number;
  flavour: number;
}

interface Eruption {
  lake: SodaLake | null;
  t: number;
}

// the query visitor (module level: no closure per scan)
const QCAP = 48;
const qBody: number[] = new Array(QCAP).fill(-1);
let qN = 0;
const qWake: number[] = new Array(8).fill(-1);
let qWakeN = 0;
function qVisit(col: RAPIER_T.Collider): boolean {
  const b = col.parent();
  if (!b) return true;
  if (b.isDynamic()) {
    const h = b.handle;
    for (let i = 0; i < qN; i++) if (qBody[i] === h) return true;
    if (qN < QCAP) qBody[qN++] = h;
  } else if (b.isKinematic() && qWakeN < 8) qWake[qWakeN++] = col.handle;
  return true;
}

export class Geysers {
  readonly mesh: THREE.InstancedMesh;
  private readonly mat: THREE.MeshStandardMaterial;
  private cols: Column[] = [];
  private erupts: Eruption[] = [];
  private ball: RAPIER_T.Ball | null = null;
  stats = { eruptions: 0, columns: 0, launched: 0 };

  constructor(
    private ctx: GameContext,
    private soda: SodaLakes,
    private sound: CandySound,
  ) {
    for (let i = 0; i < MAXC; i++) this.cols.push({ on: false, ax: 0, az: 0, y0: 0, H: 1, r: 1, t: 0, life: 1, push: 30, seed: 0, splashT: 0, slot: -1, flavour: 0 });
    for (let i = 0; i < SODA_ERUPT_SLOTS; i++) this.erupts.push({ lake: null, t: 0 });
    // the column: a slightly waisted shaft, a churning crown on top, a skirt at the foot (unit height, unit radius)
    const acc = new Acc();
    const white = new THREE.Color(1, 1, 1);
    const cream = new THREE.Color(0.92, 0.9, 0.88);
    lathe(acc, [1.6, -0.02, 1.15, 0.03, 0.95, 0.15, 0.82, 0.45, 0.86, 0.75, 1.05, 0.88, 1.45, 0.93, 1.25, 0.99, 0.8, 1.04, 0.3, 1.07, 0, 1.08], 14, (y01, a01) => ((Math.floor(y01 * 12) + Math.floor(a01 * 7)) % 3 === 0 ? cream : white));
    const geo = acc.geometry();
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.75, metalness: 0, transparent: false });
    mat.name = 'candy.geyser';
    mat.onBeforeCompile = (sh) => {
      sh.uniforms.uTime = GLOBAL_UNIFORMS.uTime;
      sh.uniforms.uNight = GLOBAL_UNIFORMS.uNight;
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vGeyP;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvGeyP = position;');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform float uTime;\nuniform float uNight;\nvarying vec3 vGeyP;')
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
{
  float a = atan(vGeyP.z, vGeyP.x);
  float s = sin(a * 7.0 + vGeyP.y * 23.0 - uTime * 14.0) * 0.5 + 0.5;
  float s2 = sin(a * 13.0 - vGeyP.y * 41.0 - uTime * 19.0) * 0.5 + 0.5;
  diffuseColor.rgb *= 0.8 + 0.2 * s * s2;
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(1.0), smoothstep(0.82, 1.05, vGeyP.y) * 0.6);
}`,
        )
        .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += diffuseColor.rgb * (0.12 + 0.25 * uNight);');
    };
    mat.customProgramCacheKey = () => 'candy-geyser-v1';
    this.mat = mat;
    this.mesh = new THREE.InstancedMesh(geo, mat, MAXC);
    this.mesh.name = 'candy.geysers';
    this.mesh.userData.owner = 'candy';
    this.mesh.userData.noOriginShift = true;
    this.mesh.frustumCulled = false;
    this.mesh.count = 0;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.setColorAt(0, white);
    this.mesh.instanceColor!.setUsage(THREE.DynamicDrawUsage);
  }

  get material(): THREE.Material {
    return this.mat;
  }

  get active(): number {
    let n = 0;
    for (const c of this.cols) if (c.on) n++;
    return n;
  }

  /** Erupt a soda lake (at an ABSOLUTE point inside it first, when given). Returns the column count (0 = refused). */
  erupt(lake: SodaLake, atX = NaN, atZ = NaN, force = false): number {
    if (!force && lake.cool > 0) return 0;
    // an eruption slot (the boil uniforms): this lake's, else a free one, else the oldest
    let slot = -1;
    let oldest = -1;
    let ot = -1;
    for (let i = 0; i < this.erupts.length; i++) {
      const e = this.erupts[i];
      if (e.lake?.key === lake.key) slot = i;
      if (!e.lake && slot < 0) slot = i;
      if (e.t > ot) {
        ot = e.t;
        oldest = i;
      }
    }
    if (slot < 0) slot = oldest;
    const E = this.erupts[slot];
    E.lake = lake;
    E.t = 0;
    lake.cool = CC.cooldown;
    const low = this.ctx.quality.level === 'low';
    const n = low ? CC.lowColumns : CC.columnsMin + Math.floor(Math.random() * (CC.columnsMax - CC.columnsMin + 1));
    const R = lake.r0 * 0.72;
    let made = 0;
    for (let k = 0; k < n; k++) {
      const c = this.free();
      if (!c) break;
      let x: number;
      let z: number;
      if (k === 0 && Number.isFinite(atX) && (atX - lake.ax) ** 2 + (atZ - lake.az) ** 2 < lake.r0 * lake.r0 * 0.9) {
        x = atX;
        z = atZ;
      } else {
        // spread over the lake (sunflower spiral jittered)
        const a = k * 2.39996 + Math.random() * 0.6;
        const rr = R * Math.sqrt((k + 0.5 + Math.random() * 0.5) / (n + 1));
        x = lake.ax + Math.cos(a) * rr;
        z = lake.az + Math.sin(a) * rr;
      }
      c.on = true;
      c.ax = x;
      c.az = z;
      c.y0 = lake.level;
      c.H = CC.heightMin + Math.random() * (CC.heightMax - CC.heightMin);
      c.r = 5 + c.H * 0.035 + Math.random() * 3;
      c.t = k === 0 ? 0 : -(0.15 + Math.random() * 1.4);
      c.life = Math.min(CC.eruption + c.t - 0.2, 4.5 + Math.random() * 2.5);
      c.push = CC.pushMin + Math.random() * (CC.pushMax - CC.pushMin);
      c.seed = Math.random() * 100;
      c.splashT = 0;
      c.slot = slot;
      c.flavour = lake.flavour;
      made++;
    }
    this.stats.eruptions++;
    this.stats.columns += made;
    // the lake boils up first: splash at the trigger, the fizz roar, a shake if close
    const o = this.ctx.origin.offset;
    const f = this.ctx.engine.camera.position;
    const d = Math.sqrt((lake.ax - o.x - f.x) ** 2 + (lake.az - o.z - f.z) ** 2);
    this.sound.fizz(d, 1);
    if (d < 900) this.ctx.cameraRig.shake(0.45 * (1 - d / 900), 1.2);
    this.ctx.events.emit('bigMoment', { kind: 'geyser', position: new THREE.Vector3(lake.ax - o.x, lake.level + 60, lake.az - o.z), score: 0.8, radius: lake.r0 });
    return made;
  }

  /** A small spout on a geyser field (no eruption slot, a gentle push). */
  private spout(lake: SodaLake): void {
    let live = 0;
    for (const c of this.cols) if (c.on && c.slot < 0) live++;
    if (live >= 3) return;
    const c = this.free();
    if (!c) return;
    const a = Math.random() * Math.PI * 2;
    const rr = lake.r0 * 0.6 * Math.sqrt(Math.random());
    c.on = true;
    c.ax = lake.ax + Math.cos(a) * rr;
    c.az = lake.az + Math.sin(a) * rr;
    c.y0 = lake.level;
    c.H = 22 + Math.random() * 40;
    c.r = 2.2 + Math.random() * 1.8;
    c.t = 0;
    c.life = 1.8 + Math.random() * 1.4;
    c.push = 14;
    c.seed = Math.random() * 100;
    c.splashT = 0;
    c.slot = -1;
    c.flavour = lake.flavour;
  }

  /** Geyser fields (Fizz Lakes) within 3 km of the camera spout and erupt on their own. */
  fields(dt: number, lakes: Iterable<SodaLake>): void {
    const o = this.ctx.origin.offset;
    const cam = this.ctx.engine.camera.position;
    for (const L of lakes) {
      if (!L.field) continue;
      const d = Math.sqrt((L.ax - o.x - cam.x) ** 2 + (L.az - o.z - cam.z) ** 2);
      if (d > 3000) continue;
      if ((L.spoutT -= dt) <= 0) {
        L.spoutT = 1.2 + Math.random() * 2.2;
        this.spout(L);
      }
      if ((L.bigT -= dt) <= 0) {
        L.bigT = 50 + Math.random() * 30;
        if (L.cool <= 0) this.erupt(L);
      }
    }
  }

  private free(): Column | null {
    for (const c of this.cols) if (!c.on) return c;
    return null;
  }

  /** Per fixed-ish step (game dt): animate, splash, push. */
  update(dt: number): void {
    const o = this.ctx.origin.offset;
    const fx = this.ctx.fx;
    // boils
    for (let i = 0; i < this.erupts.length; i++) {
      const e = this.erupts[i];
      if (!e.lake) {
        this.soda.setErupt(i, 0, 0, 0, 0);
        continue;
      }
      e.t += dt;
      const L = CC.eruption;
      if (e.t > L + 1) {
        e.lake = null;
        this.soda.setErupt(i, 0, 0, 0, 0);
        continue;
      }
      const k = Math.min(1, e.t / 0.5) * (1 - Math.max(0, (e.t - (L - 2)) / 3));
      this.soda.setErupt(i, e.lake.ax - o.x, e.lake.az - o.z, e.lake.r0 * 0.95, Math.max(0, k));
    }
    let n = 0;
    const mesh = this.mesh;
    for (const c of this.cols) {
      if (!c.on) continue;
      c.t += dt;
      if (c.t >= c.life) {
        c.on = false;
        continue;
      }
      if (c.t < 0) continue;
      // shape: rise 0.5 s (ease out), churn, collapse in the last 1.6 s (shorter, wider: the foam falls)
      const rise = Math.min(1, c.t / 0.5);
      const ease = 1 - (1 - rise) * (1 - rise) * (1 - rise);
      const left = c.life - c.t;
      const fall = left < 1.6 ? left / 1.6 : 1;
      const churn = 1 + 0.06 * Math.sin(c.t * 9 + c.seed) + 0.04 * Math.sin(c.t * 17.3 + c.seed * 2.1);
      const h = Math.max(0.5, c.H * ease * churn * Math.pow(fall, 0.7));
      const r = c.r * (0.7 + 0.3 * ease) * (1 + 0.12 * Math.sin(c.t * 13 + c.seed)) * (1 + (1 - fall) * 0.6);
      _p.set(c.ax - o.x, c.y0 - 1, c.az - o.z);
      _q.setFromAxisAngle(_y, c.seed + c.t * 1.7);
      _s.set(r, h, r);
      _m.compose(_p, _q, _s);
      mesh.setMatrixAt(n, _m);
      _c.setHex(SODA[c.flavour].foam);
      mesh.setColorAt(n, _c);
      n++;
      // crowns: splash bursts at the top every ~0.45 s while it stands
      if ((c.splashT -= dt) <= 0 && fall > 0.6) {
        c.splashT = 0.35 + Math.random() * 0.25;
        fx.splash?.({ position: new THREE.Vector3(_p.x, c.y0 + h * 0.97, _p.z), velocity: new THREE.Vector3(0, 18 + Math.random() * 14, 0), size: Math.min(6, r * 0.5) });
      }
      if (c.t < CC.pushFor) this.push(c, _p.x, _p.z, h);
    }
    mesh.count = n;
    if (n) {
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    }
  }

  /** Throw every dynamic body within pushR of the column (LOCAL base x, z) up at the column's speed. */
  private push(c: Column, lx: number, lz: number, h: number): void {
    const ctx = this.ctx;
    const world = ctx.physics.world;
    if (!world) return;
    const R = CC.pushR;
    if (!this.ball) this.ball = new RAPIER.Ball(R);
    const yMid = c.y0 + Math.min(h, 60) * 0.5;
    try {
      ctx.physicsBudget?.thawNear?.(lx, yMid, lz, R + 30);
    } catch {
      /* optional */
    }
    qN = qWakeN = 0;
    // two balls: the water line and up the column (things already flying keep rising)
    for (const y of [c.y0 + R * 0.4, c.y0 + Math.min(h, 60)]) {
      _bp.x = lx;
      _bp.y = y;
      _bp.z = lz;
      try {
        world.intersectionsWithShape(_bp, _rot, this.ball, qVisit, undefined, groups(G.ALL, G.PROP | G.PARKED | G.PLAYER | G.NPC | G.DEBRIS));
      } catch {
        return;
      }
    }
    for (let k = 0; k < qN; k++) {
      const b = world.getRigidBody(qBody[k]);
      if (!b || !b.isDynamic()) continue;
      const t = b.translation(_bt);
      const dx = t.x - lx;
      const dz = t.z - lz;
      const d2 = dx * dx + dz * dz;
      if (d2 > R * R || t.y > c.y0 + h) continue;
      const m = b.mass();
      if (!(m > 0) || m > 600000) continue;
      const v = b.linvel(_lv);
      if (v.y >= c.push) continue;
      const d = Math.sqrt(d2) || 1;
      _imp.x = (dx / d) * 2.5 * m * 0.2;
      _imp.y = (c.push - v.y) * m * 0.45;
      _imp.z = (dz / d) * 2.5 * m * 0.2;
      b.applyImpulse(_imp, true);
      _imp.x = (Math.random() - 0.5) * m * 0.6;
      _imp.y = 0;
      _imp.z = (Math.random() - 0.5) * m * 0.6;
      b.applyTorqueImpulse(_imp, true);
      this.stats.launched++;
    }
    const traffic = ctx.features.traffic;
    for (let k = 0; k < qWakeN; k++) traffic?.wake(qWake[k]);
  }

  /** Columns stop, boils cool down (world restore / cleanup). */
  stopAll(): void {
    for (const c of this.cols) c.on = false;
    for (let i = 0; i < this.erupts.length; i++) {
      this.erupts[i].lake = null;
      this.soda.setErupt(i, 0, 0, 0, 0);
    }
    this.mesh.count = 0;
  }

  dispose(): void {
    this.stopAll();
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.mat.dispose();
    this.mesh.dispose();
  }
}
