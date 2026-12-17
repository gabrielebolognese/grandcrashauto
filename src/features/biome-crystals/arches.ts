import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import { len2 } from '../../core/math';
import { G, groups, RAPIER as R } from '../../core/Physics';
import type { DestructibleHandle } from '../damage/types';
import type { GameContext } from '../../game/contracts';
import { biomeIndexOf } from '../../terrain/biomes/registry';
import { newBiomeMix, sampleBiome } from '../../terrain/gen/field';
import { newInfo, sampleTerrain } from '../../terrain/gen/height';
import { hash2 } from '../../terrain/gen/noise';
import { createCrystalMaterial } from '../../terrain/material';
import { ARCH_HEIGHT, ARCH_SPAN, crystalArchGeometry } from '../../terrain/models/builders/crystalArch';
import { CFG } from './config';
import type { Pulses } from './pulses';
import type { CrystalSound } from './sound';

/**
 * B13 · crystal road arches: two leaning bundles of prisms fused over the road (builders/crystalArch.ts) every
 * 1.2–1.8 km of arc length along the network edges (`ctx.highways.graph`) where the crystal fields hold the road
 * (weight ≥ minWeight), not on bridges or in cuts / tunnels; 40–80 m tall. Stable spots: arc length from the edge's
 * first point, spacings hashed from its ABSOLUTE position, so every pass builds the same arches. ONE instanced draw
 * (≤ 24 nearest within 3.2 km, rebuilt on a 1 s scan / origin shift). Each arch rings its own note (pentatonic,
 * from its seed) when you pass under it: the chord climbs with your speed (fifth above 40 m/s, octave above 90), a
 * ring of light runs out from it. Within 450 m: capsule colliders on the legs + a D01 destructible (crystal): a hard
 * crash or a blast and it bursts into the shard rain + a resonance pulse. Broken arches stay down until a restore.
 */

const MAX = 24;
const NOTES = [523.25, 587.33, 659.25, 783.99, 880, 1046.5, 1174.66, 1318.51];
const TINTS = [0xffffff, 0xd8f8ff, 0xffd8f4, 0xe4dcff];
const INFO = newInfo();
const MIX = newBiomeMix();

export interface Arch {
  key: string;
  /** The run-up: a point ~300 m before it on the same road (ABSOLUTE), heading along = yaw. */
  rx: number;
  rz: number;
  ax: number;
  ay: number;
  az: number;
  yaw: number;
  scale: number;
  note: number;
  tint: number;
  /** last signed along-road distance of the focus (crossing test) */
  along: number;
  rungAt: number;
  body: RAPIER.RigidBody | null;
  dmg: DestructibleHandle | null;
  seen: number;
  d: number;
}

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _c = new THREE.Color();
const _h = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);
const ZAX = new THREE.Vector3(0, 0, 1);

export class RoadArches {
  readonly mesh: THREE.InstancedMesh;
  readonly material: THREE.MeshStandardMaterial;
  private arches = new Map<string, Arch>();
  private list: Arch[] = [];
  private broken = new Set<string>();
  private toBreak: string[] = [];
  private scanT = 0;
  private lastX = NaN;
  private lastZ = NaN;
  private lastV = -1;
  private scanN = 0;
  private crystalIdx = -2;
  private dirtyMesh = false;
  stats = { arches: 0, colliders: 0, rung: 0, broken: 0 };
  /** The last arches rung (for `archroad` / places): ABSOLUTE position + heading. */
  lastRung: { ax: number; az: number; yaw: number } | null = null;
  /** Called when an arch bursts (index wires it to the shard rain + resonance). */
  onBurst: ((segs: number[], lx: number, ly: number, lz: number, height: number, key: string) => void) | null = null;

  constructor(private ctx: GameContext, private pulses: Pulses, private sound: CrystalSound) {
    this.material = createCrystalMaterial('crystals.arch');
    this.mesh = new THREE.InstancedMesh(crystalArchGeometry(6), this.material, MAX);
    this.mesh.name = 'crystals.arches';
    this.mesh.userData.owner = 'crystals';
    this.mesh.userData.noOriginShift = true;
    this.mesh.castShadow = true;
    this.mesh.frustumCulled = false;
    this.mesh.count = 0;
    for (let i = 0; i < MAX; i++) this.mesh.setColorAt(i, _c.set(0xffffff));
  }

