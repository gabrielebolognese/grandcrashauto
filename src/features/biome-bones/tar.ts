import * as THREE from 'three';
import { CONFIG } from '../../config';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { BONE, TAR_HIT, tarAt, tarPitsInRect, type TarPit } from '../../terrain/bones/kit';
import { noiseFor } from '../../terrain/gen/noise';
import { bezierPath, GeoBuf, lin, tube, vertebra } from '../../terrain/models/boneGeo';
import type { WonderDust } from '../wonders/Dust';
import { BC } from './config';
import { boneMaterial } from './material';

/**
 * B17 · Tar pits: the pure pits (kit `tarPitsInRect`, Worley blobs R 20–80 m in the cracked pans; the def digs a 1.5 m
 * bowl and paints it black) get a glossy black surface 0.3 m under the rim with slow bubbles swelling and popping (ONE
 * instanced disc, the bubbles in the shader), fossils that surface and sink again (ONE instanced mesh, bone material),
 * a car that stops in them sinks (heavy drag, then the tar takes it: splash, reset), and fire: a blast in a pit sets
 * it alight (fuel fires + a black smoke column); a big one (a tanker) makes it erupt in a tar geyser.
 */

const CAP = 64;
const FCAP = 32;

export interface Pit {
  p: TarPit;
  rimY: number;
  slot: number;
  fossil: number;
  phase: number;
  burn: number;
}

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _e = new THREE.Euler();
const _lv = { x: 0, y: 0, z: 0 };
const _lvT = new THREE.Vector3();
const _v3 = new THREE.Vector3();

function discMaterial(): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({ color: BONE.tar, roughness: 0.14, metalness: 0.05 });
  mat.name = 'bones.tar';
  mat.onBeforeCompile = (sh) => {
    sh.uniforms.uTime = GLOBAL_UNIFORMS.uTime;
    sh.uniforms.uTarOrigin = TAR_UNIFORMS.uTarOrigin;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vTarP;\nuniform vec2 uTarOrigin;')
      .replace('#include <fog_vertex>', '#include <fog_vertex>\n{ vec4 tw = modelMatrix * instanceMatrix * vec4(position, 1.0); vTarP = tw.xz + uTarOrigin; }');
    sh.fragmentShader = sh.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
varying vec2 vTarP;
uniform float uTime;
float tarH(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }`,
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
{
  // bubbles: one per 2.6 m cell (2 in 5 cells), swelling over ~4 s then popping into a ring
  vec2 cellP = vTarP / 2.6;
  vec2 ci = floor(cellP);
  float h = tarH(ci);
  float on = step(0.6, h);
  vec2 c = ci + 0.25 + 0.5 * vec2(tarH(ci + 3.1), tarH(ci + 7.7));
  float ph = fract(uTime * (0.18 + 0.12 * h) + h * 9.0);
  float d = length(cellP - c);
  float r = 0.42 * ph;
  float dome = (1.0 - smoothstep(r * 0.55, r, d)) * on * step(ph, 0.92);
  float ring = smoothstep(r - 0.08, r, d) * (1.0 - smoothstep(r, r + 0.05, d)) * on;
  float pop = step(0.92, ph) * (1.0 - smoothstep(0.0, 0.3 * (ph - 0.9) * 10.0, abs(d - (ph - 0.92) * 4.0))) * on;
  diffuseColor.rgb += vec3(0.05, 0.045, 0.04) * (dome * 0.8 + ring * 1.4 + pop);
  totalEmissiveRadiance += vec3(0.02, 0.018, 0.016) * ring;
}`,
      );
  };
  mat.customProgramCacheKey = () => 'bones-tar-v1';
  return mat;
}

export const TAR_UNIFORMS = { uTarOrigin: { value: new THREE.Vector2() } };

/** A small fossil: a curled rib and a vertebra (metres, ~6 m). */
function fossilGeometry(): THREE.BufferGeometry {
  const buf = new GeoBuf();
  const cb = lin(BONE.old, new THREE.Color());
  tube(buf, bezierPath([0, 0, 0, 1.2, 2.4, 0.4, 3.4, 2.6, 0.2, 4.6, 0.2, -0.2], 8), 0.32, 0.16, 6, cb, 0.35, true, 1);
  const tmp = new GeoBuf();
  vertebra(tmp, 1, BONE.old, BONE.darkAsh);
  const k = 0.7;
  const base = buf.count;
  for (let v = 0; v < tmp.count; v++) {
    buf.pos.push(tmp.pos[v * 3] * k - 1.4, tmp.pos[v * 3 + 1] * k + 0.2, tmp.pos[v * 3 + 2] * k + 0.8);
    buf.nrm.push(tmp.nrm[v * 3], tmp.nrm[v * 3 + 1], tmp.nrm[v * 3 + 2]);
    buf.col.push(tmp.col[v * 3] * 0.7, tmp.col[v * 3 + 1] * 0.7, tmp.col[v * 3 + 2] * 0.7);
  }
  for (const ix of tmp.idx) buf.idx.push(base + ix);
  return buf.toGeometry();
}

