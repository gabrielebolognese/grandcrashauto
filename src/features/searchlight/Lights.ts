import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { sharedStandard } from '../../core/materials';
import type { GameContext } from '../../game/contracts';
import { CONFIG } from '../../config';
import { SCFG } from './config';
import { SQ, SQUASH_GLSL } from './squash';
import type { Sprites } from './Sprites';
import type { RaidTarget, TargetList } from './targets';

/**
 * T7-N09 · SEARCHLIGHTS. Every beam of the raid is ONE instanced open cone (4.2 km, soft edges from the view angle,
 * falloff along its length, brighter where it crosses the cloud band; additive, fog off, radially squashed so it
 * reaches the sky from any camera) + ONE instanced lamp drum. NO light sources. Behaviour: a slow lissajous sweep;
 * a beam passing within catchR of a plane CONES it (tracks with a lag, calls its nearest neighbours), loses it after
 * loseS out of the beam. Light 0 can be handed to the flak gun (manual aim).
 */
const VERT = /* glsl */ `
attribute float iB;
varying float vT;
varying float vB;
varying float vY;
varying float vEdge;
${SQUASH_GLSL}
void main() {
  vec4 w = modelMatrix * instanceMatrix * vec4(position, 1.0);
  vec3 n = normalize(mat3(modelMatrix * instanceMatrix) * normal);
  vec3 vdir = normalize(cameraPosition - w.xyz);
  vEdge = abs(dot(n, vdir));
  vT = position.y;
  vB = iB;
  vY = w.y;
  gl_Position = projectionMatrix * sqMv(viewMatrix * w);
}
`;

const FRAG = /* glsl */ `
uniform float uNight;
uniform vec4 uBeam; // x = night level, y = day level, z = cloud y, w = cloud band
uniform float uBoost;
uniform vec2 uCut; // x = solid deck y (the beam dims above it), y = how much
varying float vT;
varying float vB;
varying float vY;
varying float vEdge;
void main() {
  float soft = pow(vEdge, 1.6);
  float along = pow(1.0 - clamp(vT, 0.0, 1.0), 1.25) * smoothstep(0.0, 0.004, vT);
  float cy = (vY - uBeam.z) / uBeam.w;
  float cloud = 1.0 + uBoost * exp(-cy * cy);
  float lvl = mix(uBeam.y, uBeam.x, uNight);
  float a = soft * along * cloud * lvl * vB * (1.0 - uCut.y * smoothstep(uCut.x - 30.0, uCut.x + 140.0, vY));
  gl_FragColor = vec4(vec3(0.78, 0.87, 1.0) * a, 1.0);
}
`;

export interface Light {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  /** Sweep: centre yaw, phases, rates. */
  base: number;
  ph: number;
  ph2: number;
  f1: number;
  f2: number;
  /** 0 sweep · 1 coning a target · 2 manual (the flak gun's lamp). */
  mode: number;
  key: number;
  outT: number;
  /** In its beam at the last 10 Hz check. */
  inBeam: boolean;
  /** Switched on 0..1 (fades), wanted on. */
  on: number;
  want: boolean;
  /** Manual aim (mode 2): LOCAL unit direction. */
  mx: number;
  my: number;
  mz: number;
}

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _p = new THREE.Vector3();
const _d = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);

export class Lights {
  readonly list: Light[] = [];
  readonly beams: THREE.InstancedMesh;
  readonly lamps: THREE.InstancedMesh;
  private iB: THREE.InstancedBufferAttribute;
  readonly beamMat: THREE.ShaderMaterial;
  private checkT = 0;
  private t = 0;
  /** Coning events (player, lights) for the raid: set during check(). */
  playerLit = 0;
  coned = 0;
  onCone: ((t: RaidTarget, lights: number) => void) | null = null;

