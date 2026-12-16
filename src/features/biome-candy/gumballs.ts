import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { CONFIG } from '../../config';
import { len2 } from '../../core/math';
import { G, RAPIER, groups } from '../../core/Physics';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { GLOBE, GLOBE_CELL, globePadLevel, globeSite, type GlobeSite } from '../../terrain/candy/kit';
import { lakeAt } from '../../terrain/gen/height';
import { noiseFor } from '../../terrain/gen/noise';
import { Acc, lathe, lin } from '../../terrain/models/candyGeo';
import type { DestructibleHandle } from '../damage/types';
import { candyAt } from './soda';
import type { CandySound } from './sound';

/**
 * B18 · the Gumball Globe and the gumball flood.
 *  - Sites: one candidate per 15 km cell (kit `globeSite`, never on a cake; the def flattens a 300 m checkered pad
 *    there), accepted live when the sugarlands own the pad (centre + 4 rim points) and no lake is on it. The nearest
 *    accepted globe within `drawR` is drawn (ONE set of meshes re-posed: stand, packed-gumball fill, glass), with a
 *    fixed body (glass ball + stand cylinder) and a D01 handle within `colR`.
 *  - The globe: a red lathe stand (base, neck, cup, coin box, crank), a 200 m glass sphere (fresnel, transparent) full
 *    of gumballs (the fill sphere's fragment shader paints packed balls in 10 colours: 3D cells on the object position)
 *    and a red cap. D01 hp 2600 (bullets × 0.15); a hard crash into the glass, a plane into it, `gumballs` or the hp
 *    running out SHATTERS it (D06 shard bursts + 240 own glass panes tumbling onto the pad, slow-mo, director moment,
 *    crack + tinkle + rumble), the fill drains to the cup and the flood pours out.
 *  - The flood: 1,500 balls (low 400), r 1.4 m, 10 colours, ONE InstancedMesh (matrix = scale + translation, written
 *    straight into the buffer), emitted over 4.5 s from inside the sphere with an outward spill. Analytic: gravity,
 *    a 121² height grid (12 m, ±720 m, filled through ctx.tasks when the globe is chosen; fallback = pad level / a
 *    rate-limited `terrain.heightAt`), bounce, slope roll, friction. The ≤ 64 (low 16) non-frozen balls nearest to the
 *    player are real Rapier balls (they bounce over cars), handed back when far / frozen. Every ball freezes 30 s
 *    after it left (≤ 35 s for all); frozen balls stay as a pile until a world restore / cleanup. Positions LOCAL,
 *    shifted on `originShift`.
 */

const BR = 1.4;
const NMAX = 1500;
const GN = 121;
const GS = 12;
const GH = ((GN - 1) * GS) / 2;
const COLORS = [0xff3a4a, 0xffd84a, 0x5ad890, 0x5ab0ff, 0xb070f0, 0xff8ab8, 0xff8a2a, 0x7ad83a, 0xfff4f0, 0xe050c0];
const SPHERE_Y = GLOBE.baseH + GLOBE.neckH + GLOBE.R * 0.9;
const GLOBE_TAG = { globe: true };

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _v = new THREE.Vector3();
const _y = new THREE.Vector3(0, 1, 0);
const _c = new THREE.Color();
const _bt = { x: 0, y: 0, z: 0 };
const _lv = { x: 0, y: 0, z: 0 };

interface Shard {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  ax: number;
  az: number;
  spin: number;
  rot: number;
  size: number;
  age: number;
}

export class GumballGlobe {
  readonly group = new THREE.Group();
  private stand: THREE.Mesh;
  private fill: THREE.Mesh;
  private glass: THREE.Mesh;
  private readonly fillMat: THREE.MeshStandardMaterial;
  private readonly glassMat: THREE.MeshStandardMaterial;
  private readonly standMat: THREE.Material;
  readonly uFill = { value: GLOBE.R as number };
  /** Accepted sites (key → ok), broken globes (until a world restore). */
  private accepted = new Map<string, boolean>();
  readonly broken = new Set<string>();
  site: GlobeSite | null = null;
  padY = 0;
  private scanT = 0;
  private body: RAPIER_T.RigidBody | null = null;
  private ballCol = -1;
  private dmg: DestructibleHandle | null = null;
  /** The height grid around the current globe (ABSOLUTE origin gx0 / gz0), NaN = not yet sampled. */
  readonly grid = new Float32Array(GN * GN).fill(NaN);
  gx0 = 0;
  gz0 = 0;
  private gridRow = GN * GN;
  private gridKey = '';
  /** Drain animation (s since the shatter, < 0 = intact). */
  private drainT = -1;
  // shards
  private shards: Shard[] = [];
  readonly shardMesh: THREE.InstancedMesh;
  private holdT = 0;
  readonly flood: GumballFlood;
  stats = { globes: 0, shattered: 0 };

