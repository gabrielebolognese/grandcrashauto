import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { SKY_LABEL, SKY_SPEED, type SkyPlane } from '../../missiles/AirTraffic';
import { skyGround } from '../../missiles/ground';
import type { CrashOutcome, ImpactSurface, PlaneTypeId } from '../../plane/types';
import { gatherMarkers, type MapMarker } from '../../ui/map/live';
import type { MapTarget } from '../../ui/map/actions';
import { HP } from './config';
import { HeroLink } from './HeroLink';
import { PuppetCam } from './PuppetCam';
import { MAX_SLOTS, TRAIL, makeSlot, type PuppetSlot } from './slot';
import { PuppetStrings } from './Strings';
import type { HeroPlanesApi, PuppetInfo, PuppetTargetSpec } from './types';

/**
 * H05 slice C · PUPPET (owner T8). Violet ki strings take any sky plane (P04 `ctx.skyTraffic.control`: a far data
 * flight is promoted at once and never demoted while controlled) and fly it into any target: a place / spot on the
 * map (towers at 60 % of their height, else the tallest building near the spot, else the ground or the water), another
 * sky plane (a mid-air), a ship marker, or you. Guidance runs every fixed step inside AirTraffic (the controller):
 * hold height until the glide slope reaches 14°, then dive; lead pursuit on moving targets; speed → 1.3 × cruise
 * (harder pull beyond 6 km); turn limit 6°/s far, 15°/s within 2 km, 30°/s within 600 m, then escalating, so it always
 * connects. Impact (25 m of the aim point, or ground / water + 2 m, where no colliders are streamed): D01 impact
 * (span × 0.8) → `planeImpact` → breakup total explosion; near you the physical crash comes first (breakup → hit) and
 * the same aftermath runs. Up to 3 puppets. PUPPET CAM (PuppetCam) rides the newest one; the strings (Strings) run from
 * what you control (H01: the hero's hand) to every puppet.
 */

const DEG = Math.PI / 180;
const UP = new THREE.Vector3(0, 1, 0);
const ZERO = { x: 0, y: 0, z: 0 };
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const PLANE_TYPES = Object.keys(SKY_SPEED) as PlaneTypeId[];

/** Rotate unit vector `d` toward unit (tx, ty, tz) by at most `maxAng` rad (Rodrigues). */
function rotateToward(d: THREE.Vector3, tx: number, ty: number, tz: number, maxAng: number): void {
  const dot = Math.max(-1, Math.min(1, d.x * tx + d.y * ty + d.z * tz));
  const ang = Math.acos(dot);
  if (ang <= maxAng) {
    d.set(tx, ty, tz);
    return;
  }
  let kx = d.y * tz - d.z * ty, ky = d.z * tx - d.x * tz, kz = d.x * ty - d.y * tx;
  let kl = Math.sqrt(kx * kx + ky * ky + kz * kz);
  if (kl < 1e-6) {
    // exactly opposite: a flat turn about the vertical (or about x when flying straight up / down)
    if (Math.abs(d.y) < 0.9) {
      kx = 0;
      ky = 1;
      kz = 0;
    } else {
      kx = 1;
      ky = 0;
      kz = 0;
    }
    kl = 1;
  }
  kx /= kl;
  ky /= kl;
  kz /= kl;
  const c = Math.cos(maxAng), s = Math.sin(maxAng);
  const kd = kx * d.x + ky * d.y + kz * d.z;
  const cx = ky * d.z - kz * d.y, cy = kz * d.x - kx * d.z, cz = kx * d.y - ky * d.x;
  d.set(d.x * c + cx * s + kx * kd * (1 - c), d.y * c + cy * s + ky * kd * (1 - c), d.z * c + cz * s + kz * kd * (1 - c)).normalize();
}

export class PuppetSystem implements FeatureSystem, HeroPlanesApi {
  readonly name = 'heroPlanes';
  readonly slots: PuppetSlot[] = [];
  private readonly strings: PuppetStrings;
  readonly cam: PuppetCam;
  /** H05 slices A/B: the hero's grab / carry / throw / ride / punches / G flow (a HeroPower when the hero is on). */
  readonly link: HeroLink;
  private stampN = 0;
  /** Real clock (s) for the string shimmer. */
  private clock = 0;
  private anchorFn: ((out: THREE.Vector3) => boolean) | null = null;
  private readonly anchor = new THREE.Vector3();
  private anchorOk = false;
  private readonly unsubs: (() => void)[] = [];
  private readonly markers: MapMarker[] = [];
  private readonly rbT = { x: 0, y: 0, z: 0 };
  private liveN = 0;
  private flyingN = 0;
  private btn: HudButtonHandle | null = null;
  private btnState = -1;
  hits = 0;
  started = 0;

