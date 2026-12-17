import * as THREE from 'three';
import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import { libMaterial } from '../../core/materials';
import { G, RAPIER as R, groups } from '../../core/Physics';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { newInfo, sampleTerrain } from '../../terrain/gen/height';
import { hash2 } from '../../terrain/gen/noise';
import type { DestructibleHandle } from '../damage/types';
import type { VolcanoRegistry, VolcanoRecord } from './volcanoes';

/**
 * B09 · the geothermal plant (`volcanic.geothermal`): one per big volcano, on the flattest spot of its lower flank
 * between two gullies (a W06 flatten pad): 3 hyperbolic COOLING TOWERS (60 m) breathing steam, the TURBINE HALL with
 * its stack, 6 WELL HEADS, and the STEAM PIPELINE: 2 km of silver pipe on posts climbing the flank to the far wells.
 * Everything is D01-destructible: a hit pipe segment BURSTS and the burst races along the pipe both ways (a steam chain:
 * jets every 12 m, 12 segments a second, until a valve post every ~25 segments holds), wells blow out as steam geysers,
 * the towers crack and sink in a cloud of dust and steam, the hall squashes and burns.
 * Built within 4 km of the focus, dropped beyond 6 km. 3 draw calls (towers instanced, hall + wells merged, pipes
 * instanced). LOCAL meshes added top-level (the origin shift moves them); D01 handles / fixed colliders shift with core.
 */

const SEG = 12;
const TOWER_H = 60;
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _p = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _dir = new THREE.Vector3();
const UPZ = new THREE.Vector3(0, 0, 1);
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);
const INFO = newInfo();
const ground = (ax: number, az: number): number => sampleTerrain(ax, az, INFO, CONFIG.game.seed);

export interface PlantSite {
  id: string;
  name: string;
  /** ABSOLUTE centre of the pad, its level, yaw (rad) of the long axis */
  ax: number;
  az: number;
  level: number;
  yaw: number;
  /** ABSOLUTE pipeline [x, z, …] from the hall up the flank */
  pipe: number[];
}

/** The plant site of a volcano (deterministic; ~40 terrain probes, memoized by the caller). */
export function plantSite(rec: VolcanoRecord, phi: number): PlantSite | null {
  const seed = CONFIG.game.seed;
  let best: { x: number; z: number; g: number; score: number } | null = null;
  for (let b = 0; b < 3; b++) {
    const th = phi + ((b * 2 + 1.5) / 8) * Math.PI * 2 + (hash2(seed, b, 7, 4840) - 0.5) * 0.2;
    for (const k of [1.04, 1.14, 1.28]) {
      const x = rec.ax + Math.cos(th) * rec.coneR * k;
      const z = rec.az + Math.sin(th) * rec.coneR * k;
      const g = ground(x, z);
      if (!(g > 8)) continue;
      let dev = 0;
      for (let q = 0; q < 4; q++) {
        const a = (q / 4) * Math.PI * 2;
        dev = Math.max(dev, Math.abs(ground(x + Math.cos(a) * 110, z + Math.sin(a) * 110) - g));
      }
      const score = dev + k * 4;
      if (!best || score < best.score) best = { x, z, g, score };
    }
  }
  if (!best || best.score > 70) return null;
  // the pipeline climbs toward the summit (2 km, a gentle wiggle)
  const ux = rec.ax - best.x;
  const uz = rec.az - best.z;
  const ul = Math.sqrt(ux * ux + uz * uz) || 1;
  const yaw = Math.atan2(ux / ul, uz / ul);
  const pipe: number[] = [];
  const n = Math.round(2000 / SEG);
  for (let i = 0; i <= n; i++) {
    const t = i * SEG;
    const w = Math.sin(t / 260) * 40 + Math.sin(t / 97) * 9;
    pipe.push(best.x + (ux / ul) * (t + 60) + (-uz / ul) * w, best.z + (uz / ul) * (t + 60) + (ux / ul) * w);
  }
  return { id: `geo.${rec.id}`, name: `${rec.name} Geothermal`, ax: best.x, az: best.z, level: best.g, yaw, pipe };
}

