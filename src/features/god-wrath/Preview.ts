import * as THREE from 'three';
import { setUpdateRange } from '../../core/nogc';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { WRATH } from './config';
import { POWERS, powerDef, type PowerId, type Stroke } from './Stroke';

/**
 * T2-N01 · The ribbon: ONE mesh (one draw call) for every stroke on the ground: queued strokes glow in the power
 * colour with flow arrows toward the end, running fronts burn a hot leading edge and leave a cooling scar (rift scars
 * sink into the trench), plus the brush cursor ring (the first 4 vertices). Per-vertex arrival time `aT` on the
 * preview clock: the shader alone animates the fronts (no per-frame uploads except the cursor). Geometry LOCAL,
 * rebuilt from the ABSOLUTE strokes on change and on origin shifts (`noOriginShift`).
 */

const CAP = 12000;
const NEVER = 1e7;
const _col = new THREE.Color();

export interface RibbonStroke {
  st: Stroke;
  /** Preview-clock time the front starts (NEVER = queued, not unleashed). */
  t0: number;
  /** Drawing in progress (dimmer). */
  live?: boolean;
  /** How far the scar sinks after the front passed (m): the rift's trench depth. */
  drop?: number;
}

export class Preview {
  private mesh: THREE.Mesh | null = null;
  private geo: THREE.BufferGeometry | null = null;
  private mat: THREE.ShaderMaterial | null = null;
  private pos!: THREE.BufferAttribute;
  private col!: THREE.BufferAttribute;
  private aT!: THREE.BufferAttribute;
  private aU!: THREE.BufferAttribute;
  private aV!: THREE.BufferAttribute;
  private aK!: THREE.BufferAttribute;
  private aD!: THREE.BufferAttribute;
  private index!: THREE.BufferAttribute;
  private nv = 4;
  private ni = 6;
  private attrs: THREE.BufferAttribute[] = [];
  /** A rebuild's full-range upload is pending this frame (the cursor must not narrow its range). */
  private full = false;
  /** The cursor ring (LOCAL) + its radius; hidden when r ≤ 0. */
  cursorR = 0;
  readonly cursor = new THREE.Vector3();
  cursorPower: PowerId = 'rift';

  constructor(private readonly ctx: GameContext) {}

