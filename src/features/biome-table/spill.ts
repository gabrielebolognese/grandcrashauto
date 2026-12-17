import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { len2 } from '../../core/math';
import { RAPIER as R } from '../../core/Physics';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { ROOM, RK, rugRaiseIn } from '../../terrain/gen/roomsets';
import type { WonderDust } from '../wonders/Dust';
import { Furniture, GS, type SetRec } from './furniture';
import type { TableSound } from './sound';

/**
 * B21 · the cup spill. Hit the coffee cup (ram it, shoot it, land something on it, `cup spill`): the 100 m cup tips
 * over its base edge onto the saucer rim (~2 s), its 100 m lake drains in 4 s while a brown WAVE pours out across the
 * table top — an expanding arc 140° wide racing from 80 m/s, a foaming crest, a wet film behind — pushing everything
 * on the table at 15 m/s (cars, planes, debris; the toy cars and crumbs ride the front and go over the edge, falling
 * 1 km to the rug). Where the front reaches the table edge it pours off as a 1 km brown WATERFALL for ~20 s (a
 * parabolic curtain, streaks running down, spray at the foot) and a PUDDLE spreads on the rug.
 * Three meshes (wave sheet, curtain, puddle), one ShaderMaterial each, drawn only while a spill runs; geometry is
 * static, every shape comes from uniforms (no per-frame uploads). LOCAL frames re-derived each frame from ABSOLUTE.
 */

const WAVE_R = 28;
const WAVE_A = 40;
const FALL_C = 28;
const FALL_R = 40;
const HALF_ANG = 1.22;
const FALL_T = Math.sqrt((2 * ROOM.top) / 9.8);

interface Swept {
  i: number;
  /** Radial distance from the cup centre and the angle offset (rad) from the wave direction. */
  rad: number;
  ang: number;
  riding: boolean;
  falling: boolean;
  /** Free fall: position (set frame, y ABSOLUTE) and velocity. */
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  spin: number;
  rot: number;
  groundY: number;
  gi: number;
}

interface Spill {
  r: SetRec;
  t: number;
  /** Cup centre (set frame), base y, wave direction, the cup's tip state. */
  cx: number;
  cz: number;
  cy: number;
  ux: number;
  uz: number;
  th: number;
  w: number;
  /** Wave front radius (m) and speed. */
  front: number;
  v: number;
  /** Max reach (the farthest table corner in the sector). */
  maxR: number;
  /** The edge it pours off (set frame), its outward normal, half width (m), when the front got there (-1 not yet). */
  ex: number;
  ez: number;
  enx: number;
  enz: number;
  ehalf: number;
  edgeR: number;
  pourT: number;
  flow: number;
  puddle: number;
  swept: Swept[];
  pushT: number;
  mistT: number;
}

const VERT_WAVE = /* glsl */ `
attribute vec2 aP;
uniform vec3 uC;      // cup centre (LOCAL x, table top y, LOCAL z)
uniform vec2 uDir;    // wave direction
uniform float uFront;
uniform float uTime;
uniform float uFade;
varying vec2 vXZ;
varying float vCrest;
varying float vFilm;
varying vec3 vWorld;
void main() {
  float r = aP.x * uFront;
  float a = (aP.y - 0.5) * 2.0 * ${HALF_ANG.toFixed(3)};
  vec2 d = vec2(uDir.x * cos(a) - uDir.y * sin(a), uDir.x * sin(a) + uDir.y * cos(a));
  // the crest: a 30 m roll behind the front, the film behind it
  float back = uFront - r;
  float crest = exp(-back * back / 300.0) * (1.0 - abs(aP.y - 0.5) * 1.2);
  float rip = sin(r * 0.08 - uTime * 3.0) * 0.6;
  vec3 p = vec3(uC.x + d.x * r, uC.y + 1.2 + crest * 14.0 * uFade + rip * (1.0 - crest), uC.z + d.y * r);
  vXZ = p.xz;
  vCrest = crest;
  vFilm = aP.x;
  vec4 w = modelMatrix * vec4(p, 1.0);
  vWorld = w.xyz;
  gl_Position = projectionMatrix * viewMatrix * w;
}
`;