  private focus(out: THREE.Vector3): THREE.Vector3 {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    return out.copy(f);
  }

  private crystalWeight(ax: number, az: number): number {
    if (this.crystalIdx === -2) this.crystalIdx = biomeIndexOf('crystals');
    const i = this.crystalIdx;
    if (i < 0) return 0;
    const m = sampleBiome(ax, az, CONFIG.game.seed, MIX);
    return (m.a === i ? 1 - m.t - m.u : 0) + (m.b === i ? m.t : 0) + (m.c === i ? m.u : 0);
  }

  update(dt: number, active: boolean): void {
    if (!CFG.arches.on || !active) {
      if (this.arches.size) this.clearAll();
      return;
    }
    // deferred breaks (never inside D01 callbacks)
    while (this.toBreak.length) this.burst(this.toBreak.pop()!);
    const f = this.focus(_h);
    const off = this.ctx.origin.offset;
    this.scanT -= dt;
    const v = this.ctx.highways?.graphVersion ?? -1;
    if (this.scanT <= 0 && (!(len2(f.x + off.x - this.lastX, f.z + off.z - this.lastZ) < 150) || v !== this.lastV)) {
      this.scanT = 1;
      this.lastX = f.x + off.x;
      this.lastZ = f.z + off.z;
      this.lastV = v;
      try {
        this.scan();
      } catch (err) {
        reportError('[crystals] arch scan failed', err);
      }
    }
    // passing under an arch rings it (speed from the focus' own motion: Playables carry no speed)
    const now = performance.now() / 1000;
    const fax = f.x + off.x;
    const faz = f.z + off.z;
    if (dt > 1e-4 && Number.isFinite(this.prevX)) {
      const v = len2(fax - this.prevX, faz - this.prevZ) / dt;
      if (v < 600) this.speed += (v - this.speed) * Math.min(1, dt * 4);
    }
    this.prevX = fax;
    this.prevZ = faz;
    for (const a of this.list) {
      const dx = fax - a.ax;
      const dz = faz - a.az;
      const tx = Math.sin(a.yaw);
      const tz = Math.cos(a.yaw);
      const along = dx * tx + dz * tz;
      const across = Math.abs(dx * tz - dz * tx);
      const prev = a.along;
      a.along = along;
      if (Number.isNaN(prev) || across > (ARCH_SPAN / 2) * a.scale + 6 || f.y > a.ay + ARCH_HEIGHT * a.scale * 1.15) continue;
      if ((prev < 0) !== (along < 0) && Math.abs(prev - along) < 80 && now - a.rungAt > 1.2) {
        a.rungAt = now;
        this.ring(a);
      }
    }
    this.colliders(f);
    if (this.dirtyMesh) {
      this.dirtyMesh = false;
      this.writeMesh();
    }
  }

  /** The arch's note: the chord climbs with the speed you pass at. */
  private prevX = NaN;
  private prevZ = NaN;
  /** Smoothed ground speed of the focus (m/s). */
  speed = 0;

  private ring(a: Arch): void {
    const speed = this.speed;
    const bright = Math.min(1, 0.3 + speed / 90);
    const f = a.note * (speed > 120 ? 2 : 1);
    this.sound.bell(f, 0.9, 4.5, bright);
    if (speed > 40) this.sound.bell(f * 1.5, 0.55, 4, bright, 0.03);
    if (speed > 90) this.sound.bell(f * 2, 0.45, 3.5, bright, 0.06);
    const off = this.ctx.origin.offset;
    this.pulses.ring(a.ax - off.x, a.az - off.z, 70, 1.6, a.tint === 0xffffff ? 0x9af4ff : a.tint, 2.2, 14);
    this.stats.rung++;
    this.lastRung = { ax: a.ax, az: a.az, yaw: a.yaw };
  }

