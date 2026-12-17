import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { libMaterial, sharedMaterial } from '../../core/materials';
import { reportError } from '../../core/debugOverlay';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { FAR_SQUASH_PARS, HORIZON_UNIFORMS } from '../../terrain/horizon';
import type { GameContext } from '../../game/contracts';
import type { DestructibleHandle } from '../damage/types';
import { newInfo, sampleTerrain } from '../../terrain/gen/height';
import { DESERT_SITES, basinStop, type SaltBasin } from '../../terrain/gen/desertSites';
import { CFG } from './config';
import { GeoKit } from './geo';

/**
 * B05 · the SALT HIGHWAY of a basin: white edge lines + a dashed yellow centre line down the dead-straight road the
 * terrain paints across the salt (one merged mesh, drawn within 12 km), and its lonely STOP halfway: an S07 gas
 * station (`chain.addGasStation`: tanker in = the chain reaction), a chrome diner with a pink rooftop sign, a motel
 * row and its tall pole sign whose neon arrow buzzes and flickers (own emissive material). The diner, the motel and
 * the sign are D01 targets; when the station's chain goes off, the fire walks on: the sign sparks and topples, the
 * diner and the motel blow one after the other. Root Groups at ABSOLUTE anchors (core shifts them).
 */

const INFO = newInfo();
const _p = new THREE.Vector3();
const _h = new THREE.Vector3();
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();

interface Bldg {
  name: string;
  mesh: THREE.Mesh;
  col: RAPIER_T.Collider | null;
  handle: DestructibleHandle | null;
  /** LOCAL-to-root centre and half sizes. */
  cx: number;
  cy: number;
  cz: number;
  hx: number;
  hy: number;
  hz: number;
  dead: boolean;
  pending: boolean;
  look: 'wood' | 'metal' | 'concrete';
  color: number;
}

/** The road lines of one basin (built when the road comes within view). */
export class SaltRoad {
  readonly root = new THREE.Group();
  private mesh: THREE.Mesh | null = null;
  /** Metres of road with lines (the flat stretches). */
  length = 0;

