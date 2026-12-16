import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { TRAFFIC } from './config';
import { FAR_REF, KINDS, farGeometries } from './kinds';
import { CAR_MODEL_IDS, type CarModelId } from '../../vehicle/CarBuild';
import { F_ALIVE, F_BRAKE, F_CHAR, F_HAZARD, F_IND_L, F_IND_R, F_KIN, F_PHYS, F_WRECK, type TrafficSim } from './TrafficSim';
import type { TrafficPhysics } from './TrafficPhysics';
import { warmMaterials } from '../../core/warm';
import { neonDistrictAt, newNeonDistrict } from '../../terrain/neon/districts';
import { NEON_DISTRICT_RGB } from '../../terrain/neon/kit';

/**
 * R04 traffic rendering. NEAR cars (detailed per-kind geometry) live in ONE BatchedMesh (a single multi-draw call +
 * its shadow pass); FAR cars are two InstancedMeshes (a ~60-tri car and a ~40-tri box silhouette, scaled per kind),
 * frustum-culled and packed every frame. One shared material (props' parked-car shading + brake lights, indicators,
 * hazard blinkers, night lamps, charring) decodes a per-instance state code. All matrices are written in LOCAL
 * coordinates every frame (`noOriginShift`). TODO(V01): draw through `fleet.batch(defId)` once it exists.
 */

const S_BRAKE = 1, S_LIGHTS = 2, S_IND_L = 4, S_IND_R = 8, S_FLASH = 16, S_CHAR = 32;
/** R04 neon (B23 realm roads): state += S_NEON × (1 + colour district); the paint colour carries the district colour */
const S_NEON = 256;
const DQ = newNeonDistrict();
const _m2 = new THREE.Matrix4();
const _s2 = new THREE.Vector3();
const _c2 = new THREE.Color();

const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _c = new THREE.Color();
const _v4 = new THREE.Vector4();
const _sphere = new THREE.Sphere();
const _frustum = new THREE.Frustum();
const _pm = new THREE.Matrix4();

type Shader = THREE.WebGLProgramParametersWithUniforms;
const after = (src: string, chunk: string, code: string) => src.replace(`#include <${chunk}>`, `#include <${chunk}>\n${code}`);

export const TRAFFIC_UNIFORMS = { tBlink: { value: 0 } };

const VERT_PARS = /* glsl */ `
attribute float paintMask;
attribute vec4 aEdge;
#ifdef USE_INSTANCING
attribute float aState;
#endif
uniform float tNight;
uniform float tBlink;
varying float vPM;
varying float vChar;
varying vec3 vTEmit;
varying vec3 vNeonC;
varying vec4 vEdge;
`;

const VERT_COLOR = /* glsl */ `
{
  vec3 paint = vec3(1.0);
  float st = 0.0;
  #ifdef USE_BATCHING_COLOR
    vec4 bc = getBatchingColor( getIndirectIndex( gl_DrawID ) );
    paint = bc.rgb;
    st = bc.a;
  #endif
  #ifdef USE_INSTANCING_COLOR
    paint = instanceColor.rgb;
  #endif
  #ifdef USE_INSTANCING
    st = aState;
  #endif
  float s = floor(st + 0.5);
  float neonOn = step(0.5, floor(s / 256.0));
  s = mod(s, 256.0);
  float brake = mod(s, 2.0);
  float lights = mod(floor(s / 2.0), 2.0);
  float indL = mod(floor(s / 4.0), 2.0);
  float indR = mod(floor(s / 8.0), 2.0);
  float flash = mod(floor(s / 16.0), 2.0);
  float charLv = min(1.0, floor(s / 32.0) / 7.0);
  vec3 c = color.rgb;
  float isPaint = step(0.75, paintMask);
  float isGlass = step(0.375, paintMask) * (1.0 - isPaint);
  float isLamp = step(0.125, paintMask) * (1.0 - step(0.375, paintMask));
  // R04 neon: dark glass body, dark trim, windows lit faintly from inside in the district colour (= paint)
  vec3 cN = mix(c * 0.16, vec3(0.016, 0.016, 0.024), isPaint);
  cN = mix(cN, paint * 0.1, isGlass);
  cN = mix(cN, c, isLamp);
  c = mix(c, paint, isPaint);
  c = mix(c, vec3(0.03, 0.04, 0.05), isGlass);
  c = mix(c, cN, neonOn);
  float rear = step(color.g * 1.8 + 0.05, color.r);
  float ind = (position.x > 0.0 ? indL : indR) * step(0.5, fract(tBlink));
  float front = (1.0 - rear) * (lights * (0.35 + tNight * 2.3) + flash * 3.2);
  float back = rear * (lights * (0.25 + tNight * 1.3) + brake * (1.7 + tNight * 1.1));
  vTEmit = isLamp * (color.rgb * (front + back) * (1.0 - charLv) + vec3(1.0, 0.42, 0.04) * ind * 2.6);
  c *= 1.0 - 0.86 * charLv;
  vNeonC = paint * neonOn * (1.0 - charLv);
  vEdge = aEdge;
  vPM = paintMask;
  vChar = charLv;
  #if defined( USE_COLOR ) || defined( USE_COLOR_ALPHA ) || defined( USE_INSTANCING_COLOR ) || defined( USE_BATCHING_COLOR )
  vColor = vec4(c, 1.0);
  #endif
}
`;