/** The cooling tower: a hyperbolic shell (lathe) with a red-and-white crown band; base at y = 0. */
function towerGeometry(): THREE.BufferGeometry {
  const pts: THREE.Vector2[] = [];
  const N = 14;
  for (let i = 0; i <= N; i++) {
    const t = i / N;
    const y = t * TOWER_H;
    const r = 15 + 9 * Math.pow(Math.abs(t - 0.72) / 0.72, 1.6) * (t < 0.72 ? 1 : 0.35);
    pts.push(new THREE.Vector2(r, y));
  }
  const g = new THREE.LatheGeometry(pts, 24);
  const pos = g.getAttribute('position');
  const col = new Float32Array(pos.count * 3);
  for (let i = 0; i < pos.count; i++) {
    const y = pos.getY(i) / TOWER_H;
    const band = y > 0.86 && y < 0.93 ? 1 : 0;
    const stain = 0.86 + 0.08 * Math.sin(i * 1.7);
    col[i * 3] = band ? 0.8 : 0.78 * stain;
    col[i * 3 + 1] = band ? 0.18 : 0.76 * stain;
    col[i * 3 + 2] = band ? 0.14 : 0.72 * stain;
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return g;
}

/** One pipe segment: a silver pipe along +Z (0..1, scaled to the span) on an H post at its start. */
function pipeGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const pipe = new THREE.CylinderGeometry(0.7, 0.7, 1, 8, 1, true);
  pipe.rotateX(Math.PI / 2);
  pipe.translate(0, 0, 0.5);
  parts.push(pipe);
  const post = new THREE.BoxGeometry(0.25, 2.6, 0.25);
  post.translate(0, -1.3 - 0.7, 0.02);
  parts.push(post);
  const bar = new THREE.BoxGeometry(1.8, 0.2, 0.25);
  bar.translate(0, -0.8, 0.02);
  parts.push(bar);
  const out = mergeVC(parts, [0xd6d8dc, 0x6a6058, 0x6a6058]);
  for (const p of parts) p.dispose();
  return out;
}

/** Merge non-indexed copies with per-part vertex colours. */
function mergeVC(parts: THREE.BufferGeometry[], colors: number[]): THREE.BufferGeometry {
  let n = 0;
  const flat = parts.map((p) => (p.index ? p.toNonIndexed() : p));
  for (const p of flat) n += p.getAttribute('position').count;
  const pos = new Float32Array(n * 3);
  const nor = new Float32Array(n * 3);
  const col = new Float32Array(n * 3);
  let o = 0;
  const c = new THREE.Color();
  flat.forEach((p, k) => {
    p.computeVertexNormals();
    const P = p.getAttribute('position');
    const Nn = p.getAttribute('normal');
    c.setHex(colors[k] ?? 0xffffff);
    for (let i = 0; i < P.count; i++, o++) {
      pos[o * 3] = P.getX(i);
      pos[o * 3 + 1] = P.getY(i);
      pos[o * 3 + 2] = P.getZ(i);
      nor[o * 3] = Nn.getX(i);
      nor[o * 3 + 1] = Nn.getY(i);
      nor[o * 3 + 2] = Nn.getZ(i);
      col[o * 3] = c.r;
      col[o * 3 + 1] = c.g;
      col[o * 3 + 2] = c.b;
    }
    if (p !== parts[k]) p.dispose();
  });
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return g;
}

interface Seg {
  /** LOCAL (at build) endpoints */
  a: THREE.Vector3;
  b: THREE.Vector3;
  h: DestructibleHandle | null;
  burst: boolean;
  /** a valve post stops the chain */
  valve: boolean;
}

interface Chain {
  i: number;
  dir: 1 | -1;
  t: number;
}

