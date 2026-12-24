/**
 * FR-0025 · HIT ON YOUR OWN PLANE (T7): `hit me [wing left|wing right|engine|tail|nose] [small|medium|big]`. A flash on the
 * part, then fire and black smoke that ride on the plane (Plume.ts) and a smoke trail in the sky behind it; from the
 * cockpit the blast washes over the canopy and the pilot looks round at the fire. Visual only unless `real` is given.
 */
import * as THREE from 'three';
import type { GameContext, TrailHandle } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import type { PlanePartInfo, PlaneTypeId, PlaneVisual, TrackedPlane } from '../../plane/types';
import { warmMaterials } from '../../core/warm';
import { len3 } from '../../core/math';
import { PH, type HitPart, type HitSize } from './config';
import { Plume, plumeGeometry } from './Plume';

const NAME = 'planehit';

export interface PlaneHitApi {
  /** `hit me …` (the words after "me"). Report text ("error: …"). */
  command(args: string[]): string;
  /** `blast <tier> here visual` while flying: the blast goes off ON the plane. null = not flying, do the normal blast. */
  fromBlast(tier: string): string | null;
}

declare module '../../game/features' {
  interface FeatureMap {
    planehit: PlaneHitApi;
  }
}
declare module '../../core/events' {
  interface GameEvents {
    /** Something hit the plane you fly (`hit me`): LOCAL position of the part, radius = the fireball. Visual unless `real`. */
    'planehit.hit': { plane: TrackedPlane | null; part: string; size: HitSize; position: THREE.Vector3; radius: number; real: boolean };
  }
}

const SIZES: readonly HitSize[] = ['small', 'medium', 'big'];
const LABEL: Record<HitPart, string> = { left: 'left wing', right: 'right wing', engine: 'engine', tail: 'tail', nose: 'nose' };
/** A bubble canopy or big side windows: the pilot can look back at the wing. The others look out of the side window. */
const OPEN_VIEW: ReadonlySet<PlaneTypeId> = new Set<PlaneTypeId>(['viper', 'hammerhead', 'wraith', 'prop', 'glider']);
const JETS: ReadonlySet<PlaneTypeId> = new Set<PlaneTypeId>(['viper', 'hammerhead', 'wraith']);
const SLOTS = 3;

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _s = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _y = new THREE.Vector3();
const X = new THREE.Vector3(1, 0, 0);
const UP = new THREE.Vector3(0, 1, 0);
const clamp = THREE.MathUtils.clamp;
const smooth = (x: number) => {
  const t = clamp(x, 0, 1);
  return t * t * (3 - 2 * t);
};

interface Hit {
  live: boolean;
  plume: Plume;
  part: PlanePartInfo | null;
  name: string;
  size: HitSize;
  local: THREE.Vector3;
  side: number;
  age: number;
  end: number;
  r: number;
  prev: THREE.Vector3;
  vel: THREE.Vector3;
  trail: TrailHandle | null;
}

class PlaneHitSystem implements FeatureSystem, PlaneHitApi {
  readonly name = NAME;
  private geo: THREE.InstancedBufferGeometry | null = null;
  private readonly hits: Hit[] = [];
  private canopy: Plume | null = null;
  private offs: (() => void)[] = [];
  /** The hit the cockpit reacts to (the newest). */
  private lead: Hit | null = null;
  private glanceT = -1;
  private glanceHold = 0;

  constructor(readonly ctx: GameContext) {}

  init(): void {
    const { ctx } = this;
    this.geo = plumeGeometry(clamp(0.35 + 0.65 * ctx.quality.base.particleScale, 0.5, 1));
    this.canopy = new Plume(this.geo, 1);
    ctx.engine.scene.add(this.canopy.mesh);
    for (let i = 0; i < SLOTS; i++) {
      const plume = new Plume(this.geo, 0);
      ctx.engine.scene.add(plume.mesh);
      this.hits.push({ live: false, plume, part: null, name: '', size: 'medium', local: new THREE.Vector3(), side: 0, age: 0, end: 0, r: 1, prev: new THREE.Vector3(), vel: new THREE.Vector3(), trail: null });
    }
    warmMaterials(ctx, [{ material: this.canopy.mat, geometry: this.geo }]);
    const clear = () => this.clear();
    this.offs.push(
      ctx.events.on('planeSpawned', clear),
      ctx.events.on('carReset', clear),
      ctx.events.on('filming.reset', clear),
    );
  }