  constructor(private ctx: GameContext, readonly basin: SaltBasin) {
    this.root.name = 'desert.saltroad';
    this.root.userData.owner = 'desert';
    const o = ctx.origin.offset;
    this.root.position.set(basin.cx - o.x, basin.floorY + 0.06, basin.cz - o.z);
    this.root.rotation.y = Math.atan2(basin.ux, basin.uz); // local +Z = the road direction
    const B = basin;
    const L = B.a * 0.7;
    const half = DESERT_SITES.basin.roadHalf;
    const pos: number[] = [];
    const col: number[] = [];
    const quad = (x0: number, x1: number, z0: number, z1: number, r: number, g: number, b: number) => {
      pos.push(x0, 0, z0, x1, 0, z1, x1, 0, z0, x0, 0, z0, x0, 0, z1, x1, 0, z1);
      for (let i = 0; i < 6; i++) col.push(r, g, b);
    };
    // only where the ground really is the flat floor (a river, a crater or a biome border can cut the road): 100 m
    // stretches whose ends sit within 0.25 m of it (≈ 2 ms once per basin, pure natural ground)
    const STEP = 100;
    const n = Math.floor((2 * L) / STEP);
    let prevOk = false;
    let runStart = -L;
    const runs: [number, number][] = [];
    for (let k = 0; k <= n; k++) {
      const z = -L + k * STEP;
      const ok = Math.abs(sampleTerrain(B.cx + B.ux * z, B.cz + B.uz * z, INFO) - B.floorY) < 0.25;
      if (ok && !prevOk) runStart = z;
      if (!ok && prevOk && z - STEP > runStart) runs.push([runStart, z - STEP]);
      prevOk = ok;
    }
    if (prevOk && -L + n * STEP > runStart) runs.push([runStart, -L + n * STEP]);
    for (const [z0, z1] of runs) {
      // edge lines (white), continuous
      for (const s of [-1, 1]) quad(s * (half - 0.5) - 0.11, s * (half - 0.5) + 0.11, z0, z1, 0.85, 0.84, 0.8);
      // centre: dashed yellow (6 m dash, 9 m gap)
      for (let z = z0; z < z1 - 6; z += 15) quad(-0.1, 0.1, z, z + 6, 0.9, 0.62, 0.12);
    }
    this.length = runs.reduce((a, r) => a + r[1] - r[0], 0);
    const g = new THREE.BufferGeometry();
    const nor = new Float32Array(pos.length);
    for (let i = 1; i < nor.length; i += 3) nor[i] = 1;
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    g.computeBoundingSphere();
    const mat = sharedMaterial('desert.roadLines', () => {
      const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55, metalness: 0, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 });
      m.name = 'desert.roadLines';
      return m;
    });
    const m = new THREE.Mesh(g, mat);
    m.name = 'desert.saltroad.lines';
    m.receiveShadow = true;
    this.root.add(m);
    this.mesh = m;
    // the MIRAGE: a shimmering, sky-coloured band over the asphalt ahead (grazing views at midday; off on low)
    const mp: number[] = [];
    const hw = half - 1;
    for (const [z0, z1] of runs) {
      for (let z = z0; z < z1; z += 200) {
        const ze = Math.min(z1, z + 200);
        mp.push(-hw, 0.01, z, hw, 0.01, ze, hw, 0.01, z, -hw, 0.01, z, -hw, 0.01, ze, hw, 0.01, ze);
      }
    }
    if (mp.length) {
      const mg = new THREE.BufferGeometry();
      mg.setAttribute('position', new THREE.Float32BufferAttribute(mp, 3));
      mg.computeBoundingSphere();
      const mm = new THREE.Mesh(mg, mirageMaterial());
      mm.name = 'desert.saltroad.mirage';
      mm.renderOrder = 2;
      mm.frustumCulled = false;
      this.root.add(mm);
      this.mirage = mm;
    }
    ctx.engine.scene.add(this.root);
  }

  private mirage: THREE.Mesh | null = null;

  /** Per frame: the mirage's strength (sun height, rain, quality) and the camera's height over the road. */
  update(): void {
    const mm = this.mirage;
    if (!mm) return;
    const U = (mm.material as THREE.ShaderMaterial).uniforms;
    const sunY = GLOBAL_UNIFORMS.uSunDir.value.y;
    const wet = Math.max(GLOBAL_UNIFORMS.uRain.value, GLOBAL_UNIFORMS.uFogDensity.value);
    const k = this.ctx.quality.level === 'low' ? 0 : smooth01(0.35, 0.8, sunY) * (1 - wet) * (1 - GLOBAL_UNIFORMS.uNight.value);
    U.uStrength.value = k;
    mm.visible = k > 0.01;
    U.uCamH.value = Math.max(0.5, this.ctx.engine.camera.position.y - this.basin.floorY);
  }

  dispose(): void {
    this.mesh?.geometry.dispose();
    this.mesh = null;
    this.mirage?.geometry.dispose();
    this.mirage = null;
    this.root.removeFromParent();
  }
}

const smooth01 = (a: number, b: number, v: number): number => {
  const t = v <= a ? 0 : v >= b ? 1 : (v - a) / (b - a);
  return t * t * (3 - 2 * t);
};

