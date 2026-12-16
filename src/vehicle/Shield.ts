import * as THREE from 'three';
import { CONFIG } from '../config';
import { clamp, smoothstep } from '../core/math';
import { warmMaterials } from '../core/warm';
import type { CarVisual, GameContext } from '../game/contracts';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../game/registry';
import type { Spawn } from '../fx/ParticlePool';
import { CELL, RAMP } from '../fx/textures';

declare module '../core/events' {
  interface GameEvents {
    /**
     * Player-car invincibility (`vehicle.invincible(s)`, src/vehicle/Shield.ts): 'on' = it came up or was extended
     * (`seconds` left), 'off' = it ran out / was ended, 'absorb' = a hit bounced off (`what` = blast | landing | contact
     * | tyre, `position` = where it struck the bubble, LOCAL).
     */
    'vehicle.invincible': { phase: 'on' | 'off' | 'absorb'; seconds: number; what?: string; position?: THREE.Vector3 };
  }
}

/** The fx particle kit (src/fx `Fx`, T8's): duck-typed, optional (0 extra draw calls: the shared GPU pools). */
interface FxKitLike {
  s?: Spawn;
  glow?: { emit(s: Spawn, now: number): void };
  time?: number;
  flash?(x: number, y: number, z: number, peak: number, decay: number, distance: number, delay?: number, r?: number, g?: number, b?: number): void;
}

interface AudioInternals {
  ac?: AudioContext | null;
  mixer?: { buses?: { sfx?: { input?: AudioNode } } } | null;
}

const DOWN = new THREE.Vector3(0, -1, 0);
const _d = new THREE.Vector3();
const _w = new THREE.Vector3();
const _n = new THREE.Vector3();
const _r = new THREE.Vector3();
const _evPos = new THREE.Vector3();
/** Glassy partials of the ping: [start Hz, end Hz, gain, seconds]. */
const PING: readonly (readonly [number, number, number, number])[] = [
  [1480, 1180, 0.5, 0.42],
  [2230, 1650, 0.28, 0.3],
  [740, 520, 0.35, 0.55],
];