  get flying(): boolean {
    const P = this.ctx.planes;
    return this.ctx.game.mode === 'plane' && !!P?.active && !!P.visual && !P.crashed;
  }

  // ── commands ──
  command(w: string[]): string {
    if (w.includes('off') || w.includes('stop') || w.includes('clear')) {
      const n = this.hits.filter((h) => h.live && h.age < h.end).length;
      for (const h of this.hits) this.burnOut(h);
      this.glanceT = -1;
      return `hit off (${n} fire${n === 1 ? '' : 's'} on the plane burning out)`;
    }
    if (!this.flying) return 'error: hit me needs a plane you fly (fly hammerhead …)';
    let part: HitPart = 'right';
    let engine = 0;
    let size: HitSize = 'medium';
    let burn = NaN;
    let look = PH.glance.on ? PH.glance.hold : -1;
    for (let i = 0; i < w.length; i++) {
      const k = w[i];
      const n = parseFloat(w[i + 1] ?? '');
      if (k === 'left' || k === 'right' || k === 'tail' || k === 'nose') part = k;
      else if (k === 'wing' || k === 'real' || k === 'visual' || k === 'on' || k === 'the') continue;
      else if (k === 'engine') {
        part = 'engine';
        if (Number.isFinite(n)) {
          engine = Math.round(n);
          i++;
        }
      } else if ((SIZES as readonly string[]).includes(k)) size = k as HitSize;
      else if (k === 'large' || k === 'huge') size = 'big';
      else if (k === 'for') {
        if (!(n > 0)) return 'error: hit me … for <seconds>';
        burn = n;
        i++;
      } else if (k === 'look') {
        look = PH.glance.hold;
        if (n > 0) {
          look = Math.min(60, n);
          i++;
        }
      } else if (k === 'nolook' || k === 'noglance') look = -1;
      else return `error: hit me: what is "${k}"? hit me [wing left|wing right|engine [n]|tail|nose] [small|medium|big] [for S] [look S|nolook] [real]`;
    }
    return this.hit(part, engine, size, burn, look, w.includes('real'));
  }

  fromBlast(tier: string): string | null {
    const st = this.ctx.planes?.state;
    if (!this.flying || !st || !(st.airspeed > 30) || !(st.altitudeAgl > 15)) return null;
    return this.hit('right', 0, tier === 'small' ? 'small' : tier === 'medium' ? 'medium' : 'big', NaN, PH.glance.on ? PH.glance.hold : -1, false);
  }

  /** Where the hit sits: the part that carries it and the point on its skin (root space → _p). */
  private spot(vis: PlaneVisual, part: HitPart, engine: number): { info: PlanePartInfo; name: string } | string {
    const P = vis.partByName;
    if (part === 'left' || part === 'right') {
      const s = part === 'left' ? 'L' : 'R';
      const root = P[`wing${s}1`];
      if (!root) return `error: this plane has no ${LABEL[part]}`;
      const sx = part === 'left' ? 1 : -1;
      // on the inner wing (it stays with you when "wing … half" tears the outer one off), at the leading edge
      const j = vis.joints.find((x) => x.id === `wing${s}1|wing${s}2`);
      const outer = P[`wing${s}2`];
      if (j) _p.copy(j.position);
      else _p.copy(root.boxCenter).setX(root.boxCenter.x + sx * root.halfExtents.x * 0.6);
      _p.x *= 0.92;
      const lead = outer ? outer.boxCenter.z + outer.halfExtents.z : root.boxCenter.z + root.halfExtents.z * 0.5;
      _p.z = Math.max(_p.z, lead);
      _p.y += 0.2;
      return { info: root, name: LABEL[part] };
    }
    if (part === 'engine') {
      if (!vis.engines.length) return 'error: this plane has no engine';
      const e = engine ? vis.engines.find((x) => x.index === engine) : vis.engines[vis.engines.length - 1];
      if (!e) return `error: this plane has engines 1–${vis.engines.length}`;
      const info = P[e.part];
      if (!info) return 'error: no such engine';
      _p.copy(e.thrustPoint);
      _p.y += e.radius * 0.8;
      return { info, name: `engine ${e.index}` };
    }
    const info = part === 'tail' ? P.fuselageRear ?? P.tailCone : P.nose ?? P.cockpit;
    if (!info) return `error: this plane has no ${part}`;
    _p.copy(info.boxCenter);
    _p.y += info.halfExtents.y * 0.75;
    if (part === 'tail') _p.z -= info.halfExtents.z * 0.5;
    return { info, name: LABEL[part] };
  }

