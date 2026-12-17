import * as THREE from 'three';
import { GLSL_ENV_PARS, GLSL_OUTPUT, envUniforms } from './shaders';

/**
 * F17 · the sea of clouds: a stratocumulus slab at 1,050–1,300 m on overcast days (cloud cover ≥ 0.85) or when forced
 * (`clouds deck on`). ONE camera-following polar grid (top + flat-ish bottom in the same mesh, ~12k triangles),
 * billowing top from ABSOLUTE noise (worldPos + uOrigin), sun wrap lighting in the env cloud colours. Skimming its
 * top (≤ 25 m above, > 40 m/s) cuts a wake trough (8 path points, closes over 20 s) and throws spray wisps; blast
 * holes cut circles out of it (up to 8), a nuke punches a ring and flashes a Wilson-cloud sphere.
 * Inside it the env whiteout takes over (insideAmount). Mesh flagged noOriginShift: it follows the camera.
 */

const VERT = /* glsl */ `
uniform vec3 uOrigin;
uniform float uTime;
uniform vec3 uWind;
uniform float uBottom;
uniform float uTop;
uniform float uAmp;
uniform float uFade;
uniform vec4 uWake[8]; // LOCAL x, z, age 0..1, on
attribute float aSide; // 1 top, 0 bottom
varying vec3 vWorld;
varying vec3 vN;
varying float vH;
varying float vSide;
float hs(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float vn(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hs(i), hs(i + vec2(1.0, 0.0)), u.x), mix(hs(i + vec2(0.0, 1.0)), hs(i + vec2(1.0, 1.0)), u.x), u.y);
}
float puff(vec2 a) {
  vec2 w = uWind.xz * uTime * 0.6;
  float h = (1.0 - abs(vn((a - w) / 380.0) * 2.0 - 1.0)) * 0.55;
  h += vn((a - w * 1.2) / 140.0 + 3.1) * 0.3;
  h += vn((a - w * 1.4) / 48.0 - 7.7) * 0.15;
  return h;
}
float segD(vec2 p, vec2 a, vec2 b) {
  vec2 ab = b - a;
  float t = clamp(dot(p - a, ab) / max(dot(ab, ab), 1e-3), 0.0, 1.0);
  return length(p - a - ab * t);
}
float wake(vec2 p) {
  float k = 0.0;
  for (int i = 0; i < 7; i++) {
    vec4 A = uWake[i];
    vec4 B = uWake[i + 1];
    if (A.w <= 0.0 || B.w <= 0.0) continue;
    float d = segD(p, A.xy, B.xy);
    float age = max(A.z, B.z);
    float w = 26.0 + 30.0 * age;
    k = max(k, (1.0 - smoothstep(w * 0.4, w, d)) * (1.0 - age));
  }
  return k;
}
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vec2 a = wp.xz + uOrigin.xz;
  float d = length(wp.xz - cameraPosition.xz);
  float far = 1.0 - smoothstep(14000.0, 22000.0, d);
  vSide = aSide;
  float thick = (uTop - uBottom) * uFade;
  if (aSide > 0.5) {
    float e = 8.0 + d * 0.01;
    float h0 = puff(a);
    float hx = puff(a + vec2(e, 0.0));
    float hz = puff(a + vec2(0.0, e));
    float amp = uAmp * far;
    float tr = wake(wp.xz) * 18.0;
    wp.y = uBottom + thick + (h0 - 0.5) * amp * uFade - tr;
    vN = normalize(vec3(-(hx - h0) * amp / e, 1.0, -(hz - h0) * amp / e));
    vH = h0;
  } else {
    float h0 = vn(a / 260.0 + 11.0);
    wp.y = uBottom + (h0 - 0.5) * 14.0 * far;
    vN = vec3(0.0, -1.0, 0.0);
    vH = 0.0;
  }
  vWorld = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const FRAG = /* glsl */ `
