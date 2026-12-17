import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { GameContext } from '../../game/contracts';
import { warmMaterials } from '../../core/warm';

/** Dome slots (one per live dome): bubble instances 0..2 = shells, 3..5 = held fireballs, 6 = the aim ghost. */
export const SLOTS = 3;
const BUBBLES = 8;
export const GHOST = 6;

const BUBBLE_VS = /* glsl */ `
attribute vec4 iC;
attribute vec4 iK;
varying vec3 vP;
varying vec3 vW;
varying vec4 vK;
varying float vR;
void main() {
  vP = position;
  vK = iK;
  vR = iC.w;
  vec4 wp = modelMatrix * vec4(iC.xyz + position * iC.w, 1.0);
  vW = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

// kind 0 = dome shell (fresnel + three counter-turning rune rings), 1 = held fireball (breathing hot core + halo),
// 2 = aim ghost (a thin shell). Additive: rgb is pre-multiplied here.
const BUBBLE_FS = /* glsl */ `
uniform float uTime;
varying vec3 vP;
varying vec3 vW;
varying vec4 vK;
varying float vR;
float hash(float n) { return fract(sin(n * 12.9898) * 43758.5453); }
float ring(float lat, float ang, float y0, float spin, float seed, float w) {
  float d = lat - y0;
  float ad = abs(d);
  float edge = 1.0 - smoothstep(0.0, w * 0.35, abs(ad - w * 1.25));
  float a = ang + spin;
  float cells = 40.0;
  float t = a / 6.28318 * cells;
  float c = floor(t);
  float u = fract(t);
  float h = hash(c + seed);
  float h2 = hash(c * 1.7 + seed + 3.1);
  float v = d / w;
  float g = 0.0;
  g += step(0.28, h) * (1.0 - smoothstep(0.04, 0.09, abs(u - 0.3)));
  g += step(0.5, h2) * (1.0 - smoothstep(0.1, 0.22, abs(v - (h - 0.5) * 1.2))) * step(0.18, u) * step(u, 0.82);
  g += step(0.66, h) * (1.0 - smoothstep(0.04, 0.09, abs(u - 0.72))) * step(v, 0.3);
  g += step(0.85, h2) * (1.0 - smoothstep(0.08, 0.16, length(vec2((u - 0.5) * 2.0, v))));
  return edge + step(ad, w) * min(1.0, g);
}
void main() {
  vec3 V = normalize(cameraPosition - vW);
  vec3 N = normalize(vP);
  float nd = abs(dot(N, V));
  float kind = vK.x;
  float a = vK.y;
  vec3 col;
  if (kind > 0.5 && kind < 1.5) {
    float core = pow(nd, 2.2);
    float sw = sin(vP.x * 7.0 + uTime * 1.3 + vR) * sin(vP.y * 6.0 - uTime * 1.1) * sin(vP.z * 8.0 + uTime * 0.9);
    float breathe = 0.82 + 0.18 * sin(uTime * 2.1 + vR);
    col = mix(vec3(1.0, 0.32, 0.06), vec3(1.0, 0.82, 0.45), core) * (core * 2.6 + 0.5 * sw * core) * breathe;
    col += vec3(1.0, 0.96, 0.85) * pow(nd, 14.0) * 5.0;
    col *= a;
  } else {
    float fres = pow(1.0 - nd, 3.0);
    float lat = N.y;
    float ang = atan(N.z, N.x);
    float sp = uTime * vK.w;
    float w = clamp(1.4 / max(vR, 1.0), 0.008, 0.03);
    float r = ring(lat, ang, 0.0, sp * 0.11, 1.0, w) + ring(lat, ang, 0.42, -sp * 0.07, 17.0, w * 0.8) + ring(lat, ang, -0.42, sp * 0.05, 41.0, w * 0.8);
    float meridian = 1.0 - smoothstep(0.0, w * 0.5, abs(fract((ang + sp * 0.02) / 6.28318 * 12.0) - 0.5) * 2.0 - (1.0 - w * 3.0));
    vec3 tint = kind > 1.5 ? vec3(0.9, 0.95, 1.0) : vec3(0.55, 0.78, 1.0);
    col = tint * (0.035 + fres * 0.55) + vec3(1.0, 0.86, 0.55) * r * (kind > 1.5 ? 0.25 : 0.7) + tint * meridian * 0.05 * fres;
    col *= a;
    col += vec3(1.0) * vK.z * (0.25 + fres);
  }
  gl_FragColor = vec4(col, 1.0);
}
`;

const MOTE_VS = /* glsl */ `
uniform vec4 uC[3];
uniform vec3 uA[3];
uniform float uTime;
uniform float uPx;
attribute float aDome;
attribute float aSeed;
varying float vA;
void main() {
  int d = int(aDome + 0.5);
  vec4 c = uC[d];
  vec3 st = uA[d];
  float suck = st.y;
  vec3 p = position * c.w;
  p += vec3(sin(uTime * 0.05 + aSeed * 6.0), sin(uTime * 0.04 + aSeed * 9.0), cos(uTime * 0.05 + aSeed * 4.0)) * 0.6;
  p *= 1.0 - suck * 0.85;
  vec4 mv = modelViewMatrix * vec4(c.xyz + p, 1.0);
  gl_Position = projectionMatrix * mv;
  float twinkle = 0.6 + 0.4 * sin(uTime * 1.5 + aSeed * 40.0);
  vA = st.x * twinkle * (st.x > 0.001 ? 1.0 : 0.0);
  gl_PointSize = st.x > 0.001 ? clamp(uPx * (0.5 + aSeed) / max(1.0, -mv.z), 1.0, 7.0) : 0.0;
}
`;
const MOTE_FS = /* glsl */ `
varying float vA;
void main() {
  vec2 q = gl_PointCoord - 0.5;
  float r = dot(q, q);
  if (r > 0.25) discard;
  float a = vA * (1.0 - r * 4.0);
  gl_FragColor = vec4(vec3(1.0, 0.93, 0.78) * a * 0.8, 1.0);
}
`;

const SHARD_VS = /* glsl */ `
uniform vec4 uB[3];
uniform float uT[3];
attribute vec3 aDir;
attribute vec2 aR;
varying float vA;
void main() {
  int b = int(aR.y + 0.5);
  float t = uT[b];
  vec4 c = uB[b];
  if (t < 0.0 || t > 0.6) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); vA = 0.0; return; }
  float k = t / 0.6;
  vec3 up = abs(aDir.y) < 0.95 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
  vec3 t1 = normalize(cross(aDir, up));
  vec3 t2 = cross(aDir, t1);
  float ang = aR.x * 6.28318 + t * (4.0 + aR.x * 10.0);
  vec3 e1 = t1 * cos(ang) + t2 * sin(ang);
  vec3 e2 = cross(aDir, e1);
  float size = c.w * (0.03 + aR.x * 0.03) * (1.0 - k * 0.7);
  vec3 p = c.xyz + aDir * c.w * (1.0 + k * (0.35 + aR.x * 0.6)) + vec3(0.0, -c.w * 0.25 * k * k, 0.0);
  p += (e1 * position.x + e2 * position.y + aDir * position.z * 0.3) * size;
  gl_Position = projectionMatrix * viewMatrix * modelMatrix * vec4(p, 1.0);
  vA = (1.0 - k) * (0.6 + 0.4 * aR.x);
}
`;
const SHARD_FS = /* glsl */ `
varying float vA;
void main() {
  gl_FragColor = vec4(vec3(0.75, 0.9, 1.0) * vA * 1.6, 1.0);
}
`;

const GRADE_VS = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = position.xy * 0.5 + 0.5;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;
// rgb = multiplier on the frame (blue-grey, a stopped-time vignette), a = additive amount of that colour (the tick ring).
const GRADE_FS = /* glsl */ `
uniform float uK;
uniform float uTick;
uniform float uAspect;
varying vec2 vUv;
void main() {
  vec2 p = (vUv - 0.5) * vec2(uAspect, 1.0);
  float r = length(p) / length(vec2(uAspect, 1.0) * 0.5);
  float vig = smoothstep(0.35, 1.1, r);
  vec3 tint = mix(vec3(1.0), vec3(0.74, 0.8, 0.92), uK);
  vec3 mul = tint * (1.0 - vig * 0.5 * uK);
  float d = r - (1.15 - uTick * 0.25);
  float ring = exp(-d * d * 300.0) * uTick * 0.12 * uK;
  gl_FragColor = vec4(mul, ring);
}
`;

function mulberry(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * T2-N08 · everything the domes draw: 1 draw for every shell + held fireball + the aim ghost (instanced back-face
 * spheres, additive), 1 for every stored-force arrow (InstancedMesh, instance colours), 1 for the dust motes of all
 * domes (Points, per-dome uniforms), 1 for the pop shards (GPU-animated triangles), + the inside grade quad while the
 * camera is inside a dome. All are noOriginShift: positions are rewritten from LOCAL state every frame (motes / shards
 * read per-dome uniform centres).
 */
export class Look {
  private bubbles: THREE.Mesh | null = null;
  private bubbleMat: THREE.ShaderMaterial | null = null;
  private iC: THREE.InstancedBufferAttribute | null = null;
  private iK: THREE.InstancedBufferAttribute | null = null;
  private arrows: THREE.InstancedMesh | null = null;
  private arrowMat: THREE.MeshBasicMaterial | null = null;
  private arrowN = 0;
  private motes: THREE.Points | null = null;
  private moteMat: THREE.ShaderMaterial | null = null;
  private shards: THREE.Mesh | null = null;
  private shardMat: THREE.ShaderMaterial | null = null;
  private shardHead = 0;
  private grade: THREE.Mesh | null = null;
  private gradeMat: THREE.ShaderMaterial | null = null;
  private gradeK = 0;
  private readonly m4 = new THREE.Matrix4();
  private readonly q = new THREE.Quaternion();
  private readonly v = new THREE.Vector3();
  private readonly s = new THREE.Vector3();
  private readonly up = new THREE.Vector3(0, 1, 0);
  private readonly col = new THREE.Color();

  constructor(
    private readonly ctx: GameContext,
    private readonly maxArrows: number,
    private readonly moteCount: number,
    private readonly shardCount: number,
  ) {}

  init(): void {
    const scene = this.ctx.engine.scene;
    // ── bubbles ──
    const ico = new THREE.IcosahedronGeometry(1, 4);
    const g = new THREE.InstancedBufferGeometry();
    g.index = ico.index;
    g.setAttribute('position', ico.getAttribute('position'));
    g.setAttribute('normal', ico.getAttribute('normal'));
    this.iC = new THREE.InstancedBufferAttribute(new Float32Array(BUBBLES * 4), 4);
    this.iK = new THREE.InstancedBufferAttribute(new Float32Array(BUBBLES * 4), 4);
    this.iC.setUsage(THREE.DynamicDrawUsage);
    this.iK.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('iC', this.iC);
    g.setAttribute('iK', this.iK);
    g.instanceCount = BUBBLES;
    this.bubbleMat = new THREE.ShaderMaterial({
      vertexShader: BUBBLE_VS,
      fragmentShader: BUBBLE_FS,
      uniforms: { uTime: { value: 0 } },
      transparent: true,
      depthWrite: false,
      side: THREE.BackSide,
      blending: THREE.AdditiveBlending,
      toneMapped: false,
      fog: false,
    });
    const b = new THREE.Mesh(g, this.bubbleMat);
    b.name = 'stasis-bubbles';
    b.frustumCulled = false;
    b.renderOrder = 5;
    b.visible = false;
    b.userData.noOriginShift = true;
    b.userData.owner = 'stasis';
    this.bubbles = b;
    scene.add(b);

    // ── arrows: shaft + head along +Y, unit length ──
    const shaft = new THREE.CylinderGeometry(0.07, 0.07, 0.7, 6, 1, true).translate(0, 0.35, 0);
    const head = new THREE.ConeGeometry(0.2, 0.3, 8).translate(0, 0.85, 0);
    const ag = mergeGeometries([shaft, head]) ?? head;
    shaft.dispose();
    if (ag !== head) head.dispose();
    this.arrowMat = new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false, fog: false });
    const am = new THREE.InstancedMesh(ag, this.arrowMat, Math.max(1, this.maxArrows));
    am.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    am.setColorAt(0, this.col.set(0xffffff));
    am.instanceColor!.setUsage(THREE.DynamicDrawUsage);
    am.count = 0;
    am.frustumCulled = false;
    am.name = 'stasis-arrows';
    am.userData.noOriginShift = true;
    am.userData.owner = 'stasis';
    this.arrows = am;
    scene.add(am);

    // ── motes ──
    if (this.moteCount > 0) {
      const n = this.moteCount * SLOTS;
      const pos = new Float32Array(n * 3);
      const dome = new Float32Array(n);
      const seed = new Float32Array(n);
      const rnd = mulberry(0x5ea5e);
      for (let i = 0; i < n; i++) {
        // uniform in the ball, a bit denser low (dust settles)
        let x = 0, y = 0, z = 0;
        do {
          x = rnd() * 2 - 1;
          y = rnd() * 2 - 1;
          z = rnd() * 2 - 1;
        } while (x * x + y * y + z * z > 1);
        pos[i * 3] = x;
        pos[i * 3 + 1] = y * (0.6 + 0.4 * Math.abs(y));
        pos[i * 3 + 2] = z;
        dome[i] = i % SLOTS;
        seed[i] = rnd();
      }
      const mg = new THREE.BufferGeometry();
      mg.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      mg.setAttribute('aDome', new THREE.BufferAttribute(dome, 1));
      mg.setAttribute('aSeed', new THREE.BufferAttribute(seed, 1));
      this.moteMat = new THREE.ShaderMaterial({
        vertexShader: MOTE_VS,
        fragmentShader: MOTE_FS,
        uniforms: {
          uC: { value: [new THREE.Vector4(), new THREE.Vector4(), new THREE.Vector4()] },
          uA: { value: [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()] },
          uTime: { value: 0 },
          uPx: { value: 300 },
        },
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        toneMapped: false,
        fog: false,
      });
      const pts = new THREE.Points(mg, this.moteMat);
      pts.name = 'stasis-motes';
      pts.frustumCulled = false;
      pts.visible = false;
      pts.userData.noOriginShift = true;
      pts.userData.owner = 'stasis';
      this.motes = pts;
      scene.add(pts);
    }

    // ── shards ──
    {
      const n = Math.max(1, this.shardCount) * SLOTS;
      const sg = new THREE.InstancedBufferGeometry();
      sg.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 1, 0, -0.8, -0.6, 0.2, 0.9, -0.5, -0.2]), 3));
      const dir = new Float32Array(n * 3);
      const r = new Float32Array(n * 2);
      const rnd = mulberry(0x51a5d);
      for (let i = 0; i < n; i++) {
        const u = rnd() * 2 - 1;
        const th = rnd() * Math.PI * 2;
        const s = Math.sqrt(1 - u * u);
        dir[i * 3] = s * Math.cos(th);
        dir[i * 3 + 1] = u;
        dir[i * 3 + 2] = s * Math.sin(th);
        r[i * 2] = rnd();
        r[i * 2 + 1] = i % SLOTS;
      }
      sg.setAttribute('aDir', new THREE.InstancedBufferAttribute(dir, 3));
      sg.setAttribute('aR', new THREE.InstancedBufferAttribute(r, 2));
      sg.instanceCount = n;
      this.shardMat = new THREE.ShaderMaterial({
        vertexShader: SHARD_VS,
        fragmentShader: SHARD_FS,
        uniforms: {
          uB: { value: [new THREE.Vector4(), new THREE.Vector4(), new THREE.Vector4()] },
          uT: { value: [-1, -1, -1] },
        },
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
        blending: THREE.AdditiveBlending,
        toneMapped: false,
        fog: false,
      });
      const sm = new THREE.Mesh(sg, this.shardMat);
      sm.name = 'stasis-shards';
      sm.frustumCulled = false;
      sm.visible = false;
      sm.userData.noOriginShift = true;
      sm.userData.owner = 'stasis';
      this.shards = sm;
      scene.add(sm);
    }

    // ── grade ──
    this.gradeMat = new THREE.ShaderMaterial({
      vertexShader: GRADE_VS,
      fragmentShader: GRADE_FS,
      uniforms: { uK: { value: 0 }, uTick: { value: 0 }, uAspect: { value: 16 / 9 } },
      transparent: true,
      depthTest: false,
      depthWrite: false,
      fog: false,
      toneMapped: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.SrcAlphaFactor,
      blendDst: THREE.SrcColorFactor,
      blendSrcAlpha: THREE.ZeroFactor,
      blendDstAlpha: THREE.OneFactor,
    });
    const gq = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.gradeMat);
    gq.name = 'stasis-grade';
    gq.frustumCulled = false;
    gq.renderOrder = 9990;
    gq.visible = false;
    gq.userData.noOriginShift = true;
    gq.userData.owner = 'stasis';
    this.grade = gq;
    scene.add(gq);

    // every program compiles behind the loading bar (they first appear mid-game)
    const items: Parameters<typeof warmMaterials>[1] = [
      { material: this.bubbleMat, geometry: g },
      { material: this.arrowMat, instanced: 'color' },
      { material: this.shardMat, geometry: sg0(this.shards) },
      { material: this.gradeMat },
    ];
    if (this.moteMat && this.motes) items.push({ material: this.moteMat, points: true, geometry: this.motes.geometry });
    try {
      warmMaterials(this.ctx, items);
    } catch {
      /* warm-up is best effort */
    }
  }

  // ─────────────────────────────── bubbles ───────────────────────────────
  /** kind 0 shell · 1 fireball · 2 ghost; alpha 0 = hidden. spin = rune speed. */
  bubble(i: number, kind: number, x: number, y: number, z: number, r: number, alpha: number, flash: number, spin: number): void {
    const c = this.iC;
    const k = this.iK;
    if (!c || !k || i < 0 || i >= BUBBLES) return;
    const a = c.array as Float32Array;
    const b = k.array as Float32Array;
    const o = i * 4;
    const vis = alpha > 0.001 || flash > 0.001;
    a[o] = x;
    a[o + 1] = y;
    a[o + 2] = z;
    a[o + 3] = vis ? r : 0;
    b[o] = kind;
    b[o + 1] = alpha;
    b[o + 2] = flash;
    b[o + 3] = spin;
  }

  // ─────────────────────────────── arrows ───────────────────────────────
  beginArrows(): void {
    this.arrowN = 0;
  }

  /** An arrow whose TIP touches (tx, ty, tz), pointing along the unit (dx, dy, dz), `len` m long. */
  arrow(tx: number, ty: number, tz: number, dx: number, dy: number, dz: number, len: number, width: number, r: number, g: number, b: number): void {
    const m = this.arrows;
    if (!m || this.arrowN >= m.instanceMatrix.count) return;
    this.v.set(dx, dy, dz);
    this.q.setFromUnitVectors(this.up, this.v);
    this.s.set(width, len, width);
    this.v.set(tx - dx * len, ty - dy * len, tz - dz * len);
    this.m4.compose(this.v, this.q, this.s);
    m.setMatrixAt(this.arrowN, this.m4);
    m.setColorAt(this.arrowN, this.col.setRGB(r, g, b));
    this.arrowN++;
  }

  endArrows(): void {
    const m = this.arrows;
    if (!m) return;
    m.count = this.arrowN;
    if (this.arrowN > 0) {
      m.instanceMatrix.needsUpdate = true;
      if (m.instanceColor) m.instanceColor.needsUpdate = true;
    }
    m.visible = this.arrowN > 0;
  }

  // ─────────────────────────────── motes ───────────────────────────────
  motesFor(slot: number, x: number, y: number, z: number, r: number, alpha: number, suck: number): void {
    const mm = this.moteMat;
    if (!mm || slot < 0 || slot >= SLOTS) return;
    (mm.uniforms.uC.value as THREE.Vector4[])[slot].set(x, y, z, r);
    (mm.uniforms.uA.value as THREE.Vector3[])[slot].set(alpha, suck, 0);
  }

  // ─────────────────────────────── shards ───────────────────────────────
  burst(x: number, y: number, z: number, r: number): void {
    const sm = this.shardMat;
    if (!sm) return;
    const i = this.shardHead;
    this.shardHead = (this.shardHead + 1) % SLOTS;
    (sm.uniforms.uB.value as THREE.Vector4[])[i].set(x, y, z, r);
    (sm.uniforms.uT.value as number[])[i] = 0;
  }

  /** Shards / motes follow the floating origin (their centres are uniforms). */
  shift(dx: number, dz: number): void {
    const sm = this.shardMat;
    if (sm) for (const v of sm.uniforms.uB.value as THREE.Vector4[]) {
      v.x -= dx;
      v.z -= dz;
    }
  }

  // ─────────────────────────────── frame ───────────────────────────────
  /** gradeWant 0..1 (camera inside a dome), tick 0..1 (the clock's tick pulse). */
  update(time: number, rdt: number, dt: number, gradeWant: number, tick: number): void {
    const bm = this.bubbleMat;
    const b = this.bubbles;
    if (bm && b && this.iC && this.iK) {
      bm.uniforms.uTime.value = time;
      let any = false;
      const a = this.iC.array as Float32Array;
      for (let i = 0; i < BUBBLES; i++) if (a[i * 4 + 3] > 0) any = true;
      b.visible = any;
      if (any) {
        this.iC.needsUpdate = true;
        this.iK.needsUpdate = true;
      }
    }
    const mm = this.moteMat;
    if (mm && this.motes) {
      mm.uniforms.uTime.value = time;
      mm.uniforms.uPx.value = this.ctx.engine.size.height * 0.55;
      let any = false;
      for (const v of mm.uniforms.uA.value as THREE.Vector3[]) if (v.x > 0.001) any = true;
      this.motes.visible = any;
    }
    const sm = this.shardMat;
    if (sm && this.shards) {
      const T = sm.uniforms.uT.value as number[];
      let any = false;
      for (let i = 0; i < SLOTS; i++) {
        if (T[i] < 0) continue;
        T[i] += Math.max(dt, rdt * 0.35);
        if (T[i] > 0.6) T[i] = -1;
        else any = true;
      }
      this.shards.visible = any;
    }
    const gm = this.gradeMat;
    if (gm && this.grade) {
      this.gradeK += (gradeWant - this.gradeK) * (1 - Math.exp(-rdt * (gradeWant > this.gradeK ? 6 : 4)));
      if (this.gradeK < 0.003 && gradeWant === 0) this.gradeK = 0;
      gm.uniforms.uK.value = this.gradeK;
      gm.uniforms.uTick.value = tick;
      const { width, height } = this.ctx.engine.size;
      gm.uniforms.uAspect.value = width / Math.max(1, height);
      this.grade.visible = this.gradeK > 0.003;
    }
  }

  dispose(): void {
    for (const o of [this.bubbles, this.arrows, this.motes, this.shards, this.grade]) {
      if (!o) continue;
      o.removeFromParent();
      o.geometry.dispose();
    }
    if (this.arrows) this.arrows.dispose();
    this.bubbleMat?.dispose();
    this.arrowMat?.dispose();
    this.moteMat?.dispose();
    this.shardMat?.dispose();
    this.gradeMat?.dispose();
    this.bubbles = this.arrows = this.motes = this.shards = this.grade = null;
    this.bubbleMat = this.moteMat = this.shardMat = this.gradeMat = null;
    this.arrowMat = null;
  }
}

function sg0(m: THREE.Mesh | null): THREE.BufferGeometry | undefined {
  return m ? m.geometry : undefined;
}
