import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';

/**
 * T8-N10 · the ki dome: ONE sphere mesh (hemisphere clipped in the fragment shader), additive, two-sided, depthWrite
 * off. A hex lattice (gnomonic cube projection of the direction → 6 hex grids; the cube seams read as ribs), fresnel
 * rim, scrolling ki noise in ABSOLUTE coordinates (uOrigin), a ring of NH impact ripples (direction + start time +
 * strength: the ring runs at `uRipple` m/s, the hit cell flashes white), cracks from a 128 × 64 lat-long damage
 * texture (R8, painted on the CPU, uploaded only when it changed), lightning veins crawling from 2 bolt points, a
 * glowing ground band where the hemisphere meets the floor, and the last stand's white heat. Mesh scale = 1, the
 * radius is a uniform (no bounding-sphere churn); the mesh sits at the dome centre.
 */
const VERT = /* glsl */ `
uniform float uR;
varying vec3 vN;
varying vec3 vW;
varying vec3 vViewN;
varying vec3 vViewDir;
void main() {
  vec3 p = position * uR;
  vec4 w = modelMatrix * vec4(p, 1.0);
  vW = w.xyz;
  vN = normalize(position);
  vec4 mv = viewMatrix * w;
  gl_Position = projectionMatrix * mv;
  vViewN = normalize(normalMatrix * normal);
  vViewDir = normalize(-mv.xyz);
}`;