  private hit(part: HitPart, engine: number, size: HitSize, burn: number, look: number, real: boolean): string {
    const { ctx } = this;
    const planes = ctx.planes;
    const vis = planes.visual;
    if (!vis || !this.hits.length) return 'error: not ready';
    const at = this.spot(vis, part, engine);
    if (typeof at === 'string') return at;
    let h = this.hits.find((x) => !x.live);
    if (!h) {
      h = this.hits[0];
      for (const x of this.hits) if (x.age > h.age) h = x;
      this.free(h);
    }
    const S = PH[size];
    const side = Math.abs(_p.x) > 0.4 ? Math.sign(_p.x) : 0;
    h.live = true;
    h.part = at.info;
    h.name = at.name;
    h.size = size;
    h.local.copy(_p).sub(at.info.com); // root space → part-local
    h.side = side;
    h.age = 0;
    h.end = Number.isFinite(burn) ? burn : S.burnS;
    h.r = S.r * clamp(Math.pow(vis.dims.span / 14, PH.spanPow), PH.spanK[0], PH.spanK[1]);
    h.vel.copy(planes.state.velocity);
    at.info.object.updateWorldMatrix(true, false);
    const pos = h.local.clone().applyMatrix4(at.info.object.matrixWorld);
    h.prev.copy(pos).add(ctx.origin.offset);
    h.trail = ctx.fx.attachTrail?.(at.info.object, h.local.clone(), { fire: 0.7, smoke: 1, size: S.trail * (h.r / S.r) }) ?? null;
    this.lead = h;
    this.glanceHold = look;
    this.glanceT = look > 0 && part !== 'nose' && part !== 'tail' && side !== 0 ? 0 : -1;

    // The boom, the fireball left in the sky and the light. replay = "only show it": nothing is hurt or thrown by it.
    // Radius under 4.5: above it F01 adds a shock ring that shoves the plane around.
    const vel = h.vel.clone();
    ctx.events.emit('planeExplosion', { position: pos, velocity: vel, radius: Math.min(4.4, h.r * 1.5), kind: 'missile', replay: true, tracked: planes.currentTracked ?? undefined });
    ctx.fx.debrisBurst?.({ position: pos, velocity: vel, count: size === 'small' ? 6 : size === 'medium' ? 14 : 24, size: 0.25 + 0.12 * h.r, kind: 'metal' });
    ctx.fx.sparks(pos, UP, 0.8 + 0.4 * h.r);
    ctx.cameraRig.shake(S.shake, 0.4 + 0.3 * h.r);
    ctx.events.emit('vibrate', { pattern: [60, 30, 140] });
    ctx.events.emit('masterCaution', { text: `HIT — ${at.name.toUpperCase()}`, level: 'warning' });
    ctx.events.emit('planehit.hit', { plane: planes.currentTracked ?? null, part: at.info.name, size, position: pos, radius: h.r * 2, real });
    if (real) {
      if (part === 'engine') planes.explodeEngine(engine || vis.engines.length);
      else if (part === 'tail') planes.explodeTail();
      else if (part !== 'nose') planes.breakWing?.(part === 'left' ? 'L' : 'R', size === 'small' ? 'far' : 'half');
    }
    return `💥 hit: ${at.name}, ${size}: fire and black smoke ride on the plane for ${Math.round(h.end)} s` +
      `${this.glanceT >= 0 ? ', the pilot looks round at it in the cockpit view' : ''} · ${real ? 'real damage' : 'visual only (the plane flies on)'}`;
  }