/** B05 · the salt-highway mirage (one shared ShaderMaterial; uniforms written by the nearest road). */
export function mirageMaterial(): THREE.ShaderMaterial {
  return sharedMaterial('desert.mirage', () => {
    const m = new THREE.ShaderMaterial({
      uniforms: {
        uTime: GLOBAL_UNIFORMS.uTime,
        uTSquash: HORIZON_UNIFORMS.uTSquash,
        uFog: GLOBAL_UNIFORMS.uFogColor,
        uStrength: { value: 0 },
        uCamH: { value: 2 },
      },
      vertexShader: /* glsl */ `
${FAR_SQUASH_PARS}
varying vec3 vMv;
varying vec2 vRoad;
void main() {
  vRoad = position.xz;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vMv = mv.xyz;
  gl_Position = projectionMatrix * farSquash(mv);
}`,
      fragmentShader: /* glsl */ `
uniform float uTime;
uniform float uStrength;
uniform float uCamH;
uniform vec3 uFog;
varying vec3 vMv;
varying vec2 vRoad;
float mh(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float mn(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mh(i), mh(i + vec2(1.0, 0.0)), f.x), mix(mh(i + vec2(0.0, 1.0)), mh(i + vec2(1.0, 1.0)), f.x), f.y);
}
void main() {
  float d = length(vMv);
  // a band from ~150 m out to ~2 km, only at grazing angles (a driver's eye, not a plane's)
  float band = smoothstep(110.0, 360.0, d) * (1.0 - smoothstep(1200.0, 2400.0, d));
  float graze = 1.0 - smoothstep(0.01, 0.045, uCamH / max(d, 1.0));
  // watery pools drifting down the road, trembling in the heat
  float n1 = mn(vec2(vRoad.y * 0.011 + uTime * 0.04, vRoad.x * 0.07));
  float n2 = mn(vec2(vRoad.y * 0.06 - uTime * 0.5, vRoad.x * 0.35 + uTime * 0.3));
  float pool = smoothstep(0.32, 0.68, n1) * (0.7 + 0.3 * n2);
  float side = 1.0 - smoothstep(4.0, 6.0, abs(vRoad.x));
  float a = band * graze * pool * side * uStrength;
  vec3 col = mix(vec3(0.6, 0.74, 0.92), uFog, 0.45) * (1.02 + 0.12 * n2);
  gl_FragColor = vec4(col, a * 0.82);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`,
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -4,
      polygonOffsetUnits: -8,
      fog: false,
    });
    m.name = 'desert.mirage';
    return m;
  });
}

/** The stop halfway down the salt highway: gas station (S07), diner, motel, the buzzing pole sign. */
export class SaltStop {
  readonly root = new THREE.Group();
  readonly key: string;
  readonly name: string;
  /** ABSOLUTE stop anchor (the station's forecourt), the road direction and "away from the road". */
  readonly ax: number;
  readonly az: number;
  readonly y: number;
  readonly fx: number;
  readonly fz: number;
  readonly ox: number;
  readonly oz: number;
  private bld: Bldg[] = [];
  private neon: THREE.Mesh | null = null;
  private neonMat: THREE.MeshStandardMaterial | null = null;
  private body: RAPIER_T.RigidBody | null = null;
  private gas = false;
  private chainT = -1;
  private chainStage = 0;
  private buzzT = 0;
  private buzz = 1;
  signDown = false;
  damaged = false;
  private offs: (() => void)[] = [];

  constructor(private ctx: GameContext, readonly basin: SaltBasin) {
    const S = basinStop(basin);
    this.key = `desert.salt.${basin.id}`;
    this.name = basinName(basin);
    this.ax = S.x;
    this.az = S.z;
    // the sampled ground (the floor, unless a river / border bends it there)
    this.y = sampleTerrain(S.x, S.z, INFO);
    this.fx = S.fx;
    this.fz = S.fz;
    this.ox = S.ox;
    this.oz = S.oz;
    this.root.name = 'desert.saltstop';
    this.root.userData.owner = 'desert';
    const o = ctx.origin.offset;
    this.root.position.set(S.x - o.x, this.y, S.z - o.z);
    this.root.rotation.y = Math.atan2(S.fx, S.fz); // local +Z along the road, local +X = (fz, −fx)
    ctx.engine.scene.add(this.root);
    try {
      this.build();
    } catch (err) {
      reportError('[desert] salt stop', err);
    }
    this.offs.push(
      ctx.events.on('chain.blast', (e) => {
        if (this.chainT >= 0) return;
        const r = this.root.position;
        if ((e.position.x - r.x) ** 2 + (e.position.z - r.z) ** 2 < 140 * 140) {
          this.chainT = 0;
          this.chainStage = 0;
        }
      }),
    );
  }

  /** Root-local (x across, z along) → LOCAL world. */
  private toLocal(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    out.set(x, y, z).applyQuaternion(this.root.quaternion).add(this.root.position);
    return out;
  }