  init(): void {
    const geo = new THREE.BufferGeometry();
    const mk = (n: number) => {
      const a = new THREE.BufferAttribute(new Float32Array(CAP * n), n);
      a.setUsage(THREE.DynamicDrawUsage);
      return a;
    };
    this.pos = mk(3);
    this.col = mk(3);
    this.aT = mk(1);
    this.aU = mk(1);
    this.aV = mk(1);
    this.aK = mk(1);
    this.aD = mk(1);
    geo.setAttribute('position', this.pos);
    geo.setAttribute('aC', this.col);
    geo.setAttribute('aT', this.aT);
    geo.setAttribute('aU', this.aU);
    geo.setAttribute('aV', this.aV);
    geo.setAttribute('aK', this.aK);
    geo.setAttribute('aD', this.aD);
    this.attrs = [this.pos, this.col, this.aU, this.aV, this.aK, this.aT, this.aD];
    this.index = new THREE.BufferAttribute(new Uint16Array(CAP * 3), 1);
    this.index.setUsage(THREE.DynamicDrawUsage);
    geo.setIndex(this.index);
    // the cursor quad: vertices 0..3, indices 0..5
    const ix = this.index.array as Uint16Array;
    ix.set([0, 2, 1, 1, 2, 3]);
    geo.setDrawRange(0, 0);
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e9);
    this.geo = geo;
    this.mat = new THREE.ShaderMaterial({
      uniforms: { uClock: { value: 0 }, uTime: { value: 0 }, uScar: { value: WRATH.scarS } },
      vertexShader: /* glsl */ `
        attribute vec3 aC;
        attribute float aT;
        attribute float aU;
        attribute float aV;
        attribute float aK;
        attribute float aD;
        uniform float uClock;
        varying vec3 vC;
        varying float vT;
        varying float vU;
        varying float vV;
        varying float vK;
        void main() {
          vC = aC; vT = aT; vU = aU; vV = aV; vK = aK;
          vec3 p = position;
          // rift scars sink into the trench after the front passed
          p.y -= aD * smoothstep(0.0, 2.5, uClock - aT);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
        }`,
      fragmentShader: /* glsl */ `
        uniform float uClock;
        uniform float uTime;
        uniform float uScar;
        varying vec3 vC;
        varying float vT;
        varying float vU;
        varying float vV;
        varying float vK;
        float tri(float x) { return abs(fract(x) - 0.5) * 2.0; }
        void main() {
          float k = floor(vK + 0.5);
          if (k >= 10.0) {
            // cursor ring: uv = (vU, vV) in -1..1
            vec2 d = vec2(vU, vV);
            float r = length(d);
            float a = smoothstep(0.78, 0.86, r) * (1.0 - smoothstep(0.94, 1.0, r));
            float ang = atan(d.y, d.x);
            a *= 0.55 + 0.45 * step(0.0, sin(ang * 8.0 - uTime * 3.0));
            a += (1.0 - smoothstep(0.0, 0.1, r)) * 0.9;
            if (a < 0.02) discard;
            gl_FragColor = vec4(vC * 1.4, a);
            return;
          }
          bool live = k >= 20.0;
          if (live) k -= 20.0;
          float since = uClock - vT;
          float edge = 1.0 - smoothstep(0.55, 1.0, abs(vV));
          vec3 c = vC;
          float a;
          if (since < 0.0) {
            // ahead of the front (or queued): the power's pattern + flow arrows toward the end
            float pat = 0.0;
            float u = vU;
            float v = vV;
            if (k < 0.5) pat = 1.0 - smoothstep(0.08, 0.22, abs(v - 0.45 * (tri(u * 0.09) - 0.5) - 0.2 * (tri(u * 0.31) - 0.5)));
            else if (k < 1.5) pat = smoothstep(0.35, 1.0, sin(u * 0.9 - uTime * 7.0 + sin(u * 0.37) * 2.0) * 0.5 + 0.5 - abs(v) * 0.4);
            else if (k < 2.5) pat = 1.0 - smoothstep(0.08, 0.2, abs(v - (tri(u * 0.12 - uTime * 0.8) - 0.5) * 1.4));
            else if (k < 3.5) pat = 1.0 - smoothstep(0.3, 0.42, length(vec2(fract(u / 9.0) - 0.5, v * 0.5)));
            else if (k < 4.5) pat = step(fract((u - abs(v) * 3.0) / 10.0 - uTime * 0.9), 0.3) * 0.8;
            else if (k < 5.5) pat = step(fract((u - abs(v) * 4.0) / 7.0 - uTime * 1.4), 0.25);
            else if (k < 6.5) { float rr = length(vec2(fract(u / 12.0) - 0.5, v * 0.5)); pat = 1.0 - smoothstep(0.05, 0.1, abs(rr - 0.32)); }
            else pat = step(fract(u / 6.0), 0.22) * step(abs(v), 0.8);
            float arrow = step(fract((u - abs(v) * 2.5) / 16.0 - uTime * 1.2), 0.12) * 0.5;
            a = (0.28 + 0.62 * max(pat, arrow)) * edge;
            // the leading edge burns just ahead of a running front
            if (vT < 1e6) {
              float lead = 1.0 - smoothstep(0.0, 0.9, -since);
              c = mix(c, vec3(1.0, 0.95, 0.8), lead * 0.7);
              a = max(a, lead * edge);
            }
            if (live) a *= 0.7;
          } else {
            // behind the front: a hot scar that cools, then fades
            float life = k < 0.5 ? uScar * 4.0 : uScar;
            float heat = k < 0.5 ? max(exp(-since / 2.5), 0.45 * exp(-since / (uScar * 1.5))) : exp(-since / 2.5);
            c = mix(c * 0.55, vec3(1.0, 0.92, 0.7), heat * 0.8);
            float crack = 1.0 - smoothstep(0.1, 0.5, abs(vV - 0.3 * (tri(vU * 0.11) - 0.5)));
            a = (0.25 + 0.55 * crack + 0.4 * heat) * edge * (1.0 - smoothstep(life * 0.55, life, since));
          }
          if (a < 0.02) discard;
          gl_FragColor = vec4(c * 1.35, a);
        }`,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      toneMapped: false,
      polygonOffset: true,
      polygonOffsetFactor: -6,
      polygonOffsetUnits: -6,
      side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(geo, this.mat);
    mesh.frustumCulled = false;
    mesh.renderOrder = 6;
    mesh.visible = false;
    mesh.name = 'wrath-ribbon';
    mesh.userData.noOriginShift = true; // rebuilt from the ABSOLUTE strokes on shifts
    mesh.userData.owner = 'wrath';
    this.ctx.engine.scene.add(mesh);
    this.mesh = mesh;
    try {
      warmMaterials(this.ctx, [{ material: this.mat, geometry: geo }]);
    } catch {
      /* best effort */
    }
  }

  /** Clocks: `clock` = the preview clock (game time), `time` = real time (patterns). */
  tick(clock: number, time: number): void {
    if (!this.mat || !this.mesh) return;
    this.mat.uniforms.uClock.value = clock;
    this.mat.uniforms.uTime.value = time;
    this.mat.uniforms.uScar.value = WRATH.scarS;
    this.writeCursor();
    this.full = false;
    this.mesh.visible = this.ni > 6 || this.cursorR > 0;
    this.geo!.setDrawRange(this.cursorR > 0 ? 0 : 6, Math.max(0, this.ni - (this.cursorR > 0 ? 0 : 6)));
  }

  private writeCursor(): void {
    if (this.cursorR <= 0) return;
    const p = this.pos.array as Float32Array;
    const u = this.aU.array as Float32Array;
    const v = this.aV.array as Float32Array;
    const r = this.cursorR;
    const c = this.cursor;
    const y = c.y + 0.6;
    for (let i = 0; i < 4; i++) {
      const sx = i & 1 ? 1 : -1;
      const sz = i & 2 ? 1 : -1;
      p[i * 3] = c.x + sx * r;
      p[i * 3 + 1] = y;
      p[i * 3 + 2] = c.z + sz * r;
      u[i] = sx;
      v[i] = sz;
      this.aK.array[i] = 10;
      this.aT.array[i] = NEVER;
      this.aD.array[i] = 0;
    }
    _col.setHex(powerDef(this.cursorPower).color);
    for (let i = 0; i < 4; i++) {
      this.col.array[i * 3] = _col.r;
      this.col.array[i * 3 + 1] = _col.g;
      this.col.array[i * 3 + 2] = _col.b;
    }
    if (this.full) {
      this.full = false; // the rebuild's range (from 0) already covers the cursor
      return;
    }
    for (const a of this.attrs) {
      setUpdateRange(a, 4 * a.itemSize, 0);
      a.needsUpdate = true;
    }
  }

  /** Rebuild every ribbon (strokes ABSOLUTE → LOCAL now). */
  rebuild(list: readonly RibbonStroke[]): void {
    if (!this.geo) return;
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const P = this.pos.array as Float32Array;
    const C = this.col.array as Float32Array;
    const T = this.aT.array as Float32Array;
    const U = this.aU.array as Float32Array;
    const V = this.aV.array as Float32Array;
    const K = this.aK.array as Float32Array;
    const D = this.aD.array as Float32Array;
    const I = this.index.array as Uint16Array;
    let nv = 4;
    let ni = 6;
    for (const rs of list) {
      const st = rs.st;
      const def = powerDef(st.power);
      const kind = POWERS.indexOf(def) + (rs.live ? 20 : 0);
      const half = Math.max(WRATH.ribbonMin, Math.min(WRATH.ribbonMax, st.width * WRATH.ribbonK)) / 2;
      const drop = rs.drop ?? 0;
      _col.setHex(def.color);
      // samples: every point + subdivisions ≤ 10 m (the ribbon follows the ground)
      const p = st.pts;
      const n = st.n;
      if (n === 1) {
        // a dot: a small square
        if (nv + 4 > CAP || ni + 6 > CAP * 3) break;
        const x = p[0] - off.x;
        const z = p[1] - off.z;
        const y = this.ground(x, z) + 0.5;
        for (let i = 0; i < 4; i++) {
          const k = nv + i;
          P[k * 3] = x + (i & 1 ? half : -half);
          P[k * 3 + 1] = y;
          P[k * 3 + 2] = z + (i & 2 ? half : -half);
          C[k * 3] = _col.r;
          C[k * 3 + 1] = _col.g;
          C[k * 3 + 2] = _col.b;
          T[k] = rs.t0 < NEVER ? rs.t0 : NEVER;
          U[k] = i & 2 ? half : 0;
          V[k] = i & 1 ? 1 : -1;
          K[k] = kind;
          D[k] = drop;
        }
        I[ni++] = nv;
        I[ni++] = nv + 2;
        I[ni++] = nv + 1;
        I[ni++] = nv + 1;
        I[ni++] = nv + 2;
        I[ni++] = nv + 3;
        nv += 4;
        continue;
      }
      const startV = nv;
      for (let i = 0; i < n - 1 && nv < CAP - 4; i++) {
        const ax = p[i * 2];
        const az = p[i * 2 + 1];
        const dx = p[i * 2 + 2] - ax;
        const dz = p[i * 2 + 3] - az;
        const L = Math.sqrt(dx * dx + dz * dz);
        const tx = L > 1e-6 ? dx / L : 0;
        const tz = L > 1e-6 ? dz / L : 1;
        const sub = Math.max(1, Math.ceil(L / 10));
        const last = i === n - 2;
        for (let j = 0; j <= (last ? sub : sub - 1) && nv < CAP - 2; j++) {
          const f = j / sub;
          const x = ax + dx * f - off.x;
          const z = az + dz * f - off.z;
          const s = st.cum[i] + L * f;
          const y = this.ground(x, z) + 0.45;
          const t = rs.t0 < NEVER ? rs.t0 + s / Math.max(1, st.speed) : NEVER;
          for (let side = -1; side <= 1; side += 2) {
            const k = nv++;
            P[k * 3] = x - tz * half * side;
            P[k * 3 + 1] = y;
            P[k * 3 + 2] = z + tx * half * side;
            C[k * 3] = _col.r;
            C[k * 3 + 1] = _col.g;
            C[k * 3 + 2] = _col.b;
            T[k] = t;
            U[k] = s;
            V[k] = side;
            K[k] = kind;
            D[k] = drop;
          }
        }
      }
      // quads between consecutive pairs
      for (let a = startV; a + 3 < nv && ni + 6 <= CAP * 3; a += 2) {
        I[ni++] = a;
        I[ni++] = a + 2;
        I[ni++] = a + 1;
        I[ni++] = a + 1;
        I[ni++] = a + 2;
        I[ni++] = a + 3;
      }
      if (nv >= CAP - 4) break;
    }
    this.nv = nv;
    this.ni = ni;
    for (const a of this.attrs) {
      setUpdateRange(a, nv * a.itemSize, 0);
      a.needsUpdate = true;
    }
    this.full = true;
    setUpdateRange(this.index, ni, 0);
    this.index.needsUpdate = true;
  }

  private ground(x: number, z: number): number {
    const g = this.ctx.world.groundHeightAt(x, z);
    return Number.isFinite(g) ? g : 0;
  }

  dispose(): void {
    this.mesh?.removeFromParent();
    this.geo?.dispose();
    this.mat?.dispose();
    this.mesh = null;
  }
}
