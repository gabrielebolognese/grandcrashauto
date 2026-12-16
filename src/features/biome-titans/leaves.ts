import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';

/**
 * B16 · The leaf storm: any big hit in a titan's canopy shakes loose up to 300 house-sized leaves (low: 120) that
 * spiral down for ~60 s, tumbling and catching the light. ONE instanced draw; the motion is analytic in the vertex
 * shader (spawn pose + time → spiral fall, flutter, tumble, land flat, fade), so the CPU only writes a leaf once at
 * spawn. The same formula runs on the CPU for the player's plane only (leaf hits: tiny D01 impacts, and leaves
 * plastered on the windscreen). LOCAL coordinates; shifted on originShift.
 */

const CAP = 300;

const VERT = /* glsl */ `
attribute vec4 aP; // spawn position (local), spawn time
attribute vec4 aM; // spiral radius, spiral speed (rad/s), fall speed (m/s), ground y
attribute vec4 aS; // size (m), seed, life (s), phase
attribute vec3 aC; // colour
uniform float uTime;
uniform vec3 uWind;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uNight;
varying vec3 vCol;
varying float vAlpha;
varying vec3 vN;
varying float vDist;
mat3 rotAxis(vec3 a, float t) {
  float c = cos(t), s = sin(t), k = 1.0 - c;
  return mat3(c + a.x*a.x*k, a.y*a.x*k + a.z*s, a.z*a.x*k - a.y*s,
              a.x*a.y*k - a.z*s, c + a.y*a.y*k, a.z*a.y*k + a.x*s,
              a.x*a.z*k + a.y*s, a.y*a.z*k - a.x*s, c + a.z*a.z*k);
}
void main() {
  float t = uTime - aP.w;
  float life = aS.z;
  vAlpha = (t < 0.0 || t > life) ? 0.0 : smoothstep(0.0, 0.6, t) * (1.0 - smoothstep(life - 6.0, life, t));
  float seed = aS.y;
  // spiral fall with wind drift; on the ground it lies flat
  float fallT = max(0.0, (aP.y - aM.w) / max(aM.z, 0.1));
  float tf = min(t, fallT);
  float ang = aS.w + aM.y * tf;
  vec3 p = aP.xyz + vec3(cos(ang), 0.0, sin(ang)) * aM.x - vec3(cos(aS.w), 0.0, sin(aS.w)) * aM.x;
  p += uWind * tf * 0.6;
  p.y = max(aM.w + 0.3, aP.y - aM.z * tf - 1.5 * sin(tf * 0.9 + seed * 6.0));
  float landed = step(fallT, t);
  // tumble + flutter
  vec3 ax = normalize(vec3(sin(seed * 12.9), 0.6 + 0.4 * cos(seed * 7.3), cos(seed * 4.1)));
  float tum = (1.0 - landed) * (tf * (0.9 + seed * 1.4) + 0.6 * sin(tf * 3.1 + seed * 20.0));
  mat3 R = rotAxis(ax, tum + seed * 6.28);
  mat3 Rl = rotAxis(vec3(0.0, 1.0, 0.0), seed * 6.28);
  vec3 lp = position * aS.x;
  // curl: the leaf's sides bend up a little
  lp.y += 0.12 * aS.x * position.x * position.x;
  vec3 wpos = p + mix(R * lp, Rl * vec3(lp.x, lp.y * 0.2, lp.z), landed);
  vec3 n = mix(R * vec3(0.0, 1.0, 0.0), vec3(0.0, 1.0, 0.0), landed);
  vec4 mv = modelViewMatrix * vec4(wpos, 1.0);
  vDist = -mv.z;
  vN = n;
  vCol = aC;
  gl_Position = projectionMatrix * mv;
  if (vAlpha < 0.003) gl_Position = vec4(0.0, 0.0, -2.0, 1.0);
}`;

