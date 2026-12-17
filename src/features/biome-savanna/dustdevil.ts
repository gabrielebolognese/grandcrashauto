import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { G, RAPIER, groups } from '../../core/Physics';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import { CFG } from './config';

/**
 * B07 · Dust devils: ≤ 6 spinning dust columns 100–300 m tall drifting across the plain at 4–8 m/s. ONE InstancedMesh
 * (a twisted flaring tube + a ground skirt, scrolling dust streaks in the shader: 1 draw call), a lift + swirl field on
 * dynamic bodies within `liftR` m (cars hop 2–6 m and spin, ≤ `maxLifted` bodies), animals through C05's vortex hook.
 * State ABSOLUTE (no originShift handler: converted per frame).
 */

const MAX = 6;
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _v = new THREE.Vector3();
const _imp = new THREE.Vector3();
const _tq = new THREE.Vector3();
const _bt = new THREE.Vector3();
const _rot = new RAPIER.Quaternion(0, 0, 0, 1);
const _qp = new RAPIER.Vector3(0, 0, 0);
const UP = new THREE.Vector3(0, 1, 0);
const QUERY_GROUPS = groups(G.ALL, G.PROP | G.PARKED | G.PLAYER | G.NPC | G.DEBRIS);

export interface Devil {
  ax: number;
  az: number;
  vx: number;
  vz: number;
  H: number;
  R: number;
  age: number;
  life: number;
  seed: number;
  /** 0..1 fade in/out */
  k: number;
  y: number;
}

