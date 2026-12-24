import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { hash32 } from '../../core/rng';
import { warmMaterials } from '../../core/warm';
import { len2 } from '../../core/math';
import { ACFG } from './config';

/**
 * P07 · THERMALS + RIDGE LIFT for the glider and the paraglider.
 *  - Thermals: one chance per 1 km cell (ABSOLUTE coordinates, seeded: the same seed = the same thermals), a rising
 *    column of radius ≈ 120 m and 2.5–4.5 m/s up to a cloud base 1.2–2 km over the ground, with a ring of sinking air
 *    around it. Stronger over the city and steep slopes; by day (× 0.25 at night), weaker in rain.
 *  - Ridge lift: wind blowing up a slope (env.wind · ground gradient) within 400 m of the ground.
 *  - Seen as faint dust swirls (≤ 4 columns × 30 motes around the camera, 1 draw call, a Points shader that spirals
 *    them up: no per-frame CPU work but 4 uniforms) while you fly something that rides them.
 *  - Heard as a VARIOMETER (the touch nobody asked for): beeps that climb in pitch and speed with the lift (synth on
 *    the game's AudioContext), a low drone in sinking air.
 */

interface Cell {
  key: number;
  has: boolean;
  ax: number;
  az: number;
  r: number;
  w: number;
  ground: number;
  top: number;
}

const CELL = 1000;
const MAX_COLS = 4;
const PER_COL = 30;

const VS = /* glsl */ `
uniform float uTime;
uniform float uPx;
uniform vec4 uCol[${MAX_COLS}];
uniform vec4 uCol2[${MAX_COLS}];
attribute vec4 aSeed;
varying float vA;
void main() {
  int ci = int(aSeed.x + 0.5);
  vec4 c = uCol[ci];
  vec4 c2 = uCol2[ci];
  float h = fract(aSeed.w + uTime * 0.016 * (0.7 + aSeed.z));
  float ang = aSeed.y * 6.2832 + uTime * (0.3 + 0.25 * aSeed.z) + h * 5.0;
  float r = c.w * (0.2 + 0.8 * aSeed.z) * (0.55 + 0.7 * h);
  vec3 p = vec3(c.x + cos(ang) * r, c.y + 8.0 + h * c2.x, c.z + sin(ang) * r);
  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  gl_Position = projectionMatrix * mv;
  float dist = max(1.0, -mv.z);
  gl_PointSize = clamp(uPx * (7.0 + 12.0 * aSeed.z) / dist, 1.0, 64.0);
  vA = c2.y * smoothstep(0.0, 0.15, h) * (1.0 - smoothstep(0.7, 1.0, h)) * (1.0 - smoothstep(1800.0, 2800.0, dist));
}`;
const FS = /* glsl */ `
varying float vA;
void main() {
  vec2 d = gl_PointCoord - 0.5;
  float a = smoothstep(0.5, 0.05, length(d)) * vA;
  if (a < 0.004) discard;
  gl_FragColor = vec4(0.96, 0.9, 0.78, a * 0.3);
}`;

export class Thermals {
  private cells = new Map<number, Cell>();
  private ridgeT = 0;
  private ridgeX = 1e9;
  private ridgeZ = 1e9;
  private ridgeW = 0;
  private points: THREE.Points | null = null;
  private mat: THREE.ShaderMaterial | null = null;
  private uCol: THREE.Vector4[] = [];
  private uCol2: THREE.Vector4[] = [];
  private pickT = 0;
  private near: Cell[] = [];
  /** Is something that rides the air flown right now (the dust + vario show)? Set by the feature each frame. */
  active = false;
  /** The lift the vario reports (m/s, + up), set by whoever flies. */
  vario = 0;
  private ac: AudioContext | null = null;
  private osc: OscillatorNode | null = null;
  private gain: GainNode | null = null;
  private beepT = 0;
  /** Strongest climb seen (agent state). */
  readonly stats = { maxLift: 0, climbed: 0 };