  constructor(private ctx: GameContext, cap: number) {
    const g = new THREE.CylinderGeometry(1, 0.012, 1, 20, 12, true);
    g.translate(0, 0.5, 0);
    this.iB = new THREE.InstancedBufferAttribute(new Float32Array(cap), 1).setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('iB', this.iB);
    this.beamMat = new THREE.ShaderMaterial({
      vertexShader: VERT,
      fragmentShader: FRAG,
      uniforms: {
        uSq: SQ,
        uNight: GLOBAL_UNIFORMS.uNight,
        uBeam: { value: new THREE.Vector4(SCFG.beamNight, SCFG.beamDay, SCFG.cloudY, SCFG.cloudBand) },
        uBoost: { value: SCFG.cloudBoost },
        uCut: { value: new THREE.Vector2(1e5, 0) },
      },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      fog: false,
    });
    const b = new THREE.InstancedMesh(g, this.beamMat, cap);
    b.name = 'searchlight:beams';
    b.count = 0;
    b.frustumCulled = false;
    b.renderOrder = 7;
    b.userData.noOriginShift = true;
    b.userData.owner = 'searchlight';
    b.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.beams = b;
    // the lamp: a drum (barrel along +Y), its lens a pale disc (vertex colours)
    const drum = new THREE.CylinderGeometry(0.95, 1.05, 1.7, 14, 1, false);
    const n = drum.getAttribute('position').count;
    const col = new Float32Array(n * 3);
    const pos = drum.getAttribute('position');
    for (let i = 0; i < n; i++) {
      const top = pos.getY(i) > 0.8 && Math.abs(pos.getX(i)) + Math.abs(pos.getZ(i)) < 0.9;
      const c = top ? 1.6 : 0.32;
      col[i * 3] = c;
      col[i * 3 + 1] = c * (top ? 1 : 1.04);
      col[i * 3 + 2] = c * (top ? 1.05 : 1.1);
    }
    drum.setAttribute('color', new THREE.BufferAttribute(col, 3));
    const lm = new THREE.InstancedMesh(drum, sharedStandard({ color: 0xffffff, roughness: 0.45, metalness: 0.55, vertexColors: true }), cap);
    lm.name = 'searchlight:lamps';
    lm.count = 0;
    lm.frustumCulled = false;
    lm.userData.noOriginShift = true;
    lm.userData.owner = 'searchlight';
    lm.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    lm.castShadow = false;
    this.lamps = lm;
    ctx.engine.scene.add(b, lm);
  }

  /** New emplacements (LOCAL lamp positions, x y z triples). */
  place(pts: number[], cx: number, cz: number): void {
    this.list.length = 0;
    const cap = this.beams.instanceMatrix.count;
    for (let i = 0; i + 2 < pts.length && this.list.length < cap; i += 3) {
      const x = pts[i], y = pts[i + 1], z = pts[i + 2];
      // sweep around the direction AWAY from the centre's far side: beams lean over the city
      const base = Math.atan2(cx - x, cz - z) + (Math.random() - 0.5) * 1.2;
      this.list.push({
        x, y, z, yaw: base, pitch: 1.1, base, ph: Math.random() * 6.28, ph2: Math.random() * 6.28,
        f1: 0.05 + Math.random() * 0.06, f2: 0.07 + Math.random() * 0.05, mode: 0, key: 0, outT: 0, inBeam: false,
        on: 0, want: false, mx: 0, my: 1, mz: 0,
      });
    }
  }

  /** One more lamp (the flak gun's own), returned; off until `want` is set. */
  addLight(x: number, y: number, z: number): Light | null {
    if (this.list.length >= this.beams.instanceMatrix.count) return null;
    const L: Light = { x, y, z, yaw: 0, pitch: 1, base: 0, ph: 0, ph2: 0, f1: 0.05, f2: 0.07, mode: 2, key: 0, outT: 0, inBeam: false, on: 0, want: false, mx: 0, my: 1, mz: 0 };
    this.list.push(L);
    return L;
  }

  removeLight(L: Light): void {
    const i = this.list.indexOf(L);
    if (i >= 0) this.list.splice(i, 1);
  }

