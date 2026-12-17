import * as THREE from 'three';
import { GeoBuilder } from '../../plane/models/builder';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { AvatarGroupHandle, GameContext } from '../../game/contracts';
import { SHIPS_CFG } from './config';
import type { ShipTypeId } from './types';

const _m = new THREE.Matrix4();
const _l = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _y = new THREE.Vector3(0, 1, 0);
const _v = new THREE.Vector3();
const _r = new THREE.Vector3();

// ─────────────────────────────── horns ───────────────────────────────

/** Horn pitch (Hz) per type: the big ones growl at 60 Hz, the speedboat has an air horn. */
const HORN_HZ: Record<ShipTypeId, number> = { jetski: 520, speedboat: 410, trawler: 128, yacht: 150, ferry: 96, container: 62, tanker: 57, liner: 66, carrier: 72, megaliner: 44, supercarrier: 58, driftcity: 36, dreadnought: 58, cruiser: 76, fpso: 52 };

/**
 * Ship horns: a small synth on the game's AudioContext (TODO(F11): the audio lane can take `ships.horn` over).
 * Distance attenuated, panned from the camera, and DELAYED by the distance (343 m/s): the long blast of a tanker 2 km
 * away arrives 6 s after you see the steam puff at its funnel.
 */
export class ShipHorns {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private voices = 0;

  constructor(private ctx: GameContext) {}

  private ready(): boolean {
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a || a.state !== 'running') return false;
    if (a !== this.ac) {
      this.ac = a;
      this.out = a.createGain();
      this.out.connect(a.destination);
    }
    const s = this.ctx.settings.values;
    const lvl = s.muted ? 0 : s.masterVolume * s.sfxVolume * SHIPS_CFG.hornVolume;
    this.out!.gain.value = lvl;
    return lvl > 0.001;
  }

  /** Blow `count` blasts (long ≈ 4.5 s, short ≈ 1.1 s) from a LOCAL position. */
  blow(type: ShipTypeId, pos: THREE.Vector3, long: boolean, count = 1): void {
    if (!this.ready() || this.voices > 5) return;
    const ac = this.ac!;
    const cam = this.ctx.engine.camera;
    const d = _v.copy(pos).sub(cam.position);
    const dist = d.length();
    const big = HORN_HZ[type] < 110;
    const ref = big ? 500 : 120;
    const gain = Math.min(1, ref / (ref + dist)) * (big ? 1 : 0.7);
    if (gain < 0.01) return;
    _r.set(1, 0, 0).applyQuaternion(cam.quaternion);
    const pan = dist > 1 ? Math.max(-1, Math.min(1, d.dot(_r) / dist)) * 0.7 : 0;
    const f = HORN_HZ[type];
    const dur = long ? 4.5 : 1.1;
    const t0 = ac.currentTime + 0.05 + dist / 343;
    for (let k = 0; k < count; k++) {
      const start = t0 + k * (dur + 0.9);
      const g = ac.createGain();
      g.gain.setValueAtTime(0, start);
      g.gain.linearRampToValueAtTime(gain * 0.5, start + 0.18);
      g.gain.setValueAtTime(gain * 0.5, start + dur);
      g.gain.linearRampToValueAtTime(0, start + dur + 0.55);
      const lp = ac.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = Math.min(6000, f * 7);
      lp.Q.value = 0.8;
      const p = ac.createStereoPanner();
      p.pan.value = pan;
      lp.connect(g);
      g.connect(p);
      p.connect(this.out!);
      const oscs: OscillatorNode[] = [];
      for (const [type2, mul, lvl] of [['sawtooth', 1, 0.55], ['sawtooth', 1.006, 0.45], ['square', 2, 0.18]] as const) {
        const o = ac.createOscillator();
        o.type = type2;
        o.frequency.setValueAtTime(f * mul * 0.97, start);
        o.frequency.linearRampToValueAtTime(f * mul, start + 0.25);
        const og = ac.createGain();
        og.gain.value = lvl;
        o.connect(og);
        og.connect(lp);
        o.start(start);
        o.stop(start + dur + 0.6);
        oscs.push(o);
      }
      this.voices++;
      oscs[0].onended = () => {
        this.voices = Math.max(0, this.voices - 1);
        try {
          p.disconnect();
        } catch {
          /* gone */
        }
      };
    }
  }
}

// ─────────────────────────────── gulls ───────────────────────────────

function gullGeometry(): THREE.BufferGeometry {
  const g = new GeoBuilder();
  g.color = [1, 1, 1];
  g.mat = { r: 0.8, m: 0 };
  const V = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
  // wings with a dihedral (instance scale.y flips it: the flap), a slim body; both faces
  const quads: THREE.Vector3[][] = [
    [V(0.06, 0, 0.12), V(0.75, 0.22, 0.02), V(0.72, 0.22, -0.14), V(0.06, 0, -0.12)],
    [V(-0.06, 0, -0.12), V(-0.72, 0.22, -0.14), V(-0.75, 0.22, 0.02), V(-0.06, 0, 0.12)],
    [V(0.06, 0, 0.3), V(0.06, 0, -0.32), V(-0.06, 0, -0.32), V(-0.06, 0, 0.3)],
  ];
  for (const q of quads) {
    g.fquad(q[0], q[1], q[2], q[3]);
    g.fquad(q[3], q[2], q[1], q[0]);
  }
  const geo = g.build();
  geo.deleteAttribute('uv');
  return geo;
}

interface Flock {
  x: number;
  y: number;
  z: number;
  scatter: number;
}

/** Gulls wheeling over trawlers (one InstancedMesh for every flock); they scatter on a horn or a blast nearby. */
export class Gulls {
  readonly mesh: THREE.InstancedMesh;
  private flocks: Flock[] = [];
  private nF = 0;
  private t = 0;
  private range = { start: 0, count: 0 };
  private readonly per = 22;
  private readonly cap: number;

