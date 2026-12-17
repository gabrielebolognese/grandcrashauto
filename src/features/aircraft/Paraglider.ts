import * as THREE from 'three';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import type { Handoff, Playable } from '../../game/registry';
import { blankHandoff } from '../../game/control/carPlayable';
import { sharedMaterial } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import { len2 } from '../../core/math';
import type { CharacterHandle } from '../characters/types';
import '../characters/types';
import './types';
import { ChaseCam } from './Chase';
import type { Thermals } from './Thermals';

/**
 * P07 · PARAGLIDER (mode 'paraglider', Become → Other, or the 🪂 context button on foot at a cliff edge). An 11 m arc
 * canopy (striped cells, open leading-edge mouths) on 7 m of lines over a pilot sitting in the harness (C01 rig, arms
 * on the brake toggles). Trim 35 km/h / sink 1.1 m/s; W = speed bar (50 km/h, sinks faster), S = both brakes (slower,
 * deep brakes stall: sink 4 m/s), A/D = one brake (the tip's trailing edge pulls down, it banks and swings the pilot
 * out), Space / phone FLARE = both brakes hard (trade the speed for a soft landing). It rides the same thermals and
 * ridge lift as the glider and drifts with the wind. Touch down below 3.5 m/s = you land on your feet (Become → on
 * foot there), harder = a tumble.
 */

export interface ParaCfg {
  trimKmh: number;
  barKmh: number;
  minKmh: number;
  sink: number;
  turnRateDeg: number;
  lineLen: number;
}

const NS = 24; // span stations
const NC = 6; // chord stations
const SPAN_DEG = 124;
const ARC_R = 5.8;
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _s = new THREE.Vector3(1, 1, 1);

export class ParagliderSystem {
  active = false;
  readonly pos = new THREE.Vector3();
  heading = 0;
  bank = 0;
  V = 9.7;
  vs = -1.1;
  brakeL = 0;
  brakeR = 0;
  bar = 0;
  agl = 100;
  lift = 0;
  private flare = false;
  private root = new THREE.Group();
  private canopy: THREE.Mesh | null = null;
  private lines: THREE.LineSegments | null = null;
  private base: Float32Array | null = null;
  private meta: Float32Array | null = null;
  private pilot: CharacterHandle | null = null;
  private dummy: THREE.Mesh | null = null;
  private lastBL = -1;
  private lastBR = -1;
  readonly cam: ChaseCam;
  private playableObj: Playable | null = null;
  private btn: HudButtonHandle | null = null;
  private launchBtn: HudButtonHandle | null = null;
  private edgeT = 0;
  private edge = false;
  private landing = false;
  private hitT = 0;
  readonly stats = { flights: 0, maxAlt: 0, climbed: 0, landings: 0, crashes: 0 };
  private startY = 0;
  private readonly focusV = new THREE.Vector3();

  constructor(private ctx: GameContext, readonly cfg: ParaCfg, private thermals: Thermals) {
    this.cam = new ChaseCam(ctx);
    this.root.name = 'paraglider';
    this.root.userData.owner = 'aircraft';
    this.root.visible = false;
    this.btn = ctx.ui.addButton({ id: 'paraglider.flare', slot: 'r1', label: 'FLARE', icon: '🪂', modes: ['paraglider'], touchOnly: true, onHold: (on) => (this.flare = on) });
    // on foot at a drop: a launch button (desktop: click it; phone: tap)
    this.launchBtn = ctx.ui.addButton({
      id: 'paraglider.launch', slot: 'context', label: 'PARAGLIDE', icon: '🪂', modes: ['foot'], priority: 3,
      visible: () => this.edge, onPress: () => void ctx.control.become('aircraft.paraglider'),
    });
    ctx.events.on('originShift', (e) => {
      this.pos.x -= e.delta.x;
      this.pos.z -= e.delta.z;
    });
  }