const FRAG = /* glsl */ `
#ifndef NH
#define NH 16
#endif
uniform float uR;
uniform float uTime;
uniform float uClock;
uniform vec3 uOrigin;
uniform vec3 uKi;
uniform float uFade;
uniform float uHemi;
uniform float uInside;
uniform float uWhite;
uniform float uPulse;
uniform float uCells;
uniform float uRipple;
uniform float uIntegrity;
uniform vec4 uHits[NH];
uniform float uHitK[NH];
uniform vec4 uBolts[2];
uniform sampler2D uCrack;
varying vec3 vN;
varying vec3 vW;
varying vec3 vViewN;
varying vec3 vViewDir;

float h21(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float h31(vec3 p) { p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
float vnoise(vec3 x) {
  vec3 i = floor(x); vec3 f = fract(x); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(h31(i), h31(i + vec3(1, 0, 0)), f.x), mix(h31(i + vec3(0, 1, 0)), h31(i + vec3(1, 1, 0)), f.x), f.y),
             mix(mix(h31(i + vec3(0, 0, 1)), h31(i + vec3(1, 0, 1)), f.x), mix(h31(i + vec3(0, 1, 1)), h31(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
// hex grid: (offset from the cell centre, cell id)
vec4 hexCell(vec2 p) {
  const vec2 s = vec2(1.0, 1.7320508);
  vec4 hc = floor(vec4(p, p - vec2(0.5, 1.0)) / s.xyxy) + 0.5;
  vec4 h = vec4(p - hc.xy * s, p - (hc.zw + 0.5) * s);
  return dot(h.xy, h.xy) < dot(h.zw, h.zw) ? vec4(h.xy, hc.xy) : vec4(h.zw, hc.zw + 9.73);
}
float hexDist(vec2 h) { h = abs(h); return max(dot(h, vec2(0.5, 0.8660254)), h.x); }

void main() {
  vec3 n = vN;
  // the hemisphere: nothing under the floor plane (a bubble keeps all of it)
  if (uHemi > 0.5 && n.y < -0.004) discard;
  // ── hex lattice on the cube faces ──
  vec3 a = abs(n);
  vec2 q; float face;
  if (a.y >= a.x && a.y >= a.z) { q = n.xz / a.y; face = n.y > 0.0 ? 0.0 : 1.0; }
  else if (a.x >= a.z) { q = n.zy / a.x; face = n.x > 0.0 ? 2.0 : 3.0; }
  else { q = n.xy / a.z; face = n.z > 0.0 ? 4.0 : 5.0; }
  vec4 hx = hexCell(q * uCells);
  float hd = hexDist(hx.xy);
  float cid = h21(hx.zw + face * 17.3);
  float edge = smoothstep(0.40, 0.5, hd);
  // the cube seams (two components equal): thin ribs
  float mx = max(a.x, max(a.y, a.z));
  float sec = max(min(a.x, a.y), min(max(a.x, a.y), a.z));
  float seam = 1.0 - smoothstep(0.0, 0.012, mx - sec);
  // ── ki noise (absolute coords: no jump at origin shifts) ──
  vec3 ap = (vW + uOrigin) / max(30.0, uR * 0.12);
  float kn = vnoise(ap + vec3(0.0, -uTime * 0.25, uTime * 0.11)) * 0.65 + vnoise(ap * 2.7 + 3.1 + uTime * 0.3) * 0.35;
  // ── cracks ──
  vec2 cuv = vec2(atan(n.x, n.z) * 0.15915494 + 0.5, n.y * 0.5 + 0.5);
  float dmg = texture2D(uCrack, cuv).r;
  vec3 cp = n * uR / 9.0;
  float ridge = 1.0 - abs(vnoise(cp) * 2.0 - 1.0);
  ridge = max(ridge, 1.0 - abs(vnoise(cp * 2.3 + 11.0) * 2.0 - 1.0));
  float crack = smoothstep(0.95 - 0.13 * dmg, 1.0, ridge) * smoothstep(0.04, 0.35, dmg);
  float cellBroke = step(1.0 - dmg * 0.8, cid) * smoothstep(0.2, 0.6, dmg);
  // ── ripples ──
  float rip = 0.0;
  float flash = 0.0;
  float cellSize = uR * 1.4 / uCells;
  for (int i = 0; i < NH; i++) {
    float k = uHitK[i];
    if (k <= 0.0) continue;
    float age = uClock - uHits[i].w;
    if (age < 0.0 || age > 4.0) continue;
    float d = acos(clamp(dot(n, uHits[i].xyz), -1.0, 1.0)) * uR;
    float rr = age * uRipple;
    float w = 6.0 + age * 14.0;
    float x = (d - rr) / w;
    rip += exp(-x * x) * exp(-age * 1.1) * k;
    flash += (1.0 - smoothstep(cellSize * 0.5, cellSize * 1.3, d)) * exp(-age * 3.5) * k;
  }
  // ── lightning veins ──
  float vein = 0.0;
  for (int b = 0; b < 2; b++) {
    float age = uClock - uBolts[b].w;
    if (age < 0.0 || age > 0.8) continue;
    float d = acos(clamp(dot(n, uBolts[b].xyz), -1.0, 1.0)) * uR;
    float reach = min(1.0, age * 5.0) * uR * 0.9;
    vec3 vp = n * uR / 14.0 + float(b) * 7.0;
    float rv = 1.0 - abs(vnoise(vp + uClock * 0.5) * 2.0 - 1.0);
    float rv2 = 1.0 - abs(vnoise(vp * 2.1 - uClock) * 2.0 - 1.0);
    float v = pow(max(rv, rv2 * 0.95), 22.0);
    vein += v * (1.0 - smoothstep(reach * 0.6, reach, d)) * (1.0 - age / 0.8) * 3.0;
  }
  // ── light ──
  float fres = 1.0 - abs(dot(normalize(vViewN), normalize(vViewDir)));
  fres = fres * fres;
  vec3 ki = uKi;
  vec3 hot = vec3(1.0, 0.93, 0.82);
  vec3 base = mix(ki, hot, uWhite * 0.85);
  float cellGlow = 0.05 + 0.08 * cid * (0.5 + 0.5 * sin(uTime * (1.0 + cid * 3.0) + cid * 40.0));
  float ground = uHemi > 0.5 ? exp(-max(0.0, n.y) * uR / 3.5) : 0.0;
  vec3 col = base * (edge * (0.55 + 0.45 * kn) + fres * 0.9 + kn * 0.12 + cellGlow + ground * 2.2 + seam * 0.6);
  col += base * cellBroke * 0.35 * (0.6 + 0.4 * sin(uTime * 23.0 + cid * 60.0));
  col += mix(base, hot, 0.6) * crack * 2.2;
  col += hot * (rip * 1.6 + flash * 2.4) + vec3(0.75, 0.85, 1.0) * vein * 2.0;
  col *= 1.0 + uPulse * 1.8 + uWhite * 0.8;
  float al = 0.05 + edge * 0.22 + fres * 0.38 + ground * 0.7 + crack * 0.5 + rip * 0.4 + flash * 0.6 + vein * 0.6 + uPulse * 0.25;
  // the cracked shell flickers as it dies
  al *= mix(1.0, 0.75 + 0.25 * sin(uTime * 31.0 + cid * 12.0), smoothstep(0.35, 0.0, uIntegrity));
  // inside: thinner, the lattice overhead still reads
  al *= mix(1.0, 0.55, uInside);
  gl_FragColor = vec4(col, clamp(al, 0.0, 1.0) * uFade);
}`;

export const NHITS = 16;