interface Tower {
  x: number;
  z: number;
  y: number;
  h: DestructibleHandle | null;
  dead: boolean;
  sink: number;
  body: number;
}

export class GeothermalPlant {
  site: PlantSite | null = null;
  private towers: Tower[] = [];
  private segs: Seg[] = [];
  private chains: Chain[] = [];
  private towerMesh: THREE.InstancedMesh | null = null;
  private hallMesh: THREE.Mesh | null = null;
  private pipeMesh: THREE.InstancedMesh | null = null;
  private towerGeo: THREE.BufferGeometry | null = null;
  private pipeGeo: THREE.BufferGeometry | null = null;
  private hallGeo: THREE.BufferGeometry | null = null;
  private handles: DestructibleHandle[] = [];
  private bodies: number[] = [];
  private steamT = 0;
  private hallDead = false;
  private readonly sites = new Map<string, PlantSite | null>();
  private readonly padded = new Set<string>();
  private checkT = 0;
  private queue: (() => void)[] = [];
  bursts = 0;

  constructor(
    private readonly ctx: GameContext,
    private readonly registry: VolcanoRegistry,
  ) {}

  warm(): void {
    const g = pipeGeometry();
    warmMaterials(this.ctx, [
      { material: libMaterial('vc.flat', this.ctx), instanced: true, geometry: g },
      { material: libMaterial('vc.smooth', this.ctx), instanced: true },
    ]);
    g.dispose();
  }

  /** The plant of a volcano (memoized; null = no flat enough spot). */
  siteOf(rec: VolcanoRecord): PlantSite | null {
    let s = this.sites.get(rec.id);
    if (s !== undefined) return s;
    const e = this.registry.entry(rec.id);
    s = e ? plantSite(rec, e.site.phi) : null;
    this.sites.set(rec.id, s);
    return s;
  }

  /** Build / drop around the focus (1 Hz). nearest = the nearest registered volcano (or null). */
  update(dt: number, nearest: VolcanoRecord | null, fx: number, fz: number): void {
    // D01 callbacks queue work for here (never touch colliders inside them)
    if (this.queue.length) {
      const q = this.queue.splice(0, this.queue.length);
      for (const f of q) f();
    }
    this.checkT -= dt;
    if (this.checkT <= 0) {
      this.checkT = 1;
      const s = nearest ? this.siteOf(nearest) : null;
      const d = s ? Math.sqrt((s.ax - fx) ** 2 + (s.az - fz) ** 2) : Infinity;
      if (this.site && (!s || s.id !== this.site.id || d > 6000)) this.drop();
      if (!this.site && s && d < 4000) {
        try {
          this.build(s);
        } catch (err) {
          reportError('[volcanoes] geothermal build failed', err);
          this.drop();
        }
      }
    }
    if (!this.site) return;
    this.stepChains(dt);
    this.stepTowers(dt);
    this.steam(dt, fx, fz);
  }