  constructor(
    private ctx: GameContext,
    private sound: CandySound,
  ) {
    this.group.name = 'candy.globe';
    this.group.userData.owner = 'candy';
    this.group.visible = false;
    // the stand: base plate, neck, cup, cap ring; coin box + crank (one lathe + boxes)
    const acc = new Acc();
    const red = lin(0xff3a4a);
    const redD = lin(0xd02838);
    const chrome = lin(0xe8e4f0);
    const B = GLOBE;
    lathe(acc, [B.baseR, 0, B.baseR, 6, B.baseR * 0.9, 10, B.baseR * 0.72, B.baseH, B.neckR, B.baseH + 4, B.neckR * 0.9, B.baseH + B.neckH * 0.6, B.neckR * 1.3, B.baseH + B.neckH, B.R * 0.55, B.baseH + B.neckH + 6, B.R * 0.62, B.baseH + B.neckH + 12, B.R * 0.6, B.baseH + B.neckH + 16], 40, (y01) => (y01 > 0.92 ? chrome : y01 < 0.08 ? redD : red));
    // the cap on top of the sphere
    const top = SPHERE_Y + B.R;
    lathe(acc, [B.R * 0.3, top - 6, B.R * 0.32, top - 2, B.R * 0.26, top + 10, B.R * 0.12, top + 18, 0, top + 20], 32, (y01) => (y01 < 0.2 ? chrome : red));
    // coin box + crank on the +Z face of the base
    const box = (cx: number, cy: number, cz: number, w: number, h: number, d: number, k: THREE.Color) => {
      const g = new THREE.BoxGeometry(w, h, d).toNonIndexed();
      const p = g.getAttribute('position');
      for (let i = 0; i < p.count; i += 3) acc.tri(cx + p.getX(i), cy + p.getY(i), cz + p.getZ(i), cx + p.getX(i + 1), cy + p.getY(i + 1), cz + p.getZ(i + 1), cx + p.getX(i + 2), cy + p.getY(i + 2), cz + p.getZ(i + 2), k.r, k.g, k.b);
      g.dispose();
    };
    box(0, B.baseH * 0.55, B.baseR * 0.78, 26, 16, 6, chrome);
    box(0, B.baseH * 0.55, B.baseR * 0.78 + 4, 14, 3, 3, lin(0x403840));
    box(16, B.baseH * 0.55, B.baseR * 0.78 + 6, 4, 4, 10, chrome);
    box(16, B.baseH * 0.55 + 7, B.baseR * 0.78 + 11, 3, 14, 3, chrome);
    this.standMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.28, metalness: 0.25 });
    this.stand = new THREE.Mesh(acc.geometry(), this.standMat);
    this.stand.castShadow = true;
    this.stand.receiveShadow = true;
    // the fill: packed gumballs (3D cells on the object position), drained from the top by uFill (object y)
    const fillMat = new THREE.MeshStandardMaterial({ roughness: 0.3, metalness: 0, side: THREE.DoubleSide });
    fillMat.name = 'candy.globeFill';
    const uFill = this.uFill;
    fillMat.onBeforeCompile = (sh) => {
      sh.uniforms.uFill = uFill;
      sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nvarying vec3 vGbO;').replace('#include <begin_vertex>', '#include <begin_vertex>\nvGbO = position;');
      sh.fragmentShader = sh.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>
uniform float uFill;
varying vec3 vGbO;
vec3 gbCol(float h) {
  float k = floor(h * 10.0);
  if (k < 1.0) return vec3(1.0, 0.04, 0.06);
  if (k < 2.0) return vec3(1.0, 0.69, 0.07);
  if (k < 3.0) return vec3(0.1, 0.69, 0.28);
  if (k < 4.0) return vec3(0.1, 0.43, 1.0);
  if (k < 5.0) return vec3(0.43, 0.16, 0.87);
  if (k < 6.0) return vec3(1.0, 0.25, 0.48);
  if (k < 7.0) return vec3(1.0, 0.25, 0.02);
  if (k < 8.0) return vec3(0.2, 0.69, 0.04);
  if (k < 9.0) return vec3(1.0, 0.9, 0.87);
  return vec3(0.75, 0.08, 0.52);
}`,
        )
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
{
  if (vGbO.y > uFill) discard;
  vec3 q = vGbO / 3.4;
  vec3 c = floor(q);
  vec3 f = fract(q) - 0.5;
  float h = fract(sin(dot(c, vec3(127.1, 311.7, 74.7))) * 43758.5453);
  float d = length(f.xy * 1.15);
  diffuseColor.rgb = gbCol(h) * (1.0 - 0.55 * smoothstep(0.25, 0.62, d));
  diffuseColor.rgb += vec3(0.5) * smoothstep(0.16, 0.0, length(f.xy - vec2(-0.14, 0.16)));
}`,
        );
    };
    fillMat.customProgramCacheKey = () => 'candy-globe-fill-v1';
    this.fillMat = fillMat;
    this.fill = new THREE.Mesh(new THREE.SphereGeometry(GLOBE.R * 0.97, 48, 32), fillMat);
    this.fill.position.y = SPHERE_Y;
    // the glass: transparent, fresnel-bright rim
    const glassMat = new THREE.MeshStandardMaterial({ color: 0xe8f4ff, roughness: 0.04, metalness: 0.2, transparent: true, opacity: 0.18, depthWrite: false, envMapIntensity: 2 });
    glassMat.name = 'candy.globeGlass';
    glassMat.onBeforeCompile = (sh) => {
      sh.uniforms.uNight = GLOBAL_UNIFORMS.uNight;
      sh.fragmentShader = sh.fragmentShader.replace('#include <common>', '#include <common>\nuniform float uNight;').replace(
        '#include <opaque_fragment>',
        `{
  float fr = pow(1.0 - abs(dot(normalize(vViewPosition), normal)), 3.0);
  diffuseColor.a = clamp(diffuseColor.a + fr * 0.55, 0.0, 0.85);
  outgoingLight += vec3(1.0, 0.95, 1.0) * fr * (0.5 + 0.4 * uNight);
}
#include <opaque_fragment>`,
      );
    };
    glassMat.customProgramCacheKey = () => 'candy-globe-glass-v1';
    this.glassMat = glassMat;
    this.glass = new THREE.Mesh(new THREE.SphereGeometry(GLOBE.R, 48, 32), glassMat);
    this.glass.position.y = SPHERE_Y;
    this.glass.renderOrder = 2;
    this.group.add(this.stand, this.fill, this.glass);
    // shards
    const sg = new THREE.BufferGeometry();
    sg.setAttribute('position', new THREE.Float32BufferAttribute([-0.5, 0, 0, 0.5, 0, 0, 0.1, 0, 1.1], 3));
    sg.setAttribute('normal', new THREE.Float32BufferAttribute([0, 1, 0, 0, 1, 0, 0, 1, 0], 3));
    const shardMat = new THREE.MeshStandardMaterial({ color: 0xf0f8ff, roughness: 0.05, metalness: 0.5, transparent: true, opacity: 0.55, side: THREE.DoubleSide, depthWrite: false });
    shardMat.name = 'candy.shard';
    this.shardMesh = new THREE.InstancedMesh(sg, shardMat, 240);
    this.shardMesh.name = 'candy.shards';
    this.shardMesh.userData.owner = 'candy';
    this.shardMesh.userData.noOriginShift = true;
    this.shardMesh.frustumCulled = false;
    this.shardMesh.count = 0;
    this.shardMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.flood = new GumballFlood(ctx, this);
  }

  materials(): { material: THREE.Material; geometry?: THREE.BufferGeometry; instanced?: true | 'color' }[] {
    return [
      { material: this.standMat, geometry: this.stand.geometry },
      { material: this.fillMat },
      { material: this.glassMat },
      { material: this.shardMesh.material as THREE.Material, instanced: true, geometry: this.shardMesh.geometry },
      ...this.flood.materials(),
    ];
  }

  /** Is the globe of this site real (the sugarlands own the pad, no lake on it)? Cached per key. */
  accept(s: GlobeSite): boolean {
    let ok = this.accepted.get(s.key);
    if (ok !== undefined) return ok;
    const seed = CONFIG.game.seed;
    ok = candyAt(s.ax, s.az);
    const r = GLOBE.padR;
    for (let k = 0; ok && k < 4; k++) {
      const a = (k / 4) * Math.PI * 2 + 0.4;
      if (!candyAt(s.ax + Math.cos(a) * r, s.az + Math.sin(a) * r)) ok = false;
    }
    if (ok) {
      try {
        for (let k = 0; ok && k < 5; k++) {
          const a = (k / 5) * Math.PI * 2;
          const rr = k === 0 ? 0 : r;
          if (lakeAt(s.ax + Math.cos(a) * rr, s.az + Math.sin(a) * rr, seed, 1.2)) ok = false;
        }
      } catch {
        /* keep */
      }
    }
    if (this.accepted.size > 512) this.accepted.clear();
    this.accepted.set(s.key, ok);
    return ok;
  }

  /** Accepted globes in the 5×5 lattice cells around an ABSOLUTE point, nearest first (commands, places). */
  around(ax: number, az: number, reach = GLOBE_CELL * 2.5): GlobeSite[] {
    const seed = CONFIG.game.seed;
    const ci = Math.floor(ax / GLOBE_CELL);
    const cj = Math.floor(az / GLOBE_CELL);
    const out: GlobeSite[] = [];
    for (let j = cj - 2; j <= cj + 2; j++) {
      for (let i = ci - 2; i <= ci + 2; i++) {
        const s = globeSite(seed, i, j);
        if (s && len2(s.ax - ax, s.az - az) < reach && this.accept(s)) out.push(s);
      }
    }
    out.sort((a, b) => len2(a.ax - ax, a.az - az) - len2(b.ax - ax, b.az - az));
    return out;
  }

  /** The globe centre (LOCAL) of the current site. */
  centre(out: THREE.Vector3): THREE.Vector3 {
    const o = this.ctx.origin.offset;
    return out.set((this.site?.ax ?? 0) - o.x, this.padY + SPHERE_Y, (this.site?.az ?? 0) - o.z);
  }

  /** Per frame: choose the nearest globe (every 2 s), pose, colliders, height grid, shards, drain. near = sugarlands. */
  update(dt: number, realDt: number, near: boolean): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    if ((this.scanT -= realDt) <= 0) {
      this.scanT = 2;
      let pick: GlobeSite | null = null;
      if (near) {
        const list = this.around(f.x + o.x, f.z + o.z, 14000);
        pick = list[0] ?? null;
      }
      if (pick?.key !== this.site?.key) this.setSite(pick);
    }
    const s = this.site;
    if (s) {
      // pose (the group is shifted by core; re-pose anyway: cheap and exact)
      this.group.position.set(s.ax - o.x, this.padY, s.az - o.z);
      const d = len2(s.ax - o.x - f.x, s.az - o.z - f.z);
      this.group.visible = d < 16000;
      if (d < 1600) this.buildPhysics();
      else if (d > 2000) this.dropPhysics();
      this.stepGrid();
    }
    // drain the fill after a shatter (the balls pour out over 4.5 s; a heap stays in the cup)
    if (this.drainT >= 0) {
      this.drainT += dt;
      const k = Math.min(1, this.drainT / 4.5);
      this.uFill.value = GLOBE.R - (GLOBE.R * 1.68) * (1 - (1 - k) * (1 - k));
    }
    if (this.holdT > 0) {
      this.holdT -= realDt;
      if (this.holdT <= 0) ctx.game.holdTimeScale('candy', null);
    }
    this.stepShards(dt);
    this.flood.update(dt);
  }

  /** Make this globe the current one now (commands: the nearest globe even before the 2 s scan picks it). */
  select(s: GlobeSite): void {
    if (this.site?.key !== s.key) this.setSite(s);
    this.scanT = 4;
  }

  private setSite(s: GlobeSite | null): void {
    this.dropPhysics();
    this.site = s;
    this.ctx.tasks.cancel('candy.grid');
    if (!s) {
      this.group.visible = false;
      return;
    }
    this.stats.globes++;
    this.padY = globePadLevel(noiseFor(CONFIG.game.seed), s);
    this.group.rotation.y = s.yaw;
    const broken = this.broken.has(s.key);
    this.glass.visible = !broken;
    this.uFill.value = broken ? -GLOBE.R * 0.68 : GLOBE.R;
    this.drainT = -1;
    // the height grid for the flood (sliced)
    if (this.gridKey !== s.key) {
      this.gridKey = s.key;
      this.grid.fill(NaN);
      this.gx0 = s.ax - GH;
      this.gz0 = s.az - GH;
      this.gridRow = 0;
    }
  }

  private stepGrid(): void {
    if (this.gridRow >= GN * GN) return;
    const T = this.ctx.terrain;
    if (!T) return;
    const o = this.ctx.origin.offset;
    const t0 = performance.now();
    // cell by cell (a far cell may cost a full terrain sample), ≤ 0.8 ms per frame
    for (let k = 0; this.gridRow < GN * GN; k++) {
      if ((k & 7) === 7 && performance.now() - t0 > 0.8) break;
      const idx = this.gridRow++;
      const j = Math.floor(idx / GN);
      const i = idx - j * GN;
      const h = T.heightAt(this.gx0 + i * GS - o.x, this.gz0 + j * GS - o.z);
      this.grid[idx] = Number.isFinite(h) ? h : NaN;
    }
  }

  /** Ground height at a LOCAL point from the grid (NaN = unknown). */
  gridHeight(x: number, z: number): number {
    const o = this.ctx.origin.offset;
    const u = (x + o.x - this.gx0) / GS;
    const v = (z + o.z - this.gz0) / GS;
    if (!(u >= 0 && v >= 0 && u < GN - 1 && v < GN - 1)) return NaN;
    const i = Math.floor(u);
    const j = Math.floor(v);
    const fu = u - i;
    const fv = v - j;
    const g = this.grid;
    const a = g[j * GN + i];
    const b = g[j * GN + i + 1];
    const c = g[(j + 1) * GN + i];
    const d = g[(j + 1) * GN + i + 1];
    return (a * (1 - fu) + b * fu) * (1 - fv) + (c * (1 - fu) + d * fu) * fv;
  }

  private buildPhysics(): void {
    if (this.body || !this.site) return;
    const ctx = this.ctx;
    const world = ctx.physics.world;
    if (!world) return;
    const c = this.centre(_p);
    try {
      const body = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(c.x, this.padY, c.z));
      const B = GLOBE;
      const stand = world.createCollider(RAPIER.ColliderDesc.cylinder((B.baseH + B.neckH) / 2, B.baseR * 0.8).setTranslation(0, (B.baseH + B.neckH) / 2, 0).setCollisionGroups(groups(G.WORLD, G.ALL)), body);
      ctx.physics.tag(stand, { kind: 'staticProp', material: 'plastic' });
      if (!this.broken.has(this.site.key)) {
        const ball = world.createCollider(RAPIER.ColliderDesc.ball(B.R).setTranslation(0, SPHERE_Y, 0).setRestitution(0.3).setCollisionGroups(groups(G.WORLD, G.ALL)), body);
        ctx.physics.tag(ball, { kind: 'staticProp', material: 'glass', data: GLOBE_TAG });
        this.ballCol = ball.handle;
      }
      this.body = body;
      if (ctx.damage && !this.broken.has(this.site.key)) {
        this.dmg = ctx.damage.register({
          kind: 'structure',
          material: 'glass',
          center: this.centre(new THREE.Vector3()),
          radius: B.R,
          hp: 2600,
          resist: { bullet: 0.15 },
          height: SPHERE_Y + B.R,
          colliders: this.ballCol >= 0 ? [this.ballCol] : undefined,
          onHit: () => undefined,
          onDestroyed: (_h, hit) => {
            const p = hit ? hit.point.clone() : this.centre(new THREE.Vector3());
            queueMicrotask(() => this.shatter(p));
          },
        });
      }
    } catch {
      this.body = null;
    }
  }

  private dropPhysics(): void {
    const world = this.ctx.physics.world;
    if (this.body && world) {
      try {
        world.removeRigidBody(this.body);
      } catch {
        /* gone */
      }
    }
    this.body = null;
    this.ballCol = -1;
    if (this.dmg) {
      try {
        this.dmg.unregister();
      } catch {
        /* gone */
      }
      this.dmg = null;
    }
  }

  /** Is this collider handle the glass ball? */
  isGlass(other: { data?: unknown } | null): boolean {
    return !!other && other.data === GLOBE_TAG;
  }

  /** Shatter the current globe (hit point LOCAL, optional). Returns false when there is none / it is broken. */
  shatter(hitAt?: THREE.Vector3): boolean {
    const s = this.site;
    if (!s || this.broken.has(s.key)) return false;
    const ctx = this.ctx;
    this.broken.add(s.key);
    this.stats.shattered++;
    const c = this.centre(new THREE.Vector3());
    const hit = hitAt ? hitAt.clone() : c.clone().add(new THREE.Vector3(0, 0, GLOBE.R));
    // the glass goes: the ball collider + D01 handle drop, the stand stays
    const world = ctx.physics.world;
    if (world && this.body && this.ballCol >= 0) {
      const col = world.getCollider(this.ballCol);
      if (col) world.removeCollider(col, false);
    }
    this.ballCol = -1;
    if (this.dmg) {
      const h = this.dmg;
      this.dmg = null;
      queueMicrotask(() => {
        try {
          h.unregister();
        } catch {
          /* gone */
        }
      });
    }
    this.glass.visible = false;
    this.drainT = 0;
    // shards: D06 glints + our tumbling panes
    const glass = (ctx as unknown as { glass?: { shardBurst(p: THREE.Vector3, size: number, tint: number, v?: THREE.Vector3): void } }).glass;
    for (let k = 0; k < 6; k++) {
      const a = (k / 6) * Math.PI * 2;
      _p.set(c.x + Math.cos(a) * GLOBE.R * 0.8, c.y + (k % 2 ? 40 : -20), c.z + Math.sin(a) * GLOBE.R * 0.8);
      glass?.shardBurst(_p.clone(), 8, 0xe8f4ff, new THREE.Vector3(Math.cos(a) * 12, 8, Math.sin(a) * 12));
    }
    this.spawnShards(c, hit);
    ctx.fx.flash?.(hit.x, hit.y, hit.z, 6, 1.2, 900);
    ctx.fx.dust(_p.set(c.x, this.padY + 2, c.z), 3, 0xffd0e8);
    const cam = ctx.engine.camera.position;
    const d = cam.distanceTo(c);
    this.sound.globe(d);
    if (d < 1800) {
      ctx.game.holdTimeScale('candy', 0.35);
      this.holdT = 1.3;
      ctx.cameraRig.shake(0.6 * (1 - d / 1800), 1.5);
    }
    ctx.events.emit('bigMoment', { kind: 'gumballFlood', position: c.clone(), score: 1, radius: GLOBE.R * 1.5 });
    this.flood.start(c, ctx.quality.level === 'low' ? 400 : NMAX);
    return true;
  }

  private spawnShards(c: THREE.Vector3, hit: THREE.Vector3): void {
    this.shards.length = 0;
    const hx = hit.x - c.x;
    const hy = hit.y - c.y;
    const hz = hit.z - c.z;
    const hl = Math.max(1, Math.sqrt(hx * hx + hy * hy + hz * hz));
    for (let i = 0; i < 240; i++) {
      // a point on the sphere (more of them on the hit side's far half: the blow pushes through)
      const y = 1 - (2 * (i + 0.5)) / 240;
      const r = Math.sqrt(1 - y * y);
      const a = i * 2.39996;
      const nx = Math.cos(a) * r;
      const nz = Math.sin(a) * r;
      const away = -(nx * hx + y * hy + nz * hz) / hl;
      const sp = 8 + 22 * Math.random() + Math.max(0, away) * 18;
      this.shards.push({
        x: c.x + nx * GLOBE.R,
        y: c.y + y * GLOBE.R,
        z: c.z + nz * GLOBE.R,
        vx: nx * sp - (hx / hl) * 10,
        vy: y * sp * 0.6 + 6 + Math.random() * 8,
        vz: nz * sp - (hz / hl) * 10,
        ax: Math.random() - 0.5,
        az: Math.random() - 0.5,
        spin: (Math.random() - 0.5) * 8,
        rot: Math.random() * 6,
        size: 5 + Math.random() * 11,
        age: 0,
      });
    }
  }

  private stepShards(dt: number): void {
    if (!this.shards.length) {
      this.shardMesh.count = 0;
      return;
    }
    const floor = this.padY + 0.3;
    let n = 0;
    for (const s of this.shards) {
      s.age += dt;
      if (s.y > floor) {
        s.vy -= 9.81 * dt;
        s.vx *= 1 - 0.05 * dt;
        s.vz *= 1 - 0.05 * dt;
        s.x += s.vx * dt;
        s.y += s.vy * dt;
        s.z += s.vz * dt;
        s.rot += s.spin * dt;
        if (s.y <= floor) {
          s.y = floor;
          s.vx = s.vy = s.vz = 0;
          s.spin = 0;
        }
      }
      const k = s.age > 10 ? Math.max(0, 1 - (s.age - 10) / 2) : 1;
      if (k <= 0) continue;
      _v.set(s.ax, 1, s.az).normalize();
      _q.setFromAxisAngle(_v, s.rot);
      if (s.y <= floor + 0.01) _q.setFromAxisAngle(_y, s.rot);
      _s.setScalar(s.size * k);
      _m.compose(_p.set(s.x, s.y, s.z), _q, _s);
      this.shardMesh.setMatrixAt(n++, _m);
    }
    this.shardMesh.count = n;
    this.shardMesh.instanceMatrix.needsUpdate = true;
    if (!n) this.shards.length = 0;
  }

  /** Bring every globe back (world restore): the glass, the fill, no balls. */
  restore(): void {
    this.broken.clear();
    this.flood.clear();
    this.shards.length = 0;
    this.shardMesh.count = 0;
    this.drainT = -1;
    this.uFill.value = GLOBE.R;
    this.glass.visible = true;
    this.dropPhysics(); // rebuilt with the glass next frame
  }

  onOriginShift(dx: number, dz: number): void {
    for (const s of this.shards) {
      s.x -= dx;
      s.z -= dz;
    }
    this.flood.onOriginShift(dx, dz);
  }

  dispose(): void {
    this.ctx.tasks.cancel('candy.grid');
    if (this.holdT > 0) this.ctx.game.holdTimeScale('candy', null);
    this.dropPhysics();
    this.flood.dispose();
    this.group.removeFromParent();
    this.shardMesh.removeFromParent();
    this.stand.geometry.dispose();
    this.fill.geometry.dispose();
    this.glass.geometry.dispose();
    this.standMat.dispose();
    this.fillMat.dispose();
    this.glassMat.dispose();
    this.shardMesh.geometry.dispose();
    (this.shardMesh.material as THREE.Material).dispose();
    this.shardMesh.dispose();
  }
}