  setOn(on: boolean): void {
    for (let i = 0; i < this.list.length; i++) {
      // staggered: they come on one after another
      const L = this.list[i];
      L.want = on;
      if (on) L.on = Math.min(L.on, -i * 0.35);
    }
  }

  get anyOn(): boolean {
    for (const L of this.list) if (L.want) return true;
    return false;
  }

  shift(dx: number, dz: number): void {
    for (const L of this.list) {
      L.x -= dx;
      L.z -= dz;
    }
  }

  clear(): void {
    this.list.length = 0;
    this.beams.count = 0;
    this.lamps.count = 0;
  }

  /** Light 0 under manual control (the flak gun's lamp) or back to the raid (null). */
  manual(i: number, dir: THREE.Vector3 | null): void {
    const L = this.list[i];
    if (!L) return;
    if (dir) {
      L.mode = 2;
      L.mx = dir.x;
      L.my = dir.y;
      L.mz = dir.z;
    } else if (L.mode === 2) L.mode = 0;
  }

  /** Cone this target with the n nearest lights (commands). */
  /**
   * N09-b · the beams brighten where they meet the REAL cloud base: F17's sea of clouds when it is up (its bottom,
   * half its thickness as the band; above it the beam dims: the deck swallows it), else the cumulus layer of
   * CONFIG.env.clouds scaled by the weather's cover. Phones / low: no brightening (spec). Uniform writes only.
   */
  private cloudBase(): void {
    const u = this.beamMat.uniforms;
    const B = u.uBeam.value as THREE.Vector4;
    const cut = u.uCut.value as THREE.Vector2;
    B.x = SCFG.beamNight;
    B.y = SCFG.beamDay;
    const ctx = this.ctx;
    if (ctx.quality.isMobile || ctx.quality.level === 'low') {
      u.uBoost.value = 0;
      cut.set(1e5, 0);
      return;
    }
    if (!SCFG.cloudAuto) {
      B.z = SCFG.cloudY;
      B.w = SCFG.cloudBand;
      u.uBoost.value = SCFG.cloudBoost;
      cut.set(1e5, 0);
      return;
    }
    const env = ctx.env as unknown as { cloudDeck?: { mesh: THREE.Object3D; bottom: number; fade: number; readonly topLevel: number } | null; weather?: { cloudCover?: number } };
    const cover = THREE.MathUtils.clamp(env.weather?.cloudCover ?? 0.3, 0, 1);
    const deck = env.cloudDeck;
    if (deck && deck.mesh.visible && deck.fade > 0.05) {
      B.z = deck.bottom;
      B.w = Math.max(90, (deck.topLevel - deck.bottom) * 0.5);
      u.uBoost.value = SCFG.cloudBoost * (0.6 + 0.6 * deck.fade);
      cut.set(deck.bottom + 40, SCFG.cloudCut * deck.fade);
      return;
    }
    const C = (CONFIG.env as unknown as { clouds?: { altitudeMin?: number; altitudeMax?: number } }).clouds;
    const lo = C?.altitudeMin ?? 560, hi = C?.altitudeMax ?? 820;
    B.z = (lo + hi) * 0.5 + 60;
    B.w = Math.max(120, (hi - lo) * 0.5 + 110);
    u.uBoost.value = SCFG.cloudBoost * (0.15 + 0.85 * cover);
    // overcast: the layer swallows most of the beam above it
    cut.set(hi + 120, cover > 0.75 ? SCFG.cloudCut * (cover - 0.75) * 4 * 0.8 : 0);
  }

  coneTarget(t: RaidTarget, n: number): number {
    let k = 0;
    const order = this.list.slice().sort((a, b) => (a.x - t.pos.x) ** 2 + (a.z - t.pos.z) ** 2 - ((b.x - t.pos.x) ** 2 + (b.z - t.pos.z) ** 2));
    for (const L of order) {
      if (k >= n || L.mode === 2 || !L.want) continue;
      L.mode = 1;
      L.key = t.key;
      L.outT = 0;
      k++;
    }
    return k;
  }