export class TarPits {
  readonly mesh: THREE.InstancedMesh;
  readonly fossils: THREE.InstancedMesh;
  private pits: Pit[] = [];
  private byId = new Map<number, Pit>();
  private scanT = 0;
  private stuck = 0;
  private glugT = 0;
  private time = 0;
  private free: number[] = [];
  private ffree: number[] = [];
  readonly stats = { pits: 0, swallowed: 0, fires: 0, eruptions: 0 };
  private scratch: TarPit[] = [];

  constructor(
    readonly ctx: GameContext,
    readonly dust: WonderDust,
  ) {
    const disc = new THREE.CircleGeometry(1, 40);
    disc.rotateX(-Math.PI / 2);
    this.mesh = new THREE.InstancedMesh(disc, discMaterial(), CAP);
    this.mesh.name = 'bones.tar';
    this.mesh.userData.owner = 'bones';
    this.mesh.count = 0;
    this.mesh.frustumCulled = false;
    this.mesh.receiveShadow = true;
    this.mesh.userData.noOriginShift = true;
    this.fossils = new THREE.InstancedMesh(fossilGeometry(), boneMaterial(ctx), FCAP);
    this.fossils.name = 'bones.fossils';
    this.fossils.userData.owner = 'bones';
    this.fossils.count = 0;
    this.fossils.frustumCulled = false;
    this.fossils.userData.noOriginShift = true;
    for (let i = CAP - 1; i >= 0; i--) this.free.push(i);
    for (let i = FCAP - 1; i >= 0; i--) this.ffree.push(i);
    // hide every slot (zero scale)
    _m.makeScale(0, 0, 0);
    for (let i = 0; i < CAP; i++) this.mesh.setMatrixAt(i, _m);
    for (let i = 0; i < FCAP; i++) this.fossils.setMatrixAt(i, _m);
  }

  get count(): number {
    return this.pits.length;
  }

  /** The pits near an ABSOLUTE point (read-only view). */
  all(): readonly Pit[] {
    return this.pits;
  }

  /** Per frame while the bone wastes are near (`on`). */
  update(dt: number, realDt: number, on: boolean): void {
    this.time += dt;
    const o = this.ctx.origin.offset;
    TAR_UNIFORMS.uTarOrigin.value.set(o.x, o.z);
    if (!on) {
      if (this.pits.length) this.clear();
      return;
    }
    if ((this.scanT -= realDt) <= 0) {
      this.scanT = 1;
      this.scan();
    }
    this.mesh.count = CAP;
    this.fossils.count = FCAP;
    // fossils bob: surface, roll, sink again (~30 s)
    let fd = false;
    for (const p of this.pits) {
      // burning pits: smoke keeps rolling
      if (p.burn > 0) {
        p.burn -= dt;
        if (Math.random() < dt * 3) this.dust.puff(p.p.ax - o.x + (Math.random() - 0.5) * p.p.r, p.rimY + 4, p.p.az - o.z + (Math.random() - 0.5) * p.p.r, 0, 9 + Math.random() * 8, 0, p.p.r * 0.5, p.p.r * 0.06, 30, 0.55, 0.95, 0.08, 0.6);
      }
      if (p.fossil < 0) continue;
      const t = this.time * (0.2 + 0.05 * Math.sin(p.phase * 3)) + p.phase;
      const y = p.rimY - 0.3 - 2.4 + 2.9 * Math.max(0, Math.sin(t * 0.21));
      _p.set(p.p.ax - o.x + Math.cos(p.phase) * p.p.r * 0.35, y, p.p.az - o.z + Math.sin(p.phase) * p.p.r * 0.35);
      _e.set(0.25 * Math.sin(t * 0.33), p.phase * 2 + t * 0.03, 0.2 * Math.cos(t * 0.27));
      _q.setFromEuler(_e);
      _s.setScalar(0.8 + 0.5 * ((p.phase * 7) % 1) + p.p.r / 80);
      _m.compose(_p, _q, _s);
      this.fossils.setMatrixAt(p.fossil, _m);
      fd = true;
    }
    if (fd) this.fossils.instanceMatrix.needsUpdate = true;
    this.player(dt);
  }