  /** Arches along the network edges near the focus (stable arc-length spots). */
  private scan(): void {
    const g = this.ctx.highways?.graph;
    const off = this.ctx.origin.offset;
    const f = _h;
    const seed = CONFIG.game.seed;
    const A = CFG.arches;
    const range = A.range;
    const stamp = ++this.scanN;
    if (g?.edges) {
      for (const e of g.edges) {
        const pts = e?.points;
        if (!pts || pts.length < 2) continue;
        const a0 = pts[0];
        const a1 = pts[pts.length - 1];
        if (Math.min(len2(a0.x - f.x, a0.z - f.z), len2(a1.x - f.x, a1.z - f.z)) > range + 6000) continue;
        const ex = Math.round(a0.x + off.x);
        const ez = Math.round(a0.z + off.z);
        const sp = (k: number) => A.spacing[0] + (A.spacing[1] - A.spacing[0]) * hash2(seed, ex, ez, 7100 + k);
        let k = 0;
        let next = 0.25 * sp(0) + 120;
        let acc = 0;
        for (let i = 0; i < pts.length - 1; i++) {
          const a = pts[i];
          const b = pts[i + 1];
          const dx = b.x - a.x;
          const dz = b.z - a.z;
          const L = len2(dx, dz);
          if (L < 1e-3) continue;
          while (next <= acc + L) {
            const t = (next - acc) / L;
            k++;
            next += sp(k);
            const x = a.x + dx * t;
            const z = a.z + dz * t;
            if (Math.abs(x - f.x) > range || Math.abs(z - f.z) > range) continue;
            const ax = x + off.x;
            const az = z + off.z;
            const key = `${Math.round(ax)}_${Math.round(az)}`;
            const have = this.arches.get(key);
            if (have) {
              have.seen = stamp;
              have.d = len2(x - f.x, z - f.z);
              continue;
            }
            if (this.broken.has(key) || this.crystalWeight(ax, az) < A.minWeight) continue;
            const y = a.y + (b.y - a.y) * t;
            // not on a bridge deck, not down a cut or in a tunnel
            const ground = sampleTerrain(ax, az, INFO);
            if (y - ground > 8 || ground - y > 12) continue;
            try {
              if (this.ctx.highways?.inTunnel(_p.set(x, y + 2, z))) continue;
            } catch {
              /* optional */
            }
            const hs = hash2(seed, Math.round(ax), Math.round(az), 7177);
            const ru = this.runUp(pts, acc + L * t - 300, off.x, off.z);
            const scale = Math.max((e.width + 10) / ARCH_SPAN, 0.9 + 0.75 * hs);
            this.arches.set(key, {
              key,
              rx: ru.x,
              rz: ru.z,
              ax,
              ay: y,
              az,
              yaw: Math.atan2(dx, dz),
              scale,
              note: NOTES[Math.floor(hash2(seed, Math.round(ax), Math.round(az), 7178) * NOTES.length) % NOTES.length],
              tint: TINTS[Math.floor(hs * 97) % TINTS.length],
              along: NaN,
              rungAt: 0,
              body: null,
              dmg: null,
              seen: stamp,
              d: len2(x - f.x, z - f.z),
            });
          }
          acc += L;
        }
      }
    }
    // keep the nearest MAX seen this scan
    const list = this.list;
    list.length = 0;
    for (const a of this.arches.values()) {
      if (a.seen !== stamp) this.drop(a);
      else list.push(a);
    }
    list.sort((p, q) => p.d - q.d);
    while (list.length > Math.min(MAX, CFG.arches.max)) this.drop(list.pop()!);
    this.stats.arches = list.length;
    this.dirtyMesh = true;
  }