  update(dt: number, T: TargetList, spr: Sprites): void {
    this.t += dt;
    const n = this.list.length;
    if (!n) {
      this.beams.count = 0;
      this.lamps.count = 0;
      return;
    }
    this.cloudBase();
    // 10 Hz: catches, losses, calls
    if ((this.checkT -= dt) <= 0) {
      this.checkT = 0.1;
      this.check(T);
    }
    const tau = Math.max(0.05, SCFG.lagS);
    const kLag = 1 - Math.exp(-dt / tau);
    const kSweep = 1 - Math.exp(-dt / 1.5);
    let k = 0;
    const night = GLOBAL_UNIFORMS.uNight.value;
    for (let i = 0; i < n; i++) {
      const L = this.list[i];
      L.on = L.want ? Math.min(1, L.on + dt * 1.2) : Math.max(0, L.on - dt * 2.5);
      let wy: number, wp: number;
      if (L.mode === 2) {
        wy = Math.atan2(L.mx, L.mz);
        wp = Math.asin(THREE.MathUtils.clamp(L.my, -1, 1));
        L.yaw = wy;
        L.pitch = wp;
      } else {
        const t = L.mode === 1 ? T.byKey(L.key) : null;
        if (L.mode === 1 && !t) {
          L.mode = 0;
        }
        if (t) {
          const dx = t.pos.x - L.x, dy = t.pos.y - L.y, dz = t.pos.z - L.z;
          wy = Math.atan2(dx, dz);
          wp = Math.atan2(dy, Math.sqrt(dx * dx + dz * dz));
          L.yaw += wrap(wy - L.yaw) * kLag;
          L.pitch += (wp - L.pitch) * kLag;
        } else {
          wy = L.base + 0.9 * Math.sin(this.t * L.f1 * 6.28 + L.ph);
          wp = 0.95 + 0.38 * Math.sin(this.t * L.f2 * 6.28 + L.ph2);
          L.yaw += wrap(wy - L.yaw) * kSweep;
          L.pitch += (wp - L.pitch) * kSweep;
        }
      }
      if (L.on <= 0) continue;
      const cp = Math.cos(L.pitch);
      _d.set(cp * Math.sin(L.yaw), Math.sin(L.pitch), cp * Math.cos(L.yaw));
      _q.setFromUnitVectors(_up, _d);
      // lamp
      _p.set(L.x, L.y + 1.2, L.z);
      _s.set(1, 1, 1);
      _m.compose(_p, _q, _s);
      this.lamps.setMatrixAt(k, _m);
      // beam from the lens
      const len = SCFG.beamLen;
      const r = len * Math.tan((SCFG.beamDeg * Math.PI) / 180);
      _p.addScaledVector(_d, 0.9);
      _s.set(r, len, r);
      _m.compose(_p, _q, _s);
      this.beams.setMatrixAt(k, _m);
      const flick = 0.92 + 0.08 * Math.sin(this.t * 31 + i * 3.1);
      (this.iB.array as Float32Array)[k] = L.on * flick * (L.mode === 1 && L.inBeam ? 1.35 : 1);
      // the lens glow
      spr.glow(_p.x, _p.y, _p.z, 3.2 + 2.5 * night, 1.6 * L.on, 1.7 * L.on, 1.9 * L.on, 0.4 + 0.6 * night);
      k++;
    }
    this.beams.count = k;
    this.lamps.count = k;
    if (k) {
      this.beams.instanceMatrix.needsUpdate = true;
      this.lamps.instanceMatrix.needsUpdate = true;
      this.iB.needsUpdate = true;
    }
    // lit planes this frame: the cone glow
    this.playerLit = 0;
    for (let i = 0; i < n; i++) {
      const L = this.list[i];
      if (L.mode !== 1 || !L.inBeam || L.on < 0.5) continue;
      const t = T.byKey(L.key);
      if (t) t.lit++;
    }
    for (let i = 0; i < T.n; i++) {
      const t = T.list[i];
      if (!t.lit) continue;
      if (t.key === -1) this.playerLit = t.lit;
      const s = (t.kind === 'bomber' ? 34 : 26) * (1 + 0.25 * t.lit);
      spr.glow(t.pos.x, t.pos.y, t.pos.z, s, 1.1, 1.2, 1.4, (0.35 + 0.2 * t.lit) * (0.25 + 0.75 * night));
    }
  }