const FRAG_PARS = /* glsl */ `
varying float vPM;
varying float vChar;
varying vec3 vTEmit;
varying vec3 vNeonC;
varying vec4 vEdge;
// R04 neon: 0 inside a face → 1 on a masked (feature) edge, ~1.4 px wide at any distance
float trafficNeonEdge(vec4 e) {
  vec3 w = max(fwidth(e.xyz) * 1.4, vec3(1e-5));
  vec3 a = smoothstep(vec3(0.0), w, e.xyz);
  float m = floor(e.w + 0.5);
  float k = 1.0;
  k = min(k, mix(1.0, a.x, mod(m, 2.0)));
  k = min(k, mix(1.0, a.y, mod(floor(m * 0.5), 2.0)));
  k = min(k, mix(1.0, a.z, floor(m * 0.25)));
  return 1.0 - k;
}
`;

export function makeTrafficMaterial(external?: (m: THREE.Material) => void): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.4, metalness: 0.2 });
  mat.name = 'traffic';
  let extFn: ((s: Shader, r: THREE.WebGLRenderer) => void) | null = null;
  let extKey = '';
  if (external) {
    const before = mat.onBeforeCompile;
    try {
      external(mat);
    } catch {
      /* optional hook */
    }
    if (mat.onBeforeCompile !== before) extFn = mat.onBeforeCompile;
    try {
      extKey = mat.customProgramCacheKey();
    } catch {
      extKey = '';
    }
  }
  mat.onBeforeCompile = (shader, renderer) => {
    shader.uniforms.tNight = GLOBAL_UNIFORMS.uNight;
    shader.uniforms.tBlink = TRAFFIC_UNIFORMS.tBlink;
    let vs = after(shader.vertexShader, 'common', VERT_PARS);
    vs = after(vs, 'color_vertex', VERT_COLOR);
    shader.vertexShader = vs;
    let fs = after(shader.fragmentShader, 'common', FRAG_PARS);
    fs = after(fs, 'roughnessmap_fragment', 'roughnessFactor = vPM > 0.75 ? mix(0.24, 0.9, vChar) : (vPM > 0.375 ? 0.05 : (vPM > 0.125 ? 0.15 : 0.62));');
    fs = after(fs, 'metalnessmap_fragment', 'metalnessFactor = vPM > 0.75 ? 0.32 * (1.0 - vChar) : (vPM > 0.125 ? 0.0 : 0.12);');
    fs = after(fs, 'emissivemap_fragment', 'totalEmissiveRadiance += vTEmit;\n{ float nE = trafficNeonEdge(vEdge); float nR = 1.0 - abs(dot(normal, normalize(vViewPosition))); totalEmissiveRadiance += vNeonC * (nE * 3.2 + nR * nR * nR * 0.55 + 0.03); }');
    shader.fragmentShader = fs;
    if (extFn) extFn.call(mat, shader, renderer);
  };
  mat.customProgramCacheKey = () => 'gca-traffic|' + extKey;
  return mat;
}

const GLOW_VERT = /* glsl */ `
varying vec2 vUv;
varying vec3 vCol;
void main() {
  vUv = uv;
  vCol = vec3(1.0);
  #ifdef USE_INSTANCING_COLOR
  vCol = instanceColor;
  #endif
  vec4 p = vec4(position, 1.0);
  #ifdef USE_INSTANCING
  p = instanceMatrix * p;
  #endif
  gl_Position = projectionMatrix * modelViewMatrix * p;
}
`;