  private ru = { x: 0, z: 0 };
  /** The point at arc length s (clamped ≥ 0) along a LOCAL polyline → ABSOLUTE (shared object). */
  private runUp(pts: readonly { x: number; z: number }[], s: number, ox: number, oz: number): { x: number; z: number } {
    let acc = 0;
    const r = this.ru;
    r.x = pts[0].x + ox;
    r.z = pts[0].z + oz;
    if (s <= 0) return r;
    for (let i = 0; i < pts.length - 1; i++) {
      const L = len2(pts[i + 1].x - pts[i].x, pts[i + 1].z - pts[i].z);
      if (acc + L >= s) {
        const t = L > 1e-3 ? (s - acc) / L : 0;
        r.x = pts[i].x + (pts[i + 1].x - pts[i].x) * t + ox;
        r.z = pts[i].z + (pts[i + 1].z - pts[i].z) * t + oz;
        return r;
      }
      acc += L;
    }
    return r;
  }

  private drop(a: Arch): void {
    this.dropBody(a);
    this.arches.delete(a.key);
  }

  private writeMesh(): void {
    const off = this.ctx.origin.offset;
    let n = 0;
    for (const a of this.list) {
      if (n >= MAX) break;
      _q.setFromAxisAngle(UP, a.yaw);
      this.mesh.setMatrixAt(n, _m.compose(_p.set(a.ax - off.x, a.ay - 1, a.az - off.z), _q, _s.setScalar(a.scale)));
      this.mesh.setColorAt(n, _c.set(a.tint));
      n++;
    }
    this.mesh.count = n;
    this.mesh.instanceMatrix.needsUpdate = true;
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
  }

  /** Leg colliders + a D01 destructible for the arches near the focus. */
  private colliders(f: THREE.Vector3): void {
    const off = this.ctx.origin.offset;
    const lim = CFG.arches.colliders;
    let n = 0;
    for (const a of this.list) {
      const near = len2(a.ax - off.x - f.x, a.az - off.z - f.z) < lim;
      if (near && !a.body) this.buildBody(a);
      else if (!near && a.body) this.dropBody(a);
      if (a.body) n++;
    }
    this.stats.colliders = n;
  }