const FRAG = /* glsl */ `
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uNight;
uniform vec3 uFogColor;
uniform float uFogFar;
varying vec3 vCol;
varying float vAlpha;
varying vec3 vN;
varying float vDist;
void main() {
  vec3 n = normalize(vN) * (gl_FrontFacing ? 1.0 : -1.0);
  float d = max(dot(n, uSunDir), 0.0);
  float back = max(dot(-n, uSunDir), 0.0) * 0.55; // light through the leaf
  vec3 amb = mix(vec3(0.55, 0.62, 0.7), vec3(0.08, 0.09, 0.14), uNight);
  vec3 col = vCol * (amb + uSunColor * (d + back * vec3(1.1, 1.25, 0.6)) * (1.0 - 0.85 * uNight));
  float fog = clamp(vDist / max(uFogFar * 1.6, 600.0), 0.0, 0.85);
  col = mix(col, uFogColor, fog * fog);
  gl_FragColor = vec4(col, vAlpha);
  if (gl_FragColor.a < 0.02) discard;
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const LEAF_COLORS = [0x5fa83e, 0x8fc04a, 0xc8b040, 0xd88a32, 0xb8602a, 0x6ab04a, 0x9ab838];
const _c = new THREE.Color();
const _v = new THREE.Vector3();

export class LeafStorm {
  private mesh: THREE.Mesh | null = null;
  private geo: THREE.InstancedBufferGeometry | null = null;
  private mat: THREE.ShaderMaterial | null = null;
  private aP!: THREE.InstancedBufferAttribute;
  private aM!: THREE.InstancedBufferAttribute;
  private aS!: THREE.InstancedBufferAttribute;
  private aC!: THREE.InstancedBufferAttribute;
  private next = 0;
  /** Game time of the newest leaf's death (s): nothing to test / draw after it. */
  private until = -1;
  private cx = 0;
  private cy = 0;
  private cz = 0;
  private cr = 0;
  private hitT = 0;
  private splat: HTMLDivElement | null = null;
  private splatT = 0;
  private offs: (() => void)[] = [];
  /** Leaves hitting your plane this session (state). */
  hits = 0;

  constructor(private ctx: GameContext) {}

  init(): void {
    // a leaf: an elongated diamond with a midrib fold (8 triangles), unit length 1 along Z
    const P = [
      0, 0, -0.5, 0.18, 0.02, -0.25, 0.26, 0.03, 0.05, 0.16, 0.02, 0.32, 0, 0, 0.5,
      -0.16, 0.02, 0.32, -0.26, 0.03, 0.05, -0.18, 0.02, -0.25, 0, -0.03, 0,
    ];
    const I = [8, 1, 0, 8, 2, 1, 8, 3, 2, 8, 4, 3, 8, 5, 4, 8, 6, 5, 8, 7, 6, 8, 0, 7];
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
    g.setIndex(I);
    this.aP = new THREE.InstancedBufferAttribute(new Float32Array(CAP * 4), 4);
    this.aM = new THREE.InstancedBufferAttribute(new Float32Array(CAP * 4), 4);
    this.aS = new THREE.InstancedBufferAttribute(new Float32Array(CAP * 4), 4);
    this.aC = new THREE.InstancedBufferAttribute(new Float32Array(CAP * 3), 3);
    for (const a of [this.aP, this.aM, this.aS, this.aC]) a.setUsage(THREE.DynamicDrawUsage);
    // all dead at start: spawn time far in the future
    for (let i = 0; i < CAP; i++) this.aP.setW(i, 1e9);
    g.setAttribute('aP', this.aP);
    g.setAttribute('aM', this.aM);
    g.setAttribute('aS', this.aS);
    g.setAttribute('aC', this.aC);
    g.instanceCount = CAP;
    const G = GLOBAL_UNIFORMS;
    this.mat = new THREE.ShaderMaterial({
      name: 'titans.leaves',
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: true,
      side: THREE.DoubleSide,
      uniforms: { uTime: G.uTime, uWind: G.uWind, uSunDir: G.uSunDir, uSunColor: G.uSunColor, uNight: G.uNight, uFogColor: G.uFogColor, uFogFar: G.uFogFar },
    });
    const m = new THREE.Mesh(g, this.mat);
    m.name = 'titans.leaves';
    m.userData.owner = 'titans';
    m.frustumCulled = false;
    m.visible = false;
    m.renderOrder = 2;
    m.userData.noOriginShift = true;
    m.userData.warmup = true; // compiled behind the loading screen
    this.geo = g;
    this.mesh = m;
    this.ctx.engine.scene.add(m);
    this.offs.push(
      this.ctx.events.on('originShift', (e) => {
        const a = this.aP;
        for (let i = 0; i < CAP; i++) {
          a.setX(i, a.getX(i) - e.delta.x);
          a.setZ(i, a.getZ(i) - e.delta.z);
        }
        a.needsUpdate = true;
        this.cx -= e.delta.x;
        this.cz -= e.delta.z;
      }),
    );
  }

  /** Shake loose leaves around a LOCAL point: `radius` m, `k` 0..1 share of the pool. */
  burst(pos: THREE.Vector3, radius: number, k: number): number {
    if (!this.mesh) return 0;
    const ctx = this.ctx;
    const cap = ctx.quality.level === 'low' ? 120 : CAP;
    const n = Math.max(12, Math.round(cap * Math.min(1, k)));
    const now = GLOBAL_UNIFORMS.uTime.value;
    // ground under the burst: a 3×3 grid of samples, bilinear (leaves spread a few hundred metres)
    const S = radius * 1.6 + 120;
    const gy: number[] = [];
    for (let j = -1; j <= 1; j++)
      for (let i = -1; i <= 1; i++) {
        let g = pos.y - 1500;
        try {
          g = ctx.world.groundHeightAt(pos.x + i * S, pos.z + j * S);
        } catch {
          /* streaming */
        }
        gy.push(g);
      }
    const ground = (x: number, z: number) => {
      const u = Math.max(-1, Math.min(1, (x - pos.x) / S)) + 1;
      const v = Math.max(-1, Math.min(1, (z - pos.z) / S)) + 1;
      const i0 = Math.min(1, Math.floor(u)), j0 = Math.min(1, Math.floor(v));
      const fu = u - i0, fv = v - j0;
      const a = gy[j0 * 3 + i0], b = gy[j0 * 3 + i0 + 1], c = gy[(j0 + 1) * 3 + i0], d = gy[(j0 + 1) * 3 + i0 + 1];
      return (a * (1 - fu) + b * fu) * (1 - fv) + (c * (1 - fu) + d * fu) * fv;
    };
    let maxLife = 0;
    for (let k2 = 0; k2 < n; k2++) {
      const i = this.next;
      this.next = (this.next + 1) % cap;
      // inside a flattened sphere around the hit
      const a = Math.random() * Math.PI * 2;
      const r = radius * Math.sqrt(Math.random());
      const x = pos.x + Math.cos(a) * r, z = pos.z + Math.sin(a) * r;
      const y = pos.y + (Math.random() - 0.3) * radius * 0.5;
      const g = ground(x, z);
      const fall = 2.2 + Math.random() * 2.6;
      const life = Math.min(75, Math.max(25, (y - g) / fall + 18 + Math.random() * 10));
      maxLife = Math.max(maxLife, life);
      this.aP.setXYZW(i, x, y, z, now + Math.random() * 0.8);
      this.aM.setXYZW(i, 8 + Math.random() * 40, (0.25 + Math.random() * 0.6) * (Math.random() < 0.5 ? -1 : 1), fall, g);
      this.aS.setXYZW(i, 7 + Math.random() * 8, Math.random(), life, Math.random() * Math.PI * 2);
      _c.setHex(LEAF_COLORS[Math.floor(Math.random() * LEAF_COLORS.length)]);
      this.aC.setXYZ(i, _c.r, _c.g, _c.b);
    }
    for (const at of [this.aP, this.aM, this.aS, this.aC]) at.needsUpdate = true;
    this.until = Math.max(this.until, now + maxLife + 1);
    this.cx = pos.x;
    this.cy = pos.y;
    this.cz = pos.z;
    this.cr = Math.max(this.cr * 0.5, radius + 600);
    this.mesh.visible = true;
    return n;
  }

  /** Per frame: hide when everything landed and faded; leaf hits on the player's plane. */
  update(realDt: number): void {
    const mesh = this.mesh;
    if (!mesh) return;
    const now = GLOBAL_UNIFORMS.uTime.value;
    if (this.splat) {
      this.splatT -= realDt;
      if (this.splatT <= 0) {
        this.splat.remove();
        this.splat = null;
      } else this.splat.style.opacity = String(Math.min(1, this.splatT / 0.8));
    }
    if (!mesh.visible) return;
    if (now > this.until) {
      mesh.visible = false;
      return;
    }
    // leaf hits: only a flying player plane near the storm, at most every 0.15 s
    this.hitT -= realDt;
    const ctx = this.ctx;
    if (this.hitT > 0 || ctx.game.mode !== 'plane' || !ctx.planes.active) return;
    this.hitT = 0.15;
    const pp = ctx.engine.camera.position;
    const plane = (ctx.control?.active?.focus ?? pp) as THREE.Vector3;
    if (Math.abs(plane.x - this.cx) > this.cr || Math.abs(plane.z - this.cz) > this.cr) return;
    let hits = 0;
    for (let i = 0; i < CAP; i++) {
      const t0 = this.aP.getW(i);
      const t = now - t0;
      if (t < 0 || t > this.aS.getZ(i)) continue;
      this.leafPos(i, t, _v);
      const dx = _v.x - plane.x, dy = _v.y - plane.y, dz = _v.z - plane.z;
      const rr = this.aS.getX(i) + 14;
      if (dx * dx + dy * dy + dz * dz < rr * rr) hits++;
    }
    if (!hits) return;
    this.hits += hits;
    try {
      ctx.damage?.apply({ position: plane.clone(), radius: 6, impulse: 0.6 * Math.min(4, hits), kind: 'impact', source: 'titans.leaf', falloff: 'none' });
    } catch {
      /* D01 off */
    }
    this.plaster(Math.min(5, hits));
  }

  /** CPU twin of the vertex shader's centre (no flutter / tumble). */
  private leafPos(i: number, t: number, out: THREE.Vector3): THREE.Vector3 {
    const x0 = this.aP.getX(i), y0 = this.aP.getY(i), z0 = this.aP.getZ(i);
    const sr = this.aM.getX(i), sp = this.aM.getY(i), fall = this.aM.getZ(i), g = this.aM.getW(i);
    const ph = this.aS.getW(i);
    const fallT = Math.max(0, (y0 - g) / Math.max(fall, 0.1));
    const tf = Math.min(t, fallT);
    const ang = ph + sp * tf;
    const w = GLOBAL_UNIFORMS.uWind.value;
    out.set(x0 + (Math.cos(ang) - Math.cos(ph)) * sr + w.x * tf * 0.6, Math.max(g + 0.3, y0 - fall * tf), z0 + (Math.sin(ang) - Math.sin(ph)) * sr + w.z * tf * 0.6);
    return out;
  }

  /** Leaves plastered on the windscreen (a DOM overlay: no backdrop-filter, pointer-events off). */
  private plaster(n: number): void {
    if (typeof document === 'undefined') return;
    if (!this.splat) {
      const d = document.createElement('div');
      d.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:40;overflow:hidden';
      document.body.appendChild(d);
      this.splat = d;
    }
    const d = this.splat;
    for (let k = 0; k < n && d.childElementCount < 14; k++) {
      const leaf = document.createElement('div');
      const w = 120 + Math.random() * 220;
      const col = ['#4f9a3a', '#8fc04a', '#c8a040', '#d88a32', '#6ab04a'][Math.floor(Math.random() * 5)];
      leaf.style.cssText = `position:absolute;left:${Math.random() * 90}%;top:${Math.random() * 80}%;width:${w}px;height:${w * 0.55}px;` +
        `background:radial-gradient(ellipse at 40% 40%, ${col} 0%, ${col} 55%, rgba(40,70,30,0.9) 72%, transparent 74%);` +
        `border-radius:50% 0 50% 0;transform:rotate(${Math.random() * 360}deg);opacity:0.92;transition:transform 1.6s ease-in, top 1.6s ease-in`;
      d.appendChild(leaf);
      requestAnimationFrame(() => {
        leaf.style.top = `${110 + Math.random() * 20}%`;
        leaf.style.transform = `rotate(${Math.random() * 720}deg)`;
      });
    }
    this.splatT = 1.8;
    d.style.opacity = '1';
  }

  /** Live leaves (falling or lying, not yet faded). */
  get live(): number {
    const now = GLOBAL_UNIFORMS.uTime.value;
    let n = 0;
    for (let i = 0; i < CAP; i++) {
      const t = now - this.aP.getW(i);
      if (t >= 0 && t <= this.aS.getZ(i)) n++;
    }
    return n;
  }

  clear(): void {
    for (let i = 0; i < CAP; i++) this.aP.setW(i, 1e9);
    this.aP.needsUpdate = true;
    this.until = -1;
    if (this.mesh) this.mesh.visible = false;
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.splat?.remove();
    this.splat = null;
    if (this.mesh) this.mesh.removeFromParent();
    this.geo?.dispose();
    this.mat?.dispose();
    this.mesh = null;
  }
}