const GLOW_FRAG = /* glsl */ `
uniform float uNight;
varying vec2 vUv;
varying vec3 vCol;
void main() {
  vec2 d = (vUv - 0.5) * 2.0;
  float r2 = dot(d, d);
  float a = exp(-r2 * 2.6) * (1.0 - smoothstep(0.55, 1.0, r2));
  gl_FragColor = vec4(vCol * a * (0.55 + 0.75 * uNight), 1.0);
}
`;

export class TrafficRender {
  readonly mat: THREE.MeshStandardMaterial;
  near: THREE.BatchedMesh;
  far: THREE.InstancedMesh[] = [];
  private farState: THREE.InstancedBufferAttribute[] = [];
  private geoIds: number[] = [];
  private inst: Int32Array;
  private instGeo: Int16Array;
  private instState: Float32Array;
  /** night headlight beams (high quality): one additive instanced mesh for the nearest cars */
  private beams: THREE.InstancedMesh | null = null;
  private beamMat: THREE.MeshBasicMaterial | null = null;
  beamsOn = false;
  maxBeams = 48;
  /** R04 neon: colour district of each car on a neon road (−1 = a normal car), refreshed every 32 frames */
  private neonIdx: Int8Array;
  private frame = 0;
  /** R04 neon: additive glow pools under the nearest neon cars (one instanced draw; off on low quality) */
  private glow: THREE.InstancedMesh | null = null;
  private glowMat: THREE.ShaderMaterial | null = null;
  glowOn = true;
  maxGlow = 40;
  /** neon cars drawn this frame (state) */
  nNeon = 0;
  private dummy = -1;
  maxNear: number;
  maxFar: number;
  nNear = 0;
  nFar = 0;
  tris = 0;
  draws = 0;
  private blink = 0;

