import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { FxKit } from '../../fx/kit';
import { CELL, RAMP } from '../../fx/textures';
import { warmMaterials } from '../../core/warm';
import { BQ } from './config';
import { ARCH_X, ARCH_Z, DECK_H, DECK_Z, TANK_X, archY, type Site } from './Site';

/**
 * T8-N11 · the show, no real lights: 24 moving heads (instanced additive cones on the arch, aimed per beat), 12 laser
 * fans (instanced additive quads, rays cut in the fragment, sweeping with the arp, faded by the haze), the dust ring
 * of the drop (one open cylinder rolling out over the field), and the particles through the fx kit (Z06 pools):
 * flame bars, CO2 jets, confetti. All in the site frame (children of the site root).
 */

const PALETTE = [0xff5fa2, 0x5cc8d6, 0xb8a6e8, 0xffe39a, 0x7cff6b, 0xff7a6b];
const CONF = [0xff5fa2, 0x5cc8d6, 0xffe39a, 0xb8a6e8, 0x9ee0c8, 0xfff4e0, 0xff7a6b];

const BEAM_VERT = /* glsl */ `
varying float vL;
varying float vEdge;
varying vec3 vCol;
void main() {
  vL = position.z;
  vec4 wp = modelMatrix * instanceMatrix * vec4(position, 1.0);
  vec3 n = normalize(mat3(modelMatrix * instanceMatrix) * normal);
  vec3 v = normalize(cameraPosition - wp.xyz);
  vEdge = abs(dot(n, v));
  vCol = instanceColor;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;
const BEAM_FRAG = /* glsl */ `
uniform float uK;
varying float vL;
varying float vEdge;
varying vec3 vCol;
void main() {
  float a = pow(1.0 - vL, 1.6) * pow(vEdge, 1.5) * uK;
  gl_FragColor = vec4(vCol * a, 1.0);
}
`;
const LASER_VERT = /* glsl */ `
varying vec2 vUv;
varying vec3 vCol;
void main() {
  vUv = uv;
  vCol = instanceColor;
  gl_Position = projectionMatrix * viewMatrix * modelMatrix * instanceMatrix * vec4(position, 1.0);
}
`;
const LASER_FRAG = /* glsl */ `
uniform float uK;
uniform float uRays;
varying vec2 vUv;
varying vec3 vCol;
void main() {
  float r = fract(vUv.x * uRays);
  float line = 1.0 - smoothstep(0.0, 0.07, abs(r - 0.5));
  float a = line * pow(1.0 - vUv.y, 1.3) * uK;
  gl_FragColor = vec4(vCol * a, 1.0);
}
`;
const RING_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;
const RING_FRAG = /* glsl */ `
uniform float uA;
uniform vec3 uCol;
uniform float uT;
varying vec2 vUv;
void main() {
  float n = sin(vUv.x * 180.0 + uT * 3.0) * 0.5 + sin(vUv.x * 77.0 - uT * 2.0) * 0.5;
  float top = 1.0 - smoothstep(0.35 + 0.25 * n, 1.0, vUv.y);
  float a = top * uA * (0.6 + 0.4 * n);
  gl_FragColor = vec4(uCol, a);
}
`;

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _d = new THREE.Vector3();
const _w = new THREE.Vector3();
const _Z = new THREE.Vector3(0, 0, 1);
const _c = new THREE.Color();
const _UP = new THREE.Vector3(0, 1, 0);
const _bx = new THREE.Vector3();
const _by = new THREE.Vector3();
const _mb = new THREE.Matrix4();

/**
 * T8-N11-b · local +Z → d with local +Y kept as close to world up as possible (no roll). setFromUnitVectors is the
 * shortest arc: for d near −Z its axis swings with d, so a flat laser fan rolled through vertical as the sweep crossed 0.
 */
function aimUpright(d: THREE.Vector3, out: THREE.Quaternion): THREE.Quaternion {
  _bx.crossVectors(_UP, d);
  if (_bx.lengthSq() < 1e-6) return out.setFromUnitVectors(_Z, d);
  _bx.normalize();
  _by.crossVectors(d, _bx);
  return out.setFromRotationMatrix(_mb.makeBasis(_bx, _by, d));
}

/** Session cache of the show's materials (compiled once). */
let mats: { beam: THREE.ShaderMaterial; laser: THREE.ShaderMaterial; ring: THREE.ShaderMaterial } | null = null;

export class Show {
  readonly beams: THREE.InstancedMesh;
  readonly lasers: THREE.InstancedMesh;
  readonly ring: THREE.Mesh;
  private beamMat: THREE.ShaderMaterial;
  private laserMat: THREE.ShaderMaterial;
  private ringMat: THREE.ShaderMaterial;
  private geos: THREE.BufferGeometry[] = [];
  private readonly nB: number;
  private readonly nL: number;
  private readonly bx: Float32Array;
  private readonly by: Float32Array;
  private ringR = -1;
  private ringA = 0;
  private ringSpeed = 340;
  private ringMax = 300;
  /** Confetti still to emit (spread over frames). */
  private confLeft = 0;
  private confT = 0;
  /** Flames active until (feature time), CO2 bursts queued. */
  private flameUntil = -1;
  private flameT = 0;
  private co2Left = 0;
  /** Live tank mask (destroyed tanks don't fire). */
  tankLive = 0xff;
  /** Live tower count → lasers / beams dim when the stage dies. */
  power = 1;
  /** 0..1: the LED wall strobe (Screen reads it). */
  strobe = 0;
  flames = 0;
  co2 = 0;
  confetti = 0;

  constructor(private readonly ctx: GameContext, private readonly site: Site) {
    const mobile = ctx.quality.isMobile;
    this.nB = mobile ? 12 : BQ.beams;
    this.nL = mobile ? 6 : BQ.lasers;
    // beams: a unit cone along +Z (apex at the origin, radius 1 at z = 1), open
    const cone = new THREE.CylinderGeometry(1, 0.03, 1, 10, 1, true);
    cone.rotateX(Math.PI / 2);
    cone.translate(0, 0, 0.5);
    this.geos.push(cone);
    const fresh = !mats;
    this.beamMat = mats?.beam ?? new THREE.ShaderMaterial({
      uniforms: { uK: { value: 0.6 } }, vertexShader: BEAM_VERT, fragmentShader: BEAM_FRAG,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
    });
    this.beamMat.name = 'bassquake-beam';
    this.beams = new THREE.InstancedMesh(cone, this.beamMat, this.nB);
    this.beams.name = 'bassquake.beams';
    this.bx = new Float32Array(this.nB);
    this.by = new Float32Array(this.nB);
    for (let i = 0; i < this.nB; i++) {
      const x = -ARCH_X + 4 + ((ARCH_X * 2 - 8) * (i + 0.5)) / this.nB;
      this.bx[i] = x;
      this.by[i] = archY(x) - 1.2;
      this.beams.setColorAt(i, _c.setHex(PALETTE[i % PALETTE.length]));
    }
    // lasers: a fan along +Z in the XZ plane, ±0.5 rad, length 1 (uv.x across, uv.y along)
    const fan = new THREE.BufferGeometry();
    const P: number[] = [], U: number[] = [];
    const N = 16;
    for (let k = 0; k < N; k++) {
      const a0 = -0.5 + k / N, a1 = -0.5 + (k + 1) / N;
      P.push(0, 0, 0, Math.sin(a0), 0, Math.cos(a0), Math.sin(a1), 0, Math.cos(a1));
      U.push(k / N + 0.5 / N, 0, k / N, 1, (k + 1) / N, 1);
    }
    fan.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
    fan.setAttribute('uv', new THREE.Float32BufferAttribute(U, 2));
    fan.setAttribute('normal', new THREE.Float32BufferAttribute(new Array(P.length).fill(0).map((_, i) => (i % 3 === 1 ? 1 : 0)), 3));
    this.geos.push(fan);
    this.laserMat = mats?.laser ?? new THREE.ShaderMaterial({
      uniforms: { uK: { value: 0 }, uRays: { value: 9 } }, vertexShader: LASER_VERT, fragmentShader: LASER_FRAG,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
    });
    this.laserMat.name = 'bassquake-laser';
    this.lasers = new THREE.InstancedMesh(fan, this.laserMat, this.nL);
    this.lasers.name = 'bassquake.lasers';
    const LC = [0x39ff7a, 0x3fd8ff, 0xff3fd2];
    for (let i = 0; i < this.nL; i++) this.lasers.setColorAt(i, _c.setHex(LC[i % LC.length]));
    // the dust ring: an open cylinder of radius 1, height 1
    const cyl = new THREE.CylinderGeometry(1, 1, 1, 96, 1, true);
    cyl.translate(0, 0.5, 0);
    this.geos.push(cyl);
    this.ringMat = mats?.ring ?? new THREE.ShaderMaterial({
      uniforms: { uA: { value: 0 }, uCol: { value: new THREE.Color(0xd8c8a8) }, uT: { value: 0 } },
      vertexShader: RING_VERT, fragmentShader: RING_FRAG, transparent: true, depthWrite: false, side: THREE.DoubleSide,
    });
    this.ringMat.name = 'bassquake-ring';
    this.ring = new THREE.Mesh(cyl, this.ringMat);
    this.ring.name = 'bassquake.ring';
    this.ring.visible = false;
    this.ring.frustumCulled = false;
    for (const m of [this.beams, this.lasers]) {
      m.frustumCulled = false;
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      m.renderOrder = 5;
      site.root.add(m);
    }
    site.root.add(this.ring);
    mats = { beam: this.beamMat, laser: this.laserMat, ring: this.ringMat };
    if (fresh) try {
      warmMaterials(ctx, [
        { material: this.beamMat, instanced: 'color', geometry: cone },
        { material: this.laserMat, instanced: 'color', geometry: fan },
        { material: this.ringMat, geometry: cyl },
      ]);
    } catch {
      /* best effort */
    }
  }

  private kit(): FxKit | null {
    return (this.ctx.fx as unknown as { particleKit?: FxKit | null }).particleKit ?? null;
  }

  // ─────────────────────────────── cues ───────────────────────────────

  /** The drop: ring + flames + CO2 + confetti. vol 1..11 (the ring's reach). */
  drop(vol: number): void {
    this.ringR = 40;
    this.ringA = 0.55 + 0.04 * vol;
    this.ringMax = 220 + vol * 12;
    this.ringSpeed = 340;
    this.ring.visible = true;
    this.pyro(1.2);
    this.co2Left = 3;
    this.confLeft += this.ctx.quality.isMobile ? BQ.confettiPhone : BQ.confetti;
  }

  /** Flame bars now for `s` seconds. */
  pyro(s: number): void {
    this.flameUntil = Math.max(this.flameUntil, this.t + s);
    this.flames++;
    const ctx = this.ctx;
    this.site.toWorld(0, DECK_H + 4, DECK_Z, _w);
    try {
      ctx.fx.flash?.(_w.x, _w.y, _w.z, 30, 3, 90);
    } catch {
      /* optional */
    }
  }

  /** One CO2 blast (the build's last bar). */
  co2Blast(): void {
    this.co2Left = Math.max(this.co2Left, 1);
  }

  private t = 0;

  // ─────────────────────────────── per frame ───────────────────────────────

  /**
   * beat = the visual beat (fractional), phase energy 0..1, mode: 0 groove · 1 build · 2 silence · 3 drop · 4 stopped.
   * dt = game seconds.
   */
  update(dt: number, beat: number, energy: number, mode: number, buildK: number): void {
    this.t += dt;
    const pw = this.power;
    // ── moving heads ──
    const on = mode === 2 || mode === 4 ? 0 : mode === 3 ? 1 : mode === 1 ? 0.5 + 0.5 * buildK : 0.45;
    this.beamMat.uniforms.uK.value = on * pw * (mode === 3 ? 0.75 + 0.25 * Math.abs(Math.sin(beat * Math.PI)) : 0.55);
    const speed = mode === 3 ? 1 : mode === 1 ? 0.35 + buildK * 0.6 : 0.25;
    const bar = Math.floor(beat / 4);
    for (let i = 0; i < this.nB; i++) {
      const ph = beat * speed * Math.PI * 0.5 + i * 0.7;
      let pan: number, tilt: number;
      if (mode === 1 && buildK > 0.6) {
        // converge on the DJ, tightening
        pan = -this.bx[i] / 60 + Math.sin(ph * 2) * 0.05;
        tilt = 0.25 + Math.sin(ph) * 0.05;
      } else if ((bar & 1) === 0) {
        pan = Math.sin(ph) * 0.8;
        tilt = 0.55 + Math.sin(ph * 1.3 + i) * 0.35;
      } else {
        pan = Math.sin(ph + (i & 1) * Math.PI) * 0.6;
        tilt = 0.9 + Math.cos(ph) * 0.4;
      }
      // direction: toward the crowd (−z), down by tilt, sideways by pan
      _d.set(Math.sin(pan), -Math.sin(tilt) * 0.9 + 0.25, -Math.cos(pan)).normalize();
      aimUpright(_d, _q);
      const L = 75, R = 2.2 + (mode === 3 ? 1.4 : 0);
      _m.compose(_p.set(this.bx[i], this.by[i], ARCH_Z - 0.5), _q, _s.set(R, R, L));
      this.beams.setMatrixAt(i, _m);
      if ((bar & 3) === 0 && mode === 3) this.beams.setColorAt(i, _c.setHex(PALETTE[(i + bar) % PALETTE.length]));
    }
    this.beams.instanceMatrix.needsUpdate = true;
    if (this.beams.instanceColor) this.beams.instanceColor.needsUpdate = true;
    this.beams.visible = this.beamMat.uniforms.uK.value > 0.01;
    // ── lasers: sweep with the arp (16ths in the drop) ──
    const lk = mode === 3 ? 0.9 : mode === 1 ? buildK * 0.7 : mode === 0 ? 0.25 : 0;
    this.laserMat.uniforms.uK.value = lk * pw;
    this.lasers.visible = lk * pw > 0.01;
    for (let i = 0; i < this.nL; i++) {
      const x = -30 + (60 * (i + 0.5)) / this.nL;
      const sweep = Math.sin(beat * Math.PI * (mode === 3 ? 1 : 0.25) + i * 0.9);
      const tilt = -0.03 + 0.08 * Math.sin(beat * Math.PI * 0.5 + i) + (mode === 3 ? 0.04 * sweep : 0);
      _d.set(sweep * 0.5, tilt, -1).normalize();
      aimUpright(_d, _q);
      _m.compose(_p.set(x, DECK_H + 0.6, DECK_Z - 0.3), _q, _s.set(160, 1, 160));
      this.lasers.setMatrixAt(i, _m);
    }
    this.lasers.instanceMatrix.needsUpdate = true;
    // ── strobe on the LED wall: 16ths in the first 2 bars of the drop ──
    this.strobe = mode === 3 && energy > 0.95 ? (Math.floor(beat * 4) & 1 ? 1 : 0) : 0;
    // ── the dust ring ──
    if (this.ringR >= 0) {
      this.ringR += this.ringSpeed * dt;
      const k = this.ringR / this.ringMax;
      if (k >= 1) {
        this.ringR = -1;
        this.ring.visible = false;
      } else {
        this.ring.scale.set(this.ringR, 3 + 9 * k, this.ringR);
        this.ring.position.set(0, -0.5, DECK_Z - 4);
        this.ringMat.uniforms.uA.value = this.ringA * (1 - k) * (1 - k);
        this.ringMat.uniforms.uT.value = this.t;
      }
    }
    this.emitParticles(dt);
  }

  private emitParticles(dt: number): void {
    const kit = this.kit();
    if (!kit) return;
    const now = kit.time;
    const s = kit.s;
    const S = this.site;
    const q = kit.q;
    // flame bars: 8 nozzles on the tanks, 30 Hz bursts while live
    if (this.t < this.flameUntil) {
      this.flameT -= dt;
      if (this.flameT <= 0) {
        this.flameT = 1 / 30;
        for (let k = 0; k < TANK_X.length; k++) {
          if (!(this.tankLive & (1 << k))) continue;
          S.toWorld(TANK_X[k], DECK_H + 1.5, DECK_Z + 0.8, _w);
          for (let n = 0; n < Math.max(1, Math.round(3 * q)); n++) {
            s.reset();
            s.pos(_w);
            S.dirToWorld((Math.random() - 0.5) * 1.5, (Math.random() - 0.5) * 1.5, _d, 14 + Math.random() * 6);
            s.vx = _d.x;
            s.vy = _d.y;
            s.vz = _d.z;
            s.air(1.2, kit.wind, 3);
            s.life = 0.55 + Math.random() * 0.25;
            s.size0 = 1.0;
            s.size1 = 2.6;
            s.rot = Math.random() * 6.28;
            s.spin = (Math.random() - 0.5) * 3;
            s.cell = Math.random() < 0.5 ? CELL.FLAME_A : CELL.FLAME_B;
            s.ramp = RAMP.FLAME;
            s.heat = 1;
            s.tint(1, 1, 1, 1);
            kit.glow.emit(s, now);
          }
        }
      }
    }
    // CO2 jets: white plumes from 6 cannons on the deck lip
    if (this.co2Left > 0) {
      this.co2Left -= dt * 3;
      this.co2++;
      for (let k = 0; k < 6; k++) {
        const x = (k - 2.5) * 9;
        S.toWorld(x, DECK_H + 0.8, DECK_Z + 0.4, _w);
        for (let n = 0; n < Math.max(1, Math.round(4 * q)); n++) {
          s.reset();
          s.pos(_w);
          S.dirToWorld((Math.random() - 0.5) * 3, -2 - Math.random() * 3, _d, 22 + Math.random() * 8);
          s.vx = _d.x;
          s.vy = _d.y;
          s.vz = _d.z;
          s.air(2.4, kit.wind, 0.5);
          s.life = 1.3 + Math.random() * 0.6;
          s.size0 = 0.8;
          s.size1 = 5.5;
          s.rot = Math.random() * 6.28;
          s.spin = (Math.random() - 0.5) * 0.6;
          s.cell = CELL.BILLOW;
          s.ramp = RAMP.STEAM;
          s.heat = 0;
          s.tint(1, 1, 1, 0.75);
          kit.main.emit(s, now);
        }
      }
    }
    // confetti: up from cannons on both wings, out over the crowd, fluttering down for ~6 s
    if (this.confLeft > 0) {
      const n = Math.min(this.confLeft, 500);
      this.confLeft -= n;
      this.confetti += n;
      for (let k = 0; k < n; k++) {
        const side = k & 1 ? 1 : -1;
        S.toWorld(side * (ARCH_X - 2), DECK_H + 1, DECK_Z - 1, _w);
        s.reset();
        s.pos(_w);
        S.dirToWorld(-side * (2 + Math.random() * 10), -(6 + Math.random() * 24), _d, 16 + Math.random() * 18);
        s.vx = _d.x;
        s.vy = _d.y;
        s.vz = _d.z;
        s.air(0.9, kit.wind, -2.2);
        s.life = 5.5 + Math.random() * 3;
        s.size0 = s.size1 = 0.18 + Math.random() * 0.14;
        s.rot = Math.random() * 6.28;
        s.spin = (Math.random() - 0.5) * 16;
        s.cell = Math.random() < 0.5 ? CELL.CHIP : CELL.LEAF;
        s.ramp = RAMP.SOLID;
        s.heat = 0;
        _c.setHex(CONF[(Math.random() * CONF.length) | 0]);
        s.tint(_c.r, _c.g, _c.b, 1);
        s.floor = this.site.y0 - 1;
        kit.main.emit(s, now);
      }
    }
  }

  clear(): void {
    this.ringR = -1;
    this.ring.visible = false;
    this.confLeft = 0;
    this.co2Left = 0;
    this.flameUntil = -1;
  }

  dispose(): void {
    for (const m of [this.beams, this.lasers]) {
      m.removeFromParent();
      m.dispose();
    }
    this.ring.removeFromParent();
    for (const g of this.geos) g.dispose();
    // materials stay for the session (cache)
  }
}
