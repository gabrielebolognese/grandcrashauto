import * as THREE from 'three';
import { setUpdateRange } from '../../core/nogc';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { CFG } from './config';
import type { Lookouts } from './lookouts';

/**
 * B03 · the crown fire. A thin local stand-in for D05 (TODO(D05): replace with D05's `ctx.fire`; this one installs
 * itself as `ctx.fire` only while nobody else did, so W03-b's Scatter.ignite reaches it: trees a plane clips faster
 * than 55 m/s, blasts, burning wrecks…). Every ignition becomes (or feeds) a FIRE SEED (≤ `fire.max`, merged within
 * `fire.merge` m): it chars the trees around it (`terrain.charTrees`, black for good), topples a few of them burning,
 * and spreads (mostly downwind, 10–18 m) to unburnt fuel (`terrain.fuelNear`) for minutes; rain slows it.
 * The look: ground flames (fx.fuelFire, which also takes the pooled fire lights: the canopy lit from below at night),
 * CROWN FLAMES (one additive instanced draw of billboard tongues 4–18 m up in the crowns), a smoke column over the
 * fire (F10's plume when it exists, TODO(F10); stacked smoke puffs until then), embers streaming around the camera
 * after dusk within 1.5 km (env particle override), and lookout towers within reach char and collapse.
 * Seeds are LOCAL (shifted on originShift); burnt cells ABSOLUTE.
 */

export interface FireLike {
  ignite?(pos: THREE.Vector3, radius: number, intensity?: number): void;
}

interface Seed {
  active: boolean;
  x: number;
  y: number;
  z: number;
  r: number;
  I: number;
  age: number;
  life: number;
  spreadT: number;
  spreads: number;
  charStage: number;
  fellT: number;
  smokeT: number;
  /** Has a ground fire (fx.fuelFire) running. */
  visual: boolean;
  seed: number;
  /** B14: flame hue (0 = orange, 1 = magenta: a biome whose palette names a `fire` colour, the violet forest). */
  tint: number;
}

const FLAMES_PER = 9;
const _p = new THREE.Vector3();
const _w = new THREE.Vector3();

const VERT = /* glsl */ `
attribute vec4 aF;
attribute vec4 aG;
uniform float uTime;
varying vec2 vUv;
varying float vHeat;
varying float vSeed;
varying float vTint;
void main() {
  vUv = vec2(position.x + 0.5, position.y);
  vTint = aG.w;
  float s = aF.w * aG.y;
  float fl = 0.82 + 0.14 * sin(uTime * 9.0 + aG.x * 31.0) + 0.09 * sin(uTime * 23.0 + aG.x * 7.0);
  vec4 mv = viewMatrix * vec4(aF.xyz, 1.0);
  mv.x += position.x * s * 0.62 + sin(uTime * 2.7 + aG.x * 5.0) * 0.18 * s * position.y;
  mv.y += position.y * s * fl * 1.45;
  gl_Position = projectionMatrix * mv;
  vHeat = aG.z;
  vSeed = aG.x;
}
`;

const FRAG = /* glsl */ `
uniform float uTime;
varying vec2 vUv;
varying float vHeat;
varying float vSeed;
varying float vTint;
void main() {
  float x = (vUv.x - 0.5) * 2.0;
  float y = vUv.y;
  // a teardrop of licking tongues: wide at the base, pointed at the top, wobbling upward
  float wob = 0.22 * sin(y * 8.5 - uTime * 7.5 + vSeed * 13.0) + 0.1 * sin(y * 19.0 - uTime * 13.0 + vSeed * 3.0);
  float width = (1.0 - y) * (0.5 + 0.5 * sqrt(max(0.0, 1.0 - y))) + 0.04;
  float d = abs(x + wob * y) / max(width, 1e-3);
  float a = (1.0 - smoothstep(0.45, 1.0, d)) * smoothstep(0.0, 0.1, y) * (1.0 - smoothstep(0.7, 1.0, y));
  vec3 core = vec3(1.0, 0.9, 0.55);
  vec3 mid = vec3(1.0, 0.42, 0.07);
  vec3 tip = vec3(0.55, 0.07, 0.02);
  vec3 c = mix(core, mid, smoothstep(0.0, 0.5, y + d * 0.35));
  c = mix(c, tip, smoothstep(0.5, 0.98, y));
  // B14: magenta flames in the violet forest
  vec3 cm = mix(vec3(1.0, 0.86, 0.97), vec3(1.0, 0.22, 0.78), smoothstep(0.0, 0.5, y + d * 0.35));
  c = mix(c, mix(cm, vec3(0.42, 0.04, 0.4), smoothstep(0.5, 0.98, y)), vTint);
  float I = a * (1.1 + 1.4 * vHeat);
  gl_FragColor = vec4(c * I, a);
}
`;