  constructor(private ctx: GameContext, private sim: TrafficSim, private phys: TrafficPhysics, maxNear: number, maxFar: number) {
    this.maxNear = maxNear;
    this.maxFar = maxFar;
    this.mat = makeTrafficMaterial((m) => ctx.env?.patchMaterial?.(m, 'vehicle'));
    let verts = 0;
    for (const k of KINDS) verts += k.geo ? k.geo.getAttribute('position').count : 0;
    this.near = new THREE.BatchedMesh(maxNear + 1, Math.max(3, verts), 0, this.mat);
    this.near.name = 'traffic-near';
    this.near.frustumCulled = false;
    this.near.sortObjects = false;
    this.near.perObjectFrustumCulled = true;
    this.near.userData.noOriginShift = true;
    this.near.castShadow = true;
    this.near.receiveShadow = true;
    for (const k of KINDS) this.geoIds.push(k.geo ? this.near.addGeometry(k.geo) : -1);
    // a hidden dummy instance keeps the colour texture alive (no program switch on the first car)
    if (this.geoIds[0] >= 0) {
      this.dummy = this.near.addInstance(this.geoIds[0]);
      this.near.setMatrixAt(this.dummy, _m.makeTranslation(0, -900, 0));
      this.near.setColorAt(this.dummy, _v4.set(1, 1, 1, 0));
    }
    const [fc, fb] = farGeometries();
    for (const g of [fc, fb]) {
      const m = new THREE.InstancedMesh(g, this.mat, maxFar);
      m.name = 'traffic-far';
      m.frustumCulled = false;
      m.userData.noOriginShift = true;
      m.castShadow = false;
      m.receiveShadow = true;
      m.count = 0;
      m.setColorAt(0, _c.setRGB(1, 1, 1));
      const st = new THREE.InstancedBufferAttribute(new Float32Array(maxFar), 1);
      st.setUsage(THREE.DynamicDrawUsage);
      g.setAttribute('aState', st);
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      this.far.push(m);
      this.farState.push(st);
    }
    this.inst = new Int32Array(sim.cap).fill(-1);
    this.instGeo = new Int16Array(sim.cap).fill(-1);
    this.instState = new Float32Array(sim.cap).fill(-1);
    this.neonIdx = new Int8Array(sim.cap).fill(-1);
    ctx.engine.scene.add(this.near, ...this.far);
    // R04 neon: underglow pools (an upward quad 7 cm over the road under each car, radial falloff, additive)
    try {
      const pg = new THREE.PlaneGeometry(1, 1);
      pg.rotateX(-Math.PI / 2);
      pg.translate(0, 0.07, 0);
      this.glowMat = new THREE.ShaderMaterial({
        name: 'traffic-neon-glow',
        uniforms: { uNight: GLOBAL_UNIFORMS.uNight },
        vertexShader: GLOW_VERT,
        fragmentShader: GLOW_FRAG,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: THREE.DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -4,
      });
      this.glow = new THREE.InstancedMesh(pg, this.glowMat, this.maxGlow);
      this.glow.name = 'traffic-neon-glow';
      this.glow.frustumCulled = false;
      this.glow.userData.noOriginShift = true;
      this.glow.castShadow = false;
      this.glow.receiveShadow = false;
      this.glow.renderOrder = 2;
      this.glow.setColorAt(0, _c.setRGB(1, 1, 1));
      this.glow.count = 0;
      this.glow.visible = false;
      this.glow.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      ctx.engine.scene.add(this.glow);
      warmMaterials(ctx, [{ material: this.glowMat, instanced: 'color', geometry: pg }]);
    } catch {
      this.glow = null;
    }
    // night beams: the car-models module's fake headlight fan (cars only)
    try {
      const model: CarModelId = CAR_MODEL_IDS.includes('coupe') ? 'coupe' : CAR_MODEL_IDS[0];
      const bg = ctx.cars?.instancingBeamGeometry?.(model) ?? null;
      if (bg && bg.getAttribute('position')) {
        this.beamMat = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide, fog: true });
        this.beamMat.name = 'traffic-beams';
        this.beams = new THREE.InstancedMesh(bg, this.beamMat, this.maxBeams);
        this.beams.name = 'traffic-beams';
        this.beams.frustumCulled = false;
        this.beams.userData.noOriginShift = true;
        this.beams.count = 0;
        this.beams.visible = false;
        this.beams.renderOrder = 2;
        this.beams.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        ctx.engine.scene.add(this.beams);
      }
    } catch {
      this.beams = null;
    }
  }

  /** Warm-up: one visible instance of every mesh far below the world, so shader compilation covers them. */
  warm(on: boolean): void {
    for (const m of this.far) {
      if (on) {
        m.setMatrixAt(0, _m.makeTranslation(0, -900, 0));
        m.count = 1;
        m.instanceMatrix.needsUpdate = true;
      } else m.count = 0;
    }
  }

  setShadows(on: boolean): void {
    this.near.castShadow = on;
  }

  release(i: number): void {
    const id = this.inst[i];
    if (id >= 0) {
      this.near.deleteInstance(id);
      this.inst[i] = -1;
      this.nNear--;
    }
    this.instGeo[i] = -1;
    this.instState[i] = -1;
  }

  update(alpha: number, lightsOn: boolean, nearR: number, farR: number, night = 0): void {
    const sim = this.sim, phys = this.phys;
    const cam = this.ctx.engine.camera;
    const o = this.ctx.origin.offset;
    this.blink = (this.blink + this.ctx.engine.realDt * 1.6) % 1000;
    TRAFFIC_UNIFORMS.tBlink.value = this.blink;
    cam.updateMatrixWorld();
    _pm.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    _frustum.setFromProjectionMatrix(_pm);
    const cx = cam.position.x, cy = cam.position.y, cz = cam.position.z;
    const nearR2 = nearR * nearR, farR2 = farR * farR;
    const fc = this.far[0], fb = this.far[1];
    const sc = this.farState[0].array as Float32Array, sb = this.farState[1].array as Float32Array;
    let nc = 0, nb = 0, nBeam = 0, nGlow = 0, nNeon = 0;
    const beams = this.beamsOn && night > 0.3 ? this.beams : null;
    const glow = this.glowOn ? this.glow : null;
    const lanes = sim.net.lanes;
    const frame = ++this.frame;
    let tris = 0;
    const lightBits = lightsOn ? S_LIGHTS : 0;
    for (let i = 0; i < sim.cap; i++) {
      const f = sim.flags[i];
      if (!(f & F_ALIVE)) {
        if (this.inst[i] >= 0) this.release(i);
        this.neonIdx[i] = -1;
        continue;
      }
      // interpolated pose (absolute → local)
      const a = f & (F_WRECK) && !(f & F_PHYS) ? 1 : alpha;
      const x = sim.px[i] + (sim.x[i] - sim.px[i]) * a - o.x;
      const y = sim.py[i] + (sim.y[i] - sim.py[i]) * a;
      const z = sim.pz[i] + (sim.z[i] - sim.pz[i]) * a - o.z;
      const dx = x - cx, dy = y - cy, dz = z - cz;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (f & F_PHYS) {
        _q.set(phys.pqx[i], phys.pqy[i], phys.pqz[i], phys.pqw[i]);
        _q2.set(phys.qx[i], phys.qy[i], phys.qz[i], phys.qw[i]);
        _q.slerp(_q2, alpha);
      } else {
        let dyaw = sim.yaw[i] - sim.pyaw[i];
        if (dyaw > Math.PI) dyaw -= 2 * Math.PI;
        else if (dyaw < -Math.PI) dyaw += 2 * Math.PI;
        _e.set(sim.pitch[i], sim.pyaw[i] + dyaw * a, sim.roll[i], 'YXZ');
        _q.setFromEuler(_e);
      }
      const k = KINDS[sim.kind[i]];
      // state code
      let st = lightBits;
      if (f & F_BRAKE) st |= S_BRAKE;
      if (f & F_HAZARD) st |= S_IND_L | S_IND_R;
      else {
        if (f & F_IND_L) st |= S_IND_L;
        if (f & F_IND_R) st |= S_IND_R;
      }
      if (sim.honkT[i] > 0) st |= S_FLASH;
      if (f & F_CHAR) st += S_CHAR * 6;
      else if (f & (F_WRECK | F_PHYS) && sim.seed[i] > 0.6) st += S_CHAR * 2;
      // R04 neon: cars on a neon road (B23 realm) wear its colour district (kept while physical / wrecked)
      const lid = sim.lane[i];
      if (lid >= 0) {
        const ln = lanes[lid];
        if (ln && ln.road.neon) {
          if (this.neonIdx[i] < 0 || ((frame + i) & 31) === 0) this.neonIdx[i] = neonDistrictAt(sim.x[i], sim.z[i], DQ).index;
        } else this.neonIdx[i] = -1;
      }
      const ni = this.neonIdx[i];
      if (ni >= 0) {
        st += S_NEON * (1 + ni);
        nNeon++;
      }
      const isNear = d2 < nearR2 || (f & (F_PHYS | F_KIN)) !== 0;
      if (isNear && this.geoIds[sim.kind[i]] >= 0) {
        let id = this.inst[i];
        if (id < 0) {
          if (this.nNear >= this.maxNear) {
            // out of near slots: draw it far
          } else {
            id = this.near.addInstance(this.geoIds[sim.kind[i]]);
            this.inst[i] = id;
            this.instGeo[i] = sim.kind[i];
            this.instState[i] = -1;
            this.nNear++;
          }
        } else if (this.instGeo[i] !== sim.kind[i]) {
          // the vehicle changed shape (a car carrier that spilled its load)
          this.near.setGeometryIdAt(id, this.geoIds[sim.kind[i]]);
          this.instGeo[i] = sim.kind[i];
        }
        if (id >= 0) {
          _p.set(x, y, z);
          _m.compose(_p, _q, _s.set(1, 1, 1));
          this.near.setMatrixAt(id, _m);
          if (this.instState[i] !== st) {
            this.instState[i] = st;
            this.paint(i, ni, _c);
            this.near.setColorAt(id, _v4.set(_c.r, _c.g, _c.b, st));
          }
          if (ni >= 0 && glow && nGlow < this.maxGlow && d2 < 110 * 110 && !(f & F_CHAR)) {
            _m2.compose(_p, _q, _s2.set(k.wid * 2.1, 1, k.len * 1.45));
            glow.setMatrixAt(nGlow, _m2);
            const r3 = ni * 3;
            glow.setColorAt(nGlow, _c2.setRGB(NEON_DISTRICT_RGB[r3], NEON_DISTRICT_RGB[r3 + 1], NEON_DISTRICT_RGB[r3 + 2], THREE.SRGBColorSpace));
            nGlow++;
          }
          tris += (k.geo!.getAttribute('position').count / 3) | 0;
          if (beams && k.far === 0 && nBeam < this.maxBeams && !(f & (F_WRECK | F_PHYS | F_CHAR)) && d2 < 90 * 90) beams.setMatrixAt(nBeam++, _m);
          continue;
        }
      } else if (this.inst[i] >= 0) this.release(i);
      // far silhouette (frustum + distance culled)
      if (d2 > farR2) continue;
      _sphere.center.set(x, y + 1, z);
      _sphere.radius = k.len * 0.55 + 1;
      if (!_frustum.intersectsSphere(_sphere)) continue;
      _p.set(x, y, z);
      if (k.far === 0) {
        if (nc >= this.maxFar) continue;
        _s.set(k.wid / FAR_REF.car.wid, k.hgt / FAR_REF.car.hgt, k.len / FAR_REF.car.len);
        _m.compose(_p, _q, _s);
        fc.setMatrixAt(nc, _m);
        fc.setColorAt(nc, this.paint(i, ni, _c));
        sc[nc] = st;
        nc++;
      } else {
        if (nb >= this.maxFar) continue;
        _s.set(k.wid, k.hgt, k.len);
        _m.compose(_p, _q, _s);
        fb.setMatrixAt(nb, _m);
        fb.setColorAt(nb, this.paint(i, ni, _c));
        sb[nb] = st;
        nb++;
      }
    }
    for (const [m, n, attr] of [[fc, nc, this.farState[0]], [fb, nb, this.farState[1]]] as const) {
      m.count = n;
      m.visible = n > 0;
      if (n > 0) {
        m.instanceMatrix.clearUpdateRanges();
        m.instanceMatrix.addUpdateRange(0, n * 16);
        m.instanceMatrix.needsUpdate = true;
        if (m.instanceColor) {
          m.instanceColor.clearUpdateRanges();
          m.instanceColor.addUpdateRange(0, n * 3);
          m.instanceColor.needsUpdate = true;
        }
        attr.clearUpdateRanges();
        attr.addUpdateRange(0, n);
        attr.needsUpdate = true;
      }
    }
    if (this.beams) {
      this.beams.count = nBeam;
      this.beams.visible = nBeam > 0;
      if (nBeam > 0) {
        this.beams.instanceMatrix.needsUpdate = true;
        const k = Math.min(1, (night - 0.3) * 2) * 0.9;
        this.beamMat!.color.setRGB(k, k * 0.95, k * 0.82);
      }
    }
    if (this.glow) {
      this.glow.count = nGlow;
      this.glow.visible = nGlow > 0;
      if (nGlow > 0) {
        this.glow.instanceMatrix.clearUpdateRanges();
        this.glow.instanceMatrix.addUpdateRange(0, nGlow * 16);
        this.glow.instanceMatrix.needsUpdate = true;
        if (this.glow.instanceColor) {
          this.glow.instanceColor.clearUpdateRanges();
          this.glow.instanceColor.addUpdateRange(0, nGlow * 3);
          this.glow.instanceColor.needsUpdate = true;
        }
      }
    }
    this.nNeon = nNeon;
    const fcTris = (fc.geometry.getAttribute('position').count / 3) | 0, fbTris = (fb.geometry.getAttribute('position').count / 3) | 0;
    tris += nc * fcTris + nb * fbTris;
    this.nFar = nc + nb;
    this.tris = tris;
    this.near.visible = this.nNear > 0;
    this.draws = (this.nNear > 0 ? 1 : 0) + (nc > 0 ? 1 : 0) + (nb > 0 ? 1 : 0) + (nBeam > 0 ? 1 : 0) + (nGlow > 0 ? 1 : 0);
  }

  /** The instance colour of car i: its paint, or (neon) its district colour. Linear, into out. */
  private paint(i: number, ni: number, out: THREE.Color): THREE.Color {
    if (ni >= 0) return out.setRGB(NEON_DISTRICT_RGB[ni * 3], NEON_DISTRICT_RGB[ni * 3 + 1], NEON_DISTRICT_RGB[ni * 3 + 2], THREE.SRGBColorSpace);
    const c3 = i * 3;
    return out.setRGB(this.sim.col[c3], this.sim.col[c3 + 1], this.sim.col[c3 + 2], THREE.SRGBColorSpace);
  }

  dispose(): void {
    this.near.removeFromParent();
    this.near.dispose();
    for (const m of this.far) {
      m.removeFromParent();
      m.dispose();
    }
    this.beams?.removeFromParent();
    this.beams?.dispose();
    this.beamMat?.dispose();
    if (this.glow) {
      this.glow.removeFromParent();
      this.glow.geometry.dispose();
      this.glow.dispose();
    }
    this.glowMat?.dispose();
    this.mat.dispose();
  }
}