  private scan(): void {
    const ctx = this.ctx;
    const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    const o = ctx.origin.offset;
    const ax = f.x + o.x;
    const az = f.z + o.z;
    const R = BC.tarRadius;
    const seed = CONFIG.game.seed;
    const n = noiseFor(seed);
    const list = this.scratch;
    list.length = 0;
    tarPitsInRect(seed, n, ax - R, az - R, ax + R, az + R, list);
    const keep = new Set<number>();
    for (const tp of list) {
      if ((tp.ax - ax) ** 2 + (tp.az - az) ** 2 > R * R) continue;
      // only where the bone wastes are (the def digs the bowl only there)
      let biome = '';
      try {
        biome = ctx.terrain?.biomeDefAt?.(tp.ax - o.x, tp.az - o.z)?.key ?? '';
      } catch {
        biome = '';
      }
      if (biome !== 'bones') continue;
      keep.add(tp.id);
      if (this.byId.has(tp.id) || !this.free.length) continue;
      this.add(tp);
    }
    for (let i = this.pits.length - 1; i >= 0; i--) {
      const p = this.pits[i];
      if (keep.has(p.p.id)) continue;
      this.remove(i);
    }
    this.rewrite();
    this.stats.pits = this.pits.length;
  }

  private add(tp: TarPit): void {
    const o = this.ctx.origin.offset;
    // the rim: the lowest ground just outside the bowl
    let rim = Infinity;
    for (let k = 0; k < 6; k++) {
      const a = (k / 6) * Math.PI * 2;
      let h = NaN;
      try {
        h = this.ctx.world.groundHeightAt(tp.ax - o.x + Math.cos(a) * tp.r * 1.25, tp.az - o.z + Math.sin(a) * tp.r * 1.25);
      } catch {
        h = NaN;
      }
      if (Number.isFinite(h)) rim = Math.min(rim, h);
    }
    if (!Number.isFinite(rim)) return;
    const slot = this.free.pop()!;
    const p: Pit = { p: { ...tp }, rimY: rim, slot, fossil: tp.r > 32 && this.ffree.length ? this.ffree.pop()! : -1, phase: (tp.id * 0.618) % 6.28, burn: 0 };
    this.pits.push(p);
    this.byId.set(tp.id, p);
  }

  private remove(i: number): void {
    const p = this.pits[i];
    _m.makeScale(0, 0, 0);
    this.mesh.setMatrixAt(p.slot, _m);
    this.free.push(p.slot);
    if (p.fossil >= 0) {
      this.fossils.setMatrixAt(p.fossil, _m);
      this.ffree.push(p.fossil);
    }
    this.byId.delete(p.p.id);
    this.pits.splice(i, 1);
    this.mesh.instanceMatrix.needsUpdate = true;
    this.fossils.instanceMatrix.needsUpdate = true;
  }