  private buildBody(a: Arch): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const w = ctx.physics.world;
    const x = a.ax - off.x;
    const z = a.az - off.z;
    _q.setFromAxisAngle(UP, a.yaw);
    try {
      a.body = w.createRigidBody(R.RigidBodyDesc.fixed().setTranslation(x, a.ay - 1, z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }));
      const s = a.scale;
      const half = ARCH_SPAN / 2;
      const H = ARCH_HEIGHT - 6;
      const handles: number[] = [];
      for (const side of [-1, 1]) {
        const dx = -side * (half + 1);
        const L = Math.sqrt(dx * dx + H * H);
        const r = 3.4 * s;
        const cx = (side * (half + 2) + dx * 0.5) * s;
        const cy = (-3 + H * 0.5) * s;
        const ang = side * Math.atan2(half + 1, H);
        const lq = new THREE.Quaternion().setFromAxisAngle(ZAX, ang);
        const c = w.createCollider(
          R.ColliderDesc.capsule(Math.max(0.5, (L * s) / 2 - r), r)
            .setTranslation(cx, cy, 0)
            .setRotation({ x: lq.x, y: lq.y, z: lq.z, w: lq.w })
            .setCollisionGroups(groups(G.WORLD, G.ALL)),
          a.body,
        );
        ctx.physics.tag(c, { kind: 'building', material: 'glass', data: { crystalArch: a.key } });
        handles.push(c.handle);
      }
      const dmg = ctx.damage;
      if (dmg) {
        const key = a.key;
        a.dmg = dmg.register({
          kind: 'structure',
          material: 'crystal',
          center: _p.set(x, a.ay + ARCH_HEIGHT * s * 0.45, z),
          half: new THREE.Vector3(((ARCH_SPAN / 2) + 4) * s, ARCH_HEIGHT * s * 0.5, 5 * s),
          yaw: a.yaw,
          hp: CFG.arches.hp,
          height: ARCH_HEIGHT * s,
          colliders: handles,
          onHit: (_hd, hit) => {
            if (hit.amount > 30) this.ctx.damage?.debris.burst(hit.point, { count: 4, size: 0.8, look: 'crystal', speed: 9 });
          },
          onDestroyed: () => {
            if (!this.toBreak.includes(key)) this.toBreak.push(key);
          },
        });
      }
    } catch (err) {
      reportError('[crystals] arch collider failed', err);
      this.dropBody(a);
    }
  }

  private dropBody(a: Arch): void {
    if (a.dmg) {
      try {
        a.dmg.unregister();
      } catch {
        /* gone */
      }
      a.dmg = null;
    }
    if (a.body) {
      try {
        this.ctx.physics.world.removeRigidBody(a.body);
      } catch {
        /* gone */
      }
      a.body = null;
    }
  }

  /** The crystal segments of an arch (LOCAL a → b, radius) for the shard rain. */
  private segsOf(a: Arch, out: number[]): number[] {
    out.length = 0;
    const off = this.ctx.origin.offset;
    const s = a.scale;
    const half = ARCH_SPAN / 2;
    const H = ARCH_HEIGHT - 6;
    const c = Math.cos(a.yaw);
    const sn = Math.sin(a.yaw);
    // model (mx, my, mz) → LOCAL: rotate about Y by yaw (x' = x cos + z sin, z' = −x sin + z cos)
    const P = (mx: number, my: number, mz: number, i: number) => {
      out[i] = a.ax - off.x + (mx * c + mz * sn) * s;
      out[i + 1] = a.ay - 1 + my * s;
      out[i + 2] = a.az - off.z + (-mx * sn + mz * c) * s;
    };
    let o = 0;
    for (const side of [-1, 1]) {
      P(side * (half + 2), -3, 0, o);
      P(side * 1, H - 3, 0, o + 3);
      out[o + 6] = 3.4 * s;
      o += 7;
    }
    P(0, H - 2, 0, o);
    P(0, H + 12, 0, o + 3);
    out[o + 6] = 2.6 * s;
    return out;
  }

  private segBuf: number[] = [];

  /** Shatter an arch now (a blast, a crash through D01, `crystals arch break`). */
  burst(key: string): boolean {
    const a = this.arches.get(key);
    if (!a || this.broken.has(key)) return false;
    this.broken.add(key);
    this.stats.broken = this.broken.size;
    const segs = this.segsOf(a, this.segBuf);
    const off = this.ctx.origin.offset;
    this.onBurst?.(segs, a.ax - off.x, a.ay, a.az - off.z, ARCH_HEIGHT * a.scale, key);
    this.drop(a);
    const i = this.list.indexOf(a);
    if (i >= 0) this.list.splice(i, 1);
    this.dirtyMesh = true;
    return true;
  }

  /** A blast at a LOCAL point: arches whose legs it reaches burst. */
  blastAt(p: THREE.Vector3, radius: number): number {
    const off = this.ctx.origin.offset;
    let n = 0;
    for (let i = this.list.length - 1; i >= 0; i--) {
      const a = this.list[i];
      const d = len2(a.ax - off.x - p.x, a.az - off.z - p.z);
      if (d > (ARCH_SPAN / 2 + 8) * a.scale + radius) continue;
      if (p.y > a.ay + ARCH_HEIGHT * a.scale * 1.2 + radius) continue;
      // queued: a blast reaches us from inside D01's apply (never unregister a destructible in there)
      if (!this.broken.has(a.key) && !this.toBreak.includes(a.key)) {
        this.toBreak.push(a.key);
        n++;
      }
    }
    return n;
  }

  /** The nearest arches (ABSOLUTE), nearest first. */
  nearest(n: number): readonly Arch[] {
    return this.list.slice(0, n);
  }

  onOriginShift(): void {
    this.dirtyMesh = true;
  }

  restore(): void {
    this.broken.clear();
    this.stats.broken = 0;
    this.scanT = 0;
    this.lastX = NaN;
  }

  private clearAll(): void {
    for (const a of this.arches.values()) this.dropBody(a);
    this.arches.clear();
    this.list.length = 0;
    this.mesh.count = 0;
    this.stats.arches = 0;
    this.lastX = NaN;
  }

  dispose(): void {
    this.clearAll();
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.material.dispose();
    this.mesh.dispose();
  }
}
