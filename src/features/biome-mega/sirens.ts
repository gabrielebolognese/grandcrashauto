import * as THREE from 'three';
import { len2, len3 } from '../../core/math';
import { setUpdateRange } from '../../core/nogc';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { TERRAIN_UNIFORMS } from '../../terrain/material';
import { WALL, panelKey } from '../../terrain/gen/walls';
import { MC } from './config';
import type { MegaSound } from './sound';
import { ST, type PanelRec, type WallSystem } from './walls';

/**
 * B19 · the wall tops at night and the WALL SIREN:
 *  - beacons: ONE Points draw for every red obstruction light on every visible wall top (every 50 m near, 100 / 200 m
 *    farther; low quality 200 m), pulsing in sync across 50 km, pixel-size floor + the terrain's depth squash (a beacon
 *    40 km out still reads); dim by day, full at night;
 *  - the siren: when a panel falls, `breach()` lights a chase slot (≤ 4): along that line the beacons inside the front
 *    (racing both ways at 2 km/s for 14 km) strobe warning orange, the front itself flares white; horns boom from the
 *    buttresses as the front passes them (each heard after its distance / 343 m/s: WebAudio scheduling), a klaxon at
 *    the breach;
 *  - searchlights: ONE additive instanced draw of ≤ 8 cones (low 2) on the nearest buttress tops: they sweep the night
 *    sky, swing to the breach and track the falling panel's top, then the dust.
 * Positions are relative to the walls' ABSOLUTE anchor (the objects move with it: origin-shift free).
 */

const BEACON_VERT = /* glsl */ `
attribute vec2 aB;
uniform float uTime;
uniform float uNight;
uniform float uPx;
uniform vec4 uChase[4];
uniform float uSpeed;
uniform float uReach;
uniform vec3 uTSquash;
uniform vec4 uTHaze;
varying vec3 vCol;
varying float vA;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  float d = length(mv.xyz);
  gl_Position = projectionMatrix * mv;
  if (uTHaze.z > 0.5 && d > uTSquash.x) {
    float d2 = uTSquash.x + (uTSquash.y - uTSquash.x) * (1.0 - exp(-(d - uTSquash.x) / uTSquash.z));
    gl_Position = projectionMatrix * vec4(mv.xyz * (d2 / d), 1.0);
  }
  // the synchronised pulse (1.4 s), slightly staggered per line
  float ph = fract(uTime / 1.4 + fract(aB.x * 0.137) * 0.15);
  float pulse = 0.18 + 0.82 * pow(max(0.0, sin(ph * 3.14159)), 6.0);
  vec3 col = vec3(1.0, 0.09, 0.06);
  float size = 1.0;
  float alert = 0.0;
  for (int i = 0; i < 4; i++) {
    vec4 c = uChase[i];
    if (c.w <= 0.0 || abs(c.x - aB.x) > 0.5) continue;
    float age = uTime - c.z;
    float front = age * uSpeed;
    float dist = abs(aB.y - c.y);
    if (dist > front || dist > uReach) continue;
    float fade = c.w * (1.0 - smoothstep(18.0, 26.0, age));
    float strobe = step(0.5, fract(uTime * 4.0 + dist * 0.0007));
    alert = max(alert, fade);
    col = mix(col, vec3(1.0, 0.45, 0.05) * (0.4 + 1.2 * strobe), fade);
    float atFront = (1.0 - smoothstep(0.0, 260.0, front - dist)) * step(front, uReach + 200.0);
    col = mix(col, vec3(1.6, 1.4, 1.1), atFront * c.w);
    size = max(size, 1.0 + 1.6 * atFront * c.w + 0.5 * fade);
    pulse = mix(pulse, 1.0, fade);
  }
  float lightK = mix(0.35, 1.0, uNight);
  vCol = col * pulse;
  vA = lightK * (0.6 + 0.4 * alert);
  gl_PointSize = clamp(uPx * 4200.0 / max(d, 1.0), uPx * 1.6, uPx * 7.0) * size;
}
`;

