import * as THREE from 'three';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { setUpdateRange } from '../../core/nogc';
import type { GameContext } from '../../game/contracts';
import { MATS, PF, type PetMat } from './config';
import { instMaterial } from './Materials';

/**
 * T2-N13 · frozen fireballs. A record of the explosions of the last `fireWindow` s (ABSOLUTE centre, fireball radius,
 * game time); a pulse turns every recorded fireball in its sphere into a sculpture: 12–40 noise-displaced lumps sized
 * by age (young = a tight blossom with a white-hot core, old = a tall sooty column), drawn by ONE InstancedMesh per
 * material (instance colours: fire palette × the material), plus one Fixed body of ball colliders (drive up a frozen
 * explosion). The live F01 puffs keep fading on their own (no clear hook yet).
 */

const REC = 48;
const CAP = 1200;
const COL_GROUPS = groups(G.WORLD, G.ALL);

export interface Sculpture {
  id: number;
  kind: PetMat;
  /** LOCAL centre, fireball radius (m), blast reach (m), age when frozen (s). */
  x: number;
  y: number;
  z: number;
  r: number;
  reach: number;
  age: number;
  /** Lumps: x, y, z (LOCAL), size, r, g, b per lump. */
  lumps: Float32Array;
  n: number;
  body: number;
  cols: number[];
  group: number;
}

const FIRE = [new THREE.Color(0xfff6d8), new THREE.Color(0xffc24a), new THREE.Color(0xff7a2a), new THREE.Color(0xc4381a), new THREE.Color(0x3a302c)];
const KIND_TINT: Record<PetMat, { c: THREE.Color; k: number }> = {
  marble: { c: new THREE.Color(0xf1ebe0), k: 0.72 },
  gold: { c: new THREE.Color(0xffcf5a), k: 0.68 },
  glass: { c: new THREE.Color(0xffd9a0), k: 0.2 },
  ice: { c: new THREE.Color(0xdff3ff), k: 0.6 },
};

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _c = new THREE.Color();
const _t = { x: 0, y: 0, z: 0 };

export class FrozenFires {
  // ── the record (ABSOLUTE) ──
  private readonly rx = new Float64Array(REC);
  private readonly ry = new Float64Array(REC);
  private readonly rz = new Float64Array(REC);
  private readonly rr = new Float32Array(REC);
  private readonly rreach = new Float32Array(REC);
  private readonly rt = new Float64Array(REC).fill(-1e9);
  private ri = 0;
  private time = 0;
  // ── sculptures ──
  readonly list: Sculpture[] = [];
  private serial = 0;
  private readonly meshes: Record<PetMat, THREE.InstancedMesh>;
  private readonly dirty: Record<PetMat, boolean> = { marble: false, gold: false, glass: false, ice: false };
  private readonly geo = new THREE.IcosahedronGeometry(1, 1);

