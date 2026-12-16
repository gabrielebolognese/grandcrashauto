import * as THREE from 'three';
import { CONFIG } from '../../config';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { BECOME } from './config';

/**
 * G03 · The swap moment: a light burst at the swap point (fx.flash pool), a pastel shimmer shell that blooms out of
 * the thing you left and dissolves (2 pooled meshes, one shared program, additive fresnel), and a whoomp + glassy
 * chime through the game's own AudioContext (sfx bus; silent while audio is locked). Real time (a swap inside the
 * quick list's bullet time still blooms at full speed). Top-level scene children: core shifts them with the origin.
 */

const VERT = /* glsl */ `
varying vec3 vN;
varying vec3 vV;
varying vec3 vP;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vN = normalize(mat3(modelMatrix) * normal);
  vV = normalize(cameraPosition - wp.xyz);
  vP = position;
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;

const FRAG = /* glsl */ `
uniform float uK;     // 0..1 life
uniform vec3 uA;
uniform vec3 uB;
varying vec3 vN;
varying vec3 vV;
varying vec3 vP;
void main() {
  float f = 1.0 - abs(dot(normalize(vN), normalize(vV)));
  float rim = pow(f, 2.2);
  // thin bright bands sweeping up the shell (the "shimmer")
  float band = 0.5 + 0.5 * sin(vP.y * 9.0 - uK * 26.0);
  float fade = (1.0 - uK) * (1.0 - uK);
  vec3 col = mix(uA, uB, clamp(vP.y * 0.5 + 0.5, 0.0, 1.0));
  float a = (rim * 0.95 + band * rim * 0.6 + 0.05) * fade;
  gl_FragColor = vec4(col * a * 1.6, a);
}`;

interface Shell {
  mesh: THREE.Mesh;
  mat: THREE.ShaderMaterial;
  t: number;
  life: number;
  r0: number;
  r1: number;
}

interface AudioInternals {
  ac?: AudioContext | null;
  mixer?: { buses?: { sfx?: { input?: AudioNode } } } | null;
}

export class SwapFx {
  private readonly shells: Shell[] = [];
  private geo: THREE.SphereGeometry | null = null;
  private noise: AudioBuffer | null = null;
  private next = 0;

  constructor(private readonly ctx: GameContext) {}

  init(): void {
    const geo = (this.geo = new THREE.SphereGeometry(1, 28, 18));
    const mats: THREE.ShaderMaterial[] = [];
    for (let i = 0; i < 2; i++) {
      const mat = new THREE.ShaderMaterial({
        vertexShader: VERT,
        fragmentShader: FRAG,
        uniforms: { uK: { value: 0 }, uA: { value: new THREE.Color('#9ee0c8') }, uB: { value: new THREE.Color('#b8a6e8') } },
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: THREE.DoubleSide,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.name = 'become.shell';
      mesh.visible = false;
      mesh.frustumCulled = false;
      mesh.renderOrder = 5;
      mesh.userData.perfOwner = 'become';
      this.ctx.engine.scene.add(mesh);
      this.shells.push({ mesh, mat, t: 0, life: 0, r0: 0, r1: 0 });
      mats.push(mat);
    }
    // the shell appears long after boot: compile it now (one program for both)
    warmMaterials(this.ctx, [{ material: mats[0], geometry: geo }]);
  }

  /** The swap moment at `at` (LOCAL): `size` ≈ the radius of what you left (m). */
  play(at: THREE.Vector3, size: number, accent?: string): void {
    const ctx = this.ctx;
    const B = BECOME;
    ctx.fx.flash?.(at.x, at.y + 0.5, at.z, B.flashPeak, B.flashDecay, B.flashRange);
    const s = this.shells[this.next];
    this.next = (this.next + 1) % this.shells.length;
    if (s) {
      s.t = 0;
      s.life = Math.max(0.1, B.shellS);
      s.r0 = Math.max(0.6, size * 0.45);
      s.r1 = Math.max(s.r0 + 1, Math.max(size, 2) * (B.shellRadius / 4));
      s.mesh.position.copy(at);
      s.mesh.scale.setScalar(s.r0);
      s.mesh.visible = true;
      s.mat.uniforms.uK.value = 0;
      (s.mat.uniforms.uA.value as THREE.Color).set(accent ?? '#9ee0c8');
    }
    if (B.sound) this.sound();
  }

  /** Real seconds. */
  update(realDt: number): void {
    for (const s of this.shells) {
      if (!s.mesh.visible) continue;
      s.t += realDt;
      const k = s.t / s.life;
      if (k >= 1) {
        s.mesh.visible = false;
        continue;
      }
      const e = 1 - (1 - k) * (1 - k) * (1 - k); // ease-out cubic
      s.mesh.scale.setScalar(s.r0 + (s.r1 - s.r0) * e);
      s.mat.uniforms.uK.value = k;
    }
  }

  clear(): void {
    for (const s of this.shells) s.mesh.visible = false;
  }

  dispose(): void {
    for (const s of this.shells) {
      s.mesh.removeFromParent();
      s.mat.dispose();
    }
    this.shells.length = 0;
    this.geo?.dispose();
    this.geo = null;
  }

  // ─────────────────────────────── sound ───────────────────────────────
  private out(): { ac: AudioContext; dest: AudioNode } | null {
    const a = this.ctx.audio as unknown as AudioInternals;
    const ac = a?.ac;
    const dest = a?.mixer?.buses?.sfx?.input;
    if (!ac || !dest || ac.state !== 'running') return null;
    return { ac, dest };
  }

  private noiseBuf(ac: AudioContext): AudioBuffer {
    if (this.noise && this.noise.sampleRate === ac.sampleRate) return this.noise;
    const len = Math.floor(ac.sampleRate * 0.8);
    const b = ac.createBuffer(1, len, ac.sampleRate);
    const d = b.getChannelData(0);
    let seed = 31337;
    for (let i = 0; i < len; i++) {
      seed = (seed * 16807) % 2147483647;
      d[i] = (seed / 2147483647) * 2 - 1;
    }
    this.noise = b;
    return b;
  }

  /** Whoomp (noise swept up + a sub punch) and a two-note glassy chime: "something else now". */
  private sound(): void {
    if (CONFIG.features.cinesound && (CONFIG.features.cinesound as { become?: boolean }).become) return; // F11 owns it
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.005;
    const src = ac.createBufferSource();
    src.buffer = this.noiseBuf(ac);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 1.4;
    bp.frequency.setValueAtTime(240, t);
    bp.frequency.exponentialRampToValueAtTime(3200, t + 0.22);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.34, t + 0.05);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.38);
    src.connect(bp).connect(g).connect(dest);
    src.start(t);
    src.stop(t + 0.42);
    const sub = ac.createOscillator();
    sub.type = 'sine';
    sub.frequency.setValueAtTime(55, t);
    sub.frequency.exponentialRampToValueAtTime(150, t + 0.16);
    const sg = ac.createGain();
    sg.gain.setValueAtTime(0.0001, t);
    sg.gain.exponentialRampToValueAtTime(0.5, t + 0.03);
    sg.gain.exponentialRampToValueAtTime(0.0001, t + 0.3);
    sub.connect(sg).connect(dest);
    sub.start(t);
    sub.stop(t + 0.32);
    for (const [f, d] of [[1318.5, 0.06], [1975.5, 0.13]] as const) {
      const c = ac.createOscillator();
      c.type = 'triangle';
      c.frequency.setValueAtTime(f, t + d);
      const cg = ac.createGain();
      cg.gain.setValueAtTime(0.0001, t + d);
      cg.gain.exponentialRampToValueAtTime(0.11, t + d + 0.01);
      cg.gain.exponentialRampToValueAtTime(0.0001, t + d + 0.42);
      c.connect(cg).connect(dest);
      c.start(t + d);
      c.stop(t + d + 0.45);
    }
  }
}