export class ForestFire implements FireLike {
  private seeds: Seed[] = [];
  private mesh: THREE.Mesh | null = null;
  private geo: THREE.InstancedBufferGeometry | null = null;
  private mat: THREE.ShaderMaterial | null = null;
  private aF: THREE.InstancedBufferAttribute | null = null;
  private aG: THREE.InstancedBufferAttribute | null = null;
  /** Flame slots per seed: offsets (dx, dy, dz, size, phase, retime) re-rolled every ~1.6 s. */
  private flames: Float32Array = new Float32Array(0);
  /** Burnt cells (ABSOLUTE 10 m), no re-ignition. */
  private burnt = new Set<number>();
  private visuals = 0;
  private visualEnds: number[] = [];
  private columnT = 0;
  private installed = false;
  private embersOn = false;
  readonly stats = { ignited: 0, spread: 0, active: 0, lane: 0, burntCells: 0 };

  constructor(private ctx: GameContext, private lookouts: Lookouts) {}

  /** Seed pool size by quality (read once). */
  private get cap(): number {
    const F = CFG.fire;
    const lvl = this.ctx.quality.level;
    return Math.max(4, Math.min(64, (lvl === 'low' ? F.max.low : lvl === 'high' ? F.max.high : F.max.medium) | 0));
  }