  /** Instance matrices from the ABSOLUTE pits (scan + origin shift). */
  rewrite(): void {
    const o = this.ctx.origin.offset;
    for (const p of this.pits) {
      _p.set(p.p.ax - o.x, p.rimY - 0.3, p.p.az - o.z);
      _q.identity();
      _s.set(p.p.r * 1.02, 1, p.p.r * 1.02);
      _m.compose(_p, _q, _s);
      this.mesh.setMatrixAt(p.slot, _m);
    }
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  /** The pit under a LOCAL point (u = d / R < 1) or null. */
  pitAt(x: number, z: number): Pit | null {
    const o = this.ctx.origin.offset;
    const u = tarAt(CONFIG.game.seed, noiseFor(CONFIG.game.seed), x + o.x, z + o.z);
    if (u >= 1) return null;
    return this.byId.get(TAR_HIT.id) ?? null;
  }

  /** The player's car in tar: drag, glugs, then the pit takes it. */
  private player(dt: number): void {
    const ctx = this.ctx;
    const v = ctx.vehicle;
    if (ctx.game.mode !== 'car' || !v.active || v.state.exploded) {
      this.stuck = 0;
      return;
    }
    const pos = v.state.position;
    const p = this.pitAt(pos.x, pos.z);
    if (!p || pos.y > p.rimY + 1.5) {
      this.stuck = Math.max(0, this.stuck - dt * 2);
      return;
    }
    const ch = v.chassis;
    if (ch) {
      const lv = ch.linvel(_lvT);
      const k = Math.exp(-BC.tarDrag * dt);
      _lv.x = lv.x * k;
      _lv.y = Math.min(lv.y, 0.2);
      _lv.z = lv.z * k;
      ch.setLinvel(_lv, true);
    }
    const sp = Math.sqrt(v.state.velocity.x ** 2 + v.state.velocity.z ** 2);
    if ((this.glugT -= dt) <= 0) {
      this.glugT = 0.35;
      this.dust.puff(pos.x + (Math.random() - 0.5) * 3, p.rimY + 0.4, pos.z + (Math.random() - 0.5) * 3, 0, 1.5, 0, 1.6, 0.5, 3, 0.6, 1, 0.6, 0.2);
    }
    if (sp < BC.tarStop) this.stuck += dt;
    else this.stuck = Math.max(0, this.stuck - dt);
    if (this.stuck > BC.tarSwallow) {
      this.stuck = -4;
      this.stats.swallowed++;
      for (let k = 0; k < 10; k++) {
        const a = (k / 10) * Math.PI * 2;
        this.dust.puff(pos.x, p.rimY + 0.5, pos.z, Math.cos(a) * 6, 4 + Math.random() * 4, Math.sin(a) * 6, 3, 1.2, 6, 0.8, 1, 0.5, 0.3);
      }
      ctx.events.emit('toast', { text: '🕳️ The tar pit swallowed you. It keeps what it takes.' });
      ctx.events.emit('bones.sfx', { kind: 'groan', position: pos.clone(), freq: 0, gain: 0.4 });
      setTimeout(() => {
        try {
          ctx.game.requestReset({ keepScene: true }); // T4 hook (FR-0019)
        } catch {
          /* gone */
        }
      }, 900);
    }
  }

  /** A blast (LOCAL): in a pit → tar fire; a big one → a tar geyser. Returns true when a pit caught. */
  onBlast(pos: THREE.Vector3, tier: string): boolean {
    const o = this.ctx.origin.offset;
    let hit: Pit | null = null;
    for (const p of this.pits) {
      const d = Math.sqrt((p.p.ax - o.x - pos.x) ** 2 + (p.p.az - o.z - pos.z) ** 2);
      if (d < p.p.r + 18 && pos.y < p.rimY + 30) {
        hit = p;
        break;
      }
    }
    if (!hit) return false;
    this.ignite(hit, tier === 'huge' || tier === 'nuke');
    return true;
  }

  ignite(p: Pit, big: boolean): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const cx = p.p.ax - o.x;
    const cz = p.p.az - o.z;
    // already burning: a small one only keeps it going (the blast and its legacy event arrive together)
    if (p.burn > 5 && !big) {
      p.burn = Math.max(p.burn, 45);
      return;
    }
    p.burn = Math.max(p.burn, big ? 90 : 45);
    this.stats.fires++;
    const fires = big ? 5 : 2;
    for (let k = 0; k < fires; k++) {
      const a = (k / fires) * Math.PI * 2 + Math.random();
      const r = k === 0 ? 0 : p.p.r * 0.55;
      try {
        ctx.fx.fuelFire?.({ position: _v3.set(cx + Math.cos(a) * r, p.rimY - 0.2, cz + Math.sin(a) * r).clone(), size: Math.max(8, p.p.r * (k === 0 ? 0.7 : 0.4)), duration: big ? 80 : 45, onWater: false });
      } catch {
        /* optional */
      }
    }
    // black smoke column
    for (let k = 0; k < (big ? 14 : 7); k++) this.dust.puff(cx + (Math.random() - 0.5) * p.p.r, p.rimY + 6 + k * 6, cz + (Math.random() - 0.5) * p.p.r, (Math.random() - 0.5) * 4, 14 + Math.random() * 16, (Math.random() - 0.5) * 4, p.p.r * 0.6, p.p.r * 0.08, 50, 0.7, 1, 0.08, 0.5);
    if (big) {
      // the geyser: a tar fountain + a ring of burning splashes
      this.stats.eruptions++;
      for (let k = 0; k < 18; k++) {
        const a = Math.random() * Math.PI * 2;
        const sp = 6 + Math.random() * 18;
        this.dust.puff(cx, p.rimY + 2, cz, Math.cos(a) * sp, 40 + Math.random() * 45, Math.sin(a) * sp, 5 + Math.random() * 8, 1.5, 14, 0.95, 1, 0.35, 0);
      }
      try {
        ctx.damage?.apply({ position: _v3.set(cx, p.rimY, cz).clone(), radius: p.p.r + 25, impulse: 14, kind: 'fire', source: 'bones.tar' });
      } catch {
        /* optional */
      }
      ctx.events.emit('toast', { text: '🔥 The tar pit erupted!' });
    }
  }

  /** The nearest pit to a LOCAL point (commands). */
  nearest(x: number, z: number): Pit | null {
    const o = this.ctx.origin.offset;
    let best: Pit | null = null;
    let bd = Infinity;
    for (const p of this.pits) {
      const d = (p.p.ax - o.x - x) ** 2 + (p.p.az - o.z - z) ** 2;
      if (d < bd) {
        bd = d;
        best = p;
      }
    }
    return best;
  }

  clear(): void {
    for (let i = this.pits.length - 1; i >= 0; i--) this.remove(i);
    this.mesh.count = 0;
    this.fossils.count = 0;
    this.stats.pits = 0;
  }

  dispose(): void {
    this.clear();
    this.mesh.removeFromParent();
    this.fossils.removeFromParent();
    this.mesh.geometry.dispose();
    (this.mesh.material as THREE.Material).dispose();
    this.fossils.geometry.dispose();
  }
}