  private build(s: PlantSite): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    this.site = s;
    // a flat pad (W06 flatten, once per plant per session)
    if (!this.padded.has(s.id) && ctx.terrain?.addModifier) {
      this.padded.add(s.id);
      ctx.terrain.addModifier({ kind: 'flatten', ax: s.ax, az: s.az, r: 190, depth: 0, level: s.level, source: 'B09:geothermal' });
    }
    const cx = s.ax - off.x;
    const cz = s.az - off.z;
    const cy = s.level;
    const cosY = Math.cos(s.yaw);
    const sinY = Math.sin(s.yaw);
    // plant frame: +Z toward the volcano, +X its right
    const at = (lx: number, lz: number, out: THREE.Vector3, y = cy): THREE.Vector3 => out.set(cx + lx * cosY + lz * sinY, y, cz - lx * sinY + lz * cosY);
    // ── towers ──
    this.towerGeo = towerGeometry();
    const tm = new THREE.InstancedMesh(this.towerGeo, libMaterial('vc.smooth', ctx), 3);
    tm.name = 'volcanoes.towers';
    tm.userData.owner = 'volcanoes';
    tm.castShadow = true;
    tm.receiveShadow = true;
    this.towers = [];
    for (let k = 0; k < 3; k++) {
      at(-70 + k * 58, -60, _p);
      _m.makeTranslation(_p.x, _p.y - 1, _p.z);
      tm.setMatrixAt(k, _m);
      const T: Tower = { x: _p.x + off.x, z: _p.z + off.z, y: _p.y, h: null, dead: false, sink: 0, body: -1 };
      // a fixed cylinder collider
      try {
        const body = ctx.physics.world.createRigidBody(R.RigidBodyDesc.fixed().setTranslation(_p.x, _p.y + TOWER_H / 2, _p.z));
        const c = ctx.physics.world.createCollider(R.ColliderDesc.cylinder(TOWER_H / 2, 18).setCollisionGroups(groups(G.WORLD)), body);
        ctx.physics.tag(c, { kind: 'building', material: 'concrete' });
        T.body = body.handle;
        this.bodies.push(body.handle);
        T.h = this.reg('structure', 'concrete', _p.x, _p.y + TOWER_H / 2, _p.z, 19, TOWER_H / 2, 19, 900, [c.handle], () => this.queue.push(() => this.killTower(T)));
      } catch (err) {
        reportError('[volcanoes] tower collider failed', err);
      }
      this.towers.push(T);
    }
    tm.instanceMatrix.needsUpdate = true;
    tm.computeBoundingSphere();
    ctx.engine.scene.add(tm);
    this.towerMesh = tm;
    // ── hall + stack + wells (one merged mesh) ──
    const parts: THREE.BufferGeometry[] = [];
    const cols: number[] = [];
    const box = (w: number, h: number, d: number, lx: number, ly: number, lz: number, c: number): void => {
      const g = new THREE.BoxGeometry(w, h, d);
      g.rotateY(s.yaw);
      at(lx, lz, _a, cy + ly);
      g.translate(_a.x, _a.y, _a.z);
      parts.push(g);
      cols.push(c);
    };
    box(72, 20, 30, 40, 10, 20, 0xc8c4bc);
    box(74, 1.2, 32, 40, 20.6, 20, 0x6a7078);
    box(18, 12, 12, 90, 6, 20, 0x9aa0a8);
    const stack = new THREE.CylinderGeometry(2.2, 3, 55, 10);
    at(4, 40, _a, cy + 27.5);
    stack.translate(_a.x, _a.y, _a.z);
    parts.push(stack);
    cols.push(0xb8b2aa);
    const wells: THREE.Vector3[] = [];
    for (let k = 0; k < 6; k++) {
      const lx = -110 + (k % 3) * 40;
      const lz = 70 + Math.floor(k / 3) * 45;
      box(3, 2.4, 3, lx, 1.2, lz, 0x8a8e94);
      box(1.2, 3.4, 1.2, lx, 4, lz, 0xd8452f);
      wells.push(at(lx, lz, new THREE.Vector3(), cy + 2));
    }
    this.hallGeo = mergeVC(parts, cols);
    for (const g of parts) g.dispose();
    const hm = new THREE.Mesh(this.hallGeo, libMaterial('vc.flat', ctx));
    hm.name = 'volcanoes.hall';
    hm.userData.owner = 'volcanoes';
    hm.castShadow = true;
    hm.receiveShadow = true;
    ctx.engine.scene.add(hm);
    this.hallMesh = hm;
    this.hallDead = false;
    try {
      at(40, 20, _a, cy + 10);
      const body = ctx.physics.world.createRigidBody(R.RigidBodyDesc.fixed().setTranslation(_a.x, _a.y, _a.z).setRotation(yawQ(s.yaw)));
      const c = ctx.physics.world.createCollider(R.ColliderDesc.cuboid(36, 10, 15).setCollisionGroups(groups(G.WORLD)), body);
      ctx.physics.tag(c, { kind: 'building', material: 'metal' });
      this.bodies.push(body.handle);
      this.reg('building', 'metal', _a.x, _a.y, _a.z, 36, 10, 15, 1200, [c.handle], () => this.queue.push(() => this.killHall()), s.yaw);
    } catch (err) {
      reportError('[volcanoes] hall collider failed', err);
    }
    // wells blow out as steam geysers
    for (const w of wells) {
      const pos = w.clone();
      this.reg('pipe', 'metal', pos.x, pos.y, pos.z, 2, 2.5, 2, 60, [], () => this.queue.push(() => this.geyser(pos, 1)), 0, { radius: 14, impulse: 1500, delay: [0.05, 0.3], ignite: 0 });
    }
    // ── the pipeline (instanced segments on posts, 12 m each) ──
    this.pipeGeo = pipeGeometry();
    const n = s.pipe.length / 2 - 1;
    const pm = new THREE.InstancedMesh(this.pipeGeo, libMaterial('vc.flat', ctx), n);
    pm.name = 'volcanoes.pipes';
    pm.userData.owner = 'volcanoes';
    this.segs = [];
    for (let i = 0; i < n; i++) {
      const x0 = s.pipe[i * 2] - off.x;
      const z0 = s.pipe[i * 2 + 1] - off.z;
      const x1 = s.pipe[i * 2 + 2] - off.x;
      const z1 = s.pipe[i * 2 + 3] - off.z;
      const a = new THREE.Vector3(x0, ground(x0 + off.x, z0 + off.z) + 2.6, z0);
      const b = new THREE.Vector3(x1, ground(x1 + off.x, z1 + off.z) + 2.6, z1);
      const seg: Seg = { a, b, h: null, burst: false, valve: i % 25 === 24 };
      this.writeSeg(pm, i, seg);
      _p.addVectors(a, b).multiplyScalar(0.5);
      const idx = i;
      seg.h = this.reg('pipe', 'metal', _p.x, _p.y, _p.z, 6.5, 1.2, 6.5, 25, [], () => this.queue.push(() => this.burst(idx, 0)));
      this.segs.push(seg);
    }
    pm.instanceMatrix.needsUpdate = true;
    pm.computeBoundingSphere();
    ctx.engine.scene.add(pm);
    this.pipeMesh = pm;
  }

  private writeSeg(pm: THREE.InstancedMesh, i: number, seg: Seg): void {
    _dir.subVectors(seg.b, seg.a);
    const len = _dir.length() || 1;
    _q.setFromUnitVectors(UPZ, _dir.multiplyScalar(1 / len));
    _s.set(1, 1, len);
    _m.compose(seg.a, _q, _s);
    pm.setMatrixAt(i, _m);
  }

  private reg(kind: 'structure' | 'building' | 'pipe', material: 'concrete' | 'metal', x: number, y: number, z: number, hx: number, hy: number, hz: number, hp: number, cols: number[], onDead: () => void, yaw = 0, explodes?: { radius: number; impulse: number; delay?: [number, number]; ignite?: number }): DestructibleHandle | null {
    const dmg = this.ctx.damage;
    if (!dmg) return null;
    const h = dmg.register({
      kind,
      material,
      center: _b.set(x, y, z),
      half: new THREE.Vector3(hx, hy, hz),
      yaw,
      hp,
      height: hy * 2,
      colliders: cols,
      owner: this,
      explodes,
      onHit: () => {},
      onDestroyed: () => onDead(),
      onRestore: () => {},
    });
    this.handles.push(h);
    return h;
  }

  /** A pipe segment bursts; the burst races both ways along the pipe (12 segments / s) until a valve holds. */
  burst(i: number, dir: 0 | 1 | -1): void {
    const seg = this.segs[i];
    if (!seg || seg.burst || !this.pipeMesh) return;
    seg.burst = true;
    this.bursts++;
    this.pipeMesh.setMatrixAt(i, ZERO);
    this.pipeMesh.instanceMatrix.needsUpdate = true;
    seg.h?.kill(undefined, { silent: true });
    const ctx = this.ctx;
    _p.addVectors(seg.a, seg.b).multiplyScalar(0.5);
    if (ctx.fx.steam) ctx.fx.steam(_p, 7);
    else ctx.fx.smoke(_p, 2);
    try {
      ctx.damage?.debris.burst(_p, { count: 3, size: 0.8, look: 'metal', color: 0xd6d8dc, speed: 14 });
    } catch {
      /* no debris pool */
    }
    if (seg.valve && dir !== 0) return;
    if (dir === 0) {
      this.chains.push({ i, dir: 1, t: 0.08 }, { i, dir: -1, t: 0.08 });
      ctx.damage?.apply({ position: _p, radius: 9, impulse: 120, kind: 'explosion', source: 'volcanoes.steam', legacyEvent: true });
    } else this.chains.push({ i, dir, t: 0.08 });
  }

  private stepChains(dt: number): void {
    for (let k = this.chains.length - 1; k >= 0; k--) {
      const c = this.chains[k];
      c.t -= dt;
      if (c.t > 0) continue;
      this.chains.splice(k, 1);
      const j = c.i + c.dir;
      if (j >= 0 && j < this.segs.length) this.burst(j, c.dir);
    }
  }

  /** A well (or a pipe end) blows out: a steam geyser. */
  private geyser(p: THREE.Vector3, k: number): void {
    const ctx = this.ctx;
    for (let i = 0; i < 4; i++) {
      _a.set(p.x, p.y + i * 8, p.z);
      if (ctx.fx.steam) ctx.fx.steam(_a, 10 * k);
      else ctx.fx.smoke(_a, 3 * k);
    }
    // the nearest pipe segment goes too
    let best = -1;
    let bd = Infinity;
    for (let i = 0; i < this.segs.length; i++) {
      const d = this.segs[i].a.distanceToSquared(p);
      if (d < bd) {
        bd = d;
        best = i;
      }
    }
    if (best >= 0 && bd < 200 * 200) this.burst(best, 0);
  }

  private killTower(T: Tower): void {
    if (T.dead) return;
    T.dead = true;
    T.sink = 0.001;
    const ctx = this.ctx;
    const b = ctx.physics.world.getRigidBody(T.body);
    if (b) ctx.physics.removeBody(b);
    const off = ctx.origin.offset;
    _p.set(T.x - off.x, T.y + 20, T.z - off.z);
    ctx.fx.explosionEx?.({ position: _p, radius: 25, kind: 'secondary', nearSurface: 'ground', light: false });
    ctx.cameraRig.shake(0.5, 1.2);
  }

  private stepTowers(dt: number): void {
    const tm = this.towerMesh;
    if (!tm) return;
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    let dirty = false;
    for (let k = 0; k < this.towers.length; k++) {
      const T = this.towers[k];
      if (!T.dead || T.sink >= 1) continue;
      T.sink = Math.min(1, T.sink + dt / 5);
      const e = T.sink * T.sink;
      // the shell drops into itself (shorter, a little wider, tilting), dust and steam pouring out
      _q.setFromAxisAngle(_a.set(Math.cos(k * 2.1), 0, Math.sin(k * 2.1)), e * 0.12);
      _s.set(1 + e * 0.15, Math.max(0.04, 1 - e), 1 + e * 0.15);
      _p.set(T.x - off.x, T.y - 1 - e * 4, T.z - off.z);
      _m.compose(_p, _q, _s);
      tm.setMatrixAt(k, _m);
      dirty = true;
      if (Math.random() < dt * 10) {
        _p.set(T.x - off.x + (Math.random() - 0.5) * 40, T.y + TOWER_H * (1 - e) * Math.random(), T.z - off.z + (Math.random() - 0.5) * 40);
        ctx.fx.smoke(_p, 3);
        if (ctx.fx.steam) ctx.fx.steam(_p, 6);
      }
    }
    if (dirty) tm.instanceMatrix.needsUpdate = true;
  }

  private killHall(): void {
    if (this.hallDead || !this.hallMesh || !this.site) return;
    this.hallDead = true;
    const ctx = this.ctx;
    this.hallMesh.scale.set(1, 0.3, 1);
    // squash about the pad level
    this.hallMesh.position.y = this.site.level * 0.7;
    const off = ctx.origin.offset;
    const s = this.site;
    _p.set(s.ax - off.x + Math.sin(s.yaw) * 20 + Math.cos(s.yaw) * 40, s.level + 6, s.az - off.z + Math.cos(s.yaw) * 20 - Math.sin(s.yaw) * 40);
    ctx.fx.explosionEx?.({ position: _p, radius: 30, kind: 'secondary', nearSurface: 'ground', light: true });
    ctx.fire?.ignite(_p, 25, 1);
  }

  /** Towers breathe steam, a wisp off the wells (within 3 km). */
  private steam(dt: number, fx: number, fz: number): void {
    const s = this.site;
    if (!s || dt <= 0) return;
    const d = Math.sqrt((s.ax - fx) ** 2 + (s.az - fz) ** 2);
    if (d > 3000) return;
    this.steamT -= dt;
    if (this.steamT > 0) return;
    this.steamT = this.ctx.quality.level === 'low' ? 1.6 : 0.7;
    const off = this.ctx.origin.offset;
    for (const T of this.towers) {
      if (T.dead) continue;
      _p.set(T.x - off.x + (Math.random() - 0.5) * 8, T.y + TOWER_H + 4, T.z - off.z + (Math.random() - 0.5) * 8);
      if (this.ctx.fx.steam) this.ctx.fx.steam(_p, 9);
      else this.ctx.fx.smoke(_p, 1.5);
    }
  }

  /** Burst the pipe segment nearest to an ABSOLUTE point (the `geothermal burst` command). */
  burstNear(ax: number, az: number): boolean {
    if (!this.segs.length) return false;
    const off = this.ctx.origin.offset;
    let best = -1;
    let bd = Infinity;
    for (let i = 0; i < this.segs.length; i++) {
      if (this.segs[i].burst) continue;
      const d = (this.segs[i].a.x + off.x - ax) ** 2 + (this.segs[i].a.z + off.z - az) ** 2;
      if (d < bd) {
        bd = d;
        best = i;
      }
    }
    if (best < 0) return false;
    this.burst(best, 0);
    return true;
  }

  stats(): Record<string, unknown> {
    return { site: this.site?.id ?? null, towers: this.towers.filter((t) => !t.dead).length, segments: this.segs.length, burst: this.bursts, hall: this.site ? !this.hallDead : null };
  }

  drop(): void {
    const ctx = this.ctx;
    for (const h of this.handles) h.unregister();
    this.handles.length = 0;
    for (const bh of this.bodies) {
      const b = ctx.physics.world.getRigidBody(bh);
      if (b) ctx.physics.removeBody(b);
    }
    this.bodies.length = 0;
    for (const m of [this.towerMesh, this.pipeMesh, this.hallMesh]) m?.removeFromParent();
    this.towerMesh?.dispose();
    this.pipeMesh?.dispose();
    this.towerGeo?.dispose();
    this.pipeGeo?.dispose();
    this.hallGeo?.dispose();
    this.towerMesh = this.pipeMesh = null;
    this.hallMesh = null;
    this.towerGeo = this.pipeGeo = this.hallGeo = null;
    this.towers = [];
    this.segs = [];
    this.chains.length = 0;
    this.queue.length = 0;
    this.site = null;
  }

  /** World restore: rebuilt intact on the next check. */
  restore(): void {
    this.drop();
    this.padded.clear();
    this.checkT = 0;
  }
}

function yawQ(yaw: number): { x: number; y: number; z: number; w: number } {
  return { x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) };
}
