import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';

/**
 * B12 · the trampoline's feel: glowing ripple rings racing out over the cap from the contact point (ONE instanced
 * draw, ≤ 6 live, additive, pink by day → cyan at night) and a synthesized BOING (a sine sweeping up with a wobbly
 * vibrato over a soft low thump) through the game's AudioContext + sfx bus, pitched up hop after hop.
 */

const MAX = 6;
const LIFE = 0.9;
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();

const VERT = /* glsl */ `
attribute vec2 aRip;
varying float vT;
varying float vR;
varying float vK;
void main() {
  vT = aRip.x;
  vK = aRip.y;
  vR = length(position.xz);
  gl_Position = projectionMatrix * viewMatrix * modelMatrix * instanceMatrix * vec4(position, 1.0);
}`;

const FRAG = /* glsl */ `
uniform float uNight;
varying float vT;
varying float vR;
varying float vK;
void main() {
  // two rings: the leading one (rim of the geometry) and an echo inside it
  float lead = smoothstep(0.7, 0.98, vR) * (1.0 - smoothstep(0.98, 1.0, vR));
  float echo = smoothstep(0.45, 0.6, vR) * (1.0 - smoothstep(0.6, 0.72, vR)) * 0.55;
  float a = (lead + echo) * (1.0 - vT) * (1.0 - vT) * vK;
  if (a < 0.004) discard;
  vec3 day = vec3(1.0, 0.62, 0.86);
  vec3 night = vec3(0.48, 0.95, 1.0);
  gl_FragColor = vec4(mix(day, night, uNight) * (1.2 + uNight), a);
}`;

interface Ripple {
  ax: number;
  y: number;
  az: number;
  R: number;
  age: number;
  k: number;
}

interface AudioInternals {
  ac?: AudioContext | null;
  mixer?: { buses?: { sfx?: { input?: AudioNode } } } | null;
}

export class Boing {
  readonly list: Ripple[] = [];
  mesh: THREE.InstancedMesh | null = null;
  material: THREE.ShaderMaterial | null = null;
  private attr: THREE.InstancedBufferAttribute | null = null;

  constructor(private ctx: GameContext) {}

  build(): void {
    if (this.mesh) return;
    const geo = new THREE.RingGeometry(0.4, 1, 40, 1);
    geo.rotateX(-Math.PI / 2);
    this.attr = new THREE.InstancedBufferAttribute(new Float32Array(MAX * 2), 2);
    this.attr.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aRip', this.attr);
    this.material = new THREE.ShaderMaterial({
      vertexShader: VERT,
      fragmentShader: FRAG,
      uniforms: { uNight: GLOBAL_UNIFORMS.uNight },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -4,
      polygonOffsetUnits: -4,
    });
    const mesh = new THREE.InstancedMesh(geo, this.material, MAX);
    mesh.count = 0;
    mesh.frustumCulled = false;
    mesh.renderOrder = 5;
    mesh.userData.owner = 'mushrooms';
    mesh.userData.noOriginShift = true;
    this.mesh = mesh;
    this.ctx.engine.scene.add(mesh);
  }

  /** A bounce at a LOCAL point: ripples (radius by speed) + the sound. */
  hit(x: number, y: number, z: number, speed: number, hop: number): void {
    const o = this.ctx.origin.offset;
    const R = 10 + speed * 0.55;
    if (this.list.length >= MAX) this.list.shift();
    this.list.push({ ax: x + o.x, y: y + 0.6, az: z + o.z, R, age: 0, k: 1 });
    if (speed > 25) {
      if (this.list.length >= MAX) this.list.shift();
      this.list.push({ ax: x + o.x, y: y + 0.6, az: z + o.z, R: R * 1.8, age: -0.18, k: 0.7 });
    }
    this.sound(speed, hop);
  }

  update(realDt: number): void {
    const mesh = this.mesh;
    if (!mesh || !this.attr) return;
    if (!this.list.length) {
      mesh.count = 0;
      return;
    }
    const o = this.ctx.origin.offset;
    let n = 0;
    for (let i = this.list.length - 1; i >= 0; i--) if ((this.list[i].age += realDt) > LIFE) this.list.splice(i, 1);
    for (const r of this.list) {
      if (r.age < 0) continue;
      const t = r.age / LIFE;
      const e = 1 - (1 - t) * (1 - t) * (1 - t);
      const rad = Math.max(0.5, r.R * e);
      _p.set(r.ax - o.x, r.y, r.az - o.z);
      _s.set(rad, 1, rad);
      _m.compose(_p, _q, _s);
      mesh.setMatrixAt(n, _m);
      this.attr.setXY(n, t, r.k);
      n++;
    }
    mesh.count = n;
    if (n) {
      mesh.instanceMatrix.needsUpdate = true;
      this.attr.needsUpdate = true;
    }
  }

  private sound(speed: number, hop: number): void {
    const a = this.ctx.audio as unknown as AudioInternals;
    const ac = a?.ac;
    const dest = a?.mixer?.buses?.sfx?.input;
    if (!ac || !dest || ac.state !== 'running') return;
    try {
      const t = ac.currentTime;
      const pitch = Math.pow(1.07, Math.min(10, hop));
      const vol = Math.min(0.55, 0.22 + speed / 120);
      // the boing: a sine sweeping up with a fading wobble
      const osc = ac.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(140 * pitch, t);
      osc.frequency.exponentialRampToValueAtTime(420 * pitch, t + 0.16);
      osc.frequency.exponentialRampToValueAtTime(300 * pitch, t + 0.55);
      const lfo = ac.createOscillator();
      lfo.frequency.setValueAtTime(16, t);
      lfo.frequency.linearRampToValueAtTime(9, t + 0.55);
      const lg = ac.createGain();
      lg.gain.setValueAtTime(40 * pitch, t);
      lg.gain.exponentialRampToValueAtTime(2, t + 0.55);
      lfo.connect(lg).connect(osc.frequency);
      const g = ac.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(vol, t + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.6);
      osc.connect(g).connect(dest);
      // the thump under it (the cap's flesh giving way)
      const th = ac.createOscillator();
      th.type = 'sine';
      th.frequency.setValueAtTime(90, t);
      th.frequency.exponentialRampToValueAtTime(38, t + 0.2);
      const tg = ac.createGain();
      tg.gain.setValueAtTime(0.0001, t);
      tg.gain.exponentialRampToValueAtTime(vol * 1.3, t + 0.01);
      tg.gain.exponentialRampToValueAtTime(0.0001, t + 0.28);
      th.connect(tg).connect(dest);
      osc.start(t);
      lfo.start(t);
      th.start(t);
      osc.stop(t + 0.62);
      lfo.stop(t + 0.62);
      th.stop(t + 0.3);
      osc.onended = () => {
        osc.disconnect();
        lfo.disconnect();
        lg.disconnect();
        g.disconnect();
        th.disconnect();
        tg.disconnect();
      };
    } catch {
      /* audio is optional */
    }
  }

  clear(): void {
    this.list.length = 0;
    if (this.mesh) this.mesh.count = 0;
  }

  dispose(): void {
    this.clear();
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.geometry.dispose();
      this.mesh.dispose();
    }
    this.material?.dispose();
    this.mesh = null;
    this.material = null;
  }
}