const BEACON_FRAG = /* glsl */ `
varying vec3 vCol;
varying float vA;
void main() {
  vec2 q = gl_PointCoord - 0.5;
  float r = length(q) * 2.0;
  float a = (1.0 - smoothstep(0.35, 1.0, r)) * vA;
  if (a < 0.01) discard;
  gl_FragColor = vec4(vCol * a * (1.0 + 1.5 * (1.0 - smoothstep(0.0, 0.4, r))), a);
}
`;

const BEAM_VERT = /* glsl */ `
attribute float aK;
varying float vAlong;
varying float vEdge;
varying float vK;
void main() {
  vec4 wp = instanceMatrix * vec4(position, 1.0);
  vec4 mv = modelViewMatrix * wp;
  vec3 n = normalize(normalMatrix * mat3(instanceMatrix) * normal);
  vEdge = abs(dot(n, normalize(-mv.xyz)));
  vAlong = position.y;
  vK = aK;
  gl_Position = projectionMatrix * mv;
}
`;

const BEAM_FRAG = /* glsl */ `
uniform float uNight;
uniform float uFogDensity;
varying float vAlong;
varying float vEdge;
varying float vK;
void main() {
  float a = pow(vEdge, 1.6) * (1.0 - smoothstep(0.05, 1.0, vAlong)) * smoothstep(0.0, 0.015, vAlong);
  a *= vK * (0.05 + 0.5 * uNight) * (1.0 + 1.5 * clamp(uFogDensity, 0.0, 1.0));
  gl_FragColor = vec4(vec3(0.9, 0.95, 1.0) * a, 1.0);
}
`;

interface Chase {
  line: number;
  f: number;
  k: number;
  t0: number;
  start: number;
  w: number;
}

interface Light {
  /** ABSOLUTE base (x / z) + y. */
  ax: number;
  ay: number;
  az: number;
  /** Current / target direction (unit). */
  dir: THREE.Vector3;
  phase: number;
  on: number;
}

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _d = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);

const lineId = (f: number, k: number) => f * 100000 + k + 50000;

export class Sirens {
  readonly points: THREE.Points;
  private readonly geo: THREE.BufferGeometry;
  private readonly pos: THREE.BufferAttribute;
  private readonly aB: THREE.BufferAttribute;
  readonly beaconMat: THREE.ShaderMaterial;
  private readonly cap = 48000;
  private readonly uChase = { value: [new THREE.Vector4(), new THREE.Vector4(), new THREE.Vector4(), new THREE.Vector4()] };
  private readonly uTime = { value: 0 };
  private readonly uPx = { value: 1 };
  private readonly uSpeed = { value: 2000 };
  private readonly uReach = { value: 14000 };
  private chases: Chase[] = [];
  readonly beams: THREE.InstancedMesh;
  readonly beamMat: THREE.ShaderMaterial;
  private readonly aK: THREE.InstancedBufferAttribute;
  private lights: Light[] = [];
  /** ABSOLUTE point the searchlights aim at (NaN = idle sweep) and until when (clock s). */
  private aim = { x: NaN, y: 0, z: NaN, until: 0, track: null as PanelRec | null };
  private clock = 0;
  readonly stats = { beacons: 0, chases: 0, horns: 0, lights: 0 };