  constructor(readonly ctx: GameContext) {
    for (let i = 0; i < MAX_SLOTS; i++) {
      const s = makeSlot(i);
      s.ctrl = (p, body, dt) => this.guide(s, p, body, dt);
      this.slots.push(s);
    }
    this.strings = new PuppetStrings(ctx);
    // C / a camera drag ends the puppet cam (the rig's cancel); the 🎥 button / pad CAM ride again
    this.cam = new PuppetCam(ctx, { next: (after) => this.nextForCam(after), soon: (after) => this.soonForCam(after) });
    // pad CAM toggles the puppet cam while a puppet is live (the core camera meaning comes back otherwise); the
    // keyboard's C stays the rig's (it ends the puppet cam), the context button brings it back
    ctx.input.registerAction('heroPlanes.cam', {
      label: 'Puppet cam on / off (while a puppet flies)',
      pad: ['CAM'],
      touch: 'context',
      modes: 'all',
      when: () => this.liveN > 0,
    });
    this.btn = ctx.ui.addButton({
      id: 'heroPlanes.cam', slot: 'context', label: 'PUPPET CAM', icon: '🎥', modes: 'all', priority: 25, action: 'heroPlanes.cam',
      visible: () => this.liveN > 0,
    });
    this.link = new HeroLink(ctx, this);
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────
  init(): void {
    this.strings.init();
    this.link.attach();
    const ev = this.ctx.events;
    this.unsubs.push(
      ev.on('originShift', ({ delta }) => {
        this.onShift(delta.x, delta.z);
        this.link.shift(delta.x, delta.z);
        this.cam.shift(delta.x, delta.z); // T1 hook (HEALTH-277): PuppetCam.shift was never called (side / hold shots jumped)
      }),
      ev.on('stateChanged', ({ to }) => {
        if (to === 'menu' || to === 'title' || to === 'garage') {
          this.releaseAll(true);
          this.link.ships.clear();
        }
      }),
    );
  }

  fixedUpdate(dt: number): void {
    if (this.ctx.game.state !== 'driving') return;
    this.link.fixedUpdate(dt);
  }

  postStep(): void {
    if (this.ctx.game.state !== 'driving') return;
    this.link.postStep();
  }

  update(dt: number): void {
    const ctx = this.ctx;
    const rdt = Math.min(0.1, Math.max(0, ctx.engine.realDt));
    this.clock += rdt;
    this.link.frame(rdt, dt);
    const C = HP.strings;
    let live = 0;
    let flying = 0;
    for (const s of this.slots) {
      if (!s.live) continue;
      if (s.flying) this.watch(s);
      const p = s.plane;
      s.trailClock += dt;
      if (s.flying && p) {
        // wingtips + string end follow the interpolated visual
        const root = p.visual.root;
        s.tipL.copy(s.tipLocalL).applyQuaternion(root.quaternion).add(root.position);
        s.tipR.copy(s.tipLocalR).applyQuaternion(root.quaternion).add(root.position);
        s.stringEnd.copy(root.position);
        if (s.trailClock - s.lastSample >= 0.045) this.sample(s);
      }
      if (s.hitReal >= 0) s.hitReal += rdt;
      if (s.snap >= 0 && s.snap < 1) {
        s.snap = Math.min(1, s.snap + rdt / Math.max(0.05, C.snapS));
        // the string end flies home to the anchor
        if (this.anchorOk) s.stringEnd.lerp(this.anchor, Math.min(1, s.snap * s.snap));
        if (s.snap >= 1) s.anchorFlash = 1;
      }
      s.grabFlash = Math.max(0, s.grabFlash - rdt / 0.6);
      s.anchorFlash = Math.max(0, s.anchorFlash - rdt / 0.45);
      // the slot stays on screen while its trails fade, its string snaps home, its impact is watched
      if (!s.flying) {
        const newest = s.trailN ? s.trailTime[(s.trailHead - 1 + TRAIL) % TRAIL] : -1e9;
        const trails = s.trailClock - newest < C.trailS;
        const held = s.hitReal >= 0 && s.hitReal < HP.cam.hold + 0.6 && this.cam.slot === s;
        if (!trails && (s.snap < 0 || s.snap >= 1) && s.anchorFlash <= 0 && !held) this.free(s);
      }
      if (s.live) live++;
      if (s.flying) flying++;
    }
    this.liveN = live;
    this.flyingN = flying;
    // pad CAM / the 🎥 context button
    if (ctx.input.pressed('heroPlanes.cam')) this.setCam(!this.cam.active);
    const st = this.cam.active ? 1 : 0;
    if (st !== this.btnState && this.btn) {
      this.btnState = st;
      this.btn.setLabel(st ? 'BACK' : 'PUPPET CAM');
      this.btn.setIcon(st ? '↩' : '🎥');
    }
    // the director composes the override (its update calls lateUpdate); without it, we do (once per frame anyway)
    if (this.cam.active && !ctx.features.director) ctx.cameraRig.lateUpdate?.();
    // the strings face the final camera of this frame
    this.anchorOk = live > 0 && this.readAnchor(this.anchor);
    this.tetherFrame();
    this.link.shipStringsFrame(this.strings, rdt);
    this.strings.update(this.slots, this.anchorOk ? this.anchor : null, this.clock);
  }

  /** The carry tether: from the hero's hand to the grip on the (interpolated) plane. */
  private tetherFrame(): void {
    const c = this.link.carry;
    const hero = this.link.hero;
    const p = c.plane;
    if (!c.active || !p || !hero?.active) {
      this.strings.tether(null, null, 0);
      return;
    }
    hero.handPosition(this.tHand);
    this.tGrip.copy(c.anchor).applyQuaternion(p.visual.root.quaternion).add(p.visual.root.position);
    this.strings.tether(this.tHand, this.tGrip, c.snapT >= 0 ? 1 + c.snapT * 0.5 : 1);
  }
  private readonly tHand = new THREE.Vector3();
  private readonly tGrip = new THREE.Vector3();

  dispose(): void {
    this.link.dispose();
    for (const u of this.unsubs) u();
    this.unsubs.length = 0;
    this.releaseAll(true);
    this.cam.stop(0);
    this.strings.dispose();
    this.btn?.remove();
    this.btn = null;
  }

  // ─────────────────────────────── API ───────────────────────────────
  get flying(): number {
    return this.flyingN;
  }

  get camOn(): boolean {
    return this.cam.active;
  }

  get holding(): number {
    return this.link.holding;
  }

  get riding(): number {
    return this.link.riding;
  }

  /** H06: tear sky plane `id`'s wing off from its root, riding it down. */
  ripWing(id: number, side: 'L' | 'R'): string {
    return this.link.ripWing(id, side);
  }

  get camFocus(): THREE.Vector3 | null {
    return this.cam.active ? this.cam.focus : null;
  }

  setAnchor(fn: ((out: THREE.Vector3) => boolean) | null): void {
    this.anchorFn = fn;
  }

  puppets(): PuppetInfo[] {
    const out: PuppetInfo[] = [];
    for (const s of this.slots) {
      if (!s.live || s.id < 0) continue;
      const y = s.plane?.visual.root.position.y ?? s.hitAt.y;
      out.push({
        id: s.id, name: s.name, type: s.type, target: s.target.name, targetKind: s.target.kind, phase: s.phase,
        dist: Math.round(s.flying && s.target.kind !== 'hold' ? s.dist : 0), eta: s.flying && s.eta >= 0 ? +s.eta.toFixed(1) : -1,
        speed: Math.round(s.flying ? s.speed : 0), alt: Math.round(y), age: +s.age.toFixed(1),
        brokenJoints: s.plane?.tracked?.brokenJoints.size ?? 0,
      });
    }
    return out;
  }

  puppet(id: number, target: PuppetTargetSpec, opts: { cam?: boolean } = {}): string {
    const ctx = this.ctx;
    const sky = ctx.skyTraffic;
    if (!sky) return 'error: no sky traffic (P04 is off)';
    if (!Number.isFinite(id)) return 'error: which plane? ("traffic" lists them)';
    if (target.kind === 'plane' && Number(target.id) === id) return 'error: a plane cannot crash into itself: pick another target';
    if (ctx.game.state === 'paused') ctx.game.resume();
    else if (ctx.game.state !== 'driving') ctx.game.play();
    if (ctx.game.state !== 'driving') return 'error: not playing';
    const camOn = opts.cam ?? true;
    // already on the strings: new target
    for (const s of this.slots) {
      if (!s.flying || s.id !== id) continue;
      this.setTarget(s, target);
      if (camOn) this.followCam(s);
      return `🪄 Re-aimed: ${s.name} → ${target.name} · ${(this.distTo(s) / 1000).toFixed(1)} km`;
    }
    // a free slot, else the oldest lets go
    let slot: PuppetSlot | null = null;
    const max = Math.max(1, Math.min(MAX_SLOTS, Math.round(HP.puppet.max)));
    let n = 0;
    for (const s of this.slots) if (s.flying) n++;
    if (n >= max) {
      let oldest: PuppetSlot | null = null;
      for (const s of this.slots) if (s.flying && (!oldest || s.stamp < oldest.stamp)) oldest = s;
      if (oldest) this.release(oldest.id);
    }
    for (const s of this.slots) if (!s.live) slot = slot ?? s;
    if (!slot) {
      // every slot still shows an aftermath: take the oldest one
      for (const s of this.slots) if (!s.flying && (!slot || s.stamp < slot.stamp)) slot = s;
      if (slot) this.free(slot);
    }
    if (!slot) return 'error: no puppet slot free';
    if (!sky.control(id, slot.ctrl)) return `error: no sky plane #${id} to take (gone, or already going down: "traffic" lists them)`;
    const p = sky.byId(id);
    const body = p ? this.bodyOf(p) : null;
    if (!p || !body) {
      sky.control(id, null);
      return `error: sky plane #${id} could not be taken`;
    }
    this.take(slot, p, body, target);
    const km = (this.distTo(slot) / 1000).toFixed(1);
    const eta = Math.round(this.distTo(slot) / Math.max(30, slot.cruise * HP.puppet.speedK));
    this.started++;
    if (camOn) this.followCam(slot);
    return `🪄 Puppet: ${slot.name} → ${target.name} · ${km} km · impact in ≈ ${eta} s`;
  }

  spawnPuppet(type: string, target: PuppetTargetSpec, opts: { seconds?: number; fromDeg?: number; cam?: boolean } = {}): string {
    const ctx = this.ctx;
    const sky = ctx.skyTraffic;
    if (!sky) return 'error: no sky traffic (P04 is off)';
    const t = (PLANE_TYPES.find((k) => k === type) ?? PLANE_TYPES.find((k) => k.startsWith(type)) ?? null) as PlaneTypeId | null;
    if (!t) return `error: plane type ${type}? (${PLANE_TYPES.join(', ')})`;
    if (ctx.game.state === 'paused') ctx.game.resume();
    else if (ctx.game.state !== 'driving') ctx.game.play();
    if (ctx.game.state !== 'driving') return 'error: not playing';
    // where it aims (a scratch resolve on a free-standing slot copy)
    const off = ctx.origin.offset;
    const tmp = this.scratch;
    tmp.target.kind = target.kind;
    tmp.target.ax = target.ax;
    tmp.target.az = target.az;
    tmp.target.ay = target.ay ?? NaN;
    tmp.target.id = target.id;
    tmp.target.hitY = target.hitY;
    tmp.aimAx = tmp.aimAz = NaN;
    tmp.aimY = NaN;
    this.resolveAim(tmp);
    const ax = (Number.isFinite(tmp.aimAx) ? tmp.aimAx : target.ax) - off.x;
    const az = (Number.isFinite(tmp.aimAz) ? tmp.aimAz : target.az) - off.z;
    const midAir = target.kind === 'plane' && Number.isFinite(target.ay);
    const ay = midAir ? (target.ay as number) : Number.isFinite(tmp.aimY) ? tmp.aimY : this.floorAt(ax, az);
    const cruise = SKY_SPEED[t];
    const secs = Math.max(6, Math.min(240, opts.seconds ?? 18));
    const d = Math.max(900, Math.min(40000, cruise * HP.puppet.speedK * secs));
    // from: a crossing approach by default (60° off the line from the target to you), else the compass bearing given
    let from: number;
    if (opts.fromDeg !== undefined && Number.isFinite(opts.fromDeg)) from = opts.fromDeg * DEG;
    else {
      const me = this.readAnchor(_w) ? _w : ctx.engine.camera.position;
      const b = Math.atan2(me.x - ax, -(me.z - az));
      from = b + 60 * DEG;
    }
    // compass bearing (0 = north = −Z, 90 = east = +X) → the plane starts there and flies toward the target
    const sx = ax + Math.sin(from) * d;
    const sz = az - Math.cos(from) * d;
    const floor = Math.max(this.floorAt(sx, sz), this.floorAt(ax, az));
    // above the aim (it cruises, then dives at 14°); a mid-air comes in level at the other plane's height
    const y = Math.max(floor + 220, midAir ? ay : ay + Math.max(250, d * Math.tan(10 * DEG)));
    const yaw = Math.atan2(ax - sx, az - sz);
    _e.set(0, yaw, 0);
    const pos = new THREE.Vector3(sx, y, sz);
    const quat = new THREE.Quaternion().setFromEuler(_e);
    const vel = new THREE.Vector3(Math.sin(yaw) * cruise, 0, Math.cos(yaw) * cruise);
    let id: number;
    try {
      id = sky.adopt({ type: t, pos, quat, vel });
    } catch (err) {
      return `error: could not build a ${t} (${(err as Error)?.message ?? err})`;
    }
    const p = sky.byId(id);
    if (p) p.name = `${SKY_LABEL[t]} · on the strings`;
    return this.puppet(id, target, { cam: opts.cam });
  }

  release(id?: number): string {
    const sky = this.ctx.skyTraffic;
    let n = 0;
    for (const s of this.slots) {
      if (!s.flying || (id !== undefined && s.id !== id)) continue;
      const p = s.plane;
      if (p && !p.gone && !p.hit && p.ctrl === s.ctrl) sky?.control(s.id, null);
      this.lose(s);
      n++;
    }
    return n ? `🪄 Let go of ${n} plane${n > 1 ? 's' : ''}: ${n > 1 ? 'they fly' : 'it flies'} on` : id !== undefined ? `error: #${id} is not on the strings` : 'no puppets';
  }

  pickPlane(): boolean {
    const M = this.ctx.features.map;
    if (!M) return false;
    return M.pickTarget(
      ['plane'],
      (t) => {
        if (!t) return;
        const id = Number(t.id);
        if (!this.pickTargetFor(id)) this.toast('error: the map cannot open now');
      },
      { title: 'Pick a plane to puppet', icon: '🪄', keepOpen: true },
    );
  }

  pickTargetFor(id: number): boolean {
    const M = this.ctx.features.map;
    if (!M) return false;
    return M.pickTarget(
      ['place', 'ground', 'plane', 'ship'],
      (t) => {
        if (!t) return;
        this.toast(this.puppet(id, specOf(t)));
      },
      { title: 'Pick what it crashes into', icon: '🪄', hint: this.ctx.input.lastDevice === 'touch' ? 'Tap a place, a spot, another plane or a ship' : undefined },
    );
  }

  setCam(on: boolean): string {
    if (!on) {
      if (!this.cam.active) return 'puppet cam is off';
      this.cam.stop();
      return '🎥 back to your camera';
    }
    const s = this.newest(true) ?? this.newest(false);
    if (!s) return 'error: no puppet to watch (puppet nearest to <place>)';
    this.followCam(s);
    return `🎥 puppet cam: ${s.name}`;
  }

  // ─────────────────────────────── taking a plane ───────────────────────────────
  /** A free-standing slot for resolving aims without touching live ones. */
  private readonly scratch = makeSlot(-1);

  private take(s: PuppetSlot, p: SkyPlane, body: RAPIER_T.RigidBody, target: PuppetTargetSpec): void {
    const H = HP.puppet;
    s.live = true;
    s.flying = true;
    s.id = p.id;
    s.plane = p;
    s.name = p.name.split(' · ').slice(0, 2).join(' · ');
    s.type = p.type;
    s.stamp = ++this.stampN;
    const dims = p.visual.dims;
    s.span = Math.max(8, dims.span);
    s.length = Math.max(8, dims.length);
    s.cruise = Math.max(40, p.cruise || SKY_SPEED[p.type] || 150);
    const t = body.translation(this.rbT);
    const v = p.vel;
    const hs = Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
    s.speed = Math.max(30, hs || p.speed);
    if (hs > 5) s.dir.set(v.x / hs, v.y / hs, v.z / hs);
    else s.dir.set(Math.sin(p.yaw), 0, Math.cos(p.yaw));
    s.yaw = Math.atan2(s.dir.x, s.dir.z);
    s.bank = p.bank || 0;
    s.yawRate = 0;
    s.phase = 'cruise';
    s.age = 0;
    s.nearT = 0;
    s.jolt = H.jolt;
    s.lift = 0;
    s.dist = 0;
    s.eta = -1;
    s.facing = 0;
    s.groundT = 0;
    s.floorT = 0;
    s.refT = 0;
    s.tvel.set(0, 0, 0);
    s.hitReal = -1;
    s.snap = -1;
    s.grabFlash = 1;
    s.anchorFlash = 0.7;
    s.trailHead = 0;
    s.trailN = 0;
    s.trailClock = 0;
    s.lastSample = -1;
    s.stringEnd.copy(p.visual.root.position);
    this.wingtips(s, p);
    this.setTarget(s, target);
    // on (or just above) the ground, or crawling: the strings rip it into the air, climbing toward the target
    s.groundY = this.floorAt(t.x, t.z);
    if (t.y - s.groundY < 40 || s.speed < s.cruise * 0.4) {
      s.phase = 'lift';
      s.lift = 2.4;
      s.speed = Math.max(s.speed, s.cruise * H.liftSpeedK);
      const dx = s.aim.x - t.x, dz = s.aim.z - t.z;
      const dh = Math.sqrt(dx * dx + dz * dz) || 1;
      const c = Math.cos(H.liftDeg * DEG), sn = Math.sin(H.liftDeg * DEG);
      s.dir.set((dx / dh) * c, sn, (dz / dh) * c);
      s.yaw = Math.atan2(s.dir.x, s.dir.z);
      body.setTranslation({ x: t.x, y: t.y + 1.5, z: t.z }, true);
    }
    // the flight route is over: whatever SkyFlights planned, the strings fly it now
    this.ctx.events.emit('heroAction', { kind: 'puppet', position: p.visual.root.position, id: p.id, size: s.span, distance: this.distTo(s) });
    try {
      this.ctx.cameraRig.shake(0.18, 0.35);
    } catch {
      /* no rig */
    }
  }

  private setTarget(s: PuppetSlot, target: PuppetTargetSpec): void {
    const T = s.target;
    T.kind = target.kind;
    T.ax = target.ax;
    T.az = target.az;
    T.ay = target.ay ?? NaN;
    T.name = target.name;
    T.id = target.id;
    T.hitY = target.hitY;
    s.aimAx = s.aimAz = NaN;
    s.aimY = NaN;
    s.refined = false;
    s.nearT = 0;
    s.refT = 0;
    if (s.phase === 'dive') s.phase = 'cruise';
    if (T.kind === 'hold') {
      const pp = s.plane?.visual.root.position;
      s.holdY = pp ? Math.max(pp.y, this.floorAt(pp.x, pp.z) + HP.puppet.minCruiseAgl) : s.holdY;
    }
    this.resolveAim(s);
    if (T.kind === 'plane') this.ctx.skyTraffic?.pin(Number(T.id), 30);
    // a first aim point now (the cam / report read it before the first fixed step)
    this.updateAim(s, 0);
  }

  /** Wingtips in root space: the outermost point of the wing boxes (rest pose). */
  private wingtips(s: PuppetSlot, p: SkyPlane): void {
    let best: { x: number; y: number; z: number } | null = null;
    let bx = 0;
    for (const part of p.visual.parts) {
      if (part.kind !== 'wing') continue;
      const x = Math.abs(part.boxCenter.x) + part.halfExtents.x;
      if (x > bx) {
        bx = x;
        best = { x, y: part.boxCenter.y, z: part.boxCenter.z };
      }
    }
    if (!best) best = { x: s.span * 0.48, y: 0, z: -s.length * 0.1 };
    s.tipLocalL.set(best.x * 0.98, best.y, best.z);
    s.tipLocalR.set(-best.x * 0.98, best.y, best.z);
  }

  private bodyOf(p: SkyPlane): RAPIER_T.RigidBody | null {
    const b = p.tracked?.body;
    if (!b) return null;
    try {
      return this.ctx.physics.world.bodies.contains(b.handle) ? b : null;
    } catch {
      return null;
    }
  }

  // ─────────────────────────────── aim ───────────────────────────────
  /** Static aim height (towers, the tallest building near a spot, ground / water); moving targets update per step. */
  private resolveAim(s: PuppetSlot): void {
    const ctx = this.ctx;
    const T = s.target;
    const off = ctx.origin.offset;
    if (T.kind === 'plane') {
      s.aimKind = 'plane';
      return;
    }
    if (T.kind === 'me') {
      s.aimKind = 'me';
      return;
    }
    if (T.kind === 'hold') {
      s.aimKind = 'hold';
      return;
    }
    if (T.kind === 'ship') {
      s.aimKind = 'ship';
      const lx = T.ax - off.x, lz = T.az - off.z;
      s.aimY = (ctx.terrain?.waterAt?.(lx, lz) ?? 0) + 6;
      return;
    }
    if (Number.isFinite(T.ay)) {
      s.aimY = T.ay as number;
      s.aimKind = 'ground';
      return;
    }
    const tw = ctx.commands.aimAt(T.ax, T.az); // T1 hook (ASK-T4-mxpvz9dg): towers, then registered aim providers
    if (tw !== null && tw !== undefined && Number.isFinite(tw)) {
      s.aimY = tw;
      s.aimKind = 'tower';
      return;
    }
    const lx = T.ax - off.x, lz = T.az - off.z;
    const b = this.tallestNear(lx, lz, HP.puppet.buildingSearch);
    if (b) {
      s.aimAx = b.x + off.x;
      s.aimAz = b.z + off.z;
      s.aimY = b.y + b.h * HP.puppet.buildingAimK;
      s.aimKind = 'building';
      return;
    }
    if (T.hitY !== undefined && Number.isFinite(T.hitY)) {
      // a building outside the start city's data (another city, a megastructure): where the crosshair hit it
      s.aimY = T.hitY;
      s.aimKind = 'building';
      return;
    }
    const g = this.ground(lx, lz);
    const w = this.water(lx, lz);
    if (w !== null && w > g) {
      s.aimY = w + 1;
      s.aimKind = 'water';
    } else {
      s.aimY = g + 1.5;
      s.aimKind = 'ground';
    }
  }

  /** The tallest building of the start city within r of a LOCAL point (prefers tall over near). */
  private tallestNear(x: number, z: number, r: number): { x: number; y: number; z: number; h: number } | null {
    const list = this.ctx.world.data?.buildings;
    if (!list?.length) return null;
    let best = -1;
    let bs = -Infinity;
    const r2 = r * r;
    for (let i = 0; i < list.length; i++) {
      const b = list[i];
      const dx = b.x - x, dz = b.z - z;
      const d2 = dx * dx + dz * dz;
      if (d2 > r2 || b.h < 12) continue;
      const sc = b.h - 0.4 * Math.sqrt(d2);
      if (sc > bs) {
        bs = sc;
        best = i;
      }
    }
    return best >= 0 ? list[best] : null;
  }

  /** The LOCAL aim point for this step (`s.aim`), lead included for moving targets. */
  private updateAim(s: PuppetSlot, dt: number, px = NaN, py = NaN, pz = NaN): void {
    const ctx = this.ctx;
    const T = s.target;
    const off = ctx.origin.offset;
    const sky = ctx.skyTraffic;
    let moving = false;
    if (T.kind === 'plane') {
      const id = Number(T.id);
      const q = sky?.byId(id) ?? null;
      s.refT -= dt;
      if (q && !q.gone) {
        s.traw.copy(q.visual.root.position);
        s.tvel.copy(q.vel);
        moving = !q.hit;
      } else {
        // a data-tier flight (pinned real below: colliders for a physical mid-air): its data position, dead reckoning between
        const inf = s.refT <= 0 ? sky?.info(id) ?? null : null;
        if (inf && !inf.hit) {
          s.traw.set(inf.ax - off.x, inf.alt, inf.az - off.z);
          const h = inf.heading * DEG;
          s.tvel.set(Math.sin(h) * inf.speed, 0, -Math.cos(h) * inf.speed);
        } else s.traw.addScaledVector(s.tvel, dt);
        moving = true;
      }
      if (s.refT <= 0) {
        s.refT = 4;
        sky?.pin(id, 20);
      }
      s.aim.copy(s.traw);
    } else if (T.kind === 'hold') {
      // straight on, 2 km ahead at the held altitude (it never closes in: no impact, no dive)
      const pp = s.plane?.visual.root.position;
      const x = Number.isFinite(px) ? px : pp?.x ?? 0;
      const z = Number.isFinite(pz) ? pz : pp?.z ?? 0;
      const hl = Math.sqrt(s.dir.x * s.dir.x + s.dir.z * s.dir.z) || 1;
      s.aim.set(x + (s.dir.x / hl) * 2000, s.holdY, z + (s.dir.z / hl) * 2000);
      return;
    } else if (T.kind === 'me') {
      if (this.readAnchor(s.aim)) {
        s.aim.y -= 0.6;
        this.anchorVel(s.tvel);
        moving = true;
      }
    } else {
      if (T.kind === 'ship') {
        s.refT -= dt;
        if (s.refT <= 0) {
          s.refT = 0.5;
          gatherMarkers(ctx, this.markers, 'ship');
          for (const m of this.markers) {
            if (m.id !== T.id) continue;
            T.ax = m.ax;
            T.az = m.az;
            const hd = (m.heading ?? 0) * DEG;
            s.tvel.set(Math.sin(hd) * (m.speed ?? 0), 0, -Math.cos(hd) * (m.speed ?? 0));
            break;
          }
          this.markers.length = 0;
        }
        moving = s.tvel.lengthSq() > 1;
      }
      const ax = Number.isFinite(s.aimAx) ? s.aimAx : T.ax;
      const az = Number.isFinite(s.aimAz) ? s.aimAz : T.az;
      if (!Number.isFinite(s.aimY)) this.resolveAim(s);
      s.aim.set(ax - off.x, Number.isFinite(s.aimY) ? s.aimY : 0, az - off.z);
    }
    // lead pursuit: where the target will be when we get there
    if (moving && Number.isFinite(px)) {
      const dx = s.aim.x - px, dy = s.aim.y - py, dz = s.aim.z - pz;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      const tgo = Math.min(8, d / Math.max(60, s.speed));
      s.aim.addScaledVector(s.tvel, tgo);
    }
  }

  // ─────────────────────────────── guidance (fixed step, inside AirTraffic) ───────────────────────────────
  private guide(s: PuppetSlot, p: SkyPlane, body: RAPIER_T.RigidBody, dt: number): void {
    if (!s.flying || s.plane !== p) return;
    const H = HP.puppet;
    const t = body.translation(this.rbT);
    const px = t.x, py = t.y, pz = t.z;
    s.age += dt;
    if (s.lift > 0) s.lift -= dt;
    if (s.jolt > 0) s.jolt = Math.max(0, s.jolt - dt);
    // the ground resolves better once we are close (terrain detail streams in near the camera)
    if (!s.refined && s.dist > 0 && s.dist < 2500 && (s.target.kind === 'place' || s.target.kind === 'ground')) {
      s.refined = true;
      if (!Number.isFinite(s.target.ay)) {
        s.aimAx = s.aimAz = NaN;
        s.aimY = NaN;
        this.resolveAim(s);
      }
    }
    this.updateAim(s, dt, px, py, pz);
    const hold = s.target.kind === 'hold';
    if (hold && s.phase === 'lift') s.holdY = Math.max(s.holdY, py);
    const ax = s.aim.x, ay = s.aim.y, az = s.aim.z;
    const dx = ax - px, dy = ay - py, dz = az - pz;
    const dh = Math.sqrt(dx * dx + dz * dz);
    const dist = Math.sqrt(dh * dh + dy * dy);
    s.dist = dist;
    // ── impact: the aim point, or the ground / water under it (where no colliders are streamed) ──
    if (dist < Math.max(H.hitRadius, s.length * 0.35)) {
      this.impact(s, p, 'aim', px, py, pz);
      return;
    }
    s.groundT -= dt;
    if (s.groundT <= 0 || py - s.groundY < 150) {
      s.groundY = this.floorAt(px, pz);
      s.groundT = py - s.groundY > 800 ? 0.5 : 0.15;
    }
    if (s.lift <= 0 && py < s.groundY + H.groundClear) {
      this.impact(s, p, 'ground', px, py, pz);
      return;
    }
    // airborne on the strings: gear, flaps and landing lights up (a plane on approach / ripped off the apron)
    if (p.gearShown > 0 && s.lift <= 0 && py - s.groundY > 30) {
      p.gearShown = 0;
      try {
        p.visual.setControls({ aileron: 0, elevator: 0, rudder: 0, flaps: 0, gear: 0 });
        if (p.type !== 'wraith') p.visual.setLights({ nav: true, strobe: true, beacon: true, landing: false });
      } catch {
        /* disposed */
      }
    }
    // ── where to fly ──
    const glide = Math.atan2(py - ay, Math.max(1, dh));
    const glideMin = H.glideDeg * DEG;
    if (s.phase === 'lift' && s.lift <= 0) s.phase = 'cruise';
    if (s.phase === 'cruise' && glide >= glideMin) s.phase = 'dive';
    let wx: number, wy: number, wz: number;
    const ih = 1 / Math.max(1e-3, dh);
    if (s.phase === 'lift') {
      const c = Math.cos(H.liftDeg * DEG);
      wx = dx * ih * c;
      wz = dz * ih * c;
      wy = Math.sin(H.liftDeg * DEG);
    } else if (s.phase === 'dive' || ay > py - 30 || dist < H.nearM) {
      // straight at it (lead pursuit: the aim already leads a moving target)
      wx = dx / dist;
      wy = dy / dist;
      wz = dz / dist;
    } else {
      // hold height while it lines up (never below the ground ahead + minCruiseAgl)
      s.floorT -= dt;
      if (s.floorT <= 0) {
        s.floorT = 1;
        s.floorY = this.floorAhead(px, pz, s.dir) + H.minCruiseAgl;
      }
      const holdY = Math.max(py, s.floorY);
      wx = dx * ih;
      wz = dz * ih;
      wy = Math.max(-0.12, Math.min(0.25, (holdY - py) * 0.01));
    }
    const wl = Math.sqrt(wx * wx + wy * wy + wz * wz) || 1;
    wx /= wl;
    wy /= wl;
    wz /= wl;
    // ── turn (it always connects: the limit escalates once it is close) ──
    let rate = dist > H.midM ? H.turnFar : dist > H.nearM ? H.turnMid : H.turnNear;
    if (dist <= H.nearM) {
      s.nearT += dt;
      rate *= 1 + H.escalate * s.nearT;
    }
    rotateToward(s.dir, wx, wy, wz, rate * DEG * dt);
    // ── speed: 1.3 × cruise, harder beyond farBoostM ──
    let want = s.cruise * H.speedK;
    if (dist > H.farBoostM) want *= Math.min(H.farBoostMax, 1 + ((dist - H.farBoostM) / Math.max(1, H.farBoostM)) * (H.farBoostMax - 1));
    if (s.phase === 'dive') want *= 1.08;
    if (hold) want = s.cruise;
    const acc = H.accel * dt;
    s.speed += Math.max(-acc, Math.min(acc, want - s.speed));
    // ── attitude: coordinated bank from the turn rate (+ the shudder when the strings bite) ──
    const yaw = Math.atan2(s.dir.x, s.dir.z);
    let dyaw = yaw - s.yaw;
    dyaw = Math.atan2(Math.sin(dyaw), Math.cos(dyaw));
    s.yaw = yaw;
    const yr = dt > 0 ? dyaw / dt : 0;
    s.yawRate += (yr - s.yawRate) * Math.min(1, dt * 4);
    let bankT = Math.max(-1.25, Math.min(1.25, -Math.atan((s.yawRate * s.speed) / 9.81)));
    if (s.jolt > 0) bankT += Math.sin(s.age * 17) * 0.22 * (s.jolt / Math.max(0.01, H.jolt));
    s.bank += (bankT - s.bank) * Math.min(1, dt * 2.2);
    const pitch = Math.asin(Math.max(-1, Math.min(1, s.dir.y)));
    _e.set(-pitch, yaw, s.bank);
    _q.setFromEuler(_e);
    body.setRotation(_q, true);
    body.setAngvel(ZERO, true);
    _v.copy(s.dir).multiplyScalar(s.speed);
    body.setLinvel(_v, true);
    // P04 reads these (missile leads, the map, info)
    p.vel.copy(_v);
    p.yaw = yaw;
    p.speed = s.speed;
    p.alt = py;
    p.bank = s.bank;
    s.facing = (s.dir.x * dx + s.dir.y * dy + s.dir.z * dz) / Math.max(1e-3, dist);
    s.eta = s.facing > 0.85 && !hold ? dist / Math.max(1, s.speed) : -1;
  }

  // ─────────────────────────────── impacts ───────────────────────────────
  /** The analytic impact (inside the fixed step): D01 → planeImpact → total breakup. */
  private impact(s: PuppetSlot, p: SkyPlane, cause: 'aim' | 'ground', px: number, py: number, pz: number): void {
    const ctx = this.ctx;
    s.flying = false;
    s.phase = 'impact';
    s.hitAt.set(px, py, pz);
    const vel = _v.copy(s.dir).multiplyScalar(s.speed);
    const midAir = cause === 'aim' && s.target.kind === 'plane';
    let surface: ImpactSurface = 'ground';
    let outcome: CrashOutcome = 'groundCrash';
    if (midAir) surface = 'other';
    else if (cause === 'aim' && (s.aimKind === 'building' || s.aimKind === 'tower')) {
      surface = 'building';
      outcome = 'building';
    } else if (this.isWater(px, py, pz)) {
      surface = 'water';
      outcome = 'waterCrash';
    }
    ctx.skyTraffic?.markHit(p);
    this.aftermath(s, p, vel, surface, outcome, true);
    // a mid-air: the other plane goes too
    if (midAir) {
      const q = ctx.skyTraffic?.byId(Number(s.target.id)) ?? null;
      if (q && !q.gone && !q.hit && q.visual.root.position.distanceTo(s.hitAt) < 40 + s.length + q.visual.dims.length) {
        ctx.skyTraffic?.markHit(q);
        try {
          ctx.breakup.explodeTotal(q.tracked);
        } catch {
          /* gone */
        }
      }
    }
  }

  /** The plane hit something physically (near you, colliders streamed) or was shot down while on the strings. */
  private physicalHit(s: PuppetSlot, p: SkyPlane): void {
    s.flying = false;
    s.phase = 'impact';
    s.hitAt.copy(p.visual.root.position);
    const vel = _v.copy(s.dir).multiplyScalar(s.speed);
    const surface: ImpactSurface = this.isWater(s.hitAt.x, s.hitAt.y, s.hitAt.z) ? 'water' : 'ground';
    this.aftermath(s, p, vel, surface, surface === 'water' ? 'waterCrash' : 'groundCrash', false);
  }

  private aftermath(s: PuppetSlot, p: SkyPlane, vel: THREE.Vector3, surface: ImpactSurface, outcome: CrashOutcome, analytic: boolean): void {
    const ctx = this.ctx;
    const H = HP.puppet;
    const pos = s.hitAt;
    const massT = Math.max(1, p.visual.mass / 1000);
    const air = surface === 'other';
    if (!air) {
      // D01 first (its plane-event bridges skip what was just applied here)
      try {
        ctx.damage?.apply({
          position: pos, radius: Math.max(12, s.span * H.damageSpanK), impulse: s.speed * Math.sqrt(Math.min(600, massT)),
          kind: 'impact', source: 'hero.puppet', velocity: vel, dir: s.dir, falloff: 'smooth',
        });
      } catch (err) {
        console.warn('[puppet] damage.apply failed', err);
      }
      if (analytic) ctx.events.emit('planeImpact', { position: pos, velocity: vel, outcome, surface, energy: 0.5 * p.visual.mass * s.speed * s.speed, normalSpeed: s.speed, tracked: p.tracked });
    }
    // total breakup (fireball, burning pieces carrying the momentum) unless the crash already tore everything apart
    const tr = p.tracked;
    if (tr && tr.brokenJoints.size < p.visual.joints.length) {
      try {
        ctx.breakup.explodeTotal(tr);
      } catch {
        /* gone */
      }
    }
    if (surface === 'water') ctx.fx.splash?.({ position: pos, velocity: vel, size: Math.max(20, s.span) });
    s.hitReal = 0;
    s.snap = 0;
    this.hits++;
    const me = this.readAnchor(_w) ? _w.distanceTo(pos) : 0;
    ctx.events.emit('heroAction', { kind: 'puppetHit', position: pos, id: s.id, size: s.span, distance: me });
  }

  /** Lost without an impact (let go, boarded, despawned, someone else took the controls): the string snaps home. */
  private lose(s: PuppetSlot): void {
    if (!s.flying) return;
    s.flying = false;
    s.phase = 'impact';
    s.snap = 0;
    s.hitReal = -1;
    const pos = s.plane?.visual.root.position ?? s.stringEnd;
    s.hitAt.copy(pos);
    this.ctx.events.emit('heroAction', { kind: 'puppetLost', position: pos, id: s.id, size: s.span });
  }

  /** Per frame: the plane went away, was hit physically, or someone else took the controls. */
  private watch(s: PuppetSlot): void {
    const p = s.plane;
    if (!p || p.gone) {
      this.lose(s);
      return;
    }
    if (p.hit) {
      this.physicalHit(s, p);
      return;
    }
    if (p.ctrl !== s.ctrl) this.lose(s);
  }

  private free(s: PuppetSlot): void {
    s.live = false;
    s.flying = false;
    s.plane = null;
    s.id = -1;
    s.snap = -1;
    s.hitReal = -1;
    s.trailN = 0;
    s.grabFlash = 0;
    s.anchorFlash = 0;
    if (this.cam.slot === s) this.cam.slotGone(s);
  }

  private releaseAll(quiet: boolean): void {
    const sky = this.ctx.skyTraffic;
    for (const s of this.slots) {
      if (s.flying) {
        const p = s.plane;
        if (p && !p.gone && !p.hit && p.ctrl === s.ctrl) sky?.control(s.id, null);
      }
      this.free(s);
    }
    this.cam.stop(quiet ? 0 : undefined);
    this.liveN = 0;
    this.flyingN = 0;
  }

  // ─────────────────────────────── trails ───────────────────────────────
  private sample(s: PuppetSlot): void {
    const i = s.trailHead;
    s.trailL[i * 3] = s.tipL.x;
    s.trailL[i * 3 + 1] = s.tipL.y;
    s.trailL[i * 3 + 2] = s.tipL.z;
    s.trailR[i * 3] = s.tipR.x;
    s.trailR[i * 3 + 1] = s.tipR.y;
    s.trailR[i * 3 + 2] = s.tipR.z;
    s.trailTime[i] = s.trailClock;
    s.trailHead = (i + 1) % TRAIL;
    s.trailN = Math.min(TRAIL, s.trailN + 1);
    s.lastSample = s.trailClock;
  }

  // ─────────────────────────────── cam ───────────────────────────────
  private followCam(s: PuppetSlot): void {
    this.cam.start(s);
  }

  /** The flying slot to watch after `after`: the soonest impact (known eta), else the newest. */
  private nextForCam(after: PuppetSlot | null): PuppetSlot | null {
    let best: PuppetSlot | null = null;
    for (const s of this.slots) {
      if (s === after || !s.live || !s.flying) continue;
      if (!best) best = s;
      else if (s.eta >= 0 && (best.eta < 0 || s.eta < best.eta)) best = s;
      else if (s.eta < 0 && best.eta < 0 && s.stamp > best.stamp) best = s;
    }
    return best;
  }

  /** Another flying slot about to hit (its side shot is due), the soonest, else null. */
  private soonForCam(after: PuppetSlot): PuppetSlot | null {
    const lead = HP.cam.sideEta + 0.8;
    let best: PuppetSlot | null = null;
    for (const s of this.slots) {
      if (s === after || !s.live || !s.flying || s.eta < 0 || s.eta > lead || s.facing < 0.9) continue;
      if (!best || s.eta < best.eta) best = s;
    }
    return best;
  }

  private newest(flyingOnly: boolean): PuppetSlot | null {
    let best: PuppetSlot | null = null;
    for (const s of this.slots) if (s.live && (!flyingOnly || s.flying) && (!best || s.stamp > best.stamp)) best = s;
    return best;
  }

  // ─────────────────────────────── queries ───────────────────────────────
  /** Where the strings start: the hero's hand (H01), else what you control. */
  private readAnchor(out: THREE.Vector3): boolean {
    if (this.anchorFn) {
      try {
        if (this.anchorFn(out)) return true;
      } catch {
        /* the hero went away */
      }
    }
    const ctx = this.ctx;
    const f = ctx.walker.focus;
    if (ctx.walker.active && f) {
      out.copy(f);
      out.y += 0.6;
      return true;
    }
    if (ctx.game.mode === 'plane' && ctx.planes.active) {
      out.copy(ctx.planes.state.position);
      out.y += 3;
      return true;
    }
    if (ctx.game.mode === 'car' && ctx.vehicle.active) {
      out.copy(ctx.vehicle.state.position);
      out.y += 1.7;
      return true;
    }
    const pf = ctx.control.active.focus;
    if (pf) {
      out.copy(pf);
      out.y += 1.5;
      return true;
    }
    return false;
  }

  private anchorVel(out: THREE.Vector3): void {
    const ctx = this.ctx;
    if (ctx.game.mode === 'plane' && ctx.planes.active) out.copy(ctx.planes.state.velocity);
    else if (ctx.game.mode === 'car' && ctx.vehicle.active) out.copy(ctx.vehicle.state.velocity);
    else out.set(0, 0, 0);
  }

  private ground(x: number, z: number): number {
    try {
      // Z02: exact near the camera, the natural terrain height far away (no hitches 30 km out)
      const g = skyGround(this.ctx, x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  private water(x: number, z: number): number | null {
    try {
      const w = this.ctx.terrain?.waterAt?.(x, z);
      return w === undefined || w === null || !Number.isFinite(w) ? null : w;
    } catch {
      return null;
    }
  }

  /** Ground or water surface (whichever is higher) at a LOCAL point. */
  private floorAt(x: number, z: number): number {
    const g = this.ground(x, z);
    const w = this.water(x, z);
    return w !== null && w > g ? w : g;
  }

  private isWater(x: number, y: number, z: number): boolean {
    const w = this.water(x, z);
    return w !== null && w > this.ground(x, z) && y < w + 12;
  }

  /** Highest floor along 1.5 km ahead (holding height over hills). */
  private floorAhead(x: number, z: number, dir: THREE.Vector3): number {
    const hl = Math.sqrt(dir.x * dir.x + dir.z * dir.z) || 1;
    const fx = dir.x / hl, fz = dir.z / hl;
    let m = this.floorAt(x, z);
    for (let d = 375; d <= 1500; d += 375) m = Math.max(m, this.floorAt(x + fx * d, z + fz * d));
    return m;
  }

  /** Metres from the plane to its aim point (now). */
  private distTo(s: PuppetSlot): number {
    const p = s.plane?.visual.root.position;
    return p ? p.distanceTo(s.aim) : 0;
  }

  private onShift(dx: number, dz: number): void {
    for (const s of this.slots) {
      if (!s.live) continue;
      for (const v of [s.hitAt, s.tipL, s.tipR, s.stringEnd, s.aim, s.traw]) {
        v.x -= dx;
        v.z -= dz;
      }
      for (let i = 0; i < TRAIL; i++) {
        s.trailL[i * 3] -= dx;
        s.trailL[i * 3 + 2] -= dz;
        s.trailR[i * 3] -= dx;
        s.trailR[i * 3 + 2] -= dz;
      }
    }
  }

  private toast(r: string): void {
    if (!r) return;
    const err = r.startsWith('error');
    this.ctx.events.emit('toast', { text: err ? `⚠ ${r.replace(/^error:?\s*/, '')}` : r, ms: err ? 2200 : 2800 });
  }
}

/** A map pick → a puppet target. */
export function specOf(t: MapTarget): PuppetTargetSpec {
  const kind = t.kind === 'plane' ? 'plane' : t.kind === 'ship' ? 'ship' : t.kind === 'place' ? 'place' : 'ground';
  return { kind, ax: t.ax, az: t.az, name: t.name || (kind === 'ground' ? 'the spot' : kind), id: t.id };
}