  private build(): void {
    const ctx = this.ctx;
    const mat = libMaterial('vc.flat', ctx);
    const r = this.root.position;
    this.body = ctx.physics.world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(r.x, r.y, r.z).setRotation({ x: this.root.quaternion.x, y: this.root.quaternion.y, z: this.root.quaternion.z, w: this.root.quaternion.w }));
    const add = (name: string, k: GeoKit, cx: number, cy: number, cz: number, hx: number, hy: number, hz: number, look: Bldg['look'], color: number, hp: number) => {
      const m = new THREE.Mesh(k.build(), mat);
      m.name = `desert.saltstop.${name}`;
      m.castShadow = true;
      m.receiveShadow = true;
      this.root.add(m);
      const c = ctx.physics.world.createCollider(RAPIER.ColliderDesc.cuboid(hx, hy, hz).setTranslation(cx, cy, cz).setCollisionGroups(groups(G.WORLD, G.PLAYER | G.NPC | G.DEBRIS | G.PROP | G.PARKED | G.PLANE)), this.body!);
      ctx.physics.tag(c, { kind: 'building', material: look === 'wood' ? 'wood' : look === 'metal' ? 'metal' : 'concrete' });
      const b: Bldg = { name, mesh: m, col: c, handle: null, cx, cy, cz, hx, hy, hz, dead: false, pending: false, look, color };
      const D = ctx.damage;
      if (D) {
        b.handle = D.register({
          kind: name === 'sign' ? 'prop' : 'building',
          material: look === 'metal' ? 'metal' : look === 'wood' ? 'wood' : 'brick',
          center: this.toLocal(cx, cy, cz, _p),
          half: _h.set(hx, hy, hz),
          yaw: Math.atan2(this.fx, this.fz),
          hp,
          height: hy * 2,
          colliders: [c.handle],
          onHit: () => {},
          onDestroyed: () => {
            b.pending = true;
          },
        });
      }
      this.bld.push(b);
    };
    // root frame: +Z along the road, the road's centre line at x = +40 (the forecourt at 0), facades face +X
    // ── diner (along the road past the station): mint chrome box, window band, red roof trim, rooftop sign frame ──
    {
      const k = new GeoKit();
      const x = -4;
      const z = 46;
      k.box(x, 2.6, z, 12, 5.2, 24, 0xbfe8d8);
      k.box(x, 0.3, z, 12.6, 0.6, 24.6, 0xd8d2c8);
      k.box(x + 6.05, 2.6, z, 0.1, 1.8, 20, 0x2e4a5c);
      k.box(x, 5.35, z, 12.8, 0.5, 24.8, 0xd8302a);
      k.box(x + 6.3, 4.2, z, 0.12, 0.35, 24.4, 0xe8e8ec);
      k.box(x, 6.5, z, 0.3, 2.2, 10, 0xf4f0e8);
      k.box(x + 7.5, 3.6, z - 8, 3, 0.2, 4, 0xd8302a);
      add('diner', k, x, 2.8, z, 6, 2.8, 12, 'metal', 0xbfe8d8, CFG.salt.buildingHp);
    }
    // ── motel: a row of 10 rooms with doors, a walkway roof on posts, the office at the road end ──
    {
      const k = new GeoKit();
      const x = -24;
      const z = -40;
      k.box(x, 2.2, z, 10, 4.4, 64, 0xf3e0c4);
      k.box(x, 4.6, z, 11.4, 0.5, 65, 0xc8693c);
      for (let i = 0; i < 10; i++) {
        const dz = z - 28.5 + i * 6.3;
        k.box(x + 5.05, 1.1, dz, 0.1, 2.2, 1.1, 0x2a8a8c);
        k.box(x + 5.05, 2.4, dz + 2, 0.1, 1.1, 1.6, 0x3a5a6c);
      }
      k.box(x + 7.4, 3.3, z, 4.6, 0.25, 64, 0xff7a6b);
      for (let i = 0; i < 9; i++) k.box(x + 9.4, 1.6, z - 30 + i * 7.5, 0.25, 3.2, 0.25, 0xf4f0e8);
      // office at the road end
      k.box(x + 4, 2.4, z + 37, 14, 4.8, 10, 0xb8a6e8);
      k.box(x + 4, 5.0, z + 37, 14.6, 0.4, 10.6, 0xc8693c);
      k.box(x + 11.05, 2.2, z + 37, 0.1, 1.6, 6, 0x2e4a5c);
      add('motel', k, x + 1, 2.4, z + 2, 7, 2.4, 40, 'wood', 0xf3e0c4, CFG.salt.buildingHp * 1.3);
    }
    // ── the pole sign by the road (7 m off the edge): a turquoise board, the neon arrow + VACANCY bar facing the road ──
    {
      const k = new GeoKit();
      const x = 25;
      const z = -18;
      k.box(x, 6.5, z, 0.45, 13, 0.45, 0x8c9096);
      k.box(x - 1.6, 6.5, z, 0.3, 13, 0.3, 0x8c9096);
      k.box(x - 0.8, 13.5, z, 1.2, 4.2, 9, 0x2fb5b0);
      k.box(x - 0.8, 15.75, z, 1.3, 0.3, 9.3, 0xf4f0e8);
      k.box(x - 0.8, 10.4, z, 1.1, 1.4, 6, 0xf4f0e8);
      add('sign', k, x - 0.8, 8, z, 1, 8, 4.6, 'metal', 0x2fb5b0, 70);
      // neon on the road side of the board: arrow shaft + head, letter strokes, the VACANCY bar, chase bulbs
      const n = new GeoKit();
      const sx = x - 0.8 + 0.68;
      n.box(sx, 13.4, z + 0.5, 0.15, 0.32, 6.4, 0xff4fa0);
      n.box(sx, 14.0, z - 2.9, 0.15, 0.32, 1.6, 0xff4fa0, 0, 0.8);
      n.box(sx, 12.8, z - 2.9, 0.15, 0.32, 1.6, 0xff4fa0, 0, -0.8);
      for (let i = 0; i < 5; i++) n.box(sx, 14.9, z - 3 + i * 1.5, 0.15, 0.9, 0.18, 0xffd84a);
      n.box(x - 0.8 + 0.62, 10.4, z, 0.15, 0.55, 5.2, 0xff3a2a);
      for (let i = 0; i < 12; i++) n.box(sx + 0.03, 11.6 + (i % 2) * 3.8, z - 4.2 + Math.floor(i / 2) * 1.7, 0.2, 0.22, 0.22, 0xfff0c0);
      const nm = neonMaterial();
      const neon = new THREE.Mesh(n.build(), nm);
      neon.name = 'desert.saltstop.neon';
      this.root.add(neon);
      this.neon = neon;
      this.neonMat = nm;
    }
    // ── the S07 gas station on the forecourt (its chain is S07's) ──
    const chain = ctx.features.chain;
    if (chain) {
      try {
        chain.addGasStation(this.key, { x: this.ax, y: this.y, z: this.az, fx: this.fx, fz: this.fz, ox: this.ox, oz: this.oz, name: this.name });
        this.gas = true;
      } catch (err) {
        reportError('[desert] gas station', err);
      }
    }
  }

  get neonMaterial(): THREE.Material | null {
    return this.neonMat;
  }

  update(dt: number): void {
    const ctx = this.ctx;
    // deferred D01 deaths
    for (const b of this.bld) {
      if (b.pending && !b.dead) {
        b.pending = false;
        this.blow(b);
      }
    }
    // the chain walks on from the station: sign (+1.4 s), diner (+2.6 s), motel (+4.4 s)
    if (this.chainT >= 0) {
      this.chainT += dt;
      const stages: [number, string][] = [
        [1.4, 'sign'],
        [2.6, 'diner'],
        [4.4, 'motel'],
      ];
      while (this.chainStage < stages.length && this.chainT >= stages[this.chainStage][0]) {
        const b = this.bld.find((x) => x.name === stages[this.chainStage][1]);
        this.chainStage++;
        if (b && !b.dead) {
          if (b.handle && !b.handle.dead) b.handle.kill();
          else this.blow(b);
        }
      }
    }
    // the neon buzzes: brighter at night, flickers off now and then (dead once the sign is down)
    const nm = this.neonMat;
    if (nm) {
      this.buzzT -= dt;
      if (this.buzzT <= 0) {
        this.buzz = Math.random() < 0.18 ? 0.08 + Math.random() * 0.3 : 1;
        this.buzzT = this.buzz < 1 ? 0.04 + Math.random() * 0.12 : 0.3 + Math.random() * 2.4;
      }
      const night = GLOBAL_UNIFORMS.uNight.value;
      nm.emissiveIntensity = this.signDown ? 0 : (0.5 + 2.6 * night) * this.buzz;
    }
    void ctx;
  }

  private blow(b: Bldg): void {
    const ctx = this.ctx;
    b.dead = true;
    this.damaged = true;
    b.mesh.visible = false;
    if (b.col && ctx.physics.world.getCollider(b.col.handle)) ctx.physics.world.removeCollider(b.col, false);
    b.col = null;
    this.toLocal(b.cx, b.cy, b.cz, _p);
    try {
      ctx.fx.blast?.({ position: _p.clone(), tier: 'medium', fireball: b.name === 'sign' ? 4 : 11, radius: b.name === 'sign' ? 8 : 22, damage: false, source: 'desert.saltstop' });
      const D = ctx.damage;
      if (D) {
        if (b.name === 'sign') {
          // the pole and the board topple across the forecourt
          _q.setFromEuler(_e.set(0.4, Math.atan2(this.fx, this.fz), 0.2));
          _v.set(this.ox * -3, 2, this.oz * -3);
          D.debris.spawn({ position: this.toLocal(b.cx + 0.8, 13.5, b.cz, _h), quaternion: _q, half: new THREE.Vector3(0.6, 2.1, 4.5), shape: 'slab', look: 'metal', color: 0x2fb5b0, velocity: _v, angular: new THREE.Vector3(1.2, 0, 0.6), life: 30, hot: 0.3 });
          ctx.fx.sparks?.(_p, new THREE.Vector3(0, 1, 0), 1);
          this.signDown = true;
        } else {
          D.debris.burst(_p, { count: 16, size: 1.4, look: b.look, color: b.color, velocity: _v.set(0, 6, 0), speed: 14, hot: 0.5 });
          D.rubble.addPile({ center: this.toLocal(b.cx, 0, b.cz, _h), halfX: b.hx, halfZ: b.hz, height: 1.8, yaw: Math.atan2(this.fx, this.fz), look: b.look, color: b.color, smoke: 1 });
        }
      }
      ctx.fx.dust(_p, 2.5, 0xd8cbb4);
    } catch (err) {
      reportError('[desert] salt stop blow', err);
    }
  }

  dispose(): void {
    const ctx = this.ctx;
    for (const f of this.offs) f();
    this.offs.length = 0;
    for (const b of this.bld) {
      b.handle?.unregister();
      b.mesh.removeFromParent();
      b.mesh.geometry.dispose();
    }
    this.bld.length = 0;
    if (this.neon) {
      this.neon.removeFromParent();
      this.neon.geometry.dispose();
      this.neon = null;
    }
    if (this.body && ctx.physics.world.getRigidBody(this.body.handle)) ctx.physics.world.removeRigidBody(this.body);
    this.body = null;
    if (this.gas) ctx.features.chain?.removeGasStation(this.key);
    this.gas = false;
    this.root.removeFromParent();
  }

  status(): string {
    const dead = this.bld.filter((b) => b.dead).map((b) => b.name);
    return dead.length ? `burnt: ${dead.join(', ')}` : 'standing';
  }
}

/** The buzzing neon (shared: emissive × vertex colour, so every tube glows in its own hue). */
export function neonMaterial(): THREE.MeshStandardMaterial {
  return sharedMaterial('desert.neon', () => {
    const nm = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.4, metalness: 0, emissive: 0xffffff, emissiveIntensity: 1.6 });
    nm.name = 'desert.neon';
    nm.onBeforeCompile = (sh) => {
      sh.fragmentShader = sh.fragmentShader.replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance *= vColor.rgb;');
    };
    nm.customProgramCacheKey = () => 'desert-neon-v1';
    return nm;
  });
}

const PRE = ['Last Chance', 'Mirage', 'Silver Pan', 'Dry Lake', 'Bright Mile', 'Lonesome', 'Alkali', 'White Mile', 'Glare', 'Saltlick'];
/** A seeded name for a basin's stop ("Mirage"). */
export function basinName(B: SaltBasin): string {
  const h = Math.abs((B.i * 73856093) ^ (B.j * 19349663)) % PRE.length;
  return PRE[h];
}