  constructor(ctx: GameContext, material: THREE.Material) {
    this.cap = this.per * 3;
    const m = new THREE.InstancedMesh(gullGeometry(), material, this.cap);
    m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    m.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(this.cap * 3).fill(0.93), 3);
    for (let i = 0; i < this.cap; i += 5) m.instanceColor.setXYZ(i, 0.62, 0.64, 0.68);
    m.count = 0;
    m.frustumCulled = false;
    m.matrixAutoUpdate = false;
    m.userData.noOriginShift = true;
    m.userData.owner = 'ships';
    m.name = 'ships:gulls';
    ctx.engine.scene.add(m);
    this.mesh = m;
    for (let i = 0; i < 3; i++) this.flocks.push({ x: 0, y: 0, z: 0, scatter: 0 });
  }

  begin(): void {
    this.nF = 0;
  }

  /** A flock centre this frame (LOCAL). */
  flock(p: THREE.Vector3): void {
    if (this.nF >= this.flocks.length) return;
    const f = this.flocks[this.nF++];
    f.x = p.x;
    f.y = p.y;
    f.z = p.z;
  }

  /** Startle every flock within r of a LOCAL point. */
  scare(p: THREE.Vector3, r: number): void {
    for (const f of this.flocks) {
      const dx = f.x - p.x;
      const dz = f.z - p.z;
      if (dx * dx + dz * dz < r * r) f.scatter = 1;
    }
  }

  end(dt: number): void {
    this.t += dt;
    const n = Math.min(this.cap, this.nF * Math.min(this.per, SHIPS_CFG.gulls));
    const per = Math.min(this.per, SHIPS_CFG.gulls);
    for (let i = 0; i < n; i++) {
      const f = this.flocks[Math.floor(i / per)];
      const k = i % per;
      const h = Math.sin(k * 12.9898) * 43758.5453;
      const rnd = h - Math.floor(h);
      const sc = f.scatter;
      const r = (7 + rnd * 16) * (1 + sc * 2.2);
      const w = (0.32 + rnd * 0.4) * (k % 2 ? 1 : -1) * (1 + sc);
      const a = this.t * w + k * 2.39996;
      const y = f.y + 1.5 + ((k * 7) % 9) + Math.sin(this.t * 0.7 + k) * 1.8 + sc * 26;
      _p.set(f.x + Math.cos(a) * r, y, f.z + Math.sin(a) * r);
      // tangent heading (direction of travel)
      const yaw = Math.atan2(-Math.sin(a) * Math.sign(w), Math.cos(a) * Math.sign(w));
      _q.setFromAxisAngle(_y, yaw);
      const flap = Math.sin(this.t * (sc > 0.2 ? 14 : 7 + rnd * 3) + k * 1.7);
      _s.set(1.1, 0.25 + 0.95 * flap, 1.1);
      _m.compose(_p, _q, _s);
      this.mesh.setMatrixAt(i, _m);
    }
    for (const f of this.flocks) f.scatter = Math.max(0, f.scatter - dt / 7);
    this.mesh.count = n;
    this.mesh.visible = n > 0;
    if (n > 0) {
      this.range.start = 0;
      this.range.count = n * 16;
      const im = this.mesh.instanceMatrix;
      im.updateRanges.length = 0;
      im.updateRanges.push(this.range);
      im.needsUpdate = true;
    }
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.mesh.dispose();
  }
}

// ─────────────────────────────── the yacht's pool party ───────────────────────────────

const CLIPS = ['dance', 'dance', 'cheer', 'dance', 'clap', 'dance', 'wave', 'dance', 'cheer', 'dance'];

/** The superyacht's deck party: one avatar group (one draw), dancing on the pool deck while the yacht is near. */
export class Party {
  private group: AvatarGroupHandle | null = null;
  private tried = false;

  constructor(private ctx: GameContext) {}

  /** `root` = the yacht's root (null = nobody near); spots in root space. */
  update(dt: number, root: THREE.Object3D | null, spots: readonly { x: number; y: number; z: number; yaw: number }[]): void {
    if (!root || !spots.length) {
      if (this.group) this.group.object.visible = false;
      return;
    }
    if (!this.group && !this.tried) {
      this.tried = true;
      const looks = spots.map((_, i) => (i === 3 ? 'hostess' : 'passenger') as 'passenger' | 'hostess');
      try {
        this.group = this.ctx.npcs.createAvatarGroup?.(looks, 0x5a17) ?? null;
      } catch {
        this.group = null;
      }
      if (this.group) {
        const o = this.group.object;
        o.userData.noOriginShift = true;
        o.userData.owner = 'ships';
        this.ctx.engine.scene.add(o);
        for (let i = 0; i < this.group.count; i++) this.group.play(i, CLIPS[i % CLIPS.length], 0.3, 0.85 + ((i * 37) % 10) / 25);
      }
    }
    const g = this.group;
    if (!g) return;
    g.object.visible = true;
    root.updateMatrixWorld();
    const n = Math.min(g.count, spots.length);
    for (let i = 0; i < n; i++) {
      const s = spots[i];
      _q.setFromAxisAngle(_y, s.yaw);
      _l.compose(_p.set(s.x, s.y, s.z), _q, _s.set(1, 1, 1));
      _m.multiplyMatrices(root.matrixWorld, _l);
      g.setMatrix(i, _m);
    }
    g.setFill(Math.min(1, GLOBAL_UNIFORMS.uNight.value));
    g.update(dt);
  }

  dispose(): void {
    if (this.group) {
      this.group.object.removeFromParent();
      this.group.dispose();
    }
    this.group = null;
  }
}