/** Deterministic 0..1 hash of an integer (the flicker before the bubble drops). */
function h01(i: number): number {
  let h = Math.imul(i | 0, 374761393) ^ 0x5bd1e995;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

const VERT = /* glsl */ `
varying vec3 vObj;
varying vec3 vN;
varying vec3 vV;
void main() {
  vObj = position;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vV = mv.xyz;
  vN = normalMatrix * normal;
  gl_Position = projectionMatrix * mv;
}
`;

const FRAG = /* glsl */ `
uniform float uAlpha;
uniform float uGain;
uniform float uTime;
uniform vec3 uColor;
uniform vec4 uHit;
uniform float uHitK;
uniform float uWipe;
uniform vec3 uRad;
uniform float uHexK;
varying vec3 vObj;
varying vec3 vN;
varying vec3 vV;

float sq(float x) { return x * x; }

// distance from the centre of the nearest hex cell (0 centre … 0.5 edge)
float hexD(vec2 p) {
  const vec2 r = vec2(1.0, 1.7320508);
  const vec2 h = vec2(0.5, 0.8660254);
  vec2 a = mod(p, r) - h;
  vec2 b = mod(p - h, r) - h;
  vec2 c = abs(dot(a, a) < dot(b, b) ? a : b);
  return max(dot(c, h), c.x);
}

float hexLine(vec2 p) {
  float d = hexD(p);
  return smoothstep(0.4, 0.485, d) + d * d * 0.5;
}

void main() {
  vec3 pm = vObj * uRad; // metres on the shell
  vec3 n = normalize(vObj / uRad);
  vec3 w = n * n;
  w *= w;
  w /= (w.x + w.y + w.z + 1e-4);
  vec3 q = pm * uHexK;
  float hex = hexLine(q.zy) * w.x + hexLine(q.xz) * w.y + hexLine(q.xy) * w.z;
  float fres = 1.0 - abs(dot(normalize(vN), normalize(-vV)));
  float rim = fres * fres * (0.35 + 0.65 * fres);
  float scan = 0.65 + 0.35 * sin(pm.y * 7.0 + pm.z * 0.8 - uTime * 4.0);
  // a hit: a ring racing over the shell from where it struck, a hot spot fading there
  float ang = acos(clamp(dot(normalize(vObj), uHit.xyz), -1.0, 1.0));
  float t = uHit.w;
  float ring = exp(-sq((ang - t * 5.0) * 4.0)) * exp(-t * 2.6);
  float spot = exp(-ang * ang * 9.0) * exp(-t * 6.0);
  float hit = (ring * (0.45 + 1.6 * hex) + spot * 1.6) * uHitK;
  // coming up: the shell rises from the ground, a bright band at its edge
  float edge = uWipe * 2.4 - 1.2;
  float shown = 1.0 - smoothstep(edge - 0.08, edge + 0.08, vObj.y);
  float band = exp(-sq((vObj.y - edge) * 8.0)) * (1.0 - uWipe * uWipe);
  float idle = (rim * 0.9 + hex * (0.1 + 0.9 * rim) * scan) * uAlpha * shown;
  gl_FragColor = vec4(uColor * (idle + hit + band * 1.4) * uGain, 1.0);
}
`;

/**
 * Invincible car (T6 · G02-b, asked by T2 for the ☄ meteor arrival; also for G03 Become / G14 bookmarks). Owner:
 * src/vehicle. `left` = game seconds of invincibility (PlayerVehicle ticks it each fixed step and gates blastWave,
 * crashLanding, Damage contact dents and non-command tyre bursts on it). The look: a faint hex bubble around the car
 * that rises from the ground when it comes up, ripples out from wherever a hit bounces off (a cold flash, glints and a
 * glassy ping) and flickers before it drops. One mesh (1 draw call only while up), its material warmed at boot.
 * Nothing here caches world positions (floating-origin safe: the bubble is re-placed on the car every frame).
 */
export class Shield {
  /** Game seconds of invincibility left (0 = off). */
  left = 0;
  private mesh: THREE.Mesh<THREE.IcosahedronGeometry, THREE.ShaderMaterial> | null = null;
  private readonly u = {
    uAlpha: { value: 0 },
    uGain: { value: 1 },
    uTime: { value: 0 },
    uColor: { value: new THREE.Color('#86e6ff') },
    uHit: { value: new THREE.Vector4(0, -1, 0, 99) },
    uHitK: { value: 0 },
    uWipe: { value: 1 },
    uRad: { value: new THREE.Vector3(1, 1, 1) },
    uHexK: { value: 3 },
  };
  /** Seconds since it came up (the rise, the bright start, the long-run fade). */
  private age = 0;
  private clock = 0;
  private colorKey = '';
  private pingAt = -1;

  constructor(private ctx: GameContext) {
    liveCtx = ctx;
  }

  init(): void {
    if (this.mesh) return;
    const geo = new THREE.IcosahedronGeometry(1, 5);
    const mat = new THREE.ShaderMaterial({
      uniforms: this.u,
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      fog: false,
    });
    mat.name = 'vehicle.shield';
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = 'vehicle-shield';
    mesh.visible = false;
    mesh.renderOrder = 3;
    mesh.castShadow = mesh.receiveShadow = false;
    mesh.userData.owner = 'vehicle';
    this.ctx.engine.scene.add(mesh);
    this.mesh = mesh;
    warmMaterials(this.ctx, [{ material: mat, geometry: geo }]);
  }

  get on(): boolean {
    return this.left > 0;
  }

  /** `seconds` > 0: up for at least that long (again while up = extends it); 0 / NaN = drop it now. */
  set(seconds: number): void {
    if (!(seconds > 0)) {
      if (this.left > 0) this.end();
      return;
    }
    const fresh = this.left <= 0;
    this.left = Math.max(this.left, Math.min(seconds, CONFIG.vehicle.invincible.maxSeconds));
    if (fresh) {
      this.age = 0;
      this.u.uHitK.value = 0;
      this.u.uHit.value.w = 99;
      this.hum();
    }
    this.ctx.events.emit('vehicle.invincible', { phase: 'on', seconds: this.left });
  }

  /** Each fixed step (game time). */
  step(dt: number): void {
    if (this.left <= 0) return;
    this.left -= dt;
    if (this.left <= 0) this.end();
  }

  private end(): void {
    this.left = 0;
    this.ctx.events.emit('vehicle.invincible', { phase: 'off', seconds: 0 });
  }

  /**
   * A hit bounced off: the bubble ripples out from `dir` (car space from the bubble centre, any length; null = from
   * below), a cold flash and glints where it struck, a glassy ping. `strength` 0..1. `obj` = the car's visual root.
   */
  absorb(what: string, strength: number, dir: THREE.Vector3 | null, obj: THREE.Object3D | null, visual: CarVisual | null): void {
    if (this.left <= 0) return;
    const u = this.u;
    const k = clamp(0.35 + strength * 0.8, 0.35, 1.2);
    // a weaker hit right after a stronger one does not restart the ripple
    if (u.uHit.value.w < 0.15 && k <= u.uHitK.value) return;
    const rad = visual ? this.radii(visual, _r) : _r.set(1, 1, 1);
    const d = _d.copy(dir ?? DOWN).divide(rad);
    if (d.lengthSq() < 1e-8) d.copy(DOWN);
    d.normalize();
    u.uHit.value.set(d.x, d.y, d.z, 0);
    u.uHitK.value = k;
    this.ping(k);
    if (!obj || !visual) return;
    // where it struck the shell (LOCAL world) and the shell normal there
    const w = _w.copy(d).multiply(rad).add(visual.dims.colliderOffset).applyQuaternion(obj.quaternion).add(obj.position);
    const nrm = _n.set(d.x / rad.x, d.y / rad.y, d.z / rad.z).normalize().applyQuaternion(obj.quaternion);
    try {
      this.glints(w, nrm, k);
    } catch {
      /* fx not ready */
    }
    this.ctx.events.emit('vehicle.invincible', { phase: 'absorb', seconds: this.left, what, position: _evPos.copy(w) });
  }

  /** Per render frame: place the bubble on the car and animate it. `show` = false hides it (exploded…). */
  frame(dt: number, obj: THREE.Object3D, visual: CarVisual, show: boolean): void {
    const mesh = this.mesh;
    if (!mesh) return;
    const C = CONFIG.vehicle.invincible;
    const u = this.u;
    if (u.uHit.value.w < 99) u.uHit.value.w += dt; // the ripple clock runs hidden too (absorb's re-trigger guard)
    if (!show || this.left <= 0 || !(C.bubble > 0)) {
      if (mesh.visible) mesh.visible = false;
      return;
    }
    this.age += dt;
    this.clock += dt;
    if (C.color !== this.colorKey) {
      this.colorKey = C.color;
      u.uColor.value.set(C.color);
    }
    mesh.scale.copy(this.radii(visual, u.uRad.value));
    mesh.position.copy(visual.dims.colliderOffset).applyQuaternion(obj.quaternion).add(obj.position);
    mesh.quaternion.copy(obj.quaternion);
    // bright as it rises, settling to the idle rim (fainter on long runs); a dying flicker before it drops
    const up = Math.max(0.05, C.upTime);
    let a = C.idle + (C.idleLong - C.idle) * smoothstep(2.5, 5, this.age);
    a += (1 - a) * (1 - smoothstep(up * 0.6, up * 2.2, this.age));
    if (this.left < C.endTime && h01(Math.floor(this.clock * 28)) > this.left / Math.max(0.05, C.endTime)) a *= 0.12;
    u.uAlpha.value = a;
    u.uGain.value = C.bubble;
    u.uTime.value = this.clock;
    u.uWipe.value = Math.min(1, this.age / up);
    u.uHexK.value = 1 / Math.max(0.05, C.hexSize);
    mesh.visible = true;
  }

  hide(): void {
    if (this.mesh) this.mesh.visible = false;
  }

  /** Bubble radii (m) around the chassis box. */
  private radii(visual: CarVisual, out: THREE.Vector3): THREE.Vector3 {
    const C = CONFIG.vehicle.invincible;
    const h = visual.dims.halfExtents;
    return out.set(h.x * C.pad + 0.2, h.y * C.padY + 0.2, h.z * C.pad + 0.2);
  }

  private kit(): FxKitLike | null {
    const k = this.ctx.fx as unknown as FxKitLike;
    return k && k.s && k.glow && typeof k.time === 'number' ? k : null;
  }

  /** A cold flash and a spray of glints skating off the shell at `p` (normal `nrm`). */
  private glints(p: THREE.Vector3, nrm: THREE.Vector3, k: number): void {
    const kit = this.kit();
    if (!kit) return;
    kit.flash?.(p.x, p.y, p.z, 90 + 160 * k, 10, 7 + 5 * k, 0, 0.5, 0.86, 1);
    const s = kit.s!;
    const now = kit.time!;
    // the hot star where it struck
    s.reset().pos(p);
    s.cell = CELL.STAR;
    s.ramp = RAMP.GLINT;
    s.size0 = 1.2 + 1.4 * k;
    s.size1 = 0.4;
    s.life = 0.2;
    s.heat = 3;
    s.rot = Math.random() * 6.28;
    s.tint(0.72, 0.92, 1, 1);
    kit.glow!.emit(s, now);
    const n = Math.max(3, Math.round((5 + 9 * k) * Math.max(0.35, this.ctx.quality.current.particleScale ?? 1)));
    for (let i = 0; i < n; i++) {
      // skating along the shell: the normal plus a wide tangential spread
      _d.set(Math.random() * 2 - 1, Math.random() * 2 - 1, Math.random() * 2 - 1).addScaledVector(nrm, 0.9).normalize();
      const sp = 4 + Math.random() * 9 * k;
      s.reset().pos(p);
      s.vx = _d.x * sp;
      s.vy = _d.y * sp;
      s.vz = _d.z * sp;
      s.drag = 3;
      s.cell = CELL.GLOW;
      s.ramp = RAMP.SHOCK;
      s.size0 = 0.18 + Math.random() * 0.12;
      s.size1 = 0.04;
      s.life = 0.18 + Math.random() * 0.22;
      s.heat = 2.4;
      s.stretch = 0.04;
      s.tint(0.6, 0.88, 1, 1);
      kit.glow!.emit(s, now);
    }
  }

  private audio(): { ac: AudioContext; dest: AudioNode } | null {
    const a = this.ctx.audio as unknown as AudioInternals;
    const ac = a?.ac;
    const dest = a?.mixer?.buses?.sfx?.input;
    return ac && dest && ac.state === 'running' ? { ac, dest } : null;
  }

  /** A struck force field: glassy partials bending down, a soft low thud for big hits. */
  private ping(k: number): void {
    const now = performance.now() / 1000;
    if (now - this.pingAt < 0.12) return;
    this.pingAt = now;
    const au = this.audio();
    if (!au) return;
    const { ac, dest } = au;
    const vol = CONFIG.vehicle.invincible.volume * Math.min(1, 0.4 + k * 0.5);
    const t = ac.currentTime;
    for (const [f0, f1, g0, len] of PING) {
      const o = ac.createOscillator();
      o.type = 'sine';
      o.frequency.setValueAtTime(f0 * (0.97 + Math.random() * 0.06), t);
      o.frequency.exponentialRampToValueAtTime(f1, t + len);
      const g = ac.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(vol * g0, t + 0.006);
      g.gain.exponentialRampToValueAtTime(0.0005, t + len);
      o.connect(g).connect(dest);
      o.start(t);
      o.stop(t + len + 0.02);
    }
    if (k > 0.7) {
      const o = ac.createOscillator();
      o.type = 'sine';
      o.frequency.setValueAtTime(130, t);
      o.frequency.exponentialRampToValueAtTime(48, t + 0.3);
      const g = ac.createGain();
      g.gain.setValueAtTime(vol * 0.7, t);
      g.gain.exponentialRampToValueAtTime(0.0005, t + 0.35);
      o.connect(g).connect(dest);
      o.start(t);
      o.stop(t + 0.37);
    }
  }

  /** Shield up: a soft rising shimmer. */
  private hum(): void {
    const au = this.audio();
    if (!au) return;
    const { ac, dest } = au;
    const vol = CONFIG.vehicle.invincible.volume * 0.35;
    const t = ac.currentTime;
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(700, t);
    lp.frequency.exponentialRampToValueAtTime(4200, t + 0.45);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(vol, t + 0.12);
    g.gain.exponentialRampToValueAtTime(0.0005, t + 0.7);
    lp.connect(g).connect(dest);
    for (const m of [1, 1.5, 2.01]) {
      const o = ac.createOscillator();
      o.type = 'triangle';
      o.frequency.setValueAtTime(240 * m, t);
      o.frequency.exponentialRampToValueAtTime(620 * m, t + 0.5);
      o.connect(lp);
      o.start(t);
      o.stop(t + 0.72);
    }
  }
}

// ─────────────────────────────── commands / codex / god menu ───────────────────────────────
let liveCtx: GameContext | null = null;

const DOC =
  'invincible [seconds|on|off|status] — the car (or truck) takes no damage for that long: blast waves, crash landings, dents, glass, bumpers and tyre bursts bounce off a hex shield (default 10 s; on = until off; off = drop it now). X still blows it up; `wreck tyre` still bursts tyres';

function runInvincible(args: string[], ctx: GameContext): string {
  const v = ctx.vehicle;
  if (!v.invincible) return 'error: this car has no shield';
  const a = (args[0] ?? '').toLowerCase();
  const left = () => v.state.invincible ?? 0;
  if (a === 'status') return JSON.stringify({ invincible: +left().toFixed(2), active: v.active, exploded: v.state.exploded });
  if (a === 'off' || a === 'end' || a === 'stop' || a === '0') {
    v.invincible(0);
    return 'invincibility off';
  }
  const s = a === 'on' || a === 'forever' ? CONFIG.vehicle.invincible.maxSeconds : a ? Number(a.replace(/s$/, '')) : 10;
  if (!Number.isFinite(s) || s <= 0) return `error: usage: ${DOC}`;
  v.invincible(s);
  const l = left();
  const how = l >= 600 ? `${Math.round(l / 60)} min (invincible off ends it)` : `${l.toFixed(1)} s`;
  return `car invincible for ${how}: blast waves, crash landings, dents and tyre bursts bounce off (X still explodes it)${v.active ? '' : ' — no car right now: it covers the next one'}`;
}

registerAgentCommand('invincible', (args, _raw, ctx) => runInvincible(args, ctx), DOC, { feature: 'vehicle' });

registerAgentState('vehicle.invincible', (ctx) => ({ left: +(ctx.vehicle.state.invincible ?? 0).toFixed(2) }));

registerGodItem({
  id: 'vehicle.invincible',
  tab: 'chaos',
  section: 'Vehicles',
  label: 'Invincible car',
  icon: '🛡️',
  feature: 'vehicle',
  kind: 'toggle',
  get: () => (liveCtx?.vehicle.state.invincible ?? 0) > 0,
  set: (on) => liveCtx?.vehicle.invincible?.(on ? CONFIG.vehicle.invincible.maxSeconds : 0),
  command: 'invincible on',
});

registerCodex({
  id: 'vehicle.invincible',
  title: 'Invincible car',
  pitch:
    'A cold hex shield wraps your car: blast waves, crash landings, dents and tyre bursts ripple off it in a blue flash. A ☄ meteor arrival gives you 2 s of it; the god toggle keeps it up. X still blows the car up.',
  category: 'God mode',
  feature: 'vehicle',
  controls: {
    pc: 'Tab → Chaos → Vehicles → Invincible car (toggle). Then crash, jump, park next to a huge blast: nothing dents, the tyres hold. X still explodes it.',
    pad: 'GOD → Chaos → Vehicles → Invincible car (toggle).',
    phone: '☰ GOD → Chaos → Vehicles → Invincible car (toggle).',
  },
  tryIt: 'car; day; teleport downtown; invincible 20; wait 1; blast huge ahead 90; wait 5',
});