const FRAG_COMMON = /* glsl */ `
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uNight;
uniform vec3 uFogColor;
uniform float uFogFar;
vec3 coffeeLight(vec3 base, vec3 n, vec3 pos) {
  vec3 L = normalize(uSunDir);
  float diff = max(dot(n, L), 0.0);
  vec3 V = normalize(cameraPosition - pos);
  float spec = pow(max(dot(reflect(-L, n), V), 0.0), 60.0) * (1.0 - uNight);
  vec3 c = base * (0.32 + 0.75 * diff * (1.0 - uNight * 0.8)) + uSunColor * spec * 0.8;
  float f = clamp(length(pos - cameraPosition) / max(uFogFar, 1.0), 0.0, 1.0);
  return mix(c, uFogColor, f * f * 0.8);
}
`;

const FRAG_WAVE = /* glsl */ `
uniform vec4 uTable;  // centre (LOCAL x, z), cos / sin of the table yaw
uniform vec2 uTHalf;  // half width, half length
uniform float uTime;
uniform float uFade;
varying vec2 vXZ;
varying float vCrest;
varying float vFilm;
varying vec3 vWorld;
${FRAG_COMMON}
void main() {
  vec2 q = vXZ - uTable.xy;
  float lx = q.x * uTable.z - q.y * uTable.w;
  float lz = q.x * uTable.w + q.y * uTable.z;
  if (abs(lx) > uTHalf.x || abs(lz) > uTHalf.y) discard;
  // the film thins and breaks up as it dries (uFade)
  float n = fract(sin(dot(floor(vXZ / 6.0), vec2(12.9898, 78.233))) * 43758.5453);
  if (vCrest < 0.2 && n > uFade * 1.4) discard;
  vec3 base = mix(vec3(0.045, 0.02, 0.008), vec3(0.42, 0.24, 0.12), vCrest * 0.9);
  base = mix(base, vec3(0.75, 0.6, 0.45), smoothstep(0.75, 1.0, vCrest) * 0.6);
  vec3 nrm = normalize(vec3(sin(vXZ.x * 0.05 + uTime * 2.0) * 0.15, 1.0, cos(vXZ.y * 0.05 - uTime * 1.7) * 0.15));
  gl_FragColor = vec4(coffeeLight(base, nrm, vWorld), 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const VERT_FALL = /* glsl */ `