export class DomeMesh {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  readonly crackTex: THREE.DataTexture;
  readonly crack: Uint8Array;
  static readonly CW = 128;
  static readonly CH = 64;
  private crackDirty = false;
  private crackUploadT = 0;
  readonly nh: number;
  private hitHead = 0;
  private boltHead = 0;
  readonly u: {
    uR: { value: number };
    uTime: { value: number };
    uClock: { value: number };
    uOrigin: { value: THREE.Vector3 };
    uKi: { value: THREE.Color };
    uFade: { value: number };
    uHemi: { value: number };
    uInside: { value: number };
    uWhite: { value: number };
    uPulse: { value: number };
    uCells: { value: number };
    uRipple: { value: number };
    uIntegrity: { value: number };
    uHits: { value: THREE.Vector4[] };
    uHitK: { value: number[] };
    uBolts: { value: THREE.Vector4[] };
    uCrack: { value: THREE.DataTexture };
  };

  constructor(private readonly phone: boolean) {
    this.nh = phone ? 8 : NHITS;
    const geo = phone ? new THREE.SphereGeometry(1, 40, 24) : new THREE.SphereGeometry(1, 112, 56);
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);
    this.crack = new Uint8Array(DomeMesh.CW * DomeMesh.CH);
    this.crackTex = new THREE.DataTexture(this.crack, DomeMesh.CW, DomeMesh.CH, THREE.RedFormat, THREE.UnsignedByteType);
    this.crackTex.magFilter = THREE.LinearFilter;
    this.crackTex.minFilter = THREE.LinearFilter;
    this.crackTex.wrapS = THREE.RepeatWrapping;
    this.crackTex.wrapT = THREE.ClampToEdgeWrapping;
    this.crackTex.needsUpdate = true;
    const hits: THREE.Vector4[] = [];
    const ks: number[] = [];
    for (let i = 0; i < this.nh; i++) {
      hits.push(new THREE.Vector4(0, 1, 0, -100));
      ks.push(0);
    }
    this.u = {
      uR: { value: 40 },
      uTime: GLOBAL_UNIFORMS.uTime,
      uClock: { value: 0 },
      uOrigin: GLOBAL_UNIFORMS.uOrigin,
      uKi: { value: new THREE.Color(0.5, 0.8, 1) },
      uFade: { value: 0 },
      uHemi: { value: 1 },
      uInside: { value: 0 },
      uWhite: { value: 0 },
      uPulse: { value: 0 },
      uCells: { value: 14 },
      uRipple: { value: 120 },
      uIntegrity: { value: 1 },
      uHits: { value: hits },
      uHitK: { value: ks },
      uBolts: { value: [new THREE.Vector4(0, 1, 0, -100), new THREE.Vector4(0, 1, 0, -100)] },
      uCrack: { value: this.crackTex },
    };
    this.material = new THREE.ShaderMaterial({
      name: 'heroBulwark.dome',
      vertexShader: VERT,
      fragmentShader: FRAG,
      defines: { NH: this.nh },
      uniforms: this.u as unknown as Record<string, THREE.IUniform>,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    this.mesh = new THREE.Mesh(geo, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.mesh.renderOrder = 6;
    this.mesh.userData.owner = 'heroBulwark';
  }

  /** A hit on the shell: unit direction from the centre, clock time, strength 0..1+. */
  hit(dir: THREE.Vector3, clock: number, k: number): void {
    const i = this.hitHead;
    this.hitHead = (i + 1) % this.nh;
    this.u.uHits.value[i].set(dir.x, dir.y, dir.z, clock);
    this.u.uHitK.value[i] = k;
  }

  bolt(dir: THREE.Vector3, clock: number): void {
    const i = this.boltHead;
    this.boltHead = (i + 1) % 2;
    this.u.uBolts.value[i].set(dir.x, dir.y, dir.z, clock);
  }

  /** Paint damage around a direction (radius in m on the shell, amount 0..1). */
  paint(dir: THREE.Vector3, R: number, radiusM: number, amount: number): void {
    const W = DomeMesh.CW, H = DomeMesh.CH;
    const u0 = Math.atan2(dir.x, dir.z) / (Math.PI * 2) + 0.5;
    const v0 = dir.y * 0.5 + 0.5;
    // angular radius → texels (u spans 2π · cos(lat), v spans 2 in n.y)
    const ang = Math.min(1.2, radiusM / Math.max(1, R));
    const cl = Math.max(0.15, Math.sqrt(Math.max(0, 1 - dir.y * dir.y)));
    const ru = Math.max(1, Math.ceil(((ang / (Math.PI * 2)) * W) / cl));
    const rv = Math.max(1, Math.ceil(((ang * cl) / 2) * H + 1));
    const cu = Math.floor(u0 * W), cv = Math.floor(v0 * H);
    const c = this.crack;
    for (let dv = -rv; dv <= rv; dv++) {
      const y = cv + dv;
      if (y < 0 || y >= H) continue;
      for (let du = -ru; du <= ru; du++) {
        const x = (((cu + du) % W) + W) % W;
        const r2 = (du / ru) * (du / ru) + (dv / rv) * (dv / rv);
        if (r2 > 1) continue;
        const add = amount * (1 - r2) * 255;
        const j = y * W + x;
        const nv = c[j] + add;
        c[j] = nv > 255 ? 255 : nv;
      }
    }
    this.crackDirty = true;
  }

  clearCracks(): void {
    this.crack.fill(0);
    this.crackDirty = true;
  }

  /** Per frame: upload the crack texture when it changed (≤ 10 Hz, phones 4 Hz). */
  tick(realDt: number): void {
    this.crackUploadT -= realDt;
    if (this.crackDirty && this.crackUploadT <= 0) {
      this.crackDirty = false;
      this.crackUploadT = this.phone ? 0.25 : 0.1;
      this.crackTex.needsUpdate = true;
    }
  }

  clearHits(): void {
    for (let i = 0; i < this.nh; i++) this.u.uHitK.value[i] = 0;
    for (const b of this.u.uBolts.value) b.w = -100;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.material.dispose();
    this.crackTex.dispose();
  }
}

// ───────────────────────────── halos ─────────────────────────────
const HALO_VERT = /* glsl */ `
attribute float aSize;
attribute float aGlow;
varying float vGlow;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  gl_PointSize = clamp(aSize * 900.0 / max(1.0, -mv.z), 0.0, 256.0);
  vGlow = aGlow;
}`;
const HALO_FRAG = /* glsl */ `
uniform vec3 uKi;
uniform float uTime;
varying float vGlow;
void main() {
  vec2 c = gl_PointCoord - 0.5;
  float r = length(c) * 2.0;
  if (r > 1.0 || vGlow <= 0.0) discard;
  float core = exp(-r * r * 9.0);
  float ring = exp(-pow((r - 0.62) * 7.0, 2.0)) * (0.6 + 0.4 * sin(uTime * 9.0 + vGlow * 20.0));
  vec3 col = mix(vec3(1.0, 0.7, 0.35), uKi, 0.45) * (core * 2.2 + ring * 0.9);
  gl_FragColor = vec4(col, (core + ring * 0.6) * min(1.0, vGlow));
}`;

/** Additive halos round what the shell holds (one Points draw, ≤ cap). Positions LOCAL (the object never shifts). */
export class Halos {
  readonly points: THREE.Points;
  readonly material: THREE.ShaderMaterial;
  private readonly pos: Float32Array;
  private readonly size: Float32Array;
  private readonly glow: Float32Array;
  private readonly geo: THREE.BufferGeometry;
  n = 0;

  constructor(readonly cap: number, ki: { value: THREE.Color }) {
    this.pos = new Float32Array(cap * 3);
    this.size = new Float32Array(cap);
    this.glow = new Float32Array(cap);
    this.geo = new THREE.BufferGeometry();
    this.geo.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    this.geo.setAttribute('aSize', new THREE.BufferAttribute(this.size, 1).setUsage(THREE.DynamicDrawUsage));
    this.geo.setAttribute('aGlow', new THREE.BufferAttribute(this.glow, 1).setUsage(THREE.DynamicDrawUsage));
    this.geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);
    this.geo.setDrawRange(0, 0);
    this.material = new THREE.ShaderMaterial({
      name: 'heroBulwark.halo',
      vertexShader: HALO_VERT,
      fragmentShader: HALO_FRAG,
      uniforms: { uKi: ki, uTime: GLOBAL_UNIFORMS.uTime },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    this.points = new THREE.Points(this.geo, this.material);
    this.points.frustumCulled = false;
    this.points.renderOrder = 7;
    this.points.userData.owner = 'heroBulwark';
    this.points.userData.noOriginShift = true;
  }

  begin(): void {
    this.n = 0;
  }

  push(x: number, y: number, z: number, size: number, glow: number): void {
    if (this.n >= this.cap) return;
    const i = this.n++;
    this.pos[i * 3] = x;
    this.pos[i * 3 + 1] = y;
    this.pos[i * 3 + 2] = z;
    this.size[i] = size;
    this.glow[i] = glow;
  }

  end(): void {
    this.geo.setDrawRange(0, this.n);
    this.points.visible = this.n > 0;
    if (this.n > 0) {
      (this.geo.attributes.position as THREE.BufferAttribute).needsUpdate = true;
      (this.geo.attributes.aSize as THREE.BufferAttribute).needsUpdate = true;
      (this.geo.attributes.aGlow as THREE.BufferAttribute).needsUpdate = true;
    }
  }

  dispose(): void {
    this.points.removeFromParent();
    this.geo.dispose();
    this.material.dispose();
  }
}