  build(): void {
    const cap = this.cap;
    for (let i = 0; i < cap; i++) {
      this.seeds.push({ active: false, x: 0, y: 0, z: 0, r: 10, I: 1, age: 0, life: 40, spreadT: 3, spreads: 0, charStage: 0, fellT: 9, smokeT: 1, visual: false, seed: Math.random() * 100, tint: 0 });
    }
    this.flames = new Float32Array(cap * FLAMES_PER * 6);
    // crown flames: one instanced additive draw of camera-facing tongues
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([-0.5, 0, 0, 0.5, 0, 0, 0.5, 1, 0, -0.5, 1, 0], 3));
    g.setIndex([0, 1, 2, 0, 2, 3]);
    const n = cap * FLAMES_PER;
    this.aF = new THREE.InstancedBufferAttribute(new Float32Array(n * 4), 4);
    this.aG = new THREE.InstancedBufferAttribute(new Float32Array(n * 4), 4);
    this.aF.setUsage(THREE.DynamicDrawUsage);
    this.aG.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aF', this.aF);
    g.setAttribute('aG', this.aG);
    g.instanceCount = 0;
    this.geo = g;
    this.mat = new THREE.ShaderMaterial({
      name: 'forest.crownFlames',
      vertexShader: VERT,
      fragmentShader: FRAG,
      uniforms: { uTime: GLOBAL_UNIFORMS.uTime },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      fog: false,
    });
    const m = new THREE.Mesh(g, this.mat);
    m.name = 'forest.crownFlames';
    m.frustumCulled = false;
    m.visible = false;
    m.renderOrder = 4;
    m.userData.noOriginShift = true; // seeds are LOCAL and shifted by us
    m.userData.perfOwner = 'forest';
    this.ctx.engine.scene.add(m);
    this.mesh = m;
    this.install();
  }

  /** Material + geometry for the boot warm-up (custom attributes are part of the program). */
  warmEntry(): { material: THREE.Material; geometry: THREE.BufferGeometry } | null {
    return this.mat && this.geo ? { material: this.mat, geometry: this.geo } : null;
  }

  /** TODO(D05): stand in as `ctx.fire` while D05 is missing (never replace someone else's). */
  install(): void {
    const C = this.ctx as unknown as { fire?: FireLike };
    if (C.fire) return;
    C.fire = this;
    this.installed = true;
  }

  // ─────────────────────────────── ignition ───────────────────────────────

  private cellKey(x: number, z: number): number {
    const off = this.ctx.origin.offset;
    const ix = Math.floor((x + off.x) / 10) + 1048576;
    const iz = Math.floor((z + off.z) / 10) + 1048576;
    return ix * 2097152 + iz;
  }

  /** D05 API: start / feed a fire at a LOCAL point. */
  ignite(pos: THREE.Vector3, radius: number, intensity = 1): void {
    if (!this.mesh) return;
    const F = CFG.fire;
    const m2 = F.merge * F.merge;
    // feed a seed close by instead of a new one
    for (const s of this.seeds) {
      if (!s.active) continue;
      const dx = s.x - pos.x;
      const dz = s.z - pos.z;
      if (dx * dx + dz * dz > m2) continue;
      s.I = Math.min(1.6, s.I + 0.12 * intensity);
      s.life = Math.max(s.life, s.age + 20);
      this.stats.lane++;
      return;
    }
    this.start(pos.x, pos.y, pos.z, Math.max(6, Math.min(14, radius * 2.2)), Math.max(0.4, Math.min(1.6, intensity)), 1);
  }

  private start(x: number, y: number, z: number, r: number, I: number, gen: number): Seed | null {
    let s = this.seeds.find((q) => !q.active) ?? null;
    if (!s) {
      // full: the oldest seed far from the camera makes room
      const cam = this.ctx.engine.camera.position;
      let best: Seed | null = null;
      let bs = -1;
      for (const q of this.seeds) {
        const d = (q.x - cam.x) ** 2 + (q.z - cam.z) ** 2;
        const score = q.age / Math.max(1, q.life) + d / 1e6;
        if (score > bs) {
          bs = score;
          best = q;
        }
      }
      if (!best || best.age < 6) return null;
      s = best;
    }
    const F = CFG.fire;
    let gy = y;
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      if (Number.isFinite(g)) gy = g;
    } catch {
      /* keep y */
    }
    s.active = true;
    s.x = x;
    s.y = gy;
    s.z = z;
    s.r = r;
    s.I = I;
    s.age = 0;
    s.life = (F.lifeS[0] + (F.lifeS[1] - F.lifeS[0]) * Math.random()) * (0.75 + 0.25 * I) / Math.max(0.5, gen * 0.15 + 0.85);
    s.spreadT = F.spreadS[0] + (F.spreadS[1] - F.spreadS[0]) * Math.random();
    s.spreads = 0;
    s.charStage = 0;
    s.fellT = 6 + 8 * Math.random();
    s.smokeT = Math.random() * 2;
    s.visual = false;
    s.seed = Math.random() * 100;
    s.tint = this.ctx.terrain?.biomeDefAt?.(x, z)?.palette?.fire !== undefined ? 1 : 0;
    // its crown flames: offsets within the seed's disc, high in the crowns
    const base = this.seeds.indexOf(s) * FLAMES_PER * 6;
    for (let k = 0; k < FLAMES_PER; k++) this.rollFlame(base + k * 6, r, true);
    this.burnt.add(this.cellKey(x, z));
    this.stats.ignited++;
    // the ground fire (and its pooled light) for seeds near the camera, within the emitter budget
    this.addVisual(s);
    return s;
  }

  private rollFlame(o: number, r: number, fresh: boolean): void {
    const a = Math.random() * Math.PI * 2;
    const d = Math.sqrt(Math.random()) * r * 0.85;
    const f = this.flames;
    f[o] = Math.cos(a) * d;
    f[o + 1] = 4 + Math.random() * 14;
    f[o + 2] = Math.sin(a) * d;
    f[o + 3] = 3.2 + Math.random() * 4.2;
    f[o + 4] = Math.random() * 100;
    f[o + 5] = fresh ? Math.random() * 1.6 : 1.2 + Math.random() * 1.2;
  }

  private addVisual(s: Seed): void {
    const F = CFG.fire;
    const now = this.ctx.engine.time;
    for (let i = this.visualEnds.length - 1; i >= 0; i--) if (this.visualEnds[i] <= now) this.visualEnds.splice(i, 1);
    const lvl = this.ctx.quality.level;
    const maxV = lvl === 'low' ? F.ground.low : lvl === 'high' ? F.ground.high : F.ground.medium;
    if (this.visualEnds.length >= maxV) return;
    const cam = this.ctx.engine.camera.position;
    if ((s.x - cam.x) ** 2 + (s.z - cam.z) ** 2 > F.visualR * F.visualR) return;
    const dur = Math.max(4, s.life - s.age);
    this.ctx.fx.fuelFire?.({ position: _p.set(s.x, s.y, s.z), size: 3 + 2.5 * s.I, duration: dur, onWater: false });
    this.visualEnds.push(now + dur);
    s.visual = true;
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  update(dt: number): void {
    const mesh = this.mesh;
    if (!mesh || !this.aF || !this.aG) return;
    const ctx = this.ctx;
    const F = CFG.fire;
    const T = ctx.terrain;
    const env = ctx.env;
    const rain = env?.weather?.rain ?? 0;
    const wind = GLOBAL_UNIFORMS.uWind.value as THREE.Vector3;
    const ws = Math.sqrt(wind.x * wind.x + wind.z * wind.z);
    const cam = ctx.engine.camera.position;
    const AF = this.aF.array as Float32Array;
    const AG = this.aG.array as Float32Array;
    let nF = 0;
    let active = 0;
    let cx = 0, cy = 0, cz = 0, cw = 0;
    let nearHeat = 0;
    for (let si = 0; si < this.seeds.length; si++) {
      const s = this.seeds[si];
      if (!s.active) continue;
      s.age += dt * (1 + rain * 1.5);
      if (s.age >= s.life) {
        s.active = false;
        ctx.fx.smoke(_p.set(s.x, s.y + 6, s.z), 0.9);
        continue;
      }
      active++;
      const u = s.age / s.life;
      const env01 = Math.min(1, s.age / 2.2) * (1 - Math.max(0, (u - 0.72) / 0.28));
      // charring: the crowns go black (persistent), a few burnt trees come down in flames
      if (s.charStage === 0 && s.age > 1.4) {
        s.charStage = 1;
        T?.charTrees?.(_p.set(s.x, s.y, s.z), s.r * 0.6);
      } else if (s.charStage === 1 && s.age > 5) {
        s.charStage = 2;
        T?.charTrees?.(_p.set(s.x, s.y, s.z), s.r);
      }
      s.fellT -= dt;
      if (s.fellT <= 0) {
        s.fellT = 7 + 9 * Math.random();
        if (Math.random() < F.fellChance) {
          const a = Math.random() * Math.PI * 2;
          T?.blastTrees?.(_p.set(s.x + Math.cos(a) * s.r * 0.5, s.y, s.z + Math.sin(a) * s.r * 0.5), 2.4);
        }
      }
      // smoke rising out of the crowns
      s.smokeT -= dt;
      if (s.smokeT <= 0) {
        s.smokeT = 2.2 + Math.random();
        if ((s.x - cam.x) ** 2 + (s.z - cam.z) ** 2 < F.visualR * F.visualR) ctx.fx.smoke(_p.set(s.x, s.y + 14, s.z), 0.8 + 0.5 * s.I);
      }
      // spread: mostly downwind, onto unburnt fuel
      s.spreadT -= dt;
      if (s.spreadT <= 0) {
        s.spreadT = (F.spreadS[0] + (F.spreadS[1] - F.spreadS[0]) * Math.random()) * (ws > 6 ? 0.7 : 1);
        if (s.spreads < F.spreads && u < 0.8 && Math.random() > rain * 0.8) this.spread(s, wind, ws);
      }
      // lookouts at its edge char and buckle
      this.lookouts.heat(_p.set(s.x, s.y, s.z), s.r + 8, dt);
      // crown flames
      const base = si * FLAMES_PER * 6;
      const fl = this.flames;
      for (let k = 0; k < FLAMES_PER; k++) {
        const o = base + k * 6;
        fl[o + 5] -= dt;
        if (fl[o + 5] <= 0) this.rollFlame(o, s.r, false);
        const life = Math.max(0, Math.min(1, fl[o + 5] / 0.4)) * Math.min(1, (2.8 - fl[o + 5]) / 0.5);
        const q = nF * 4;
        AF[q] = s.x + fl[o];
        AF[q + 1] = s.y + fl[o + 1] * (0.6 + 0.4 * env01);
        AF[q + 2] = s.z + fl[o + 2];
        AF[q + 3] = fl[o + 3] * (0.55 + 0.45 * s.I);
        AG[q] = fl[o + 4];
        AG[q + 1] = env01 * Math.max(0.25, life);
        AG[q + 2] = s.I * env01;
        AG[q + 3] = s.tint;
        nF++;
      }
      cx += s.x * s.I;
      cy += s.y * s.I;
      cz += s.z * s.I;
      cw += s.I;
      const dc = (s.x - cam.x) ** 2 + (s.z - cam.z) ** 2;
      if (dc < 1500 * 1500) nearHeat = Math.max(nearHeat, s.I * env01 * (1 - Math.sqrt(dc) / 1500));
    }
    this.stats.active = active;
    this.stats.burntCells = this.burnt.size;
    if (this.burnt.size > 40000) this.burnt.clear();
    const geo = this.geo!;
    geo.instanceCount = nF;
    mesh.visible = nF > 0;
    if (nF) {
      setUpdateRange(this.aF, nF * 4);
      setUpdateRange(this.aG, nF * 4);
      this.aF.needsUpdate = true;
      this.aG.needsUpdate = true;
    }
    // the column over the fire (F10's plume when it exists)
    if (cw > 0 && active >= 3) {
      this.columnT -= dt;
      if (this.columnT <= 0) {
        this.columnT = 0.55;
        this.column(cx / cw, cy / cw, cz / cw, Math.min(1, active / 12), wind);
      }
    }
    // embers around the camera after dusk near an active fire (not on low quality)
    const night = GLOBAL_UNIFORMS.uNight.value as number;
    const wantEmbers = nearHeat > 0.05 && night > 0.25 && ctx.quality.level !== 'low';
    if (wantEmbers) {
      env?.setParticleOverride?.(EMBERS, Math.min(1, nearHeat * 1.6) * Math.min(1, (night - 0.25) / 0.35));
      this.embersOn = true;
    } else if (this.embersOn) {
      env?.setParticleOverride?.(null);
      this.embersOn = false;
    }
  }

  private spread(s: Seed, wind: THREE.Vector3, ws: number): void {
    const F = CFG.fire;
    const T = this.ctx.terrain;
    if (!T?.fuelNear) return;
    const wa = ws > 1 ? Math.atan2(wind.z, wind.x) : Math.random() * Math.PI * 2;
    for (let tries = 0; tries < 3; tries++) {
      const a = wa + (Math.random() - 0.5) * (ws > 1 ? 2.2 : Math.PI * 2);
      const d = F.spreadDist[0] + (F.spreadDist[1] - F.spreadDist[0]) * Math.random();
      const x = s.x + Math.cos(a) * d;
      const z = s.z + Math.sin(a) * d;
      if (this.burnt.has(this.cellKey(x, z))) continue;
      if (T.fuelNear(_w.set(x, s.y, z), 8, 3) < 2) continue;
      // not right next to another burning seed
      let close = false;
      for (const q of this.seeds) {
        if (q.active && (q.x - x) ** 2 + (q.z - z) ** 2 < 64) {
          close = true;
          break;
        }
      }
      if (close) continue;
      if (this.start(x, s.y, z, s.r, Math.max(0.5, s.I * 0.94), 2)) {
        s.spreads++;
        this.stats.spread++;
      }
      return;
    }
    s.spreads++; // nothing to burn that way: count it, the fire burns itself out
  }

  /** A smoke column over the fire: F10's plume when it exists, else stacked rising puffs drifting downwind. */
  private column(x: number, y: number, z: number, k: number, wind: THREE.Vector3): void {
    const fx = this.ctx.fx as typeof this.ctx.fx & { plume?(o: { position: THREE.Vector3; kind: string; height?: number; width?: number; life?: number }): number };
    if (fx.plume) {
      // TODO(F10): one long-lived plume per fire instead of re-requesting
      if (Math.random() < 0.05) fx.plume({ position: _p.set(x, y, z), kind: 'smoke', height: 300 + 500 * k, width: 60 + 120 * k, life: 240 });
      return;
    }
    for (let i = 0; i < 4; i++) {
      const h = 22 + i * (35 + 45 * k);
      _p.set(x + wind.x * i * 2.2, y + h, z + wind.z * i * 2.2);
      fx.smoke(_p, (1.6 + 1.4 * k) * (1 - i * 0.15));
    }
  }

  /** `forest fire`: a fire front `width` m wide, `ahead` m in front of a LOCAL point along (dx, dz). */
  front(x: number, y: number, z: number, dx: number, dz: number, ahead: number, width: number): number {
    const l = Math.sqrt(dx * dx + dz * dz) || 1;
    dx /= l;
    dz /= l;
    const n = Math.max(2, Math.round(width / CFG.fire.merge));
    let made = 0;
    for (let i = 0; i < n; i++) {
      const t = (i / (n - 1) - 0.5) * width;
      const px = x + dx * ahead - dz * t;
      const pz = z + dz * ahead + dx * t;
      if (this.start(px, y, pz, 11, 1.2, 1)) made++;
    }
    return made;
  }

  originShift(dx: number, dz: number): void {
    for (const s of this.seeds) {
      if (!s.active) continue;
      s.x -= dx;
      s.z -= dz;
    }
  }

  /** World restore: every fire out (the scatter regrows the trees). */
  clear(): void {
    for (const s of this.seeds) s.active = false;
    this.burnt.clear();
    this.visualEnds.length = 0;
    if (this.geo) this.geo.instanceCount = 0;
    if (this.mesh) this.mesh.visible = false;
    if (this.embersOn) this.ctx.env?.setParticleOverride?.(null);
    this.embersOn = false;
  }

  /** Active seeds' LOCAL centroid (null when none): the `forest` command / camera. */
  centroid(out: THREE.Vector3): THREE.Vector3 | null {
    let w = 0;
    out.set(0, 0, 0);
    for (const s of this.seeds) {
      if (!s.active) continue;
      out.x += s.x;
      out.y += s.y;
      out.z += s.z;
      w++;
    }
    return w ? out.multiplyScalar(1 / w) : null;
  }

  dispose(): void {
    this.clear();
    const C = this.ctx as unknown as { fire?: FireLike };
    if (this.installed && C.fire === this) C.fire = undefined;
    this.installed = false;
    this.mesh?.removeFromParent();
    this.geo?.dispose();
    this.mat?.dispose();
    this.mesh = null;
  }
}

const EMBERS = { kind: 'embers', density: 0.9, color: 0xff7a2a };