attribute vec2 aP;
uniform vec3 uE;      // edge point (LOCAL), y = table top
uniform vec2 uN;      // outward normal
uniform float uHalf;  // curtain half width
uniform float uHead;  // how far down the flow has come (s of fall)
uniform float uFlow;  // 0..1
uniform float uTime;
varying vec2 vUV;
varying vec3 vWorld;
varying float vK;
void main() {
  float u = aP.x;          // -0.5 .. 0.5 along the edge
  float tf = aP.y * ${FALL_T.toFixed(3)};
  tf = min(tf, uHead);
  vec2 along = vec2(-uN.y, uN.x);
  float w = uHalf * (0.35 + 0.65 * uFlow) * (1.0 + tf * 0.035);
  float out_ = (6.0 + 10.0 * uFlow) * tf;
  vec3 p = vec3(uE.x + along.x * u * 2.0 * w + uN.x * out_, uE.y - 4.9 * tf * tf, uE.z + along.y * u * 2.0 * w + uN.y * out_);
  vUV = vec2(u, tf);
  vK = aP.y;
  vec4 ww = modelMatrix * vec4(p, 1.0);
  vWorld = ww.xyz;
  gl_Position = projectionMatrix * viewMatrix * ww;
}
`;

const FRAG_FALL = /* glsl */ `
uniform float uTime;
uniform float uFlow;
uniform vec2 uN;
varying vec2 vUV;
varying vec3 vWorld;
varying float vK;
${FRAG_COMMON}
void main() {
  // streaks running down the curtain, ragged edges, gaps opening as the flow dies
  float x = vUV.x * 60.0;
  float s = fract(sin(floor(x) * 91.7) * 4375.85);
  float run = fract(vUV.y * 0.35 - uTime * 0.6 + s);
  float edge = 1.0 - smoothstep(0.38, 0.5, abs(vUV.x) + (s - 0.5) * 0.06);
  float keep = edge * (0.55 + 0.45 * uFlow) - (1.0 - uFlow) * s * 0.8;
  if (keep < 0.25) discard;
  vec3 base = mix(vec3(0.06, 0.028, 0.012), vec3(0.5, 0.3, 0.16), smoothstep(0.7, 1.0, run) * 0.7);
  vec3 n = normalize(vec3(uN.x, 0.35, uN.y));
  gl_FragColor = vec4(coffeeLight(base, n, vWorld), 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const VERT_PUDDLE = /* glsl */ `
attribute vec2 aP;
uniform vec3 uP;   // centre (LOCAL), y = floor
uniform float uR;
uniform float uTime;
varying vec2 vQ;
varying vec3 vWorld;
void main() {
  float a = aP.y * 6.2831853;
  float wob = 1.0 + 0.12 * sin(a * 5.0 + 1.3) + 0.07 * sin(a * 11.0 + 0.4);
  float r = aP.x * uR * wob;
  vec3 p = vec3(uP.x + cos(a) * r, uP.y + 0.35, uP.z + sin(a) * r);
  vQ = vec2(aP.x, a);
  vec4 w = modelMatrix * vec4(p, 1.0);
  vWorld = w.xyz;
  gl_Position = projectionMatrix * viewMatrix * w;
}
`;

const FRAG_PUDDLE = /* glsl */ `
uniform float uTime;
varying vec2 vQ;
varying vec3 vWorld;
${FRAG_COMMON}
void main() {
  vec3 base = mix(vec3(0.03, 0.015, 0.006), vec3(0.3, 0.17, 0.08), smoothstep(0.82, 1.0, vQ.x));
  float rip = sin(vQ.x * 40.0 - uTime * 2.5) * 0.04 * (1.0 - vQ.x);
  vec3 n = normalize(vec3(rip, 1.0, rip * 0.5));
  gl_FragColor = vec4(coffeeLight(base, n, vWorld), 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

function gridGeo(nx: number, ny: number): THREE.BufferGeometry {
  const pos: number[] = [];
  const ap: number[] = [];
  const idx: number[] = [];
  for (let j = 0; j <= ny; j++) {
    for (let i = 0; i <= nx; i++) {
      pos.push(0, 0, 0);
      ap.push(i / nx, j / ny);
    }
  }
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const a = j * (nx + 1) + i;
      const b = a + 1;
      const c = a + nx + 1;
      const d = c + 1;
      idx.push(a, c, b, b, c, d);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('aP', new THREE.Float32BufferAttribute(ap, 2));
  g.setIndex(idx);
  return g;
}

const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _v = new THREE.Vector3();
const _ax = new THREE.Vector3();
const _s = new THREE.Vector3();
const _qy = new THREE.Quaternion();
const _tr = { x: 0, y: 0, z: 0 } as RAPIER.Vector3;
const _lv = { x: 0, y: 0, z: 0 } as RAPIER.Vector3;

export class CupSpill {
  readonly spills: Spill[] = [];
  private wave: THREE.Mesh | null = null;
  private fall: THREE.Mesh | null = null;
  private puddle: THREE.Mesh | null = null;
  private uW: Record<string, THREE.IUniform> = {};
  private uF: Record<string, THREE.IUniform> = {};
  private uP: Record<string, THREE.IUniform> = {};
  private box: RAPIER.Cuboid | null = null;
  private bodies: RAPIER.RigidBody[] = [];
  readonly stats = { spills: 0, swept: 0, pushed: 0 };
  /** A swept toy hit the floor (crush it there). */
  onToyLanded: ((r: SetRec, gi: number, at: THREE.Vector3) => void) | null = null;

  constructor(
    private ctx: GameContext,
    private F: Furniture,
    private dust: WonderDust,
    private sound: TableSound,
  ) {}

  init(): void {
    const G = GLOBAL_UNIFORMS;
    const common = { uSunDir: G.uSunDir, uSunColor: G.uSunColor, uNight: G.uNight, uFogColor: G.uFogColor, uFogFar: G.uFogFar };
    this.uW = { ...common, uC: { value: new THREE.Vector3() }, uDir: { value: new THREE.Vector2(1, 0) }, uFront: { value: 0 }, uTime: { value: 0 }, uFade: { value: 1 }, uTable: { value: new THREE.Vector4() }, uTHalf: { value: new THREE.Vector2(ROOM.tableW / 2, ROOM.tableL / 2) } };
    this.uF = { ...common, uE: { value: new THREE.Vector3() }, uN: { value: new THREE.Vector2(1, 0) }, uHalf: { value: 100 }, uHead: { value: 0 }, uFlow: { value: 1 }, uTime: { value: 0 } };
    this.uP = { ...common, uP: { value: new THREE.Vector3() }, uR: { value: 0 }, uTime: { value: 0 } };
    const mk = (geo: THREE.BufferGeometry, vs: string, fs: string, u: Record<string, THREE.IUniform>, name: string, side: THREE.Side) => {
      const mat = new THREE.ShaderMaterial({ vertexShader: vs, fragmentShader: fs, uniforms: u, side });
      mat.name = name;
      const m = new THREE.Mesh(geo, mat);
      m.name = name;
      m.frustumCulled = false;
      m.visible = false;
      m.userData.owner = 'table';
      m.userData.noOriginShift = true; // LOCAL uniforms every frame
      this.ctx.engine.scene.add(m);
      return m;
    };
    this.wave = mk(gridGeo(WAVE_R, WAVE_A), VERT_WAVE, FRAG_WAVE, this.uW, 'table.wave', THREE.DoubleSide);
    this.fall = mk(gridGeo(FALL_C, FALL_R), VERT_FALL, FRAG_FALL, this.uF, 'table.coffeefall', THREE.DoubleSide);
    this.puddle = mk(gridGeo(8, 40), VERT_PUDDLE, FRAG_PUDDLE, this.uP, 'table.puddle', THREE.DoubleSide);
  }

  materials(): THREE.Material[] {
    return [this.wave, this.fall, this.puddle].filter((m): m is THREE.Mesh => !!m).map((m) => m.material as THREE.Material);
  }

  isSpilling(r: SetRec): boolean {
    return this.spills.some((s) => s.r === r);
  }

  /** Spilled already (the cup lies tipped). */
  spilled(r: SetRec): boolean {
    const c = r.set.cup;
    return c >= 0 && !!r.items[c].cur;
  }

  /** Tip the cup toward ABSOLUTE direction (ux, uz) (0, 0 = toward the table's far end). */
  spill(r: SetRec, ux: number, uz: number): boolean {
    const s = r.set;
    if (s.cup < 0 || this.isSpilling(r) || this.spilled(r)) return false;
    if (r.groups[0].state !== GS.standing) return false;
    if (this.spills.length >= 2) this.end(this.spills[0]);
    const cup = s.items[s.cup];
    let l = len2(ux, uz);
    if (l < 1e-3) {
      // toward the nearest long edge: across the table, away from the centre line
      const dx = cup.x - s.ax;
      const dz = cup.z - s.az;
      ux = dx;
      uz = dz;
      l = len2(ux, uz) || 1;
    }
    ux /= l;
    uz /= l;
    const sp: Spill = {
      r,
      t: 0,
      cx: cup.x - s.ax,
      cz: cup.z - s.az,
      cy: cup.y,
      ux,
      uz,
      th: 0.02,
      w: 0.5,
      front: 40,
      v: 85,
      maxR: 0,
      ex: 0,
      ez: 0,
      enx: 0,
      enz: 0,
      ehalf: 0,
      edgeR: 0,
      pourT: -1,
      flow: 0,
      puddle: 0,
      swept: [],
      pushT: 0,
      mistT: 0,
    };
    this.edgeOf(sp);
    // what rides the wave: the toy cars on the table + the crumbs, inside the sector
    for (let gi = 0; gi < s.groups.length; gi++) {
      const G = s.groups[gi];
      if (!G.onTable || G.kind !== 'toy' || r.groups[gi].state !== GS.standing) continue;
      if (!this.addSwept(sp, G.i0, gi)) continue;
      const g = r.groups[gi];
      g.state = GS.falling;
      this.F.dropCols(g);
      g.colsState = GS.falling;
      if (g.handle) {
        try {
          g.handle.unregister();
        } catch {
          /* D01 gone */
        }
        g.handle = null;
      }
    }
    const T = s.groups[0];
    for (let i = T.i0; i < T.i0 + T.n; i++) if (s.items[i].k === RK.crumb) this.addSwept(sp, i, 0);
    this.spills.push(sp);
    this.F.wreckedKeys.add(s.key);
    this.stats.spills++;
    const o = this.ctx.origin.offset;
    _v.set(cup.x - o.x, cup.y + 60, cup.z - o.z);
    this.sound.clack(_v, 300);
    this.sound.slosh(_v, 1.2);
    this.ctx.events.emit('toast', { text: '☕ the coffee cup tips: a brown wave is crossing the table' });
    return true;
  }

  private addSwept(sp: Spill, i: number, gi: number): boolean {
    const s = sp.r.set;
    const it = s.items[i];
    const dx = it.x - s.ax - sp.cx;
    const dz = it.z - s.az - sp.cz;
    const rad = len2(dx, dz);
    if (rad < 1) return false;
    const a = Math.atan2(sp.ux * dz - sp.uz * dx, sp.ux * dx + sp.uz * dz);
    if (Math.abs(a) > HALF_ANG) return false;
    sp.swept.push({ i, rad, ang: a, riding: false, falling: false, x: it.x - s.ax, y: it.y, z: it.z - s.az, vx: 0, vy: 0, vz: 0, spin: (Math.random() - 0.5) * 2, rot: 0, groundY: ROOM.floor, gi });
    return true;
  }

  /** Where the wave's centre line leaves the table rectangle: the edge it pours off. */
  private edgeOf(sp: Spill): void {
    const s = sp.r.set;
    const c = Math.cos(s.yaw);
    const sn = Math.sin(s.yaw);
    // into the table frame
    const lx0 = sp.cx * c - sp.cz * sn;
    const lz0 = sp.cx * sn + sp.cz * c;
    const dx = sp.ux * c - sp.uz * sn;
    const dz = sp.ux * sn + sp.uz * c;
    const hw = ROOM.tableW / 2;
    const hl = ROOM.tableL / 2;
    const tx = Math.abs(dx) > 1e-6 ? ((dx > 0 ? hw : -hw) - lx0) / dx : Infinity;
    const tz = Math.abs(dz) > 1e-6 ? ((dz > 0 ? hl : -hl) - lz0) / dz : Infinity;
    const t = Math.max(10, Math.min(tx, tz));
    let ex = lx0 + dx * t;
    let ez = lz0 + dz * t;
    let nx = 0;
    let nz = 0;
    let along = 0;
    if (tx < tz) {
      nx = dx > 0 ? 1 : -1;
      along = hl;
      ez = Math.max(-hl + 60, Math.min(hl - 60, ez));
    } else {
      nz = dz > 0 ? 1 : -1;
      along = hw;
      ex = Math.max(-hw + 60, Math.min(hw - 60, ex));
    }
    // the curtain: as wide as the arc at that distance, inside the edge
    const half = Math.min(along - 40, Math.max(120, Math.sin(HALF_ANG) * t * 0.8));
    // back to the set frame
    sp.ex = ex * c + ez * sn;
    sp.ez = -ex * sn + ez * c;
    sp.enx = nx * c + nz * sn;
    sp.enz = -nx * sn + nz * c;
    sp.ehalf = half;
    sp.edgeR = t;
    // farthest corner in the sector: the wave stops there
    let maxR = t;
    for (const [qx, qz] of [[hw, hl], [-hw, hl], [hw, -hl], [-hw, -hl]]) {
      const ddx = qx - lx0;
      const ddz = qz - lz0;
      const d = len2(ddx, ddz);
      const a = Math.acos(Math.max(-1, Math.min(1, (ddx * dx + ddz * dz) / Math.max(1, d))));
      if (a < HALF_ANG) maxR = Math.max(maxR, d);
    }
    sp.maxR = maxR + 30;
  }

  update(dt: number, realDt: number, clock: number): void {
    const n = this.spills.length;
    if (this.wave) this.wave.visible = n > 0;
    if (this.fall) this.fall.visible = n > 0 && this.spills[0].pourT >= 0;
    if (this.puddle) this.puddle.visible = n > 0 && this.spills[0].puddle > 1;
    if (!n) return;
    const tm = clock % 1000;
    this.uW.uTime.value = tm;
    this.uF.uTime.value = tm;
    this.uP.uTime.value = tm;
    for (let k = n - 1; k >= 0; k--) {
      const sp = this.spills[k];
      sp.t += dt;
      this.stepCup(sp, dt);
      this.stepWave(sp, dt, realDt);
      this.stepSwept(sp, dt);
      if (sp.t > 60) {
        this.end(sp);
        continue;
      }
    }
    // the first spill drives the meshes (≤ 2 at a time; the second only runs its physics)
    this.draw(this.spills[0]);
  }

  /** The cup tips about its base edge onto the saucer rim; the lake drains in 4 s. */
  private stepCup(sp: Spill, dt: number): void {
    const r = sp.r;
    const s = r.set;
    const end = 1.36;
    if (sp.th < end) {
      sp.w += 2.6 * Math.sin(sp.th + 0.25) * dt;
      sp.th = Math.min(end, sp.th + sp.w * dt);
      const it = r.items[s.cup];
      const px = sp.cx + sp.ux * 42;
      const pz = sp.cz + sp.uz * 42;
      const py = sp.cy;
      _ax.set(sp.uz, 0, -sp.ux);
      _q.setFromAxisAngle(_ax, sp.th);
      _m.makeTranslation(px, py, pz).multiply(_m2.makeRotationFromQuaternion(_q)).multiply(_m2.makeTranslation(-px, -py, -pz));
      if (!it.cur) it.cur = new THREE.Matrix4();
      it.cur.multiplyMatrices(_m, it.rest);
      this.F.writeMatrix(r, it);
    }
    // the lake drains (sinks and shrinks inside the cup) over 4 s
    const ci = s.coffee;
    if (ci >= 0) {
      const it = r.items[ci];
      const k = Math.max(0, 1 - sp.t / 4);
      if (k <= 0) this.F.setHidden(r, ci, true);
      else {
        if (!it.cur) it.cur = new THREE.Matrix4();
        it.rest.decompose(_v, _q, _s);
        _v.y -= (1 - k) * ROOM.lakeY * 0.8;
        _s.set(_s.x * (0.6 + 0.4 * k), 1, _s.z * (0.6 + 0.4 * k));
        it.cur.compose(_v, _q, _s);
        this.F.writeMatrix(r, it);
      }
    }
  }

  private stepWave(sp: Spill, dt: number, realDt: number): void {
    const r = sp.r;
    if (sp.front < sp.maxR) {
      sp.v = Math.max(28, sp.v - 4.5 * dt);
      sp.front = Math.min(sp.maxR, sp.front + sp.v * dt);
    }
    // the edge: the pour starts when the front gets there, flows ~20 s
    if (sp.pourT < 0 && sp.front >= sp.edgeR) {
      sp.pourT = 0;
      const o = this.ctx.origin.offset;
      _v.set(r.set.ax + sp.ex - o.x, r.set.topY, r.set.az + sp.ez - o.z);
      this.sound.slosh(_v, 1.5);
      this.ctx.events.emit('toast', { text: '☕ a 1 km coffee waterfall pours off the table' });
    }
    if (sp.pourT >= 0) {
      sp.pourT += dt;
      sp.flow = sp.pourT < 2 ? sp.pourT / 2 : sp.pourT < 15 ? 1 : Math.max(0, 1 - (sp.pourT - 15) / 7);
      // the puddle spreads on the rug once the head lands
      if (sp.pourT > FALL_T) sp.puddle = Math.min(650, sp.puddle + (sp.flow * 45 + 4) * dt);
      // spray where it lands
      if ((sp.mistT -= realDt) <= 0 && sp.pourT > FALL_T && sp.flow > 0.05) {
        sp.mistT = 0.25;
        const o = this.ctx.origin.offset;
        const s = r.set;
        const out = (6 + 10 * sp.flow) * FALL_T;
        const ax = -sp.enz;
        const az = sp.enx;
        for (let k = 0; k < 2; k++) {
          const u = (Math.random() - 0.5) * 2 * sp.ehalf * 0.8;
          const x = s.ax + sp.ex + sp.enx * out + ax * u - o.x;
          const z = s.az + sp.ez + sp.enz * out + az * u - o.z;
          this.dust.puff(x, ROOM.floor + 20, z, sp.enx * 12, 14, sp.enz * 12, 90, 14, 6, 0.45 * sp.flow, 0.05, 0.4, 0.5);
        }
      }
    }
    // push what's on the table (10 Hz)
    if ((sp.pushT -= dt) <= 0 && sp.front < sp.maxR) {
      sp.pushT = 0.1;
      this.push(sp);
    }
  }

  /** Bodies on the table top inside the front band: shoved outward at ≥ 15 m/s. */
  private push(sp: Spill): void {
    const ctx = this.ctx;
    const s = sp.r.set;
    const o = ctx.origin.offset;
    try {
      if (!this.box) this.box = new R.Cuboid(ROOM.tableW / 2 + 40, 40, ROOM.tableL / 2 + 40);
      _q.setFromAxisAngle(_v.set(0, 1, 0), s.yaw);
      const world = ctx.physics.world;
      this.bodies.length = 0;
      world.intersectionsWithShape({ x: s.ax - o.x, y: s.topY + 30, z: s.az - o.z }, { x: _q.x, y: _q.y, z: _q.z, w: _q.w }, this.box, (col) => {
        const b = col.parent();
        if (b && b.isDynamic() && !this.bodies.includes(b) && this.bodies.length < 24) this.bodies.push(b);
        return true;
      });
    } catch {
      return;
    }
    for (const b of this.bodies) {
      const p = b.translation(_tr);
      const dx = p.x + o.x - (s.ax + sp.cx);
      const dz = p.z + o.z - (s.az + sp.cz);
      const rad = len2(dx, dz);
      if (rad < 1 || rad > sp.front + 10 || rad < sp.front - 60) continue;
      const a = Math.atan2(sp.ux * dz - sp.uz * dx, sp.ux * dx + sp.uz * dz);
      if (Math.abs(a) > HALF_ANG) continue;
      const ux = dx / rad;
      const uz = dz / rad;
      const v = b.linvel(_lv);
      const along = v.x * ux + v.z * uz;
      const want = Math.max(15, sp.v * 0.5);
      if (along >= want) continue;
      const m = b.mass();
      const dv = Math.min(want - along, 6);
      b.applyImpulse({ x: ux * dv * m, y: dv * m * 0.08, z: uz * dv * m }, true);
      this.stats.pushed++;
    }
  }

  /** Toy cars and crumbs ride the front, go over the edge and fall 1 km. */
  private stepSwept(sp: Spill, dt: number): void {
    const r = sp.r;
    const s = r.set;
    const c = Math.cos(s.yaw);
    const sn = Math.sin(s.yaw);
    for (const w of sp.swept) {
      const it = r.items[w.i];
      if (w.falling) {
        if (w.y <= w.groundY) continue;
        w.vy -= 9.8 * 2.2 * dt;
        w.x += w.vx * dt;
        w.z += w.vz * dt;
        w.y = Math.max(w.groundY, w.y + w.vy * dt);
        w.rot += w.spin * dt;
        if (w.y <= w.groundY) {
          const o = this.ctx.origin.offset;
          _v.set(s.ax + w.x - o.x, w.groundY, s.az + w.z - o.z);
          if (s.items[w.i].k === RK.toyCar) {
            this.onToyLanded?.(r, w.gi, _v);
            this.dust.impact(_v.x, _v.y, _v.z, 70, 0.8, 5);
            this.sound.boom(_v, 250);
          }
        }
      } else {
        if (!w.riding && sp.front >= w.rad) {
          w.riding = true;
          this.stats.swept++;
        }
        if (!w.riding) continue;
        // ride the front outward (rad keeps up with the front)
        w.rad = Math.max(w.rad, sp.front - 12);
        const dx = Math.cos(w.ang) * sp.ux - Math.sin(w.ang) * sp.uz;
        const dz = Math.sin(w.ang) * sp.ux + Math.cos(w.ang) * sp.uz;
        w.x = sp.cx + dx * w.rad;
        w.z = sp.cz + dz * w.rad;
        w.rot += w.spin * dt * 0.6;
        // off the edge?
        const lx = w.x * c - w.z * sn;
        const lz = w.x * sn + w.z * c;
        if (Math.abs(lx) > ROOM.tableW / 2 || Math.abs(lz) > ROOM.tableL / 2 || sp.front >= sp.maxR) {
          if (Math.abs(lx) > ROOM.tableW / 2 - 5 || Math.abs(lz) > ROOM.tableL / 2 - 5) {
            w.falling = true;
            w.vx = dx * sp.v * 0.6;
            w.vz = dz * sp.v * 0.6;
            w.vy = 4;
            w.groundY = ROOM.floor + rugRaiseIn(s, s.ax + w.x + w.vx * 14, s.az + w.z + w.vz * 14);
            w.spin = (Math.random() - 0.5) * 3;
          } else w.riding = false;
        }
      }
      // pose: rest rotation + spin about Y, at the current position
      it.rest.decompose(_v, _q, _s);
      _q.premultiply(_qy.setFromAxisAngle(_ax.set(0, 1, 0), w.rot));
      if (w.falling) _q.premultiply(_qy.setFromAxisAngle(_ax.set(1, 0, 0), w.rot * 0.7));
      _v.set(w.x, w.falling ? w.y : _v.y + 6, w.z);
      if (!it.cur) it.cur = new THREE.Matrix4();
      it.cur.compose(_v, _q, _s);
      this.F.writeMatrix(r, it);
    }
  }

  private draw(sp: Spill): void {
    const o = this.ctx.origin.offset;
    const s = sp.r.set;
    const bx = s.ax - o.x;
    const bz = s.az - o.z;
    this.uW.uC.value.set(bx + sp.cx, s.topY, bz + sp.cz);
    this.uW.uDir.value.set(sp.ux, sp.uz);
    this.uW.uFront.value = sp.front;
    this.uW.uFade.value = Math.max(0, Math.min(1, 1 - (sp.t - 30) / 25));
    const c = Math.cos(s.yaw);
    const sn = Math.sin(s.yaw);
    this.uW.uTable.value.set(bx, bz, c, sn);
    this.uF.uE.value.set(bx + sp.ex, s.topY, bz + sp.ez);
    this.uF.uN.value.set(sp.enx, sp.enz);
    this.uF.uHalf.value = sp.ehalf;
    this.uF.uHead.value = Math.max(0, sp.pourT);
    this.uF.uFlow.value = sp.flow;
    const out = (6 + 10 * Math.max(0.3, sp.flow)) * FALL_T;
    const px = s.ax + sp.ex + sp.enx * out;
    const pz = s.az + sp.ez + sp.enz * out;
    this.uP.uP.value.set(px - o.x, ROOM.floor + rugRaiseIn(s, px, pz), pz - o.z);
    this.uP.uR.value = sp.puddle;
  }

  private end(sp: Spill): void {
    const k = this.spills.indexOf(sp);
    if (k >= 0) this.spills.splice(k, 1);
    // what still rides lands where it is
    for (const w of sp.swept) {
      if (!w.falling || w.y <= w.groundY) continue;
      w.y = w.groundY;
    }
  }

  /** Drop a set's running spill (its table is coming down). */
  clearSet(r: SetRec): void {
    for (let k = this.spills.length - 1; k >= 0; k--) if (this.spills[k].r === r) this.spills.splice(k, 1);
  }

  clear(): void {
    this.spills.length = 0;
    if (this.wave) this.wave.visible = false;
    if (this.fall) this.fall.visible = false;
    if (this.puddle) this.puddle.visible = false;
  }

  dispose(): void {
    for (const m of [this.wave, this.fall, this.puddle]) {
      if (!m) continue;
      m.removeFromParent();
      m.geometry.dispose();
      (m.material as THREE.Material).dispose();
    }
    this.wave = this.fall = this.puddle = null;
  }
}