${GLSL_ENV_PARS}
uniform vec4 uDeckHoles[8]; // LOCAL x, z, outer radius, inner radius (ring holes)
uniform float uDeckHaze;
varying vec3 vWorld;
varying vec3 vN;
varying float vH;
varying float vSide;
void main() {
  for (int i = 0; i < 8; i++) {
    vec4 H = uDeckHoles[i];
    if (H.z <= 0.0) continue;
    float d = length(vWorld.xz - H.xy);
    float edge = H.z * (0.92 + 0.08 * envHash12(floor(vWorld.xz / 30.0)));
    if (d < edge && d > H.w) discard;
  }
  vec3 toCam = cameraPosition - vWorld;
  float dist = length(toCam);
  vec3 V = toCam / max(dist, 1.0);
  vec3 n = normalize(vN);
  vec3 L = uSunDir;
  vec3 col;
  if (vSide > 0.5) {
    float wrap = dot(n, L) * 0.5 + 0.5;
    float lit = wrap * mix(0.6, 1.0, smoothstep(0.2, 0.9, vH));
    col = mix(uCloudShade, uCloudLit, smoothstep(0.1, 0.85, lit)) * 1.3;
    float rim = pow(1.0 - clamp(abs(dot(n, V)), 0.0, 1.0), 4.0);
    col += uCloudLit * rim * 0.22;
    col += uGlow * uGlowStrength * pow(max(dot(-V, uSkySun), 0.0), 8.0) * 0.35;
  } else {
    col = mix(uCloudShade * 0.62, uCloudShade, 0.3) * 1.1;
  }
  col += uFlashTint * uLightning * 0.7;
  float haze = 1.0 - exp(-dist / uDeckHaze);
  col = envHaze(col, -V, haze * 0.9);
  gl_FragColor = vec4(col, 1.0);
  ${GLSL_OUTPUT}
}
`;

function deckGeometry(rings: number, sectors: number, radius: number): THREE.BufferGeometry {
  const pos: number[] = [];
  const side: number[] = [];
  const idx: number[] = [];
  for (let layer = 0; layer < 2; layer++) {
    const base = pos.length / 3;
    pos.push(0, 0, 0);
    side.push(layer);
    for (let k = 1; k <= rings; k++) {
      const t = k / rings;
      const r = radius * (t * t * 0.85 + t * 0.15);
      for (let s = 0; s < sectors; s++) {
        const a = (s / sectors) * Math.PI * 2 + (k % 2) * (Math.PI / sectors);
        pos.push(Math.cos(a) * r, 0, Math.sin(a) * r);
        side.push(layer);
      }
    }
    const tri = (a: number, b: number, c: number) => (layer ? idx.push(a, b, c) : idx.push(a, c, b));
    for (let s = 0; s < sectors; s++) tri(base, base + 1 + ((s + 1) % sectors), base + 1 + s);
    for (let k = 1; k < rings; k++) {
      const a0 = base + 1 + (k - 1) * sectors;
      const b0 = base + 1 + k * sectors;
      for (let s = 0; s < sectors; s++) {
        const s1 = (s + 1) % sectors;
        tri(a0 + s, a0 + s1, b0 + s);
        tri(a0 + s1, b0 + s1, b0 + s);
      }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('aSide', new THREE.Float32BufferAttribute(side, 1));
  g.setIndex(idx);
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), radius);
  return g;
}

export type DeckMode = 'auto' | 'on' | 'off';

export class CloudDeck {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  /** The Wilson-cloud flash sphere (a nuke under the deck). */
  readonly wilsonMesh: THREE.Mesh;
  private wilsonMat: THREE.MeshBasicMaterial;
  private wilsonT = -1;
  private wilsonR = 800;
  mode: DeckMode = 'auto';
  bottom = 1050;
  top = 1300;
  fade = 0;
  private holes: THREE.Vector4[] = [];
  private holeT = new Float32Array(8);
  private holeMax = new Float32Array(8);
  private holeHeal = new Float32Array(8);
  private holeRing = new Uint8Array(8);
  private wake: THREE.Vector4[] = [];
  private wakeT = 0;
  private sprayT = 0;
  /** Skimming right now (agent state / spray). */
  skimming = false;
  wakeCount = 0;

  constructor(low: boolean) {
    for (let i = 0; i < 8; i++) {
      this.holes.push(new THREE.Vector4());
      this.wake.push(new THREE.Vector4());
    }
    this.material = new THREE.ShaderMaterial({
      name: 'env.cloudDeck',
      uniforms: {
        ...envUniforms(),
        uBottom: { value: this.bottom },
        uTop: { value: this.top },
        uAmp: { value: 70 },
        uFade: { value: 0 },
        uWake: { value: this.wake },
        uDeckHoles: { value: this.holes },
        uDeckHaze: { value: 12000 },
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      fog: false,
      side: THREE.FrontSide,
    });
    this.mesh = new THREE.Mesh(deckGeometry(low ? 34 : 48, low ? 64 : 84, 22000), this.material);
    this.mesh.name = 'env.cloudDeck';
    this.mesh.userData.owner = 'env';
    this.mesh.userData.noOriginShift = true;
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.wilsonMat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0, depthWrite: false, fog: false });
    this.wilsonMesh = new THREE.Mesh(new THREE.IcosahedronGeometry(1, 3), this.wilsonMat);
    this.wilsonMesh.name = 'env.wilson';
    this.wilsonMesh.userData.owner = 'env';
    this.wilsonMesh.visible = false;
  }

  /** On when forced, or in auto when the sky is overcast (cover ≥ 0.85). */
  wanted(cover: number): boolean {
    return this.mode === 'on' || (this.mode === 'auto' && cover >= 0.85);
  }

  /** LOCAL surface level (mean top). */
  get topLevel(): number {
    return this.bottom + (this.top - this.bottom) * this.fade;
  }

  private inHole(x: number, z: number): boolean {
    for (const H of this.holes) {
      if (H.z <= 0) continue;
      const d = Math.sqrt((x - H.x) ** 2 + (z - H.y) ** 2);
      if (d < H.z && d > H.w) return true;
    }
    return false;
  }

  /** 0..1 how deep a LOCAL point is inside the slab (the whiteout). */
  insideAmount(p: THREE.Vector3): number {
    if (this.fade < 0.05 || !this.mesh.visible) return 0;
    const top = this.topLevel;
    if (p.y < this.bottom - 10 || p.y > top + 35) return 0;
    if (this.inHole(p.x, p.z)) return 0;
    const k = Math.min((p.y - this.bottom + 10) / 40, (top + 35 - p.y) / 60);
    return Math.max(0, Math.min(1, k));
  }

  heightFrac(p: THREE.Vector3): number {
    return Math.max(0, Math.min(1, (p.y - this.bottom) / Math.max(1, this.topLevel - this.bottom)));
  }

  /** Is a LOCAL point within r of the slab? */
  near(p: THREE.Vector3, r: number): boolean {
    return this.mesh.visible && this.fade > 0.05 && p.y > this.bottom - r && p.y < this.topLevel + r;
  }

  /** A hole at a LOCAL point: opens at 40 m/s to `radius`, heals over `heal` s. */
  addHole(p: THREE.Vector3, radius: number, heal: number, ring = false): void {
    let slot = 0;
    let best = Infinity;
    for (let i = 0; i < 8; i++) {
      const left = this.holes[i].z <= 0 ? -1 : this.holeMax[i] - this.holeT[i];
      if (left < best) {
        best = left;
        slot = i;
      }
    }
    this.holes[slot].set(p.x, p.z, 1, 0);
    this.holeT[slot] = 0;
    this.holeMax[slot] = radius;
    this.holeHeal[slot] = heal;
    this.holeRing[slot] = ring ? 1 : 0;
  }

  /** A nuke: a ring hole (inner edge trailing the outer) `width` m wide around the blast. */
  ringHole(p: THREE.Vector3, width: number, heal: number): void {
    this.addHole(p, width * 2, heal, true);
  }

  /** The Wilson cloud: a white condensation sphere flashing out for 1.5 s. */
  wilson(p: THREE.Vector3, r: number): void {
    this.wilsonMesh.position.copy(p);
    this.wilsonR = r;
    this.wilsonT = 0;
    this.wilsonMesh.visible = true;
  }

  get holeCount(): number {
    let n = 0;
    for (const h of this.holes) if (h.z > 0) n++;
    return n;
  }

  /**
   * @param cover effective cloud cover, plane = the player's plane position (LOCAL) or null, speed m/s.
   * Returns true when spray wisps should fly off the wake this frame.
   */
  update(dt: number, camera: THREE.Camera, cover: number, plane: THREE.Vector3 | null, speed: number): boolean {
    const want = this.wanted(cover);
    this.fade += ((want ? 1 : 0) - this.fade) * (1 - Math.exp(-dt * (want ? 0.25 : 0.4)));
    if (!want && this.fade < 0.01) this.fade = 0;
    const vis = this.fade > 0.01;
    this.mesh.visible = vis;
    const u = this.material.uniforms;
    u.uFade.value = this.fade;
    u.uBottom.value = this.bottom;
    u.uTop.value = this.top;
    // holes
    for (let i = 0; i < 8; i++) {
      const H = this.holes[i];
      if (H.z <= 0) continue;
      this.holeT[i] += dt;
      const R = this.holeMax[i];
      const open = R / 40;
      const t = this.holeT[i];
      const r = t < open ? 40 * t : R * (1 - Math.min(1, (t - open) / this.holeHeal[i]));
      H.z = r > 0.5 ? r : 0;
      H.w = this.holeRing[i] ? Math.max(0, H.z - R * 0.5) * Math.min(1, t / (open * 2)) : 0;
    }
    // Wilson cloud
    if (this.wilsonT >= 0) {
      this.wilsonT += dt;
      const k = this.wilsonT / 1.5;
      this.wilsonMesh.scale.setScalar(this.wilsonR * (0.3 + 0.7 * Math.min(1, k * 2)));
      this.wilsonMat.opacity = Math.max(0, 0.85 * (1 - k));
      if (k >= 1) {
        this.wilsonT = -1;
        this.wilsonMesh.visible = false;
      }
    }
    // wake ageing
    for (const w of this.wake) {
      if (w.w <= 0) continue;
      w.z += dt / 20;
      if (w.z >= 1) w.w = 0;
    }
    this.skimming = false;
    if (!vis) return false;
    this.mesh.position.set(camera.position.x, 0, camera.position.z);
    // surfing: within 25 m above the top at > 40 m/s → a new wake point every 0.5 s
    if (plane && speed > 40) {
      const top = this.topLevel;
      const above = plane.y - top;
      if (above > -10 && above < 25 && !this.inHole(plane.x, plane.z)) {
        this.skimming = true;
        this.wakeT -= dt;
        if (this.wakeT <= 0) {
          this.wakeT = 0.5;
          // shift the list: newest last
          for (let i = 0; i < 7; i++) this.wake[i].copy(this.wake[i + 1]);
          this.wake[7].set(plane.x, plane.z, 0, 1);
          this.wakeCount++;
        } else this.wake[7].set(plane.x, plane.z, 0, 1);
        this.sprayT -= dt;
        if (this.sprayT <= 0) {
          this.sprayT = 0.08;
          return true;
        }
      }
    }
    return false;
  }

  shift(dx: number, dz: number): void {
    for (const h of this.holes) {
      h.x -= dx;
      h.y -= dz;
    }
    for (const w of this.wake) {
      w.x -= dx;
      w.y -= dz;
    }
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.material.dispose();
    this.wilsonMesh.geometry.dispose();
    this.wilsonMat.dispose();
  }
}