  // ── per frame ──
  update(dt: number): void {
    const { ctx } = this;
    let any = false;
    for (const h of this.hits) if (h.live) any = this.updateHit(h, dt) || any;
    const canopy = this.canopy;
    if (!canopy) return;
    const lead = this.lead;
    const vis = ctx.planes?.visual;
    const cock = vis ? vis.partByName.cockpit ?? vis.partByName.nose : undefined;
    const inside = any && !!lead?.live && !!vis && !!cock && ctx.game.mode === 'plane' && ctx.cameraRig.view === 'cockpit' && !ctx.cameraRig.override && !ctx.replay?.active;
    if (!inside || !lead || !vis || !cock) {
      canopy.mesh.visible = false;
      this.glanceT = -1;
      return;
    }
    cock.object.updateWorldMatrix(true, false);
    cock.object.matrixWorld.decompose(_v, _q, _s);
    canopy.rot.setFromMatrix4(_m.makeRotationFromQuaternion(_q));
    canopy.anchor.copy(vis.cockpitEye).sub(cock.com).applyMatrix4(cock.object.matrixWorld);
    const jet = JETS.has(vis.type);
    canopy.side(lead.side, cock.halfExtents.x * (jet ? 0.7 : 1));
    const k = PH.canopy * clamp(lead.vel.length() / 50, 0, 1) * (lead.size === 'small' ? 0.6 : 1);
    canopy.set(lead.age, lead.end, lead.r, 1, k);
    // light on the cockpit from the side of the fire
    const L = PH.light;
    const glow = lead.age < lead.end ? L.flicker * (0.7 + 0.3 * Math.sin(lead.age * 23) * Math.sin(lead.age * 13.7)) : 0;
    _p.set((lead.side || 0.2) * (cock.halfExtents.x + 0.5), 0.7, 0.8).applyQuaternion(_q).add(canopy.anchor);
    ctx.fx.borrowLight?.(_p.x, _p.y, _p.z, L.flash * Math.exp(-lead.age * 7) + glow, 1, 0.5, 0.2, L.distance);
    if (this.glanceT >= 0) this.glance(dt, lead, OPEN_VIEW.has(vis.type));
  }

  /** The fire follows its part wherever it goes (also a torn-off piece). false = gone. */
  private updateHit(h: Hit, dt: number): boolean {
    const { ctx } = this;
    const obj = h.part?.object;
    let root: THREE.Object3D | null = obj ?? null;
    const body = this.flying ? ctx.planes.visual!.root : null;
    let aboard = false;
    while (root?.parent) {
      root = root.parent;
      if (root === body) aboard = true;
    }
    h.age += dt;
    if (!obj || root !== ctx.engine.scene || h.age > h.end + 2) {
      this.free(h);
      return false;
    }
    obj.updateWorldMatrix(true, false);
    _p.copy(h.local).applyMatrix4(obj.matrixWorld);
    const o = ctx.origin.offset;
    if (dt > 1e-4) {
      _v.set(_p.x + o.x - h.prev.x, _p.y + o.y - h.prev.y, _p.z + o.z - h.prev.z).divideScalar(dt);
      h.prev.set(_p.x + o.x, _p.y + o.y, _p.z + o.z);
      // on the plane: its own speed (a lagging machine steps the physics less than the frame: too slow by difference)
      if (aboard) h.vel.copy(ctx.planes.state.velocity);
      else if (_v.lengthSq() < 1500 * 1500) h.vel.lerp(_v, 1 - Math.exp(-10 * dt)); // (a teleport is not a speed)
    }
    if (h.age > h.end && h.trail) {
      h.trail.stop();
      h.trail = null;
    }
    if (_p.y < 0.3 && h.age < h.end && ctx.world.isDeepWater(_p.x, _p.z)) this.burnOut(h); // the sea puts it out
    const speed = h.vel.length();
    const k = clamp(speed / 70, 0, 1);
    const P = h.plume;
    P.anchor.copy(_p);
    P.flow.copy(h.vel).multiplyScalar(speed > 0.5 ? -k / speed : 0);
    P.flow.y += 1 - k;
    if (P.flow.lengthSq() < 1e-4) P.flow.copy(UP);
    P.flow.normalize();
    P.set(h.age, h.end, h.r, k, ctx.replay?.active ? 0 : 1);
    return true;
  }

  /** Cockpit view: the pilot turns the head to the burning part, holds, turns back (on top of your own look). */
  private glance(dt: number, h: Hit, open: boolean): void {
    const G = PH.glance;
    this.glanceT += dt;
    const t = this.glanceT - G.delay;
    const out = t - G.turn - this.glanceHold;
    if (out > G.back) {
      this.glanceT = -1;
      return;
    }
    const w = out > 0 ? 1 - smooth(out / G.back) : smooth(t / G.turn);
    if (w <= 0 || !this.canopy) return;
    const cam = this.ctx.engine.camera;
    _q2.copy(_q).invert(); // world → plane axes (_q = the cockpit's rotation, set by update())
    _v.set(0, 0, -1).applyQuaternion(cam.quaternion).applyQuaternion(_q2);
    const yaw = Math.atan2(_v.x, _v.z);
    const pitch = Math.asin(clamp(_v.y, -1, 1));
    _v.copy(h.plume.anchor).sub(this.canopy.anchor).applyQuaternion(_q2);
    const max = (open ? G.maxYaw : 72) * (Math.PI / 180);
    const wantYaw = clamp(Math.atan2(_v.x, _v.z), -max, max);
    const wantPitch = clamp(Math.atan2(_v.y + h.r, len3(_v.x, 0, _v.z)), -G.maxDown * (Math.PI / 180), 0.5);
    _y.set(0, 1, 0).applyQuaternion(_q);
    cam.quaternion.premultiply(_q2.setFromAxisAngle(_y, (wantYaw - yaw) * w));
    cam.quaternion.multiply(_q2.setFromAxisAngle(X, (wantPitch - pitch) * w));
    if (open) cam.position.add(_v.set(Math.sign(wantYaw) * G.leanSide * w, 0, G.leanFwd * w).applyQuaternion(_q));
    cam.updateMatrixWorld();
  }

