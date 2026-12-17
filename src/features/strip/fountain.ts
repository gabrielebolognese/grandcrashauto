import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { LAKE } from './layout';
import { STRIP } from './config';
import type { Strip, StripPart } from './Strip';

/**
 * T5-N04 · Dancing waters: 240 jets (120 on phones) in rows across the lake = ONE instanced draw of tapered water
 * columns whose height is computed in the vertex shader from a choreography table (6 patterns of 40 s + a finale burst,
 * phased on the show clock), plus ONE Points draw of mist. The same height function runs on the CPU for the jet under
 * the player: a car on top of a jet at full height gets pushed up (≈ 1.4 g). Cars in the lake wade (drag + spray).
 * Shows: every STRIP.showEvery game minutes, on demand, or when the roulette ball lands.
 */

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _lv = new THREE.Vector3();

/** Jet height (m) for column c, row r at show time t (same as the GLSL `jetH`). */
export function jetH(c: number, r: number, t: number, nx: number, nz: number): number {
  const pat = Math.floor(t / 40) % 6;
  const lt = t % 40;
  const cx = c - (nx - 1) / 2, cz = r - (nz - 1) / 2;
  let h = 0;
  if (pat === 0) h = 22 * Math.max(0, Math.sin(lt * 2.2 - c * 0.45));
  else if (pat === 1) h = 28 * Math.max(0, Math.sin(lt * 2.8 - Math.sqrt(cx * cx + cz * cz * 2.56) * 0.7));
  else if (pat === 2) h = 40 * (((lt * 0.5 + (r % 2) * 0.5) % 1) >= 0.5 ? 1 : 0) * (0.6 + 0.4 * Math.sin(c));
  else if (pat === 3) h = (30 + 25 * Math.pow(1 - ((lt * 0.5) % 1), 3)) * (Math.abs(cz) <= 1.6 + 4 * ((lt * 0.1) % 1) ? 1 : 0);
  else if (pat === 4) {
    const s = Math.sin(c * 12.9 + r * 78.2 + Math.floor(lt * 2) * 37.7) * 43758.5;
    h = 34 * (s - Math.floor(s) >= 0.72 ? 1 : 0);
  } else {
    const d = Math.sqrt(cx * cx + cz * cz);
    h = 26 * Math.max(0, Math.sin(Math.atan2(cz, cx) * 3 + lt * 2)) * Math.min(1, Math.max(0, d / 6));
  }
  const fin = lt < 36 ? 0 : lt < 37 ? lt - 36 : lt < 39 ? 1 : 40 - lt;
  if (((c * 0.5 + r * 0.5) % 1) >= 0.5) h = Math.max(h, 55 * fin);
  return h;
}

const GLSL_JET = /* glsl */ `
uniform float uShow;
uniform float uShowT;
uniform vec2 uGrid;
attribute vec2 aJet;
float jetH(vec2 j, float t) {
  float pat = mod(floor(t / 40.0), 6.0);
  float lt = mod(t, 40.0);
  float cx = j.x - (uGrid.x - 1.0) * 0.5, cz = j.y - (uGrid.y - 1.0) * 0.5;
  float h = 0.0;
  if (pat < 0.5) h = 22.0 * max(0.0, sin(lt * 2.2 - j.x * 0.45));
  else if (pat < 1.5) h = 28.0 * max(0.0, sin(lt * 2.8 - sqrt(cx * cx + cz * cz * 2.56) * 0.7));
  else if (pat < 2.5) h = 40.0 * step(0.5, fract(lt * 0.5 + mod(j.y, 2.0) * 0.5)) * (0.6 + 0.4 * sin(j.x));
  else if (pat < 3.5) h = (30.0 + 25.0 * pow(1.0 - fract(lt * 0.5), 3.0)) * step(abs(cz), 1.6 + 4.0 * fract(lt * 0.1));
  else if (pat < 4.5) { float s = sin(j.x * 12.9 + j.y * 78.2 + floor(lt * 2.0) * 37.7) * 43758.5; h = 34.0 * step(0.72, fract(s)); }
  else { float d = sqrt(cx * cx + cz * cz); h = 26.0 * max(0.0, sin(atan(cz, cx) * 3.0 + lt * 2.0)) * clamp(d / 6.0, 0.0, 1.0); }
  float fin = clamp(lt - 36.0, 0.0, 1.0) * clamp(40.0 - lt, 0.0, 1.0);
  h = max(h, 55.0 * fin * step(0.5, fract(j.x * 0.5 + j.y * 0.5)));
  return h;
}
`;