  constructor(private readonly ctx: GameContext) {
    const mk = (k: PetMat): THREE.InstancedMesh => {
      const m = new THREE.InstancedMesh(this.geo, instMaterial(k), CAP);
      m.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(CAP * 3), 3);
      m.count = 0;
      m.frustumCulled = false;
      m.castShadow = k !== 'glass';
      m.receiveShadow = true;
      m.userData.noOriginShift = true;
      m.userData.owner = 'petrify';
      m.name = `petrify.fireballs.${k}`;
      return m;
    };
    this.meshes = { marble: mk('marble'), gold: mk('gold'), glass: mk('glass'), ice: mk('ice') };
  }

  init(): void {
    for (const k of MATS) this.ctx.engine.scene.add(this.meshes[k]);
  }

  /** Record a blast (LOCAL position; fireball radius m; damage reach m). */
  record(p: THREE.Vector3, fireball: number, reach: number): void {
    if (!p || !Number.isFinite(p.x + p.y + p.z) || !(fireball > 0)) return;
    const o = this.ctx.origin.offset;
    const i = this.ri;
    this.ri = (i + 1) % REC;
    this.rx[i] = p.x + o.x;
    this.ry[i] = p.y;
    this.rz[i] = p.z + o.z;
    this.rr[i] = fireball;
    this.rreach[i] = Math.max(reach, fireball * 2.5);
    this.rt[i] = this.time;
  }

  tick(dt: number): void {
    this.time += dt;
    for (const k of MATS) if (this.dirty[k]) this.rebuild(k);
  }

  /** Freeze every recorded fireball within r of a LOCAL centre into `kind`; returns the new sculptures. */
  freezeNear(cx: number, cy: number, cz: number, r: number, kind: PetMat, group: number, out: Sculpture[]): number {
    const o = this.ctx.origin.offset;
    let n = 0;
    for (let i = 0; i < REC; i++) {
      const age = this.time - this.rt[i];
      if (age < 0 || age > PF.fireWindow) continue;
      const x = this.rx[i] - o.x, y = this.ry[i], z = this.rz[i] - o.z;
      const R = this.rr[i];
      const d = Math.sqrt((x - cx) ** 2 + (y - cy) ** 2 + (z - cz) ** 2);
      if (d > r + R) continue;
      this.rt[i] = -1e9; // consumed
      const s = this.build(x, y, z, R, this.rreach[i], age, kind, group);
      if (s) {
        out.push(s);
        n++;
      }
    }
    return n;
  }

  private build(x: number, y: number, z: number, R: number, reach: number, age: number, kind: PetMat, group: number): Sculpture | null {
    let used = 0;
    for (const s of this.list) if (s.kind === kind) used += s.n;
    const grow = THREE.MathUtils.clamp(0.55 + age * 0.6, 0.55, 1.6);
    const n = Math.min(CAP - used, Math.round(THREE.MathUtils.clamp(PF.lumpsMin + R * 0.9, PF.lumpsMin, PF.lumpsMax)) + (age > 1.5 ? 10 : 0));
    if (n <= 0) return null;
    const L = new Float32Array(n * 7);
    const tint = KIND_TINT[kind];
    const column = age > 1.5;
    const g = this.groundAt(x, z);
    for (let i = 0; i < n; i++) {
      const smoke = column && i >= n - 10;
      let lx: number, ly: number, lz: number, ls: number, heat: number;
      if (smoke) {
        // a column of smoke lumps from the ground up into the blossom
        const k = (i - (n - 10)) / 10;
        lx = x + (Math.random() - 0.5) * R * 0.5;
        lz = z + (Math.random() - 0.5) * R * 0.5;
        ly = g + (y + R * grow * 0.5 - g) * k;
        ls = R * (0.22 + 0.12 * Math.random()) * (1 - 0.4 * k);
        heat = 0.95;
      } else {
        // a cauliflower blossom: radius ∝ cube-root, displaced, hot inside
        const u = Math.random(), v = Math.random(), w = Math.cbrt(Math.random());
        const th = u * Math.PI * 2, ph = Math.acos(2 * v - 1);
        const rr = R * grow * (0.15 + 0.75 * w);
        lx = x + Math.sin(ph) * Math.cos(th) * rr;
        ly = y + Math.cos(ph) * rr * 0.8 + (column ? R * grow * 0.5 : 0);
        lz = z + Math.sin(ph) * Math.sin(th) * rr;
        ls = R * grow * (0.22 + 0.2 * Math.random()) * (1.1 - 0.4 * w);
        heat = THREE.MathUtils.clamp(w * 0.9 + age * 0.25 + (Math.random() - 0.5) * 0.2, 0, 1);
      }
      ly = Math.max(g + ls * 0.4, ly);
      // fire palette by heat
      const f = heat * (FIRE.length - 1);
      const a = Math.min(FIRE.length - 2, Math.floor(f));
      _c.copy(FIRE[a]).lerp(FIRE[a + 1], f - a);
      _c.lerp(tint.c, tint.k);
      const o = i * 7;
      L[o] = lx;
      L[o + 1] = ly;
      L[o + 2] = lz;
      L[o + 3] = ls;
      L[o + 4] = _c.r;
      L[o + 5] = _c.g;
      L[o + 6] = _c.b;
    }
    const s: Sculpture = { id: ++this.serial, kind, x, y, z, r: R * grow, reach, age, lumps: L, n, body: NaN, cols: [], group };
    this.makeBody(s);
    this.list.push(s);
    this.dirty[kind] = true;
    return s;
  }

  private makeBody(s: Sculpture): void {
    const ctx = this.ctx;
    try {
      const b = ctx.physics.world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(s.x, s.y, s.z));
      s.body = b.handle;
      // the biggest lumps carry a collider
      const idx: number[] = [];
      for (let i = 0; i < s.n; i++) idx.push(i);
      idx.sort((a, c) => s.lumps[c * 7 + 3] - s.lumps[a * 7 + 3]);
      const m = Math.min(PF.lumpColliders, idx.length);
      for (let k = 0; k < m; k++) {
        const i = idx[k];
        const o = i * 7;
        const cd = RAPIER.ColliderDesc.ball(Math.max(0.3, s.lumps[o + 3] * 0.85))
          .setTranslation(s.lumps[o] - s.x, s.lumps[o + 1] - s.y, s.lumps[o + 2] - s.z)
          .setCollisionGroups(COL_GROUPS)
          .setFriction(0.9)
          .setActiveEvents(RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS)
          .setContactForceEventThreshold(PF.breakForce[s.kind] ?? 60000);
        const c = ctx.physics.world.createCollider(cd, b);
        ctx.physics.tag(c, { kind: 'misc', material: s.kind === 'gold' ? 'metal' : s.kind === 'marble' ? 'rock' : 'glass' });
        s.cols.push(c.handle);
      }
    } catch (err) {
      reportError('[petrify] frozen fireball body failed', err);
    }
  }

  /** Remove a sculpture (shatter / thaw / clear). */
  remove(s: Sculpture): void {
    const i = this.list.indexOf(s);
    if (i < 0) return;
    this.list.splice(i, 1);
    const b = this.ctx.physics.world.getRigidBody(s.body);
    if (b) {
      try {
        this.ctx.physics.world.removeRigidBody(b);
      } catch {
        /* gone */
      }
    }
    s.body = NaN;
    s.cols.length = 0;
    this.dirty[s.kind] = true;
  }

  private rebuild(k: PetMat): void {
    this.dirty[k] = false;
    const m = this.meshes[k];
    const arr = m.instanceMatrix.array as Float32Array;
    const ic = m.instanceColor!;
    let j = 0;
    for (const s of this.list) {
      if (s.kind !== k) continue;
      for (let i = 0; i < s.n && j < CAP; i++, j++) {
        const o = i * 7;
        const sz = s.lumps[o + 3];
        _q.setFromAxisAngle(_p.set(0.3, 1, 0.2).normalize(), (i * 2.39996) % 6.283);
        _p.set(s.lumps[o], s.lumps[o + 1], s.lumps[o + 2]);
        _s.set(sz, sz * 0.92, sz);
        _m.compose(_p, _q, _s);
        _m.toArray(arr, j * 16);
        ic.setXYZ(j, s.lumps[o + 4], s.lumps[o + 5], s.lumps[o + 6]);
      }
    }
    m.count = j;
    if (j > 0) {
      setUpdateRange(m.instanceMatrix, j * 16);
      setUpdateRange(ic, j * 3);
    }
    m.instanceMatrix.needsUpdate = true;
    ic.needsUpdate = true;
  }

  /** Size ray (T2-N13-b): one sculpture scaled by k about the LOCAL pivot (lumps, its body and ball colliders). */
  scale(s: Sculpture, px: number, py: number, pz: number, k: number): void {
    s.x = px + (s.x - px) * k;
    s.y = py + (s.y - py) * k;
    s.z = pz + (s.z - pz) * k;
    s.r *= k;
    s.reach *= k;
    const L = s.lumps;
    for (let i = 0; i < s.n; i++) {
      const o = i * 7;
      L[o] = px + (L[o] - px) * k;
      L[o + 1] = py + (L[o + 1] - py) * k;
      L[o + 2] = pz + (L[o + 2] - pz) * k;
      L[o + 3] *= k;
    }
    const w = this.ctx.physics.world;
    const b = w.getRigidBody(s.body);
    if (b) {
      try {
        _t.x = s.x;
        _t.y = s.y;
        _t.z = s.z;
        b.setTranslation(_t, false);
        for (const h of s.cols) {
          const c = w.getCollider(h);
          if (!c) continue;
          c.setRadius(c.radius() * k);
          const t = c.translationWrtParent();
          if (t) {
            _t.x = t.x * k;
            _t.y = t.y * k;
            _t.z = t.z * k;
            c.setTranslationWrtParent(_t);
          }
        }
      } catch (err) {
        reportError('[petrify] frozen fireball resize failed', err);
      }
    }
    this.dirty[s.kind] = true;
  }

  shift(dx: number, dz: number): void {
    for (const s of this.list) {
      s.x -= dx;
      s.z -= dz;
      for (let i = 0; i < s.n; i++) {
        s.lumps[i * 7] -= dx;
        s.lumps[i * 7 + 2] -= dz;
      }
      this.dirty[s.kind] = true;
    }
  }

  /** The sculpture owning a collider handle, or null. */
  byCollider(h: number): Sculpture | null {
    for (const s of this.list) if (s.cols.includes(h)) return s;
    return null;
  }

  private groundAt(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  clear(): void {
    while (this.list.length) this.remove(this.list[this.list.length - 1]);
    for (const k of MATS) this.rebuild(k);
  }

  dispose(): void {
    this.clear();
    for (const k of MATS) {
      this.meshes[k].removeFromParent();
      this.meshes[k].dispose();
    }
    this.geo.dispose();
  }
}