  private burnOut(h: Hit): void {
    if (!h.live) return;
    h.end = Math.min(h.end, h.age);
    h.trail?.stop();
    h.trail = null;
  }

  private free(h: Hit): void {
    h.live = false;
    h.part = null;
    h.plume.mesh.visible = false;
    h.trail?.stop();
    h.trail = null;
    if (this.lead === h) this.lead = null;
  }

  clear(): void {
    for (const h of this.hits) this.free(h);
    this.glanceT = -1;
    if (this.canopy) this.canopy.mesh.visible = false;
  }

  state(): unknown {
    return { hits: this.hits.filter((h) => h.live).map((h) => ({ part: h.name, size: h.size, age: Math.round(h.age * 10) / 10, burning: h.age < h.end })), looking: this.glanceT >= 0 };
  }

  dispose(): void {
    this.clear();
    for (const o of this.offs) o();
    this.offs.length = 0;
    for (const p of [this.canopy, ...this.hits.map((h) => h.plume)]) {
      p?.mesh.removeFromParent();
      p?.mat.dispose();
    }
    this.hits.length = 0;
    this.canopy = null;
    this.geo?.dispose();
  }
}

let sys: PlaneHitSystem | null = null;
registerFeature({ name: NAME, ids: ['FR-0025'], slot: 'postCamera', create: (ctx) => (sys = new PlaneHitSystem(ctx)) });

registerAgentCommand(
  'hit',
  (args) => {
    if (!sys) return 'error: planehit is not running';
    if (args[0] !== 'me') return 'error: hit me [wing left|wing right|engine [n]|tail|nose] [small|medium|big]';
    return sys.command(args.slice(1));
  },
  'hit me [wing left|wing right|engine [n]|tail|nose] [small|medium|big] [for S] [look S|nolook] [real] · something hits the plane you fly: ' +
    'a flash on the part, then fire and black smoke that ride on the plane and trail behind it; in the cockpit view the blast washes over the ' +
    'canopy and the pilot looks round at the fire (look 4 = 4 s, nolook = eyes front). Visual only, `real` also breaks the part · hit me off',
  { feature: NAME },
);
registerAgentState(NAME, () => sys?.state() ?? null);

const press = (words: string[]) => (): void => {
  const r = sys?.command(words) ?? '';
  if (sys && r.startsWith('error')) sys.ctx.events.emit('toast', { text: '✈️ Fly a plane first, then take the hit', ms: 2200 });
};
for (const [id, label, words] of [
  ['left', 'Hit my left wing', ['wing', 'left', 'medium']],
  ['right', 'Hit my right wing', ['wing', 'right', 'medium']],
  ['engine', 'Hit my engine', ['engine', 'medium']],
  ['tail', 'Hit my tail', ['tail', 'big']],
] as const) {
  registerGodItem({
    id: `${NAME}.${id}`, tab: 'chaos', section: 'Air raid', label, icon: '🔥', feature: NAME, kind: 'button',
    onPress: press([...words]), command: `hit me ${words.join(' ')}`,
  });
}

registerCodex({
  id: 'FR-0025',
  title: 'Take the hit',
  pitch: 'A missile slams into your wing: fire over the canopy, black smoke behind you, and you are still flying.',
  category: 'Destruction',
  feature: NAME,
  controls: {
    pc: 'While flying: Tab → Chaos → Air raid → Hit my left wing / right wing / engine / tail · C = cockpit view',
    pad: 'While flying: GOD → Chaos → Air raid → Hit my … · CAM = cockpit view',
    phone: 'While flying: ☰ GOD → Chaos → Air raid → Hit my … · camera button = cockpit view',
  },
  tryIt: 'director off; fly hammerhead agl 600 speed 520 kmh; wait 1; cam cockpit; wait 2; hit me wing left medium; wait 5; cam chase; wait 4; hit me engine big',
});