/** The 1,500 gumballs (see GumballGlobe). */
export class GumballFlood {
  readonly mesh: THREE.InstancedMesh;
  private readonly geoNear: THREE.BufferGeometry;
  private readonly geoFar: THREE.BufferGeometry;
  private readonly mat: THREE.MeshStandardMaterial;
  private n = 0;
  private emitted = 0;
  private emitT = 0;
  private readonly px = new Float32Array(NMAX);
  private readonly py = new Float32Array(NMAX);
  private readonly pz = new Float32Array(NMAX);
  private readonly vx = new Float32Array(NMAX);
  private readonly vy = new Float32Array(NMAX);
  private readonly vz = new Float32Array(NMAX);
  private readonly age = new Float32Array(NMAX);
  private readonly gh = new Float32Array(NMAX);
  /** 0 analytic · 1 Rapier · 2 frozen. */
  private readonly st = new Uint8Array(NMAX);
  /** Rapier body per ball (handles are bit-cast f64: plain numbers only). */
  private readonly body: (RAPIER_T.RigidBody | null)[] = new Array(NMAX).fill(null);
  private rapierN = 0;
  private promoteT = 0;
  private cx = 0;
  private cy = 0;
  private cz = 0;
  private alive = false;
  stats = { balls: 0, rapier: 0, frozen: 0, floods: 0 };