export class Fountain implements StripPart {
  private s!: Strip;
  private mesh: THREE.InstancedMesh | null = null;
  private mist: THREE.Points | null = null;
  private readonly uShow = { value: 0 };
  private readonly uShowT = { value: 0 };
  private readonly uGrid = { value: new THREE.Vector2(LAKE.jetsX, LAKE.jetsZ) };
  private mat: THREE.MeshBasicMaterial | null = null;
  private mistMat: THREE.PointsMaterial | null = null;
  /** seconds left of the running show (0 = off) */
  private left = 0;
  private clock = 0;
  private nx: number = LAKE.jetsX;
  private nz: number = LAKE.jetsZ;
  private wadeT = 0;

  get on(): boolean {
    return this.left > 0;
  }

  *build(s: Strip): Generator<void, void, void> {
    this.s = s;
    const phone = s.ctx.quality.level === 'low';
    this.nx = phone ? 12 : LAKE.jetsX;
    this.nz = phone ? 10 : LAKE.jetsZ;
    this.uGrid.value.set(this.nx, this.nz);
    const n = this.nx * this.nz;
    // tapered open column (radius 1 → 0.35, height 1)
    const sides = phone ? 5 : 7;
    const pos: number[] = [];
    for (let i = 0; i < sides; i++) {
      const a = (i / sides) * Math.PI * 2, b = ((i + 1) / sides) * Math.PI * 2;
      const P = (r: number, y: number, t: number) => pos.push(Math.cos(t) * r, y, Math.sin(t) * r);
      P(1, 0, b);
      P(1, 0, a);
      P(0.35, 1, a);
      P(1, 0, b);
      P(0.35, 1, a);
      P(0.35, 1, b);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.computeVertexNormals();
    const aJet = new Float32Array(n * 2);
    const mesh = new THREE.InstancedMesh(g, this.material(), n);
    const m = new THREE.Matrix4();
    const lvl = s.lakeLevel;
    let k = 0;
    for (let r = 0; r < this.nz; r++)
      for (let c = 0; c < this.nx; c++) {
        const x = LAKE.x - LAKE.hx + 10 + (c / (this.nx - 1)) * (2 * LAKE.hx - 20);
        const z = LAKE.z - LAKE.hz + 8 + (r / (this.nz - 1)) * (2 * LAKE.hz - 16);
        s.rel(x, lvl, z, _p);
        m.makeScale(0.55, 1, 0.55).setPosition(_p);
        mesh.setMatrixAt(k, m);
        aJet[k * 2] = c;
        aJet[k * 2 + 1] = r;
        k++;
      }
    g.setAttribute('aJet', new THREE.InstancedBufferAttribute(aJet, 2));
    g.boundingSphere = new THREE.Sphere(s.rel(LAKE.x, lvl + 30, LAKE.z, new THREE.Vector3()), LAKE.hx + 60);
    mesh.name = 'strip-jets';
    mesh.userData.owner = 'strip';
    mesh.frustumCulled = false;
    mesh.visible = false;
    mesh.renderOrder = 2;
    s.root.add(mesh);
    s.nearObjects.push(mesh);
    this.mesh = mesh;
    yield;
    // mist
    const N = phone ? 160 : 420;
    const mp = new Float32Array(N * 3);
    const seed = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const x = LAKE.x + (Math.random() * 2 - 1) * (LAKE.hx - 6), z = LAKE.z + (Math.random() * 2 - 1) * (LAKE.hz - 6);
      s.rel(x, lvl, z, _p);
      mp[i * 3] = _p.x;
      mp[i * 3 + 1] = _p.y;
      mp[i * 3 + 2] = _p.z;
      seed[i] = Math.random();
    }
    const mg = new THREE.BufferGeometry();
    mg.setAttribute('position', new THREE.BufferAttribute(mp, 3));
    mg.setAttribute('aSeed', new THREE.BufferAttribute(seed, 1));
    mg.boundingSphere = g.boundingSphere.clone();
    const mm = new THREE.PointsMaterial({ color: 0xeaf8ff, size: 3.2, transparent: true, opacity: 0.5, depthWrite: false, sizeAttenuation: true });
    mm.name = 'strip.mist';
    mm.onBeforeCompile = (sh) => {
      sh.uniforms.uShow = this.uShow;
      sh.uniforms.uShowT = this.uShowT;
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nuniform float uShow;\nuniform float uShowT;\nattribute float aSeed;\nvarying float vA;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nfloat ph = fract(aSeed * 7.31 + uShowT * (0.05 + aSeed * 0.06));\ntransformed.y += ph * 34.0 * uShow;\ntransformed.x += sin(aSeed * 40.0 + uShowT) * 3.0;\nvA = (1.0 - ph) * uShow;');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying float vA;')
        .replace('#include <premultiplied_alpha_fragment>', 'gl_FragColor.a *= vA;\n#include <premultiplied_alpha_fragment>');
    };
    mm.customProgramCacheKey = () => 'strip.mist.v1';
    this.mistMat = mm;
    const mist = new THREE.Points(mg, mm);
    mist.name = 'strip-mist';
    mist.userData.owner = 'strip';
    mist.visible = false;
    mist.renderOrder = 3;
    s.root.add(mist);
    s.nearObjects.push(mist);
    this.mist = mist;
    // shows on a schedule: phased per strip so two strips never sync
    this.clock = (s.f.seed % 600) + 0.0;
  }

  private material(): THREE.MeshBasicMaterial {
    const m = new THREE.MeshBasicMaterial({ color: 0xe8fbff, transparent: true, opacity: 0.72, depthWrite: false });
    m.name = 'strip.jets';
    m.onBeforeCompile = (sh) => {
      sh.uniforms.uShow = this.uShow;
      sh.uniforms.uShowT = this.uShowT;
      sh.uniforms.uGrid = this.uGrid;
      sh.uniforms.uNight = GLOBAL_UNIFORMS.uNight;
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', `#include <common>\n${GLSL_JET}\nvarying float vY;\nvarying float vHue;`)
        .replace(
          '#include <begin_vertex>',
          '#include <begin_vertex>\nfloat jh = max(0.6, jetH(aJet, uShowT) * uShow);\ntransformed.y *= jh;\ntransformed.xz *= 1.0 + 0.25 * position.y * min(1.0, jh / 20.0);\nvY = position.y;\nvHue = aJet.x * 0.07 + aJet.y * 0.11;',
        );
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform float uNight;\nuniform float uShowT;\nvarying float vY;\nvarying float vHue;')
        .replace(
          '#include <opaque_fragment>',
          'vec3 hue = 0.5 + 0.5 * cos(6.2831 * (vec3(0.0, 0.33, 0.67) + vHue + uShowT * 0.05));\noutgoingLight = mix(outgoingLight, hue * 1.6, clamp(uNight, 0.0, 1.0) * 0.75) * (1.0 + clamp(uNight, 0.0, 1.0));\ndiffuseColor.a *= 1.0 - vY * 0.55;\n#include <opaque_fragment>',
        );
    };
    m.customProgramCacheKey = () => 'strip.jets.v1';
    this.mat = m;
    return m;
  }

  /** Start a show of `sec` seconds (restarts the choreography at a seeded pattern). */
  start(sec: number): string {
    if (!this.mesh) return 'error: the fountain is not built yet';
    if (this.left <= 0) this.uShowT.value = Math.floor(Math.random() * 6) * 40;
    this.left = Math.max(this.left, sec);
    return `⛲ ${this.s.name}: the dancing waters start (${this.nx * this.nz} jets, ${Math.round(sec)} s)`;
  }

  update(dt: number): void {
    const s = this.s;
    if (!s) return;
    // schedule: every showEvery game minutes (scaled game time, 1 game minute = 60 s of play)
    this.clock += dt;
    const P = Math.max(60, STRIP.showEvery * 60);
    if (this.clock >= P) {
      this.clock -= P;
      if (s.isNear) this.start(40);
    }
    if (this.left > 0) {
      this.left = Math.max(0, this.left - dt);
      this.uShowT.value += dt;
    }
    const target = this.left > 0 ? 1 : 0;
    this.uShow.value += (target - this.uShow.value) * Math.min(1, dt * 1.5);
    if (this.mistMat) this.mistMat.visible = this.uShow.value > 0.02;
  }

  /** Cars on a full jet get pushed up; cars in the lake wade. */
  fixed(dt: number): void {
    const s = this.s;
    if (!s || !s.isNear) return;
    const ctx = s.ctx;
    if (ctx.game.mode !== 'car' || !ctx.vehicle.active) return;
    const ch = ctx.vehicle.chassis;
    if (!ch) return;
    const st = ctx.vehicle.state;
    s.toStrip(st.position, _v);
    if (Math.abs(_v.x - LAKE.x) > LAKE.hx || Math.abs(_v.z - LAKE.z) > LAKE.hz) return;
    const lvl = s.lakeLevel;
    if (_v.y > lvl + 60) return;
    const m = ch.mass();
    // wading: drag + spray
    if (_v.y < lvl + 0.4) {
      const lv = ch.linvel(_lv as unknown as THREE.Vector3);
      ch.addForce({ x: -lv.x * m * 0.9, y: 0, z: -lv.z * m * 0.9 }, true);
      this.wadeT -= dt;
      if (this.wadeT <= 0 && Math.abs(st.speed) > 3) {
        this.wadeT = 0.12;
        try {
          ctx.fx.spraySheet?.(_p.set(st.position.x, s.root.position.y + lvl, st.position.z), lv as unknown as THREE.Vector3, Math.min(1, Math.abs(st.speed) / 15));
        } catch {
          /* fx */
        }
      }
    }
    if (this.uShow.value < 0.3) return;
    // the jet under the car
    const fc = ((_v.x - (LAKE.x - LAKE.hx + 10)) / (2 * LAKE.hx - 20)) * (this.nx - 1);
    const fr = ((_v.z - (LAKE.z - LAKE.hz + 8)) / (2 * LAKE.hz - 16)) * (this.nz - 1);
    const c = Math.round(fc), r = Math.round(fr);
    if (c < 0 || r < 0 || c >= this.nx || r >= this.nz) return;
    const jx = LAKE.x - LAKE.hx + 10 + (c / (this.nx - 1)) * (2 * LAKE.hx - 20);
    const jz = LAKE.z - LAKE.hz + 8 + (r / (this.nz - 1)) * (2 * LAKE.hz - 16);
    if ((jx - _v.x) ** 2 + (jz - _v.z) ** 2 > 2.4 * 2.4) return;
    const h = jetH(c, r, this.uShowT.value, this.nx, this.nz) * this.uShow.value;
    if (h < 16 || _v.y > lvl + h) return;
    ch.addForce({ x: 0, y: m * 9.81 * STRIP.jetPush * Math.min(1, h / 22), z: 0 }, true);
  }

  reset(): void {
    this.left = 0;
  }

  dispose(): void {
    this.mesh?.geometry.dispose();
    this.mat?.dispose();
    this.mist?.geometry.dispose();
    this.mistMat?.dispose();
    this.mesh?.dispose();
  }
}