  constructor(private ctx: GameContext) {}

  init(): void {
    const n = MAX_COLS * PER_COL;
    const seeds = new Float32Array(n * 4);
    let s = 1;
    const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
    for (let i = 0; i < n; i++) {
      seeds[i * 4] = Math.floor(i / PER_COL);
      seeds[i * 4 + 1] = rnd();
      seeds[i * 4 + 2] = rnd();
      seeds[i * 4 + 3] = rnd();
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * 3), 3));
    g.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 4));
    for (let i = 0; i < MAX_COLS; i++) {
      this.uCol.push(new THREE.Vector4(0, -1e5, 0, 100));
      this.uCol2.push(new THREE.Vector4(1000, 0, 0, 0));
    }
    this.mat = new THREE.ShaderMaterial({
      vertexShader: VS, fragmentShader: FS, transparent: true, depthWrite: false, fog: false,
      uniforms: { uTime: { value: 0 }, uPx: { value: 600 }, uCol: { value: this.uCol }, uCol2: { value: this.uCol2 } },
    });
    const pts = new THREE.Points(g, this.mat);
    pts.name = 'aircraft-thermals';
    pts.frustumCulled = false;
    pts.visible = false;
    pts.renderOrder = 3;
    pts.userData.noOriginShift = true; // column centres are written LOCAL every frame
    pts.userData.owner = 'aircraft';
    this.ctx.engine.scene.add(pts);
    this.points = pts;
    warmMaterials(this.ctx, [{ material: this.mat, points: true, geometry: g }]);
  }

  /** Thermal of the 1 km cell (cx, cz), ABSOLUTE. Cached; the ground under it sampled once. */
  private cell(cx: number, cz: number): Cell {
    const key = cx * 100003 + cz;
    let c = this.cells.get(key);
    if (c) return c;
    if (this.cells.size > 96) this.cells.clear();
    const h = hash32(CONFIG.game.seed, cx, cz, 0x7e3a1);
    const u = (k: number) => (((h >>> k) & 1023) + 0.5) / 1024;
    const ax = cx * CELL + 180 + u(0) * (CELL - 360);
    const az = cz * CELL + 180 + u(10) * (CELL - 360);
    c = { key, has: u(20) < 0.62, ax, az, r: 120 * (0.8 + u(3) * 0.5), w: 2.5 + u(13) * 2, ground: 0, top: 0 };
    const o = this.ctx.origin.offset;
    let g = 0;
    try {
      g = this.ctx.world.groundHeightAt(ax - o.x, az - o.z);
      if (!Number.isFinite(g)) g = 0;
      // steep slopes heat up and trigger stronger columns (sun-facing or not: a toy, not a met office)
      const gx = this.ctx.world.groundHeightAt(ax - o.x + 150, az - o.z);
      const gz = this.ctx.world.groundHeightAt(ax - o.x, az - o.z + 150);
      const slope = len2((gx - g) / 150, (gz - g) / 150);
      if (Number.isFinite(slope) && slope > 0.12) {
        c.w *= 1.25;
        c.has = c.has || u(23) < 0.85;
      }
    } catch {
      g = 0;
    }
    // the city's hot roofs
    if (ax * ax + az * az < 2500 * 2500) {
      c.w *= 1.2;
      c.has = c.has || u(25) < 0.8;
    }
    c.ground = g;
    c.top = g + 1200 + u(16) * 800;
    this.cells.set(key, c);
    return c;
  }

  /** Daylight / weather scale of thermal strength. */
  private dayK(): number {
    const night = this.ctx.env.nightFactor ?? 0;
    const wx = this.ctx.env.weather;
    const wet = Math.max(wx?.rain ?? 0, wx?.storm ?? 0);
    return (1 - 0.75 * night) * (1 - 0.6 * Math.min(1, wet)) * ACFG.thermals.strength;
  }

  /** Updraft (m/s, + up) at a LOCAL point: thermals (with their sinking rims) + ridge lift. */
  liftAt(x: number, y: number, z: number): number {
    const o = this.ctx.origin.offset;
    const ax = x + o.x, az = z + o.z;
    const cx0 = Math.floor(ax / CELL), cz0 = Math.floor(az / CELL);
    let w = 0;
    const k = this.dayK();
    for (let i = -1; i <= 1; i++) {
      for (let j = -1; j <= 1; j++) {
        const c = this.cell(cx0 + i, cz0 + j);
        if (!c.has) continue;
        const dx = ax - c.ax, dz = az - c.az;
        const d2 = dx * dx + dz * dz;
        const R = c.r;
        if (d2 > 9 * R * R) continue;
        const above = y - c.ground;
        const hk = Math.min(1, Math.max(0, (above - 15) / 60)) * (1 - Math.min(1, Math.max(0, (y - c.top) / 250)));
        if (hk <= 0) continue;
        const d = Math.sqrt(d2) / R;
        w += c.w * k * hk * (Math.exp(-d * d) - 0.28 * Math.exp(-((d - 1.7) * (d - 1.7)) / 0.18));
      }
    }
    return w + this.ridge(x, y, z);
  }

  /** Ridge lift: the wind's component up the slope under the point (sampled 4 Hz / 40 m moves, within 400 m AGL). */
  private ridge(x: number, y: number, z: number): number {
    const wind = this.ctx.env.wind;
    if (!wind) return 0;
    const moved = Math.abs(x - this.ridgeX) + Math.abs(z - this.ridgeZ) > 40;
    if (this.ridgeT <= 0 || moved) {
      this.ridgeT = 0.25;
      this.ridgeX = x;
      this.ridgeZ = z;
      this.ridgeW = 0;
      try {
        const W = this.ctx.world;
        const g = W.groundHeightAt(x, z);
        const agl = y - g;
        if (agl > 0 && agl < 400) {
          const gx = (W.groundHeightAt(x + 30, z) - W.groundHeightAt(x - 30, z)) / 60;
          const gz = (W.groundHeightAt(x, z + 30) - W.groundHeightAt(x, z - 30)) / 60;
          const up = wind.x * gx + wind.z * gz; // wind blowing uphill (m/s up the slope)
          if (Number.isFinite(up) && up > 0) this.ridgeW = Math.min(5, up * ACFG.thermals.ridgeK) * (1 - agl / 400);
        }
      } catch {
        this.ridgeW = 0;
      }
    }
    return this.ridgeW;
  }

  /** Nearest live thermal centre (ABSOLUTE x/z, LOCAL base y) to a LOCAL point, or null within 3 km. */
  nearest(x: number, z: number, out: THREE.Vector3): { r: number; w: number; top: number } | null {
    const o = this.ctx.origin.offset;
    const ax = x + o.x, az = z + o.z;
    const cx0 = Math.floor(ax / CELL), cz0 = Math.floor(az / CELL);
    let best: Cell | null = null;
    let bd = Infinity;
    for (let i = -3; i <= 3; i++) {
      for (let j = -3; j <= 3; j++) {
        const c = this.cell(cx0 + i, cz0 + j);
        if (!c.has) continue;
        const d = (c.ax - ax) ** 2 + (c.az - az) ** 2;
        if (d < bd) {
          bd = d;
          best = c;
        }
      }
    }
    if (!best) return null;
    out.set(best.ax, best.ground, best.az);
    return { r: best.r, w: best.w * this.dayK(), top: best.top };
  }

  update(realDt: number): void {
    const { ctx } = this;
    const pts = this.points;
    this.ridgeT -= realDt;
    if (!pts || !this.mat) return;
    const show = this.active && ACFG.thermals.dust;
    pts.visible = show;
    this.updateVario(realDt);
    if (!show) return;
    const U = this.mat.uniforms;
    U.uTime.value += realDt;
    const cam = ctx.engine.camera;
    const H = ctx.engine.renderer.domElement.height || 720;
    U.uPx.value = H / (2 * Math.tan((cam.fov * Math.PI) / 360));
    // pick the 4 nearest columns 2 Hz
    this.pickT -= realDt;
    const o = ctx.origin.offset;
    if (this.pickT <= 0) {
      this.pickT = 0.5;
      const ax = cam.position.x + o.x, az = cam.position.z + o.z;
      const cx0 = Math.floor(ax / CELL), cz0 = Math.floor(az / CELL);
      this.near.length = 0;
      for (let i = -2; i <= 2; i++) for (let j = -2; j <= 2; j++) {
        const c = this.cell(cx0 + i, cz0 + j);
        if (c.has) this.near.push(c);
      }
      this.near.sort((a, b) => (a.ax - ax) ** 2 + (a.az - az) ** 2 - ((b.ax - ax) ** 2 + (b.az - az) ** 2));
    }
    const k = this.dayK();
    for (let i = 0; i < MAX_COLS; i++) {
      const c = this.near[i];
      if (!c) {
        this.uCol2[i].y = 0;
        continue;
      }
      this.uCol[i].set(c.ax - o.x, c.ground, c.az - o.z, c.r);
      this.uCol2[i].set(Math.max(200, c.top - c.ground - 100), Math.min(1, 0.35 + 0.18 * c.w * k), 0, 0);
    }
  }

  /** Beeps faster and higher with the climb (> 0.3 m/s), a low hum in sink (< −2 m/s), silent otherwise. */
  private updateVario(realDt: number): void {
    const on = this.active && ACFG.thermals.vario > 0;
    if (!on) {
      if (this.gain && this.ac) this.gain.gain.setTargetAtTime(0, this.ac.currentTime, 0.05);
      return;
    }
    if (this.osc && this.ac !== (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac) this.osc = null; // T2 hook (FR-0009): a new film take = a new context
    if (!this.osc) {
      const ac = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
      if (!ac || ac.state !== 'running') return;
      this.ac = ac;
      this.osc = ac.createOscillator();
      this.osc.type = 'triangle';
      this.gain = ac.createGain();
      this.gain.gain.value = 0;
      this.osc.connect(this.gain).connect(ac.destination);
      this.osc.start();
    }
    const ac = this.ac!;
    const v = this.vario;
    const g = this.gain!.gain;
    const S = this.ctx.settings.values;
    const vol = S.muted ? 0 : ACFG.thermals.vario * S.masterVolume * S.sfxVolume;
    if (v > 0.3) {
      this.beepT -= realDt;
      const period = 1 / (1.6 + Math.min(4, v) * 1.1);
      this.osc!.frequency.setTargetAtTime(520 + Math.min(5, v) * 150, ac.currentTime, 0.04);
      if (this.beepT <= 0) {
        this.beepT = period;
        g.cancelScheduledValues(ac.currentTime);
        g.setValueAtTime(vol, ac.currentTime);
        g.setValueAtTime(0, ac.currentTime + period * 0.5);
      }
    } else if (v < -2) {
      this.osc!.frequency.setTargetAtTime(180, ac.currentTime, 0.1);
      g.setTargetAtTime(vol * 0.35, ac.currentTime, 0.1);
    } else g.setTargetAtTime(0, ac.currentTime, 0.05);
    if (v > this.stats.maxLift) this.stats.maxLift = Math.round(v * 10) / 10;
  }

  dispose(): void {
    this.points?.removeFromParent();
    this.points?.geometry.dispose();
    // the warm-up keeps the material's program: never dispose it while in use elsewhere (see core/warm)
    this.points = null;
    try {
      this.osc?.stop();
      this.osc?.disconnect();
      this.gain?.disconnect();
    } catch {
      /* closed */
    }
    this.osc = null;
    this.gain = null;
  }
}