  private check(T: TargetList): void {
    const len = SCFG.beamLen;
    const tn = Math.tan((SCFG.beamDeg * Math.PI) / 180);
    let coned = 0;
    for (let i = 0; i < this.list.length; i++) {
      const L = this.list[i];
      if (L.on < 0.5 || L.mode === 2) {
        L.inBeam = false;
        continue;
      }
      const cp = Math.cos(L.pitch);
      const dx = cp * Math.sin(L.yaw), dy = Math.sin(L.pitch), dz = cp * Math.cos(L.yaw);
      if (L.mode === 1) {
        const t = T.byKey(L.key);
        if (!t) {
          L.mode = 0;
          L.inBeam = false;
          continue;
        }
        const r = perp(L, t, dx, dy, dz, len);
        L.inBeam = r >= 0 && r < (SCFG.catchR + tn * len) * 1.6;
        L.outT = L.inBeam ? 0 : L.outT + 0.1;
        if (L.outT > SCFG.loseS) L.mode = 0;
        else coned++;
        continue;
      }
      // sweeping: anything in the beam?
      for (let j = 0; j < T.n; j++) {
        const t = T.list[j];
        const vx = t.pos.x - L.x, vy = t.pos.y - L.y, vz = t.pos.z - L.z;
        const along = vx * dx + vy * dy + vz * dz;
        if (along < 150 || along > len) continue;
        const p2 = vx * vx + vy * vy + vz * vz - along * along;
        const rr = SCFG.catchR + along * tn;
        if (p2 > rr * rr) continue;
        L.mode = 1;
        L.key = t.key;
        L.outT = 0;
        L.inBeam = true;
        const called = this.callNeighbours(i, t.key, SCFG.call);
        this.onCone?.(t, 1 + called);
        break;
      }
    }
    this.coned = coned;
  }

  private callNeighbours(i: number, key: number, n: number): number {
    const L = this.list[i];
    let called = 0;
    for (let c = 0; c < n; c++) {
      let best = -1, bd = Infinity;
      for (let j = 0; j < this.list.length; j++) {
        const M = this.list[j];
        if (j === i || M.mode !== 0 || M.on < 0.5) continue;
        const d = (M.x - L.x) ** 2 + (M.z - L.z) ** 2;
        if (d < bd) {
          bd = d;
          best = j;
        }
      }
      if (best < 0) break;
      const M = this.list[best];
      M.mode = 1;
      M.key = key;
      M.outT = 0;
      called++;
    }
    return called;
  }

  dispose(): void {
    this.beams.removeFromParent();
    this.lamps.removeFromParent();
    this.beams.geometry.dispose();
    this.lamps.geometry.dispose();
    this.beamMat.dispose();
  }
}

function wrap(a: number): number {
  return Math.atan2(Math.sin(a), Math.cos(a));
}

/** Distance of t from the beam axis (−1 = behind / beyond). */
function perp(L: Light, t: RaidTarget, dx: number, dy: number, dz: number, len: number): number {
  const vx = t.pos.x - L.x, vy = t.pos.y - L.y, vz = t.pos.z - L.z;
  const along = vx * dx + vy * dy + vz * dz;
  if (along < 50 || along > len) return -1;
  return Math.sqrt(Math.max(0, vx * vx + vy * vy + vz * vz - along * along));
}