  constructor(
    private ctx: GameContext,
    private globe: GumballGlobe,
  ) {
    this.geoNear = new THREE.IcosahedronGeometry(BR, 1);
    this.geoFar = new THREE.IcosahedronGeometry(BR, 0);
    for (const g of [this.geoNear, this.geoFar]) {
      // smooth normals (a glossy candy ball, not a d20)
      const p = g.getAttribute('position');
      const nr = g.getAttribute('normal');
      for (let i = 0; i < p.count; i++) {
        _v.fromBufferAttribute(p, i).normalize();
        nr.setXYZ(i, _v.x, _v.y, _v.z);
      }
    }
    this.mat = new THREE.MeshStandardMaterial({ roughness: 0.22, metalness: 0.05 });
    this.mat.name = 'candy.gumball';
    this.mesh = new THREE.InstancedMesh(this.geoNear, this.mat, NMAX);
    this.mesh.name = 'candy.gumballs';
    this.mesh.userData.owner = 'candy';
    this.mesh.userData.noOriginShift = true;
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = false;
    this.mesh.count = 0;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < NMAX; i++) {
      _c.setHex(COLORS[i % COLORS.length]);
      this.mesh.setColorAt(i, _c);
      _m.identity();
      this.mesh.setMatrixAt(i, _m);
    }
  }

  materials(): { material: THREE.Material; geometry?: THREE.BufferGeometry; instanced?: true | 'color' }[] {
    return [{ material: this.mat, instanced: 'color', geometry: this.geoNear }];
  }

  get active(): boolean {
    return this.alive;
  }

  /** A new flood from the globe at c (LOCAL centre): the old balls go. */
  start(c: THREE.Vector3, count: number): void {
    this.clear();
    this.n = Math.min(NMAX, count);
    this.emitted = 0;
    this.emitT = 0;
    this.cx = c.x;
    this.cy = c.y;
    this.cz = c.z;
    this.alive = true;
    this.stats.floods++;
    this.mesh.count = 0;
  }

  private emit(i: number): void {
    // a point inside the lower 2/3 of the sphere; spill outward and down
    const R = GLOBE.R * 0.9;
    const a = Math.random() * Math.PI * 2;
    const y = -0.7 + Math.random() * 1.1;
    const rr = Math.sqrt(Math.max(0, 1 - y * y)) * (0.35 + 0.65 * Math.sqrt(Math.random()));
    const nx = Math.cos(a);
    const nz = Math.sin(a);
    this.px[i] = this.cx + nx * rr * R;
    this.py[i] = this.cy + y * R;
    this.pz[i] = this.cz + nz * rr * R;
    const sp = 4 + 10 * rr + Math.random() * 4;
    this.vx[i] = nx * sp;
    this.vy[i] = -2 + Math.random() * 6;
    this.vz[i] = nz * sp;
    this.age[i] = 0;
    this.gh[i] = NaN;
    this.st[i] = 0;
  }

  update(dt: number): void {
    if (!this.alive) return;
    const ctx = this.ctx;
    // emission: all of them over 4.5 s
    if (this.emitted < this.n) {
      this.emitT += dt;
      const want = Math.min(this.n, Math.ceil((this.emitT / 4.5) * this.n));
      while (this.emitted < want) this.emit(this.emitted++);
    }
    const n = this.emitted;
    const g = 9.81;
    const T = ctx.terrain;
    let fallbacks = 0;
    const padY = this.globe.padY;
    const site = this.globe.site;
    const o = ctx.origin.offset;
    const pcx = site ? site.ax - o.x : this.cx;
    const pcz = site ? site.az - o.z : this.cz;
    const padR2 = GLOBE.padR * GLOBE.padR * 0.8;
    const arr = this.mesh.instanceMatrix.array as Float32Array;
    let live = 0;
    let frozen = 0;
    const world = ctx.physics.world;
    for (let i = 0; i < n; i++) {
      const s = this.st[i];
      if (s === 2) {
        frozen++;
        continue;
      }
      this.age[i] += dt;
      if (s === 1) {
        const b = this.body[i];
        if (!b || !world || !b.isValid()) {
          this.body[i] = null;
          this.st[i] = 0;
          this.rapierN--;
        } else {
          const t = b.translation(_bt);
          const v = b.linvel(_lv);
          this.px[i] = t.x;
          this.py[i] = t.y;
          this.pz[i] = t.z;
          this.vx[i] = v.x;
          this.vy[i] = v.y;
          this.vz[i] = v.z;
        }
      }
      if (this.st[i] === 0) {
        // analytic: gravity, ground, bounce, roll, friction
        this.vy[i] -= g * dt;
        let x = this.px[i] + this.vx[i] * dt;
        let y = this.py[i] + this.vy[i] * dt;
        let z = this.pz[i] + this.vz[i] * dt;
        let h = this.globe.gridHeight(x, z);
        if (h !== h) {
          const dx = x - pcx;
          const dz = z - pcz;
          if (dx * dx + dz * dz < padR2) h = padY;
          else if (fallbacks < 48 && T) {
            fallbacks++;
            h = T.heightAt(x, z);
            this.gh[i] = h;
          } else h = this.gh[i] === this.gh[i] ? this.gh[i] : padY;
        }
        // inside the intact cup: the heap rests on the cup (the stand's top)
        if (y - BR < h) {
          // slope from the grid (finite differences), else flat
          let sx = 0;
          let sz = 0;
          const hx = this.globe.gridHeight(x + 2, z);
          const hz = this.globe.gridHeight(x, z + 2);
          if (hx === hx && hz === hz) {
            sx = (hx - h) / 2;
            sz = (hz - h) / 2;
          }
          const il = 1 / Math.sqrt(1 + sx * sx + sz * sz);
          const nx = -sx * il;
          const ny = il;
          const nz = -sz * il;
          y = h + BR;
          const vn = this.vx[i] * nx + this.vy[i] * ny + this.vz[i] * nz;
          if (vn < 0) {
            const e = vn < -3 ? 0.45 : 0;
            this.vx[i] -= (1 + e) * vn * nx;
            this.vy[i] -= (1 + e) * vn * ny;
            this.vz[i] -= (1 + e) * vn * nz;
          }
          // roll down the slope, rolling friction
          this.vx[i] += g * nx * ny * dt * 0.71;
          this.vz[i] += g * nz * ny * dt * 0.71;
          const fr = 1 - Math.min(1, 0.35 * dt);
          this.vx[i] *= fr;
          this.vz[i] *= fr;
        }
        this.px[i] = x;
        this.py[i] = y;
        this.pz[i] = z;
      }
      if (this.age[i] > 30) {
        this.freeze(i);
        frozen++;
      } else live++;
      const k = i * 16;
      arr[k + 12] = this.px[i];
      arr[k + 13] = this.py[i];
      arr[k + 14] = this.pz[i];
    }
    this.mesh.count = n;
    if (live || n !== this.stats.balls) this.mesh.instanceMatrix.needsUpdate = true;
    this.stats.balls = n;
    this.stats.frozen = frozen;
    this.stats.rapier = this.rapierN;
    // the ≤ 64 nearest moving balls are real (every 0.25 s)
    if ((this.promoteT -= dt) <= 0) {
      this.promoteT = 0.25;
      this.promote();
    }
    // LOD: the far ball for a pile seen from afar
    const cam = ctx.engine.camera.position;
    const far = len2(cam.x - this.cx, cam.z - this.cz) > 450;
    const geo = far ? this.geoFar : this.geoNear;
    if (this.mesh.geometry !== geo) this.mesh.geometry = geo;
    if (!live && this.emitted >= this.n) {
      // all frozen: stop simulating, cull the pile as one
      this.alive = false;
      this.mesh.computeBoundingSphere();
      this.mesh.frustumCulled = true;
    }
  }

  private freeze(i: number): void {
    if (this.st[i] === 1) this.demote(i);
    this.st[i] = 2;
    this.vx[i] = this.vy[i] = this.vz[i] = 0;
  }

  private promote(): void {
    const ctx = this.ctx;
    const world = ctx.physics.world;
    if (!world) return;
    const cap = ctx.quality.level === 'low' ? 16 : 64;
    const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    const n = this.emitted;
    // demote far ones
    for (let i = 0; i < n; i++) {
      if (this.st[i] !== 1) continue;
      const d = len2(this.px[i] - f.x, this.pz[i] - f.z);
      if (d > 170) this.demote(i);
    }
    if (this.rapierN >= cap) return;
    // promote the nearest analytic balls within 130 m (a partial selection: scan, keep the best few)
    const want = cap - this.rapierN;
    for (let w = 0; w < want; w++) {
      let best = -1;
      let bd = 130;
      for (let i = 0; i < n; i++) {
        if (this.st[i] !== 0) continue;
        const d = len2(this.px[i] - f.x, this.pz[i] - f.z);
        if (d < bd) {
          bd = d;
          best = i;
        }
      }
      if (best < 0) break;
      if (!this.makeBody(best)) break;
    }
  }

  private makeBody(i: number): boolean {
    const ctx = this.ctx;
    const world = ctx.physics.world;
    if (!world) return false;
    try {
      const b = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(this.px[i], this.py[i], this.pz[i])
          .setLinvel(this.vx[i], this.vy[i], this.vz[i])
          .setLinearDamping(0.05)
          .setAngularDamping(0.3)
          .setCcdEnabled(true),
      );
      const c = world.createCollider(
        RAPIER.ColliderDesc.ball(BR)
          .setDensity(800 / ((4 / 3) * Math.PI * BR * BR * BR))
          .setFriction(0.6)
          .setRestitution(0.6)
          .setCollisionGroups(groups(G.DEBRIS, G.WORLD | G.PROP | G.PARKED | G.PLAYER | G.NPC | G.DEBRIS)),
        b,
      );
      ctx.physics.tag(c, { kind: 'debris', material: 'plastic' });
      this.body[i] = b;
      this.st[i] = 1;
      this.rapierN++;
      return true;
    } catch {
      return false;
    }
  }

  private demote(i: number): void {
    const b = this.body[i];
    const world = this.ctx.physics.world;
    if (b && world && b.isValid()) {
      const t = b.translation(_bt);
      const v = b.linvel(_lv);
      this.px[i] = t.x;
      this.py[i] = t.y;
      this.pz[i] = t.z;
      this.vx[i] = v.x;
      this.vy[i] = v.y;
      this.vz[i] = v.z;
      try {
        world.removeRigidBody(b);
      } catch {
        /* gone */
      }
    }
    this.body[i] = null;
    if (this.st[i] === 1) {
      this.st[i] = 0;
      this.rapierN--;
    }
  }

  /** Remove every ball (world restore, cleanup, a new flood). */
  clear(): void {
    for (let i = 0; i < this.emitted; i++) if (this.st[i] === 1) this.demote(i);
    this.rapierN = 0;
    this.n = 0;
    this.emitted = 0;
    this.alive = false;
    this.mesh.count = 0;
    this.mesh.frustumCulled = false;
    this.stats.balls = 0;
    this.stats.rapier = 0;
    this.stats.frozen = 0;
  }

  onOriginShift(dx: number, dz: number): void {
    this.cx -= dx;
    this.cz -= dz;
    const arr = this.mesh.instanceMatrix.array as Float32Array;
    for (let i = 0; i < this.emitted; i++) {
      this.px[i] -= dx;
      this.pz[i] -= dz;
      arr[i * 16 + 12] = this.px[i];
      arr[i * 16 + 14] = this.pz[i];
    }
    if (this.emitted) {
      this.mesh.instanceMatrix.needsUpdate = true;
      if (!this.alive) this.mesh.computeBoundingSphere();
    }
  }

  dispose(): void {
    this.clear();
    this.mesh.removeFromParent();
    this.geoNear.dispose();
    this.geoFar.dispose();
    this.mat.dispose();
    this.mesh.dispose();
  }
}