  constructor(
    private ctx: GameContext,
    private walls: WallSystem,
    private sound: MegaSound,
  ) {
    const g = (this.geo = new THREE.BufferGeometry());
    this.pos = new THREE.BufferAttribute(new Float32Array(this.cap * 3), 3);
    this.pos.setUsage(THREE.DynamicDrawUsage);
    this.aB = new THREE.BufferAttribute(new Float32Array(this.cap * 2), 2);
    this.aB.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('position', this.pos);
    g.setAttribute('aB', this.aB);
    g.setDrawRange(0, 0);
    this.beaconMat = new THREE.ShaderMaterial({
      name: 'mega.beacons',
      vertexShader: BEACON_VERT,
      fragmentShader: BEACON_FRAG,
      uniforms: {
        uTime: this.uTime,
        uNight: GLOBAL_UNIFORMS.uNight,
        uPx: this.uPx,
        uChase: this.uChase,
        uSpeed: this.uSpeed,
        uReach: this.uReach,
        uTSquash: TERRAIN_UNIFORMS.uTSquash,
        uTHaze: TERRAIN_UNIFORMS.uTHaze,
      },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    this.points = new THREE.Points(g, this.beaconMat);
    this.points.frustumCulled = false;
    this.points.renderOrder = 2;
    this.points.name = 'mega.beacons';
    this.points.userData.owner = 'mega';
    // searchlight cones: narrow end at the origin, 1 m long, radius 1 at the far end
    const cg = new THREE.CylinderGeometry(1, 0.012, 1, 18, 1, true);
    cg.translate(0, 0.5, 0);
    cg.deleteAttribute('uv');
    this.aK = new THREE.InstancedBufferAttribute(new Float32Array(8), 1);
    this.aK.setUsage(THREE.DynamicDrawUsage);
    cg.setAttribute('aK', this.aK);
    this.beamMat = new THREE.ShaderMaterial({
      name: 'mega.beams',
      vertexShader: BEAM_VERT,
      fragmentShader: BEAM_FRAG,
      uniforms: { uNight: GLOBAL_UNIFORMS.uNight, uFogDensity: GLOBAL_UNIFORMS.uFogDensity },
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    });
    this.beams = new THREE.InstancedMesh(cg, this.beamMat, 8);
    this.beams.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.beams.count = 0;
    this.beams.frustumCulled = false;
    this.beams.renderOrder = 3;
    this.beams.name = 'mega.searchlights';
    this.beams.userData.owner = 'mega';
  }

  /** Rebuild the beacon buffer from the walls' visible set (after every walls rebuild). */
  rebuildBeacons(): void {
    const W = this.walls;
    const o = this.ctx.origin.offset;
    this.points.position.set(W.anchor.x - o.x, 0, W.anchor.z - o.z);
    this.beams.position.copy(this.points.position);
    const low = this.ctx.quality.level === 'low';
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    const fx = f.x + o.x;
    const fz = f.z + o.z;
    const P3 = this.pos.array as Float32Array;
    const B2 = this.aB.array as Float32Array;
    let n = 0;
    const T = WALL.thick / 2;
    for (const r of W.visible) {
      if (r.state !== ST.standing || r.lean !== r.leanTo || !Number.isFinite(r.y0)) continue;
      const P = r.P;
      const d = len2(P.ax - fx, P.az - fz);
      const sp = low ? MC.lowBeacon : d < MC.lod1 ? MC.beaconNear : d < MC.lod2 ? MC.beaconMid : MC.beaconFar;
      const top = r.yc + P.h + 4;
      const stL = !W.recs.get(panelKey(P.f, P.k, P.p - 1))?.exists;
      const stR = !W.recs.get(panelKey(P.f, P.k, P.p + 1))?.exists;
      const lo = -P.len / 2 + (stL ? 160 : 0);
      const hi = P.len / 2 - (stR ? 160 : 0);
      const th = r.lean;
      const side = th >= 0 ? 1 : -1;
      const ct = Math.cos(th);
      const stt = Math.sin(th);
      // global along-line phase: beacons every `sp` m of the whole line (no seams between panels)
      const first = Math.ceil((P.t + lo) / sp) * sp;
      for (let tt = first; tt <= P.t + hi; tt += sp) {
        const a = tt - P.t;
        if (a < lo || a > hi) continue;
        if (Number.isFinite(P.cut0) && a > P.cut0 && a < P.cut1) continue;
        if (n >= this.cap) break;
        // lean: rotate (c = 0, y = top) about the base edge on the lean side
        const pc = side * T;
        const py = r.y0 + 24;
        const rc = -pc;
        const ry = top - py;
        const c = pc + rc * ct + ry * stt;
        const y = py + ry * ct - rc * stt;
        P3[n * 3] = P.ax + P.dx * a + P.nx * c - W.anchor.x;
        P3[n * 3 + 1] = y;
        P3[n * 3 + 2] = P.az + P.dz * a + P.nz * c - W.anchor.z;
        B2[n * 2] = lineId(P.f, P.k);
        B2[n * 2 + 1] = tt;
        n++;
      }
    }
    // junction towers: corners + the spire
    for (const t of W.visibleTowers) {
      const S = WALL.towerHalf;
      const c = Math.cos(t.yaw);
      const s = Math.sin(t.yaw);
      for (let i = 0; i < 5 && n < this.cap; i++) {
        const dx = i < 4 ? (i & 1 ? S - 40 : -S + 40) : 0;
        const dz = i < 4 ? (i & 2 ? S - 40 : -S + 40) : 0;
        P3[n * 3] = t.ax + dx * c + dz * s - W.anchor.x;
        P3[n * 3 + 1] = t.y0 + 40 + WALL.towerH * (i < 4 ? 0.97 : 1.12) + 6;
        P3[n * 3 + 2] = t.az - dx * s + dz * c - W.anchor.z;
        B2[n * 2] = -1;
        B2[n * 2 + 1] = 0;
        n++;
      }
    }
    this.geo.setDrawRange(0, n);
    this.pos.clearUpdateRanges();
    this.aB.clearUpdateRanges();
    if (n > 0) {
      setUpdateRange(this.pos, n * 3);
      setUpdateRange(this.aB, n * 2);
    }
    this.pos.needsUpdate = true;
    this.aB.needsUpdate = true;
    this.stats.beacons = n;
    this.placeLights(fx, fz);
  }

  /** Searchlights on the nearest buttress tops. */
  private placeLights(fx: number, fz: number): void {
    const W = this.walls;
    const want = this.ctx.quality.level === 'low' ? MC.lowSearchlights : MC.searchlights;
    const cands: { r: PanelRec; d: number }[] = [];
    for (const r of W.visible) {
      if (!r.P.buttress || r.state !== ST.standing || Number.isFinite(r.P.cut0) || !Number.isFinite(r.y0)) continue;
      cands.push({ r, d: len2(r.P.ax - fx, r.P.az - fz) });
    }
    cands.sort((a, b) => a.d - b.d);
    const keep: Light[] = [];
    for (let i = 0; i < Math.min(want, cands.length); i++) {
      const r = cands[i].r;
      if (cands[i].d > 16000) break;
      const sd = i % 2 ? 1 : -1;
      const ax = r.P.ax + r.P.nx * sd * (WALL.thick / 2 + 20);
      const az = r.P.az + r.P.nz * sd * (WALL.thick / 2 + 20);
      const ay = r.yc + r.P.h * 0.9 + 6;
      const old = this.lights.find((l) => Math.abs(l.ax - ax) < 1 && Math.abs(l.az - az) < 1);
      keep.push(old ?? { ax, ay, az, dir: new THREE.Vector3(r.P.nx * sd, 1.6, r.P.nz * sd).normalize(), phase: Math.random() * 100, on: 0 });
    }
    this.lights = keep;
    this.stats.lights = keep.length;
  }

  /** A panel started to fall: the chase, the horns, the klaxon, the searchlights. */
  breach(r: PanelRec): void {
    const P = r.P;
    const slot = this.chases.length < 4 ? this.chases.length : this.chases.reduce((bi, c, i, a) => (c.start < a[bi].start ? i : bi), 0);
    const ch: Chase = { line: lineId(P.f, P.k), f: P.f, k: P.k, t0: P.t, start: this.clock, w: 1 };
    this.chases[slot] = ch;
    this.stats.chases++;
    // horns from the buttresses the front passes (every 2 km both ways), each heard after its distance / 343
    const cam = this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    const cx = cam.x + o.x;
    const cz = cam.z + o.z;
    const top = this.walls.topY(r);
    const reach = MC.sirenReach;
    let horns = 0;
    for (let s = 2000; s <= reach; s += 2000) {
      for (const sd of [-1, 1]) {
        const hx = P.ax + P.dx * s * sd;
        const hz = P.az + P.dz * s * sd;
        const dist = len3(hx - cx, top * 0.6 - cam.y, hz - cz);
        this.sound.horn(s / MC.sirenSpeed + dist / 343, dist, sd > 0 ? 1 : 0.94);
        horns++;
      }
    }
    const d0 = len3(P.ax - cx, top * 0.5 - cam.y, P.az - cz);
    this.sound.klaxon(d0 / 343, d0);
    this.sound.horn(0.3 + d0 / 343, d0, 0.85);
    this.stats.horns += horns + 1;
    this.aim.x = P.ax;
    this.aim.z = P.az;
    this.aim.y = top;
    this.aim.until = this.clock + MC.fallTime + 25;
    this.aim.track = r;
  }

  get alertActive(): boolean {
    return this.chases.some((c) => this.clock - c.start < 26);
  }

  update(realDt: number): void {
    this.clock += realDt;
    this.uTime.value = this.clock;
    const r = this.ctx.engine.renderer;
    this.uPx.value = (r?.getPixelRatio?.() ?? 1) * Math.max(0.6, Math.min(1.4, (r?.domElement?.height ?? 900) / 900));
    this.uSpeed.value = MC.sirenSpeed;
    this.uReach.value = MC.sirenReach;
    for (let i = 0; i < 4; i++) {
      const c = this.chases[i];
      const u = this.uChase.value[i];
      if (!c || this.clock - c.start > 30) {
        u.w = 0;
        continue;
      }
      u.set(c.line, c.t0, c.start, c.w);
    }
    this.stepLights(realDt);
  }

  private stepLights(dt: number): void {
    const n = this.lights.length;
    const night = GLOBAL_UNIFORMS.uNight.value as number;
    const alert = this.clock < this.aim.until && Number.isFinite(this.aim.x);
    if (alert && this.aim.track) {
      const tr = this.aim.track;
      if (tr.state === ST.falling) {
        // follow the falling top edge
        const th = tr.side * this.walls.fallAngle(tr.fallT);
        const H = tr.yc + tr.P.h - (tr.y0 + 24);
        this.aim.x = tr.P.ax + tr.P.nx * Math.sin(th) * H * 0.75;
        this.aim.z = tr.P.az + tr.P.nz * Math.sin(th) * H * 0.75;
        this.aim.y = tr.y0 + 24 + Math.cos(th) * H * 0.75;
      } else if (tr.state === ST.fallen) {
        this.aim.y = Math.max(tr.yc + 150, this.aim.y - dt * 120);
      }
    }
    const W = this.walls;
    const on = night > 0.15 || alert;
    this.beams.visible = on && n > 0;
    if (!this.beams.visible) {
      this.beams.count = 0;
      return;
    }
    const K = this.aK.array as Float32Array;
    for (let i = 0; i < n; i++) {
      const L = this.lights[i];
      if (alert) _d.set(this.aim.x - L.ax, this.aim.y - L.ay, this.aim.z - L.az).normalize();
      else {
        const t = this.clock * 0.11 + L.phase;
        _d.set(Math.sin(t * 1.3 + L.phase), 1.3 + 0.5 * Math.sin(t * 0.7), Math.cos(t * 0.9 + L.phase * 2)).normalize();
      }
      L.dir.lerp(_d, Math.min(1, dt * (alert ? 1.4 : 0.6))).normalize();
      L.on += ((alert ? 1.6 : night) - L.on) * Math.min(1, dt * 2);
      const len = 7000;
      const rad = len * 0.035;
      _p.set(L.ax - W.anchor.x, L.ay, L.az - W.anchor.z);
      _q.setFromUnitVectors(UP, L.dir);
      _s.set(rad, len, rad);
      _m.compose(_p, _q, _s);
      this.beams.setMatrixAt(i, _m);
      K[i] = L.on;
    }
    this.beams.count = n;
    this.beams.instanceMatrix.needsUpdate = true;
    this.aK.needsUpdate = true;
  }

  /** The chase is running ≥ 10 km along the wall (acceptance helper). */
  status(): Record<string, unknown> {
    const live = this.chases.filter((c) => this.clock - c.start < 30).map((c) => ({ line: `${c.f}.${c.k}`, km: Math.round(Math.min(MC.sirenReach, (this.clock - c.start) * MC.sirenSpeed) / 100) / 10 }));
    return { ...this.stats, live };
  }

  dispose(): void {
    this.geo.dispose();
    this.beaconMat.dispose();
    this.beams.geometry.dispose();
    this.beamMat.dispose();
    this.points.removeFromParent();
    this.beams.removeFromParent();
  }
}