const VERT = /* glsl */ `
attribute vec2 aSeed;
attribute vec4 aDeb;
uniform float uTime;
varying vec2 vUv;
varying float vFade;
varying vec3 vN;
varying vec3 vV;
varying vec2 vDeb;
void main() {
  vUv = uv;
  float ph = aSeed.x * 6.2832;
  vec3 p = position;
  vec3 nrm = normal;
  vDeb = vec2(0.0);
  if (aDeb.x > 0.5) {
    // debris: grass tufts / red termite dust / twigs riding the vortex (unit space: radius 1 at the top, height 1)
    float hy = fract(aDeb.z + uTime * (0.035 + 0.03 * aDeb.y) + aSeed.x);
    hy = hy * hy * 0.55;
    float r = aDeb.y * mix(0.14, 1.0, hy) * 1.15 + 0.02;
    float a = aDeb.w * 6.2832 + uTime * (2.4 + 3.0 * (1.0 - hy)) + ph;
    vec3 sc = vec3(length(instanceMatrix[0].xyz), length(instanceMatrix[1].xyz), length(instanceMatrix[2].xyz));
    float ta = uTime * (3.0 + aDeb.w * 4.0);
    float tc = cos(ta), ts = sin(ta);
    vec3 lp = vec3(p.x, p.y * tc - p.z * ts, p.y * ts + p.z * tc);
    nrm = vec3(nrm.x, nrm.y * tc - nrm.z * ts, nrm.y * ts + nrm.z * tc);
    p = vec3(cos(a) * r, hy, sin(a) * r) + lp / sc;
    vDeb = vec2(1.0, aDeb.w);
    vUv = vec2(0.0, hy);
  } else {
    // twist about the axis (faster at the foot)
    float tw = p.y * 3.2 - uTime * (2.6 + aSeed.x) + ph;
    float c = cos(tw), s = sin(tw);
    p.xz = mat2(c, -s, s, c) * p.xz;
  }
  // the column bends in a slow S
  p.x += sin(p.y * 2.1 + uTime * 0.7 + ph) * 0.9 * p.y;
  p.z += cos(p.y * 1.7 + uTime * 0.5 + ph) * 0.7 * p.y;
  vec4 wp = modelMatrix * instanceMatrix * vec4(p, 1.0);
  vFade = aSeed.y;
  vN = normalize(mat3(modelMatrix) * mat3(instanceMatrix) * nrm);
  vV = normalize(cameraPosition - wp.xyz);
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;

const FRAG = /* glsl */ `
uniform float uTime;
uniform float uNight;
uniform vec3 uColor;
uniform vec3 uSunDir;
varying vec2 vUv;
varying float vFade;
varying vec3 vN;
varying vec3 vV;
varying vec2 vDeb;
void main() {
  float y = vUv.y;
  float lit = 0.55 + 0.45 * max(0.0, dot(normalize(vN), uSunDir));
  if (vDeb.x > 0.5) {
    // golden grass, red termite dust, dark twigs
    vec3 dc = vDeb.y < 0.45 ? vec3(0.85, 0.70, 0.36) : vDeb.y < 0.8 ? vec3(0.69, 0.40, 0.22) : vec3(0.30, 0.24, 0.17);
    float da = vFade * (1.0 - smoothstep(0.3, 0.55, y));
    if (da < 0.02) discard;
    gl_FragColor = vec4(dc * lit * (1.0 - 0.75 * uNight), clamp(da * 1.2, 0.0, 0.95));
    return;
  }
  float a1 = 0.5 + 0.5 * sin(vUv.x * 6.2832 * 3.0 + y * 22.0 - uTime * 6.0);
  float a2 = 0.5 + 0.5 * sin(vUv.x * 6.2832 * 5.0 - y * 9.0 + uTime * 2.3 + 1.7);
  float streak = a1 * a1 * 0.7 + a2 * 0.5;
  float foot = smoothstep(0.0, 0.04, y);
  float top = 1.0 - smoothstep(0.45, 1.0, y);
  float rim = pow(abs(dot(normalize(vN), normalize(vV))), 0.7);
  float a = streak * foot * top * rim * vFade * (0.85 - 0.45 * y);
  if (a < 0.01) discard;
  vec3 col = uColor * lit * (1.0 - 0.75 * uNight);
  gl_FragColor = vec4(col, clamp(a, 0.0, 0.85));
}`;

/** Debris shards per devil (tetrahedra riding the vortex in the vertex shader). */
const DEBRIS = 56;

function devilGeometry(): THREE.BufferGeometry {
  // unit height 1, radius 0.12 at the foot flaring to 1 at the top (scaled by R / H per instance)
  const tube = new THREE.CylinderGeometry(1, 0.12, 1, 18, 16, true);
  tube.translate(0, 0.5, 0);
  // a flared ground skirt (the dust kicked out at the foot)
  const skirt = new THREE.CylinderGeometry(0.16, 0.9, 0.05, 18, 2, true);
  skirt.translate(0, 0.025, 0);
  // debris: METRE-sized shards (the shader divides by the instance scale), each with its own orbit
  const shards: THREE.BufferGeometry[] = [];
  for (let k = 0; k < DEBRIS; k++) {
    const kind = (k * 37) % 100 / 100;
    const size = kind < 0.45 ? 0.9 : kind < 0.8 ? 0.6 : 1.3;
    const g = new THREE.TetrahedronGeometry(size, 0);
    if (kind >= 0.8) g.scale(0.25, 1, 0.25); // twigs
    else if (kind < 0.45) g.scale(1, 0.35, 1); // flat grass tufts
    shards.push(g);
  }
  const parts = [tube, skirt, ...shards].map((g) => (g.index ? g.toNonIndexed() : g));
  const deb: number[] = [];
  parts.forEach((g, i) => {
    const n = g.getAttribute('position').count;
    const k = i - 2;
    for (let v = 0; v < n; v++) {
      if (k < 0) deb.push(0, 0, 0, 0);
      else deb.push(1, 0.35 + 0.65 * (((k * 53) % 97) / 97), ((k * 29) % 89) / 89, ((k * 37) % 100) / 100);
    }
  });
  const g = mergeGeometries(parts);
  for (const p of parts) p.dispose();
  tube.dispose();
  skirt.dispose();
  if (!g) return new THREE.CylinderGeometry(1, 0.12, 1, 12, 8, true);
  g.setAttribute('aDeb', new THREE.Float32BufferAttribute(deb, 4));
  return g;
}

export class DustDevils {
  readonly list: Devil[] = [];
  mesh: THREE.InstancedMesh | null = null;
  material: THREE.ShaderMaterial | null = null;
  private seedAttr: THREE.InstancedBufferAttribute | null = null;
  private ball: InstanceType<typeof RAPIER.Ball> | null = null;
  private readonly hits: number[] = [];
  lifted = 0;
  liftedMax = 0;
  spawned = 0;
  /** The player's car is in a vortex this fixed step (the feature plays the gust / shake on the rising edge). */
  playerIn = false;
  /** Cars grabbed so far (stats). */
  grabs = 0;
  private fieldX = 0;
  private fieldZ = 0;
  private fieldY = 0;
  private fieldR = 1;
  private fieldK = 1;
  private readonly fieldFn = (x: number, y: number, z: number, vx: number, vy: number, vz: number, out: THREE.Vector3): boolean => {
    const dx = x - this.fieldX, dz = z - this.fieldZ;
    const d = Math.sqrt(dx * dx + dz * dz);
    if (d > this.fieldR) return false;
    const f = (1 - d / this.fieldR) * this.fieldK;
    const inv = d > 0.01 ? 1 / d : 0;
    out.set((-dz * inv * 9 - dx * inv * 2) * f - vx * 0.1, (y - this.fieldY < 6 ? 5 : 0) * f - vy * 0.05, (dx * inv * 9 - dz * inv * 2) * f - vz * 0.1);
    return true;
  };

  private readonly visit = (col: { parent(): { handle: number; isDynamic(): boolean } | null }): boolean => {
    const b = col.parent();
    if (b && b.isDynamic() && this.hits.length < 24 && !this.hits.includes(b.handle)) this.hits.push(b.handle);
    return true;
  };

  constructor(private ctx: GameContext) {}

  build(): void {
    if (this.mesh) return;
    const geo = devilGeometry();
    const seeds = new Float32Array(MAX * 2);
    this.seedAttr = new THREE.InstancedBufferAttribute(seeds, 2);
    this.seedAttr.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aSeed', this.seedAttr);
    this.material = new THREE.ShaderMaterial({
      vertexShader: VERT,
      fragmentShader: FRAG,
      uniforms: { uTime: GLOBAL_UNIFORMS.uTime, uNight: GLOBAL_UNIFORMS.uNight, uSunDir: GLOBAL_UNIFORMS.uSunDir, uColor: { value: new THREE.Color(0xc99a62) } },
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const mesh = new THREE.InstancedMesh(geo, this.material, MAX);
    mesh.count = 0;
    mesh.frustumCulled = false;
    mesh.renderOrder = 3;
    mesh.userData.owner = 'savanna';
    mesh.userData.noOriginShift = true; // instance matrices are rebuilt from ABSOLUTE state every frame
    this.mesh = mesh;
    this.ctx.engine.scene.add(mesh);
  }

  /** A new devil at ABSOLUTE (ax, az), drifting along (dirX, dirZ). */
  spawn(ax: number, az: number, dirX: number, dirZ: number, big = false): Devil | null {
    if (this.list.length >= MAX) this.list.shift();
    const l = Math.sqrt(dirX * dirX + dirZ * dirZ) || 1;
    const sp = CFG.devil.speed[0] + Math.random() * (CFG.devil.speed[1] - CFG.devil.speed[0]);
    const H = big ? CFG.devil.height[1] : CFG.devil.height[0] + Math.random() * (CFG.devil.height[1] - CFG.devil.height[0]);
    const d: Devil = {
      ax, az, vx: (dirX / l) * sp, vz: (dirZ / l) * sp, H, R: H * (0.11 + Math.random() * 0.04), age: 0,
      life: CFG.devil.life[0] + Math.random() * (CFG.devil.life[1] - CFG.devil.life[0]), seed: Math.random(), k: 0, y: 0,
    };
    this.list.push(d);
    this.spawned++;
    return d;
  }

  clear(): void {
    this.list.length = 0;
    if (this.mesh) this.mesh.count = 0;
  }

  /** Visual + drift (game dt). */
  update(dt: number): void {
    const mesh = this.mesh;
    if (!mesh) return;
    const o = this.ctx.origin.offset;
    const terrain = this.ctx.terrain;
    let n = 0;
    for (let i = this.list.length - 1; i >= 0; i--) {
      const d = this.list[i];
      d.age += dt;
      if (d.age > d.life) {
        this.list.splice(i, 1);
        continue;
      }
      // wander: the heading veers slowly
      const turn = Math.sin(d.age * 0.17 + d.seed * 40) * 0.08 * dt;
      const c = Math.cos(turn), s = Math.sin(turn);
      const vx = d.vx * c - d.vz * s;
      d.vz = d.vx * s + d.vz * c;
      d.vx = vx;
      d.ax += d.vx * dt;
      d.az += d.vz * dt;
      d.k = Math.min(1, d.age / 4, (d.life - d.age) / 5);
    }
    for (const d of this.list) {
      const lx = d.ax - o.x, lz = d.az - o.z;
      d.y = terrain ? terrain.heightAt(lx, lz) : 0;
      _p.set(lx, d.y - 1, lz);
      _s.set(d.R, d.H, d.R);
      _q.setFromAxisAngle(UP, d.seed * 6.28);
      _m.compose(_p, _q, _s);
      mesh.setMatrixAt(n, _m);
      this.seedAttr!.setXY(n, d.seed, d.k * CFG.devil.opacity);
      n++;
    }
    mesh.count = n;
    if (n) {
      mesh.instanceMatrix.needsUpdate = true;
      this.seedAttr!.needsUpdate = true;
    }
  }

  /** Lift + swirl field (fixed step). */
  fixedUpdate(dt: number): void {
    this.playerIn = false;
    if (!this.list.length || !CFG.devil.force) return;
    const ctx = this.ctx;
    const ph = ctx.vehicle.chassis?.handle ?? NaN;
    const world = ctx.physics.world;
    const o = ctx.origin.offset;
    const R = CFG.devil.liftR;
    if (!this.ball) this.ball = new RAPIER.Ball(R);
    let lifted = 0;
    for (const d of this.list) {
      if (d.k < 0.3) continue;
      const lx = d.ax - o.x, lz = d.az - o.z;
      // nothing near the player → skip the query (bodies far away are frozen / asleep anyway)
      const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
      const fx = f.x - lx, fz = f.z - lz;
      if (fx * fx + fz * fz > 600 * 600) continue;
      ctx.physicsBudget?.thawNear?.(lx, d.y + 6, lz, R);
      this.hits.length = 0;
      _qp.x = lx;
      _qp.y = d.y + 6;
      _qp.z = lz;
      try {
        world.intersectionsWithShape(_qp, _rot, this.ball, this.visit, undefined, QUERY_GROUPS);
      } catch (err) {
        reportError('[savanna] dust devil query failed', err);
        continue;
      }
      for (const h of this.hits) {
        if (lifted >= CFG.devil.maxLifted) break;
        const b = world.getRigidBody(h);
        if (!b || !b.isDynamic()) continue;
        const m = b.mass();
        if (!(m > 0) || m > CFG.devil.maxMass) continue;
        const t = b.translation(_bt);
        const dx = t.x - lx, dz = t.z - lz;
        const dist = Math.sqrt(dx * dx + dz * dz);
        if (dist > R) continue;
        const fall = (1 - dist / R) * d.k;
        const inv = dist > 0.01 ? 1 / dist : 0;
        const above = t.y - d.y;
        // target: swirl around + a slight inflow, an updraft that holds things 2–6 m up (more for light junk)
        const light = m < 400 ? 1.6 : 1;
        const tv = CFG.devil.swirl * fall;
        const tx = (-dz * inv) * tv - dx * inv * 2 * fall + d.vx;
        const tz = (dx * inv) * tv - dz * inv * 2 * fall + d.vz;
        const ceil = CFG.devil.liftH * light;
        const ty = above < ceil ? CFG.devil.updraft * fall * light * (1 - above / ceil) : -1;
        const v = b.linvel(_v);
        const k = CFG.devil.grip * dt * m * fall;
        _imp.set((tx - v.x) * k, ty > 0 ? Math.max(0, (ty - v.y) * k * 1.4) + 9.81 * dt * m * fall * 0.85 : 0, (tz - v.z) * k);
        b.applyImpulse(_imp, true);
        if (h === ph && fall > 0.25) this.playerIn = true;
        const av = b.angvel(_v);
        if (av.x * av.x + av.y * av.y + av.z * av.z < 6) {
          _tq.set(-dz * inv * m * 0.6 * dt * fall, m * 1.8 * dt * fall, dx * inv * m * 0.6 * dt * fall);
          b.applyTorqueImpulse(_tq, true);
        }
        lifted++;
      }
      // C05 animals lifted too
      this.fieldX = lx;
      this.fieldZ = lz;
      this.fieldY = d.y;
      this.fieldR = R;
      this.fieldK = d.k;
      try {
        ctx.features.animals?.vortex?.(lx, lz, R, this.fieldFn);
      } catch {
        /* optional */
      }
    }
    this.lifted = lifted;
    if (lifted > this.liftedMax) this.liftedMax = lifted;
  }

  dispose(): void {
    this.clear();
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.geometry.dispose();
      this.mesh.dispose();
    }
    this.material?.dispose();
    this.mesh = null;
    this.material = null;
    this.ball = null;
  }
}
