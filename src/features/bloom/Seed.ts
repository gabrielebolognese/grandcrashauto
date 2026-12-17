import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { fxKit } from '../meteors/util';
import { CELL, RAMP } from '../../fx/textures';

/**
 * T4-N03 · the seed (a glowing violet crystal falling from 1.5 km at 300 m/s with a particle streak) and the crack
 * star it leaves (12 glowing cracks, 40 m, revealed outward; they pulse with the field's resonance). Positions are
 * ABSOLUTE in the records; meshes are top-level scene children (the origin shift moves them).
 */

const _p = new THREE.Vector3();
const _c = new THREE.Color();

export class SeedFall {
  /** ABSOLUTE start / target (y absolute too). */
  sx = 0;
  sy = 0;
  sz = 0;
  tx = 0;
  ty = 0;
  tz = 0;
  t = 0;
  T = 5;
  done = false;
  readonly mesh: THREE.Mesh;

  constructor(ctx: GameContext, geo: THREE.BufferGeometry, mat: THREE.Material, tx: number, ty: number, tz: number, fromYaw: number, height: number, speed: number) {
    this.tx = tx;
    this.ty = ty;
    this.tz = tz;
    const back = height * 0.4;
    this.sx = tx + Math.sin(fromYaw) * back;
    this.sz = tz + Math.cos(fromYaw) * back;
    this.sy = ty + height;
    const L = Math.sqrt(back * back + height * height);
    this.T = L / Math.max(50, speed);
    this.mesh = new THREE.Mesh(geo, mat);
    this.mesh.userData.owner = 'bloom';
    this.mesh.scale.setScalar(3.2);
    this.mesh.frustumCulled = false;
    const o = ctx.origin.offset;
    this.mesh.position.set(this.sx - o.x, this.sy, this.sz - o.z);
    ctx.engine.scene.add(this.mesh);
  }

  /** Returns true on the frame it lands. */
  update(ctx: GameContext, dt: number, color: number): boolean {
    if (this.done) return false;
    this.t += dt;
    const u = Math.min(1, this.t / this.T);
    const o = ctx.origin.offset;
    const x = this.sx + (this.tx - this.sx) * u - o.x;
    const y = this.sy + (this.ty - this.sy) * u;
    const z = this.sz + (this.tz - this.sz) * u - o.z;
    this.mesh.position.set(x, y, z);
    this.mesh.rotation.y += dt * 6;
    this.mesh.rotation.x += dt * 4;
    // the streak: glowing particles left behind (fx glow pool, no extra draw)
    const K = fxKit(ctx);
    if (K) {
      _c.setHex(color);
      const vx = (this.tx - this.sx) / this.T, vy = (this.ty - this.sy) / this.T, vz = (this.tz - this.sz) / this.T;
      for (let k = 0; k < 3; k++) {
        const s = K.s.reset();
        const back = (k / 3) * dt;
        s.x = x - vx * back;
        s.y = y - vy * back;
        s.z = z - vz * back;
        s.vx = vx * 0.05 + (Math.random() - 0.5) * 3;
        s.vy = vy * 0.05 + (Math.random() - 0.5) * 3;
        s.vz = vz * 0.05 + (Math.random() - 0.5) * 3;
        s.life = 1.4;
        s.size0 = 9;
        s.size1 = 2;
        s.cell = CELL.GLOW;
        s.ramp = RAMP.GLINT;
        s.heat = 2.5;
        s.tint(_c.r * 1.4 + 0.2, _c.g * 1.4 + 0.2, _c.b * 1.4 + 0.3, 1);
        K.glow.emit(s, K.time);
      }
    }
    if (u >= 1) {
      this.done = true;
      return true;
    }
    return false;
  }

  dispose(ctx: GameContext): void {
    ctx.engine.scene.remove(this.mesh);
  }
}

/** Additive ground cracks: aD = distance from the centre (reveal), aE = −1..1 across the crack (soft edge). */
export function makeCrackMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: { uR: { value: 0 }, uGlow: { value: 1 }, uColor: { value: new THREE.Color(0.8, 0.5, 1.6) } },
    vertexShader: `
      attribute float aD;
      attribute float aE;
      varying float vD;
      varying float vE;
      void main() {
        vD = aD;
        vE = aE;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: `
      uniform float uR;
      uniform float uGlow;
      uniform vec3 uColor;
      varying float vD;
      varying float vE;
      void main() {
        if (vD > uR) discard;
        float edge = 1.0 - vE * vE;
        float head = 1.0 + 2.5 * smoothstep(uR - 4.0, uR, vD) * step(uR, 45.0);
        float fade = 1.0 - smoothstep(30.0, 42.0, vD) * 0.6;
        gl_FragColor = vec4(uColor * edge * head * fade * uGlow, 1.0);
      }`,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    polygonOffset: true,
    polygonOffsetFactor: -4,
    polygonOffsetUnits: -4,
    toneMapped: false,
  });
}

/** 12 jagged cracks around LOCAL (x, y, z), radius 40 m, draped on the ground. */
export function buildCrackStar(ctx: GameContext, mat: THREE.ShaderMaterial, x: number, z: number, seed: number): THREE.Mesh {
  const pos: number[] = [];
  const aD: number[] = [];
  const aE: number[] = [];
  let s = seed >>> 0 || 1;
  const rnd = (): number => {
    s = (s * 16807) % 2147483647;
    return s / 2147483647;
  };
  const ground = (px: number, pz: number): number => {
    try {
      const g = ctx.world.groundHeightAt(px, pz);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  };
  for (let k = 0; k < 12; k++) {
    let a = (k / 12) * Math.PI * 2 + rnd() * 0.3;
    const len = 26 + rnd() * 16;
    const segs = 9;
    let px = x, pz = z, d = 0;
    for (let sg = 0; sg < segs; sg++) {
      const step = len / segs;
      a += (rnd() - 0.5) * 0.7;
      const nx = px + Math.sin(a) * step, nz = pz + Math.cos(a) * step;
      const w0 = 1.3 * (1 - sg / segs) + 0.15, w1 = 1.3 * (1 - (sg + 1) / segs) + 0.15;
      const ox = Math.cos(a), oz = -Math.sin(a);
      const y0 = ground(px, pz) + 0.07, y1 = ground(nx, nz) + 0.07;
      const d1 = d + step;
      // quad (p − o·w0, p + o·w0, n + o·w1, n − o·w1)
      const A = [px - ox * w0, y0, pz - oz * w0], B = [px + ox * w0, y0, pz + oz * w0];
      const C = [nx + ox * w1, y1, nz + oz * w1], D = [nx - ox * w1, y1, nz - oz * w1];
      pos.push(...A, ...B, ...C, ...A, ...C, ...D);
      aD.push(d, d, d1, d, d1, d1);
      aE.push(-1, 1, 1, -1, 1, -1);
      px = nx;
      pz = nz;
      d = d1;
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('aD', new THREE.Float32BufferAttribute(aD, 1));
  g.setAttribute('aE', new THREE.Float32BufferAttribute(aE, 1));
  g.computeBoundingSphere();
  const m = new THREE.Mesh(g, mat);
  m.userData.owner = 'bloom';
  m.renderOrder = 2;
  _p.set(0, 0, 0);
  ctx.engine.scene.add(m);
  return m;
}