  init(): void {
    const { ctx } = this;
    const mat = sharedMaterial('aircraft.canopy', () => new THREE.MeshStandardMaterial({ vertexColors: true, side: THREE.DoubleSide, roughness: 0.72, metalness: 0 }));
    const lmat = sharedMaterial('aircraft.lines', () => new THREE.LineBasicMaterial({ color: 0x2b2d33, transparent: true, opacity: 0.75 }));
    const g = this.buildCanopy();
    this.canopy = new THREE.Mesh(g, mat);
    this.canopy.castShadow = true;
    this.canopy.position.y = this.cfg.lineLen;
    this.root.add(this.canopy);
    const lg = new THREE.BufferGeometry();
    lg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(((NS / 2 + 1) * 2 * 2) * 3), 3));
    this.lines = new THREE.LineSegments(lg, lmat);
    this.lines.frustumCulled = false;
    this.root.add(this.lines);
    ctx.engine.scene.add(this.root);
    warmMaterials(ctx, [{ material: mat, geometry: g }, { material: lmat, line: true }]);
  }

  /** Arc canopy: top + bottom skins (0.22 m apart) closed at the trailing edge, open cell mouths at the front. */
  private buildCanopy(): THREE.BufferGeometry {
    const pos: number[] = [];
    const col: number[] = [];
    const meta: number[] = []; // per vertex: span s (−1..1, + = left), chord c (0 LE … 1 TE)
    const idx: number[] = [];
    const stripes = [new THREE.Color(0xff7a6b), new THREE.Color(0xffe39a), new THREE.Color(0x5cc8d6), new THREE.Color(0xfff4e0)];
    const mouth = new THREE.Color(0x3a2a2a);
    const a0 = ((SPAN_DEG / 2) * Math.PI) / 180;
    for (const skin of [0, 1]) {
      const base = pos.length / 3;
      for (let i = 0; i <= NS; i++) {
        const s = -1 + (2 * i) / NS;
        const a = s * a0;
        const chord = 2.7 * (1 - 0.45 * s * s);
        for (let j = 0; j <= NC; j++) {
          const c = j / NC;
          // airfoil: thickness peaks at 25 % chord; the bottom skin hangs below the top one
          const th = 0.36 * Math.sin(Math.PI * Math.min(1, c * 1.6 + 0.02)) * (1 - 0.4 * s * s) * (c < 0.6 ? 1 : 1 - (c - 0.6) / 0.4);
          const r = ARC_R - (skin === 1 ? th : 0);
          const z = chord * (0.3 - c);
          pos.push(r * Math.sin(a), r * Math.cos(a) - ARC_R, z);
          const cc = skin === 1 && c < 0.05 ? mouth : stripes[Math.floor(i / 3) % stripes.length];
          const k = skin === 1 ? 0.82 : 1;
          col.push(cc.r * k, cc.g * k, cc.b * k);
          meta.push(s, c);
        }
      }
      for (let i = 0; i < NS; i++) {
        for (let j = 0; j < NC; j++) {
          const a = base + i * (NC + 1) + j, b = a + 1, d = a + NC + 1, e = d + 1;
          if (skin === 0) idx.push(a, d, b, b, d, e);
          else idx.push(a, b, d, b, e, d);
        }
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    g.setIndex(idx);
    g.computeVertexNormals();
    this.base = new Float32Array(pos);
    this.meta = new Float32Array(meta);
    return g;
  }

  /** Brakes pull the trailing edge of each half down (the 3 "bend bones": left tip, centre, right tip). */
  private deform(): void {
    const g = this.canopy?.geometry;
    const B = this.base, M = this.meta;
    if (!g || !B || !M) return;
    if (Math.abs(this.brakeL - this.lastBL) < 0.02 && Math.abs(this.brakeR - this.lastBR) < 0.02) return;
    this.lastBL = this.brakeL;
    this.lastBR = this.brakeR;
    const P = g.getAttribute('position') as THREE.BufferAttribute;
    const a = P.array as Float32Array;
    const n = P.count;
    const avg = (this.brakeL + this.brakeR) / 2;
    for (let i = 0; i < n; i++) {
      const s = M[i * 2], c = M[i * 2 + 1];
      const side = s > 0 ? this.brakeL : this.brakeR;
      const as = Math.abs(s);
      const d = c * c * 1.1 * (side * Math.pow(as, 0.6) + avg * (1 - as) * 0.5);
      a[i * 3] = B[i * 3];
      a[i * 3 + 1] = B[i * 3 + 1] - d;
      a[i * 3 + 2] = B[i * 3 + 2] - d * 0.25;
    }
    P.needsUpdate = true;
    g.computeVertexNormals();
    this.writeLines();
  }

  /** Lines from the canopy's bottom skin (every other station, 25 % and 75 % chord) to the two risers. */
  private writeLines(): void {
    const L = this.lines;
    const g = this.canopy?.geometry;
    if (!L || !g) return;
    const P = g.getAttribute('position') as THREE.BufferAttribute;
    const out = (L.geometry.getAttribute('position') as THREE.BufferAttribute).array as Float32Array;
    const bottom = (NS + 1) * (NC + 1);
    const top = this.cfg.lineLen;
    let k = 0;
    for (let i = 0; i <= NS; i += 2) {
      for (const j of [1, 4]) {
        const vi = bottom + i * (NC + 1) + j;
        const x = P.getX(vi), y = P.getY(vi) + top, z = P.getZ(vi);
        const rx = x > 0 ? 0.25 : -0.25;
        out[k++] = x;
        out[k++] = y;
        out[k++] = z;
        out[k++] = rx;
        out[k++] = 0.35;
        out[k++] = 0;
      }
    }
    (L.geometry.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
  }

  // ─────────────────────────────── flight ───────────────────────────────
  private groundAt(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      const w = this.ctx.terrain?.waterAt?.(x, z) ?? null;
      const gg = Number.isFinite(g) ? g : 0;
      return w !== null && w !== undefined && w > gg ? w : gg;
    } catch {
      return 0;
    }
  }

  fixedUpdate(dt: number): void {
    if (!this.active || this.landing) return;
    const { ctx } = this;
    const C = this.cfg;
    const st = ctx.input.state;
    const steer = ctx.game.mode === 'paraglider' ? st.moveX || 0 : 0;
    const fwd = ctx.game.mode === 'paraglider' ? st.moveY || 0 : 0;
    const flare = ctx.game.mode === 'paraglider' && (this.flare || (st.up || 0) > 0.5);
    const both = flare ? 1 : Math.max(0, -fwd) * 0.7;
    const tl = Math.min(1, both + Math.max(0, -steer));
    const tr = Math.min(1, both + Math.max(0, steer));
    this.brakeL += (tl - this.brakeL) * Math.min(1, dt * 5);
    this.brakeR += (tr - this.brakeR) * Math.min(1, dt * 5);
    this.bar += ((fwd > 0 ? fwd : 0) - this.bar) * Math.min(1, dt * 2);
    const b = (this.brakeL + this.brakeR) / 2;
    const d = this.brakeR - this.brakeL;
    const vTrim = C.trimKmh / 3.6, vBar = C.barKmh / 3.6, vMin = C.minKmh / 3.6;
    const Vt = vTrim + (vBar - vTrim) * this.bar - (vTrim - vMin) * Math.min(1, b * 1.15);
    const V0 = this.V;
    this.V += (Vt - this.V) * Math.min(1, dt * 1.1);
    // sink: polar (bar sinks faster, deep brakes stall), + turning
    let sink = C.sink + 1.4 * this.bar + Math.abs(d) * 0.9 + (b > 0.78 ? (b - 0.78) * 14 : -0.15 * b);
    // flare: the speed you carry becomes lift for a moment
    if (b > 0.75 && V0 > this.V) sink -= (V0 - this.V) / dt * 0.35;
    const yawRate = -d * ((C.turnRateDeg * Math.PI) / 180) * (0.6 + 0.4 * (this.V / vTrim));
    this.heading += yawRate * dt;
    this.bank += (Math.atan((this.V * -yawRate) / 9.81) - this.bank) * Math.min(1, dt * 2.5);
    // rising air (thermals + ridge) and the wind
    this.lift = this.thermals.liftAt(this.pos.x, this.pos.y, this.pos.z);
    const wind = ctx.env.wind;
    const vx = Math.sin(this.heading) * this.V + (wind?.x ?? 0);
    const vz = Math.cos(this.heading) * this.V + (wind?.z ?? 0);
    this.vs = -sink + this.lift;
    this.pos.x += vx * dt;
    this.pos.z += vz * dt;
    this.pos.y += this.vs * dt;
    // the ground (feet ≈ 1 m under the harness), buildings ahead (a WORLD ray 10 Hz)
    const g = this.groundAt(this.pos.x, this.pos.z);
    this.agl = this.pos.y - 1 - g;
    if (this.agl <= 0) {
      this.pos.y = g + 1;
      this.touchdown(len2(vx, vz));
      return;
    }
    this.hitT -= dt;
    if (this.hitT <= 0) {
      this.hitT = 0.1;
      // walls / buildings ahead (horizontal: the ground under you is a landing, not a crash)
      _v.set(vx, 0, vz);
      const sp = _v.length();
      if (sp > 1 && this.agl > 3) {
        _v.multiplyScalar(1 / sp);
        const hit = ctx.physics.raycast(this.pos, _v, sp * 0.25 + 1.5);
        if (hit) {
          this.stats.crashes++;
          ctx.fx.dust(this.pos, 1.2);
          this.land(true);
          return;
        }
      }
    }
    if (this.pos.y > this.stats.maxAlt) this.stats.maxAlt = Math.round(this.pos.y);
    this.stats.climbed = Math.max(this.stats.climbed, Math.round(this.pos.y - this.startY));
  }

  private touchdown(hs: number): void {
    const hard = this.vs < -3.5 || hs > 12;
    if (hard) this.stats.crashes++;
    else this.stats.landings++;
    this.ctx.fx.dust(this.pos, hard ? 1.4 : 0.6);
    this.land(hard);
  }

  /** On the ground: you are on foot there (Become foot), the canopy stays a moment then goes. */
  private land(hard: boolean): void {
    if (this.landing) return;
    this.landing = true;
    const { ctx } = this;
    ctx.events.emit('toast', { text: hard ? '🪂 Ouch · hard landing' : '🪂 Touchdown', ms: 1400 });
    if (hard) this.cam.shake(0.6);
    if (ctx.game.mode === 'paraglider') void ctx.control.become('foot');
  }

  update(dt: number): void {
    const { ctx } = this;
    // on foot at a drop: offer the launch (2 Hz: 2 ground samples ahead)
    this.edgeT -= dt;
    if (this.edgeT <= 0) {
      this.edgeT = 0.5;
      this.edge = false;
      if (ctx.game.mode === 'foot') {
        const f = ctx.control.active.focus;
        if (f) {
          ctx.engine.camera.getWorldDirection(_w);
          _w.y = 0;
          if (_w.lengthSq() > 1e-4) {
            _w.normalize();
            const g0 = this.groundAt(f.x, f.z);
            const g1 = this.groundAt(f.x + _w.x * 18, f.z + _w.z * 18);
            const g2 = this.groundAt(f.x + _w.x * 40, f.z + _w.z * 40);
            this.edge = g0 - Math.min(g1, g2) > 20;
          }
        }
      }
    }
    if (!this.active) return;
    this.deform();
    // pose: the root at the harness, yaw + bank (the pilot swings out under the canopy)
    _e.set(0, this.heading, -this.bank * 0.9);
    _q.setFromEuler(_e);
    this.root.position.copy(this.pos);
    this.root.quaternion.copy(_q);
    const P = this.pilot;
    if (P) {
      _m.compose(_v.set(this.pos.x, this.pos.y - 1.05, this.pos.z), _q, _s);
      P.setMatrix(_m);
      const live = P.live();
      if (live) {
        // hands on the brake toggles: high at trim, down at the hips with the brake
        live.aimArm('L', _w.set(0.3, 1.45 - this.brakeL * 0.6, 0.1));
        live.aimArm('R', _w.set(-0.3, 1.45 - this.brakeR * 0.6, 0.1));
        live.lean(-10, (this.bank * 180) / Math.PI * 0.3);
      }
    }
    this.thermals.vario = this.vs;
  }

  // ─────────────────────────────── playable ───────────────────────────────
  playable(): Playable {
    if (this.playableObj) return this.playableObj;
    const self = this;
    const pl: Playable = {
      id: 'aircraft.paraglider',
      mode: 'paraglider',
      enter: (h) => self.enter(h),
      exit: () => self.exit(),
      place: (h) => {
        self.pos.copy(h.position);
        self.pos.y = Math.max(self.pos.y, self.groundAt(h.position.x, h.position.z) + 30);
        self.cam.snap();
      },
      handoff: (out) => self.handoff(out),
      get focus() {
        return self.active ? self.focusV.copy(self.pos) : null;
      },
      get crashed() {
        return false;
      },
    };
    this.playableObj = pl;
    return pl;
  }

  private enter(h: Handoff): void {
    const { ctx } = this;
    this.pos.copy(h.position);
    const g = this.groundAt(this.pos.x, this.pos.z);
    // from the ground (a cliff edge): step off 6 m ahead, 3 m over the slope; in the air: where you were
    if (h.grounded || h.agl < 8) {
      this.pos.x += Math.sin(h.yaw) * 6;
      this.pos.z += Math.cos(h.yaw) * 6;
      this.pos.y = Math.max(this.pos.y + 3, this.groundAt(this.pos.x, this.pos.z) + 4);
    } else this.pos.y = Math.max(this.pos.y, g + 25);
    this.heading = h.yaw;
    this.V = this.cfg.trimKmh / 3.6;
    this.vs = -this.cfg.sink;
    this.bank = 0;
    this.brakeL = this.brakeR = this.bar = 0;
    this.lastBL = this.lastBR = -1;
    this.landing = false;
    this.active = true;
    this.root.visible = true;
    this.startY = this.pos.y;
    this.stats.flights++;
    if (!this.pilot && ctx.characters) {
      try {
        this.pilot = ctx.characters.create({ clip: 'sit', seed: 0x9a1d, rubberneck: false });
      } catch {
        this.pilot = null;
      }
    }
    if (this.pilot) this.pilot.visible = true;
    else if (!this.dummy) {
      // no C01: a simple seated figure
      const m = new THREE.Mesh(new THREE.CapsuleGeometry(0.28, 0.7, 4, 8), sharedMaterial('aircraft.pilotFallback', () => new THREE.MeshStandardMaterial({ color: 0xff7a6b, roughness: 0.6 })));
      m.position.y = -0.4;
      this.root.add(m);
      this.dummy = m;
    }
    this.cam.snap();
    ctx.events.emit('toast', { text: '🪂 Paraglider · A/D = brake one side (turn) · S = both brakes · W = speed bar · Space = flare · circle in rising air to climb', ms: 4200 });
  }

  private exit(): Handoff {
    const out = this.handoff(blankHandoff());
    this.active = false;
    this.root.visible = false;
    if (this.pilot) this.pilot.visible = false;
    this.flare = false;
    return out;
  }

  handoff(out: Handoff): Handoff {
    out.position.copy(this.pos);
    if (this.landing || this.agl < 1.5) out.position.y = this.groundAt(this.pos.x, this.pos.z) + 0.05;
    out.velocity.set(Math.sin(this.heading) * this.V, this.vs, Math.cos(this.heading) * this.V);
    if (this.landing) out.velocity.set(0, 0, 0);
    out.yaw = this.heading;
    out.pitch = 0;
    out.agl = this.landing ? 0 : Math.max(0, this.agl);
    out.grounded = this.landing || this.agl < 1.5;
    return out;
  }

  camera(realDt: number): void {
    if (!this.active || this.ctx.game.mode !== 'paraglider') return;
    this.cam.update(realDt, this.root, 20, 7, 3.5, 62, Math.max(0, this.agl));
  }

  dispose(): void {
    this.btn?.remove();
    this.launchBtn?.remove();
    this.btn = this.launchBtn = null;
    this.pilot?.dispose();
    this.pilot = null;
    this.root.removeFromParent();
    this.canopy?.geometry.dispose();
    this.lines?.geometry.dispose();
    this.dummy?.geometry.dispose();
  }
}
