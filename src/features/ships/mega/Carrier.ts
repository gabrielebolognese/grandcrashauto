import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { CONFIG } from '../../../config';
import type { FireHandle, GameContext } from '../../../game/contracts';
import { libMaterial, sharedStandard } from '../../../core/materials';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { G, RAPIER, groups } from '../../../core/Physics';
import { DeckCrew } from './Crew';
import { DeckSound } from './DeckSound';
import { warmMaterials } from '../../../core/warm';
import type { PlaneSystem, CatapultPose } from '../../../plane/PlaneSystem';
import type { AutopilotFn } from '../../../plane/types';
import type { PlaneFactory } from '../../../plane/models/PlaneFactory';
import { JET_TYPES, type JetTypeId, type PlaneTypeId } from '../../../plane/types';
import { PlaneGear } from '../../../plane/PlaneGear';
import { planeCfg } from '../../../plane/FlightModel';
import { DECK_GEO, GLIDE, Meatball, axisPt, touchS, type DeckGeo } from '../vs/Arrestor';
import type { SkyPlane } from '../../../missiles/AirTraffic';
import { kinematicStep } from '../../../missiles/AirTraffic';
import { DOMINION } from '../models/designs/supercarrier';
import type { ShipRec, ShipsSystem } from '../Ships';
import { SHIPS_CFG } from '../config';
import './events';
import type { WeaponHost, WeaponTarget } from '../../weapons/types';

/**
 * SH04 slice B · the Dominion's flight deck (owned by MegaShips as `mega.carrier`):
 * - DECK PARK: 24 parked jets (8 Viper, 8 Hammerhead, 8 Wraith) per supercarrier = 3 InstancedMeshes (P04 impostor
 *   geometry on the shared vc.glossy program, instance colour = charring) riding the hull (matrices from the ship's
 *   root every frame). Only the jet you board becomes a real plane.
 * - BOARD: F next to a parked jet (car / on foot) → `PlaneSystem.launchFrom`: 3 s auto-taxi to the nearest free
 *   catapult, hook-up (the blast deflector rises, steam hisses), throttle to full (Shift / pad throttle / phone slider
 *   or the LAUNCH chip) → 2.5 s stroke to 75 m/s RELATIVE to the deck (≈ 3 g), steam along the track, off the bow.
 * - LAUNCH ALL: AI jets (P04 sky planes, `skyTraffic.adopt` + `control`) 2 at a time every 8 s, joining a vee 1 km
 *   ahead, circling, flying past the island at 60 m. STRIKE <place>: the vee flies there and dives in one by one.
 * - COOK-OFF: a blast near the park ignites jets one by one every 1–3 s (each a fuel blast that holes the deck → SH03
 *   flooding). Past 12° of list the parked jets slide and fall into the sea.
 */

const N_PARK = DOMINION.park.length;
const PARKED = 0;
const TAKEN = 1;
const BURNT = 2;
const GONE = 3;
const FALL = 4;
const CAP = 56;
const TAXI_S = 3;
const STROKE_S = 2.5;
const END_SPEED = 75;
const HOOK_S = 1.2;

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _u = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _m = new THREE.Matrix4();
const _l = new THREE.Matrix4();
const _s = new THREE.Vector3(1, 1, 1);
const _c = new THREE.Color();
const _rt: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _z: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const Y = new THREE.Vector3(0, 1, 0);
const Z1 = new THREE.Vector3(0, 0, 1);
const _s2 = new THREE.Vector3(1, 1, 1);

export const jetOfSlot = (i: number): JetTypeId => JET_TYPES[i % 3];

interface Falling {
  type: number;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  q: THREE.Quaternion;
  spin: THREE.Vector3;
  charred: boolean;
}

export interface Deck {
  rec: ShipRec;
  status: Uint8Array;
  /** sideways slide (root x offset, m) + its speed */
  slide: Float32Array;
  slideV: Float32Array;
  /** game time a parked jet cooks off (Infinity = not lit) */
  burnAt: Float64Array;
  fires: (FireHandle | null)[];
  fireObjs: (THREE.Object3D | null)[];
  /** blast deflector raise 0..1 per catapult + target */
  jbd: Float32Array;
  jbdT: Float32Array;
  busy: (Launch | null)[];
  /** SH04-b deck-park colliders (cuboids on the ship body; rebuilt when the body changes) */
  cols: (RAPIER_T.Collider | null)[];
  colBody: RAPIER_T.RigidBody | null;
  colX: Float32Array;
  colOn: Uint8Array;
  /** point-defence heads: current yaw / pitch (root frame) + the wanted ones */
  tYaw: Float32Array;
  tPitch: Float32Array;
  aYaw: Float32Array;
  aPitch: Float32Array;
  /** game time the head last had a target (idle scan after) */
  tSeen: Float64Array;
}

interface Launch {
  deck: Deck;
  slot: number;
  cat: number;
  type: JetTypeId;
  phase: 'taxi' | 'hook' | 'stroke' | 'air';
  t: number;
  /** seconds in 'hook' before launching by itself (Infinity: waits for the player's throttle) */
  auto: number;
  player: boolean;
  skyId: number;
  /** root-space taxi start (the park spot) */
  x0: number;
  z0: number;
  yaw0: number;
  /** launch log: game time the LAUNCH came */
  goAt: number;
  steamT: number;
  /** formation */
  slotI: number;
  dead: boolean;
  /** strike dive: target LOCAL point, active */
  dive: THREE.Vector3 | null;
  /** AI: airspeed (ramps after the shot) */
  spd: number;
  /** strike impact waiting for the frame (never remove a sky plane inside its own step) */
  boom: THREE.Vector3 | null;
}

interface Wing {
  launches: Launch[];
  /** the leader's job */
  mode: 'climb' | 'orbit' | 'flypast' | 'strike' | 'dive';
  t: number;
  deck: Deck | null;
  target: THREE.Vector3 | null;
  targetName: string;
  formedAt: number;
  diveNext: number;
  /** flypast waypoint index */
  wp: number;
}

/** SH05 · your plane on a wired deck after a trap / rollout (design-space pose; the wire decelerates it to a stop). */
interface Trap {
  rec: ShipRec;
  geo: DeckGeo;
  /** the Dominion's deck park (relaunch from a catapult), null on the Bastion */
  deck: Deck | null;
  type: PlaneTypeId;
  x: number;
  z: number;
  /** travel direction (design / root frame, unit, horizontal) */
  dx: number;
  dz: number;
  yaw: number;
  pitch: number;
  /** jet origin height over the deck */
  h: number;
  /** relative speed along (dx, dz), deceleration */
  v: number;
  a: number;
  /** 1..4 = the wire caught, 0 = a rollout without a wire */
  wire: number;
  t: number;
  stopT: number;
  launch: Launch | null;
}

/** SH05: a parted arresting wire whipping across the deck */
interface Whip {
  rec: ShipRec;
  geo: DeckGeo;
  wire: number;
  t: number;
  hit: boolean;
}
/** SH05: the wire parts above this relative speed (m/s) or this energy (J: a jumbo never stops) */
const SNAP_V = 90;
const SNAP_E = 2.5e8;
const _a2 = { x: 0, z: 0 };
const _a3 = { x: 0, z: 0 };
const UP_V = new THREE.Vector3(0, 1, 0);

/** vee slots (right, up, back) for wingmen 1..5 */
const VEE: [number, number, number][] = [[-22, 0, 18], [22, 0, 18], [-44, 2, 36], [44, 2, 36], [-66, 4, 54]];

export class CarrierDecks {
  readonly decks = new Map<string, Deck>();
  private meshes: THREE.InstancedMesh[] = [];
  private jbdMesh: THREE.InstancedMesh | null = null;
  private restH: number[] = [0, 0, 0];
  private launches: Launch[] = [];
  private queue: { deck: Deck; type: JetTypeId | null; at: number }[] = [];
  private wing: Wing | null = null;
  private falling: Falling[] = [];
  private clock = 0;
  private ready = false;
  /** acceptance log: the last catapult shot */
  lastLaunch: { type: string; relSpeed: number; seconds: number; player: boolean } | null = null;
  readonly counts = { launches: 0, cookoffs: 0, slid: 0, strikes: 0, pdRounds: 0, snaps: 0, bolters: 0 };
  /** point defence (toggle, default off): the 4 mounts fire at planes diving at the carrier within 2 km */
  defence = false;
  private pdT = 0;
  private pdHosts: WeaponHost[] = [];
  private pdTargets: WeaponTarget[] = [];
  private pdVel = new THREE.Vector3();
  /** SH04-b: deck sounds, jet boxes (per type: half extents + centre, jet frame), turret heads, deck crew */
  readonly snd: DeckSound;
  private jetBox: { h: THREE.Vector3; c: THREE.Vector3 }[] = [];
  private headMesh: THREE.InstancedMesh | null = null;
  private crew: DeckCrew;
  /** SH05 arrestor: your trapped jet, the crossing memory, the engaged wire's cable (2 segments), slow-mo timer */
  private trap: Trap | null = null;
  private prevS = NaN;
  private prevRec: ShipRec | null = null;
  /** SH05: the wired deck found by wireDeck(), per-type rest heights, wire-snap lockout + whip, lens, approach target */
  private wdRec: ShipRec | null = null;
  private wdGeo: DeckGeo | null = null;
  private restCache = new Map<PlaneTypeId, number>();
  private snapUntil = -1;
  private whip: Whip | null = null;
  lastSnap: { wire: number; speed: number; jets: number } | null = null;
  readonly ball: Meatball;
  private appFn: (() => { point: THREE.Vector3; dir: THREE.Vector3; slope: number; deckVel: THREE.Vector3 } | null) | null = null;
  private cableMesh: THREE.InstancedMesh | null = null;
  private trapSlow = 0;
  /** cook-off breakups: count in the current 20 s window, its start, re-entrancy flag (planeExplosion inside) */
  private realCooks = 0;
  private realCookT = -99;
  private inCook = false;
  private hookAuto = false;
  private lsoFn: AutopilotFn | null = null;
  lastTrap: { wire: number; speed: number; runout: number; seconds: number; grade: string } | null = null;

  constructor(private ctx: GameContext, private sys: ShipsSystem) {
    this.snd = new DeckSound(ctx);
    this.crew = new DeckCrew(ctx);
    this.ball = new Meatball(ctx);
  }

  private get planes(): PlaneSystem {
    return this.ctx.planes as unknown as PlaneSystem;
  }

  init(): void {
    const ctx = this.ctx;
    const pf = ctx.planeModels as unknown as PlaneFactory;
    if (typeof pf.impostorGeometry !== 'function') return;
    const mat = libMaterial('vc.glossy', ctx);
    JET_TYPES.forEach((t, i) => {
      const geo = pf.impostorGeometry(t).clone();
      for (const a of Object.keys(geo.attributes)) if (a !== 'position' && a !== 'color') geo.deleteAttribute(a);
      geo.computeVertexNormals();
      geo.computeBoundingBox();
      this.restH[i] = -(geo.boundingBox?.min.y ?? -1.5);
      const bb = geo.boundingBox ?? new THREE.Box3(new THREE.Vector3(-5, -1.5, -8), new THREE.Vector3(5, 3, 8));
      const h = bb.getSize(new THREE.Vector3()).multiplyScalar(0.5);
      // the fuselage + wings box, a bit slimmer than the span (wing tips are thin)
      h.x = Math.max(1, h.x * 0.8);
      h.y = Math.max(0.6, h.y * 0.85);
      h.z = Math.max(2, h.z * 0.92);
      this.jetBox.push({ h, c: bb.getCenter(new THREE.Vector3()) });
      const mesh = new THREE.InstancedMesh(geo, mat, CAP);
      mesh.name = `ships:deckpark-${t}`;
      mesh.count = 0;
      mesh.frustumCulled = false;
      mesh.userData.noOriginShift = true;
      mesh.userData.owner = 'ships';
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.setColorAt(0, _c.setRGB(1, 1, 1));
      mesh.instanceColor!.setUsage(THREE.DynamicDrawUsage);
      mesh.receiveShadow = true;
      ctx.engine.scene.add(mesh);
      this.meshes.push(mesh);
      try {
        warmMaterials(ctx, [{ material: mat, instanced: 'color', geometry: geo }]);
      } catch {
        /* best effort */
      }
    });
    // blast deflector panels (4 per near carrier)
    const pg = new THREE.BoxGeometry(12, 0.35, 4.2);
    pg.translate(0, 0, 2.1); // hinge at the panel's aft edge… raised toward the bow it shields the deck behind
    const pm = sharedStandard({ color: 0x6b737c, roughness: 0.55, metalness: 0.5 });
    const jm = new THREE.InstancedMesh(pg, pm, 8);
    jm.name = 'ships:jbd';
    jm.count = 0;
    jm.frustumCulled = false;
    jm.userData.noOriginShift = true;
    jm.userData.owner = 'ships';
    jm.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    ctx.engine.scene.add(jm);
    this.jbdMesh = jm;
    // point-defence heads (rotating): a housing + twin barrels, pivot at the origin
    const hb = new THREE.BoxGeometry(2.2, 1.5, 2.4);
    const dome = new THREE.SphereGeometry(1.25, 10, 6, 0, Math.PI * 2, 0, Math.PI / 2);
    dome.translate(0, 0.7, -0.3);
    const parts: THREE.BufferGeometry[] = [hb, dome];
    for (const x of [-0.42, 0.42]) {
      const b = new THREE.CylinderGeometry(0.13, 0.16, 3.4, 6);
      b.rotateX(Math.PI / 2);
      b.translate(x, 0.1, 2.9);
      parts.push(b);
    }
    const hg = mergeGeometries(parts.map((g) => (g.index ? g.toNonIndexed() : g)), false) ?? new THREE.BoxGeometry(2.2, 1.5, 2.4);
    for (const g of parts) g.dispose();
    const hm = sharedStandard({ color: 0xc3cad1, roughness: 0.45, metalness: 0.45 });
    const head = new THREE.InstancedMesh(hg, hm, 8);
    head.name = 'ships:pd-heads';
    head.count = 0;
    head.frustumCulled = false;
    head.castShadow = true;
    head.userData.noOriginShift = true;
    head.userData.owner = 'ships';
    head.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    ctx.engine.scene.add(head);
    this.headMesh = head;
    const cg = new THREE.BoxGeometry(1, 1, 1);
    cg.translate(0, 0, 0.5);
    const cm = sharedStandard({ color: 0x2c2f34, roughness: 0.4, metalness: 0.7 });
    const cable = new THREE.InstancedMesh(cg, cm, 2);
    cable.name = 'ships:arrestor-cable';
    cable.count = 0;
    cable.visible = false;
    cable.frustumCulled = false;
    cable.userData.noOriginShift = true;
    cable.userData.owner = 'ships';
    cable.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    ctx.engine.scene.add(cable);
    this.cableMesh = cable;
    try {
      warmMaterials(ctx, [{ material: pm, instanced: true, geometry: pg }, { material: hm, instanced: true, geometry: hg }, { material: cm, instanced: true, geometry: cg }]);
    } catch {
      /* best effort */
    }
    const ev = ctx.events;
    ev.on('blast', ({ position, radius, source }) => this.onBlast(position, radius ?? 8, source ?? ''));
    ev.on('planeExplosion', ({ position, radius }) => this.onBlast(position, radius, 'plane'));
    ev.on('explosion', ({ position, radius }) => this.onBlast(position, radius, 'explosion'));
    // phone: the LAUNCH chip while you sit hooked up on a catapult
    ctx.ui.addButton?.({
      id: 'carrier.launch', slot: 'chip', label: 'LAUNCH', icon: '🚀', modes: ['plane'], priority: 9,
      visible: () => !!this.playerHooked(),
      onPress: () => {
        const L = this.playerHooked();
        if (L) this.go(L);
      },
    });
    // on foot next to a parked jet: JET (phones tap it; desktop F)
    ctx.ui.addButton?.({
      id: 'carrier.jet', slot: 'context', label: 'JET', icon: '✈️', modes: ['foot'], priority: 9,
      visible: () => {
        const f = ctx.walker?.focus;
        return !!f && this.decks.size > 0 && !!this.nearJet(f);
      },
      onPress: () => {
        const f = ctx.walker?.focus;
        if (f) this.boardNear(f);
      },
    });
    this.ball.init();
    this.ready = true;
  }

  // ─────────────────────────────── decks ───────────────────────────────

  private deckOf(r: ShipRec): Deck {
    let d = this.decks.get(r.id);
    if (!d) {
      d = {
        rec: r, status: new Uint8Array(N_PARK), slide: new Float32Array(N_PARK), slideV: new Float32Array(N_PARK),
        burnAt: new Float64Array(N_PARK).fill(Infinity), fires: new Array(N_PARK).fill(null), fireObjs: new Array(N_PARK).fill(null),
        jbd: new Float32Array(4), jbdT: new Float32Array(4), busy: [null, null, null, null],
        cols: new Array(N_PARK).fill(null), colBody: null, colX: new Float32Array(N_PARK), colOn: new Uint8Array(N_PARK),
        tYaw: new Float32Array(4), tPitch: new Float32Array(4), aYaw: new Float32Array(4), aPitch: new Float32Array(4), tSeen: new Float64Array(4).fill(-99),
      };
      const phone = this.ctx.quality.isMobile;
      // phones park 12 (every other spot)
      if (phone) for (let i = 0; i < N_PARK; i++) if (i % 2) d.status[i] = GONE;
      this.decks.set(r.id, d);
    }
    return d;
  }

  /** Back to 24 intact parked jets (R on your carrier, `carrier reset`). */
  restore(d: Deck): void {
    const phone = this.ctx.quality.isMobile;
    for (let i = 0; i < N_PARK; i++) {
      if (d.status[i] === TAKEN) continue;
      d.status[i] = phone && i % 2 ? GONE : PARKED;
      d.slide[i] = 0;
      d.slideV[i] = 0;
      d.burnAt[i] = Infinity;
      this.putOut(d, i);
    }
    this.crew.reset();
  }

  private putOut(d: Deck, i: number): void {
    d.fires[i]?.stop();
    d.fires[i] = null;
    d.fireObjs[i]?.removeFromParent();
    d.fireObjs[i] = null;
  }

  /** root-space point of a deck spot (design x, z) at the deck + h */
  private rootPt(r: ShipRec, x: number, z: number, h: number, out: THREE.Vector3): THREE.Vector3 {
    const com = r.rail!.tpl.com;
    return out.set(x - com.x, DOMINION.deckY - com.y + h, z - com.z);
  }

  /** the nearest supercarrier deck with a parked jet within reach of a LOCAL point → its slot */
  nearJet(p: THREE.Vector3, reach = 12): { deck: Deck; slot: number } | null {
    for (const d of this.decks.values()) {
      const rail = d.rec.rail;
      if (!rail || d.rec.dead || rail.piece) continue;
      rail.frame(p, _u);
      const com = rail.tpl.com;
      if (Math.abs(_u.y - (DOMINION.deckY - com.y)) > 8) continue;
      let best = -1;
      let bd = reach * reach;
      for (let i = 0; i < N_PARK; i++) {
        if (d.status[i] !== PARKED) continue;
        const s = DOMINION.park[i];
        const dx = _u.x - (s.x - com.x + d.slide[i]);
        const dz = _u.z - (s.z - com.z);
        const dd = dx * dx + dz * dz;
        if (dd < bd) {
          bd = dd;
          best = i;
        }
      }
      if (best >= 0) return { deck: d, slot: best };
    }
    return null;
  }

  /** F next to a parked jet: board it → taxi → catapult. */
  boardNear(p: THREE.Vector3): boolean {
    const n = this.nearJet(p);
    if (!n) return false;
    return this.playerLaunch(n.deck, n.slot, Infinity) === '';
  }

  private freeCat(d: Deck, prefer: number[] = [0, 1, 2, 3]): number {
    for (const c of prefer) if (!d.busy[c]) return c;
    return -1;
  }

  /** You in the jet of `slot` (taxi first) or on a catapult at once (slot < 0); auto = launch by itself after hook-up. */
  playerLaunch(d: Deck, slot: number, auto: number, catPick = -1): string {
    const ctx = this.ctx;
    const ps = this.planes;
    if (typeof ps.launchFrom !== 'function') return 'error: the planes system has no catapult';
    if (!d.rec.rail) return 'error: the carrier is too far (get within 2 km)';
    // the nearest free catapult to the jet (bow ones first when you start on one)
    let cat = catPick;
    if (cat < 0) {
      if (slot >= 0) {
        const s = DOMINION.park[slot];
        let bd = Infinity;
        DOMINION.catapults.forEach((c, i) => {
          if (d.busy[i]) return;
          const dd = (c.x - s.x) ** 2 + (c.z - s.z) ** 2;
          if (dd < bd) {
            bd = dd;
            cat = i;
          }
        });
      } else cat = this.freeCat(d, [0, 1, 2, 3]);
    }
    if (cat < 0) return 'error: every catapult is busy';
    if (slot < 0) {
      // a jet from the park nearest that catapult (its spot empties)
      let bd = Infinity;
      const c = DOMINION.catapults[cat];
      for (let i = 0; i < N_PARK; i++) {
        if (d.status[i] !== PARKED) continue;
        const s = DOMINION.park[i];
        const dd = (c.x - s.x) ** 2 + (c.z - s.z) ** 2;
        if (dd < bd) {
          bd = dd;
          slot = i;
        }
      }
    }
    const type: JetTypeId = slot >= 0 ? jetOfSlot(slot) : 'viper';
    const c = DOMINION.catapults[cat];
    const L: Launch = {
      deck: d, slot, cat, type, phase: slot >= 0 && auto === Infinity ? 'taxi' : 'hook', t: 0, auto, player: true, skyId: -1,
      x0: slot >= 0 ? DOMINION.park[slot].x : c.x, z0: slot >= 0 ? DOMINION.park[slot].z : c.z, yaw0: slot >= 0 ? DOMINION.park[slot].yaw : Math.atan2(c.dx, c.dz),
      goAt: -1, steamT: 0, slotI: -1, dead: false, dive: null, spd: 0, boom: null,
    };
    // from foot / a helm: the car takes over first (it stays where you stood), then the jet
    if (ctx.game.mode !== 'car' && ctx.game.mode !== 'plane') {
      const cm = ctx.control as unknown as { becomeNow?: (id: string) => string };
      const rep = cm.becomeNow?.('car') ?? 'error: cannot leave this mode';
      if (rep.startsWith('error')) return rep;
    }
    const ok = ps.launchFrom(type, (dt, out) => this.follow(L, dt, out));
    if (!ok) return 'error: the plane system is busy';
    if (slot >= 0) d.status[slot] = TAKEN;
    d.busy[cat] = L;
    this.launches.push(L);
    ctx.events.emit('toast', { text: L.phase === 'taxi' ? '🛫 Taxiing to the catapult…' : '🛫 On the catapult: full throttle (Shift) = LAUNCH', ms: 2600 });
    return `in a ${type} on catapult ${cat + 1}${auto < Infinity ? `, launching in ${Math.round(auto + (L.phase === 'taxi' ? TAXI_S : 0))} s` : ': full throttle = LAUNCH'}`;
  }

  /** The player's launch waiting on its catapult (LAUNCH chip / throttle). */
  private playerHooked(): Launch | null {
    for (const L of this.launches) if (L.player && L.phase === 'hook' && L.t > HOOK_S * 0.5) return L;
    return null;
  }

  /** LAUNCH: the shuttle fires. */
  go(L: Launch): void {
    if (L.phase !== 'hook') return;
    L.phase = 'stroke';
    L.t = 0;
    L.goAt = this.clock;
    const rail = L.deck.rec.rail;
    if (rail) {
      const c = DOMINION.catapults[L.cat];
      this.rootPt(L.deck.rec, c.x, c.z, 1, _w);
      rail.toWorld(_w, _w);
      this.ctx.fx.steam?.(_w, 9);
      this.snd.stroke(_w, STROKE_S);
      this.crew.onLaunch(L.deck.rec, c.x, c.z);
    }
  }

  /**
   * The jet's pose on the deck at this step (LOCAL), for PlaneSystem (player) or the sky-plane controller (AI).
   * Returns false once it has left the shuttle (out.vel = deck velocity + 75 m/s along the track + a little climb).
   */
  follow(L: Launch, dt: number, out: CatapultPose): boolean {
    const r = L.deck.rec;
    const rail = r.rail;
    if (!rail || r.dead || L.dead) {
      // the carrier went away under you: let go where you are
      out.vel.set(0, 0, 0);
      L.phase = 'air';
      return false;
    }
    const c = DOMINION.catapults[L.cat];
    const cyaw = Math.atan2(c.dx, c.dz);
    const h = this.restH[JET_TYPES.indexOf(L.type)] + 0.12;
    L.t += dt;
    let x = c.x;
    let z = c.z;
    let yaw = cyaw;
    let vRel = 0;
    let pitch = 0;
    if (L.phase === 'taxi') {
      // quadratic curve: park spot → 28 m behind the shuttle → the shuttle, nose swinging onto the track
      const u = Math.min(1, L.t / TAXI_S);
      const s = u * u * (3 - 2 * u);
      const px = c.x - c.dx * 28;
      const pz = c.z - c.dz * 28;
      const a = (1 - s) * (1 - s);
      const b = 2 * (1 - s) * s;
      const cc = s * s;
      x = a * L.x0 + b * px + cc * c.x;
      z = a * L.z0 + b * pz + cc * c.z;
      const tx = 2 * (1 - s) * (px - L.x0) + 2 * s * (c.x - px);
      const tz = 2 * (1 - s) * (pz - L.z0) + 2 * s * (c.z - pz);
      yaw = tx * tx + tz * tz > 1e-4 ? Math.atan2(tx, tz) : cyaw;
      if (u >= 1) {
        L.phase = 'hook';
        L.t = 0;
        this.ctx.fx.steam?.(this.worldOf(r, c.x, c.z, 0.5, _w), 4);
        this.snd.hookup(_w);
        if (L.player) this.ctx.events.emit('toast', { text: '🛫 Hooked up: full throttle (Shift / RT / slider) = LAUNCH', ms: 3000 });
      }
    } else if (L.phase === 'hook') {
      L.deck.jbdT[L.cat] = 1;
      const throttle = L.player ? this.planes.throttleCmd ?? 0 : 0;
      if (L.t > HOOK_S && (L.t > L.auto || (L.player && throttle >= 0.97))) this.go(L);
      // a nose-down squat on the hold-back bar
      pitch = -0.015;
    } else if (L.phase === 'stroke') {
      const a = END_SPEED / STROKE_S;
      const t = Math.min(L.t, STROKE_S);
      const s = 0.5 * a * t * t;
      x = c.x + c.dx * s;
      z = c.z + c.dz * s;
      vRel = a * t;
      pitch = 0.02 + 0.03 * (t / STROKE_S);
      L.steamT -= dt;
      if (L.steamT <= 0) {
        L.steamT = 0.12;
        this.ctx.fx.steam?.(this.worldOf(r, x - c.dx * 6, z - c.dz * 6, 0.3, _w), 3 + vRel * 0.05);
      }
      if (L.t >= STROKE_S) {
        // off the bow: deck velocity + the end speed along the track + a little climb
        this.rootPt(r, x, z, h, _w);
        rail.toWorld(_w, out.pos);
        out.yaw = r.yaw + cyaw;
        out.pitch = 0.07;
        out.vel.set(Math.sin(out.yaw) * END_SPEED, 2.5, Math.cos(out.yaw) * END_SPEED).add(rail.vel);
        L.phase = 'air';
        L.deck.jbdT[L.cat] = 0;
        L.deck.busy[L.cat] = null;
        this.counts.launches++;
        this.lastLaunch = { type: L.type, relSpeed: Math.round(END_SPEED * 10) / 10, seconds: Math.round((this.clock - L.goAt) * 100) / 100, player: L.player };
        this.ctx.events.emit('carrierLaunch', { position: out.pos.clone(), type: L.type });
        this.ctx.fx.steam?.(this.worldOf(r, c.x + c.dx * c.len, c.z + c.dz * c.len, 0.3, _w), 12);
        if (L.player) {
          this.ctx.cameraRig.shake(0.35, 0.6);
          console.info(`[SH04] catapult: ${L.type} left the shuttle ${this.lastLaunch.seconds} s after LAUNCH at ${END_SPEED} m/s relative to the deck`);
        }
        return false;
      }
    }
    this.rootPt(r, x, z, h, _w);
    rail.toWorld(_w, out.pos);
    out.yaw = r.yaw + yaw;
    out.pitch = pitch;
    out.vel.copy(rail.vel);
    if (vRel > 0) out.vel.x += Math.sin(out.yaw) * vRel;
    if (vRel > 0) out.vel.z += Math.cos(out.yaw) * vRel;
    return true;
  }

  private worldOf(r: ShipRec, x: number, z: number, h: number, out: THREE.Vector3): THREE.Vector3 {
    this.rootPt(r, x, z, h, out);
    return r.rail ? r.rail.toWorld(out, out) : out;
  }

  // ─────────────────────────────── launch all / strike ───────────────────────────────

  /** `carrier launch n [type]`: AI jets, 2 at a time every 8 s, forming a vee. */
  launchAll(r: ShipRec, n: number, type: JetTypeId | null): string {
    const sky = this.ctx.skyTraffic;
    if (!sky) return 'error: no sky traffic (P04) to fly the jets';
    if (!r.rail) return 'error: the carrier is too far (get within 2 km)';
    const d = this.deckOf(r);
    const free = Array.from(d.status).filter((s, i) => s === PARKED && (!type || jetOfSlot(i) === type)).length;
    n = Math.max(1, Math.min(n, free, 12));
    if (!free) return 'error: no parked jets left (carrier reset)';
    if (!this.wing || this.wing.launches.every((l) => l.dead)) this.wing = { launches: [], mode: 'climb', t: 0, deck: d, target: null, targetName: '', formedAt: -1, diveNext: 0, wp: 0 };
    for (let k = 0; k < n; k++) this.queue.push({ deck: d, type, at: this.clock + Math.floor(k / 2) * 8 });
    return `launching ${n} jet${n > 1 ? 's' : ''} from the ${r.info.name}: 2 every 8 s, forming a vee overhead`;
  }

  private launchAi(d: Deck, type: JetTypeId | null): boolean {
    const sky = this.ctx.skyTraffic;
    const r = d.rec;
    if (!sky || !r.rail) return false;
    const cat = this.freeCat(d, [0, 1, 2, 3]);
    if (cat < 0) return false;
    const c = DOMINION.catapults[cat];
    let slot = -1;
    let bd = Infinity;
    for (let i = 0; i < N_PARK; i++) {
      if (d.status[i] !== PARKED || (type && jetOfSlot(i) !== type)) continue;
      const s = DOMINION.park[i];
      const dd = (c.x - s.x) ** 2 + (c.z - s.z) ** 2;
      if (dd < bd) {
        bd = dd;
        slot = i;
      }
    }
    if (slot < 0) return false;
    const jt = jetOfSlot(slot);
    const s = DOMINION.park[slot];
    const L: Launch = {
      deck: d, slot, cat, type: jt, phase: 'taxi', t: 0, auto: 0.6, player: false, skyId: -1, x0: s.x, z0: s.z, yaw0: s.yaw,
      goAt: -1, steamT: 0, slotI: -1, dead: false, dive: null, spd: 0, boom: null,
    };
    const P: CatapultPose = { pos: new THREE.Vector3(), yaw: 0, pitch: 0, vel: new THREE.Vector3() };
    this.rootPt(r, s.x, s.z, this.restH[JET_TYPES.indexOf(jt)] + 0.12, _w);
    r.rail.toWorld(_w, P.pos);
    _e.set(0, r.yaw + s.yaw, 0);
    _q.setFromEuler(_e);
    let id = -1;
    try {
      id = sky.adopt({ type: jt, pos: P.pos, quat: _q, vel: _v.copy(r.rail.vel) });
    } catch {
      id = -1;
    }
    if (id < 0) return false;
    L.skyId = id;
    let onDeck = true;
    const ctrl = (p: SkyPlane, b: RAPIER_T.RigidBody, dt: number) => {
      if (onDeck) {
        onDeck = this.follow(L, dt, P);
        if (onDeck) {
          // exact pose next step: velocity onto it
          const tr = b.translation(_rt);
          _v.set((P.pos.x - tr.x) / dt, (P.pos.y - tr.y) / dt, (P.pos.z - tr.z) / dt);
          if (_v.lengthSq() > 640000) b.setTranslation(P.pos, true);
          b.setLinvel(_v, true);
          _e.set(-P.pitch, P.yaw, 0);
          _q.setFromEuler(_e);
          b.setRotation(_q, true);
          b.setAngvel(_z, true);
          p.yaw = P.yaw;
          p.vel.copy(_v);
          p.speed = _v.length();
          return;
        }
        b.setLinvel(P.vel, true);
        p.yaw = P.yaw;
        p.speed = len(P.vel);
        L.spd = p.speed;
        p.bank = 0;
        p.vel.copy(P.vel);
        return;
      }
      if (L.boom) {
        b.setLinvel(_z, true);
        return;
      }
      this.fly(L, p, b, dt);
    };
    sky.control(id, ctrl);
    d.status[slot] = TAKEN;
    d.busy[cat] = L;
    this.launches.push(L);
    if (this.wing) this.wing.launches.push(L);
    return true;
  }

  /** AI jet in the air: the leader flies the wing's job, wingmen hold their vee slot. */
  private fly(L: Launch, p: SkyPlane, b: RAPIER_T.RigidBody, dt: number): void {
    const W = this.wing;
    const tr = b.translation(_rt);
    if (L.dive) {
      this.diveStep(L, p, b, dt);
      return;
    }
    if (!W || W.launches.indexOf(L) < 0) {
      kinematicStep(p, b, 0, Math.max(tr.y, 300), 150, dt, 12, 0);
      return;
    }
    const lead = this.leader();
    if (lead !== L && lead) {
      const lp = this.ctx.skyTraffic?.byId(lead.skyId);
      if (lp && !lp.gone && !lp.hit) {
        const i = Math.max(0, Math.min(VEE.length - 1, W.launches.indexOf(L) - W.launches.indexOf(lead) - 1));
        this.holdSlot(p, b, lp, VEE[i], dt);
        return;
      }
    }
    // the leader
    const r = W.deck?.rec ?? null;
    const lvl = CONFIG.world.waterLevel;
    let aimX = tr.x + Math.sin(p.yaw) * 1000;
    let aimZ = tr.z + Math.cos(p.yaw) * 1000;
    let alt = lvl + 320;
    let speed = 165;
    if (W.mode === 'strike' && W.target) {
      aimX = W.target.x;
      aimZ = W.target.z;
      alt = W.target.y + 420;
      speed = 190;
      const d = len2(aimX - tr.x, aimZ - tr.z);
      if (d < 2600) {
        W.mode = 'dive';
        W.diveNext = 0;
      }
    } else if (W.mode === 'dive') {
      aimX = W.target?.x ?? aimX;
      aimZ = W.target?.z ?? aimZ;
      alt = (W.target?.y ?? lvl) + 420;
    } else if (r && r.rail && !r.dead) {
      const fx = Math.sin(r.yaw);
      const fz = Math.cos(r.yaw);
      const cp = r.rail.curP;
      if (W.mode === 'climb') {
        W.t += dt;
        alt = lvl + 260;
        if (W.t > 9) W.mode = 'orbit';
      } else if (W.mode === 'orbit') {
        // circle 1.2 km ahead of the carrier, radius 1.4 km, counter-clockwise
        const ox = cp.x + fx * 1200;
        const oz = cp.z + fz * 1200;
        const ang = Math.atan2(tr.x - ox, tr.z - oz) + 0.55;
        aimX = ox + Math.sin(ang) * 1400;
        aimZ = oz + Math.cos(ang) * 1400;
        if (W.formedAt < 0 && this.formed()) W.formedAt = this.clock;
        if (W.formedAt >= 0 && this.clock - W.formedAt > 6) {
          W.mode = 'flypast';
          W.wp = 0;
        }
      } else if (W.mode === 'flypast') {
        // 2.2 km astern on the island's side → along the hull at 60 m → out ahead
        const rx = -Math.cos(r.yaw);
        const rz = Math.sin(r.yaw);
        const side = 70;
        const ax = W.wp === 0 ? cp.x - fx * 2600 + rx * side : cp.x + fx * 2200 + rx * side;
        const az = W.wp === 0 ? cp.z - fz * 2600 + rz * side : cp.z + fz * 2200 + rz * side;
        aimX = ax;
        aimZ = az;
        alt = W.wp === 0 ? lvl + 200 : lvl + 60 + DOMINION.deckY;
        if (W.wp === 1) speed = 200;
        if (len2(ax - tr.x, az - tr.z) < 350) {
          if (W.wp === 0) W.wp = 1;
          else {
            W.mode = 'orbit';
            W.formedAt = this.clock + 60;
          }
        }
      }
    }
    const want = Math.atan2(aimX - tr.x, aimZ - tr.z);
    let dy = want - p.yaw;
    dy = Math.atan2(Math.sin(dy), Math.cos(dy));
    const turn = Math.max(-0.32, Math.min(0.32, dy * 0.8));
    L.spd += Math.max(-10 * dt, Math.min(14 * dt, speed - L.spd));
    kinematicStep(p, b, turn, alt, L.spd, dt, 14, 0);
    // strike: peel off one by one
    if (W.mode === 'dive' && W.target) {
      W.diveNext -= dt;
      if (W.diveNext <= 0) {
        W.diveNext = 1.3;
        const next = W.launches.find((x) => !x.dead && !x.dive && x.phase === 'air');
        if (next) {
          const k = W.launches.indexOf(next);
          next.dive = new THREE.Vector3(W.target.x + ((k % 3) - 1) * 26, W.target.y, W.target.z + (((k / 3) | 0) - 0.5) * 30);
        }
      }
    }
  }

  private leader(): Launch | null {
    const W = this.wing;
    if (!W) return null;
    for (const l of W.launches) if (!l.dead && !l.dive && l.phase === 'air') return l;
    return null;
  }

  private formed(): boolean {
    const W = this.wing;
    const sky = this.ctx.skyTraffic;
    if (!W || !sky) return false;
    const lead = this.leader();
    if (!lead) return false;
    const lp = sky.byId(lead.skyId);
    if (!lp) return false;
    let n = 0;
    for (const l of W.launches) {
      if (l === lead || l.dead) continue;
      if (l.phase !== 'air') return false;
      const p = sky.byId(l.skyId);
      if (!p) continue;
      const i = Math.max(0, Math.min(VEE.length - 1, W.launches.indexOf(l) - W.launches.indexOf(lead) - 1));
      this.slotPos(lp, VEE[i], _w);
      if (p.pos.distanceTo(_w) > 45) return false;
      n++;
    }
    return n > 0 || W.launches.length === 1;
  }

  private slotPos(lp: SkyPlane, s: [number, number, number], out: THREE.Vector3): THREE.Vector3 {
    const fx = Math.sin(lp.yaw);
    const fz = Math.cos(lp.yaw);
    const rx = -Math.cos(lp.yaw);
    const rz = Math.sin(lp.yaw);
    return out.set(lp.pos.x + rx * s[0] - fx * s[2], lp.pos.y + s[1], lp.pos.z + rz * s[0] - fz * s[2]);
  }

  /** Wingman: close on the slot (≤ 70 m/s faster than the leader), nose along the velocity. */
  private holdSlot(p: SkyPlane, b: RAPIER_T.RigidBody, lp: SkyPlane, s: [number, number, number], dt: number): void {
    const tr = b.translation(_rt);
    this.slotPos(lp, s, _w);
    _u.set((_w.x - tr.x) * 0.45, (_w.y - tr.y) * 0.45, (_w.z - tr.z) * 0.45);
    if (_u.lengthSq() > 4900) _u.setLength(70);
    _v.copy(lp.vel).add(_u);
    b.setLinvel(_v, true);
    const sp = _v.length() || 1;
    const yaw = Math.atan2(_v.x, _v.z);
    let dy = yaw - p.yaw;
    dy = Math.atan2(Math.sin(dy), Math.cos(dy));
    p.yaw = yaw;
    p.turn = dt > 0 ? dy / dt : 0;
    p.bank += (lp.bank - p.bank) * Math.min(1, dt * 2);
    const pitch = Math.asin(THREE.MathUtils.clamp(_v.y / sp, -0.5, 0.5));
    _e.set(-pitch, yaw, p.bank);
    _q.setFromEuler(_e);
    b.setRotation(_q, true);
    b.setAngvel(_z, true);
    p.vel.copy(_v);
    p.speed = sp;
  }

  /** Strike dive: straight at the point at 230 m/s; within 18 m (or into the ground) → a big fuel blast. */
  private diveStep(L: Launch, p: SkyPlane, b: RAPIER_T.RigidBody, dt: number): void {
    const tr = b.translation(_rt);
    const T = L.dive!;
    _v.set(T.x - tr.x, T.y - tr.y, T.z - tr.z);
    const d = _v.length();
    const g = this.ctx.world.groundHeightAt(tr.x, tr.z);
    if (d < 18 || tr.y < g + 2) {
      L.boom = new THREE.Vector3(tr.x, Math.max(tr.y, g + 1), tr.z);
      b.setLinvel(_z, true);
      return;
    }
    // swing onto the line over ~1.5 s
    const want = _v.multiplyScalar(1 / d);
    _u.copy(p.vel).normalize().lerp(want, Math.min(1, dt * 1.6)).normalize();
    _u.multiplyScalar(230);
    b.setLinvel(_u, true);
    const yaw = Math.atan2(_u.x, _u.z);
    const pitch = Math.asin(THREE.MathUtils.clamp(_u.y / 230, -1, 1));
    p.yaw = yaw;
    p.bank *= 0.95;
    _e.set(-pitch, yaw, p.bank);
    _q.setFromEuler(_e);
    b.setRotation(_q, true);
    b.setAngvel(_z, true);
    p.vel.copy(_u);
    p.speed = 230;
  }

  private impact(L: Launch, at: THREE.Vector3): void {
    L.dead = true;
    const sky = this.ctx.skyTraffic;
    const got = sky?.remove(L.skyId) ?? null;
    void got;
    this.counts.strikes++;
    this.ctx.fx.blast?.({ position: at.clone(), velocity: _v.set(0, 0, 0), tier: 'huge', radius: 38, fireball: 18, impulse: 30, source: 'carrier.strike' });
    this.ctx.fx.debrisBurst?.({ position: at, velocity: _v.set(0, 20, 0), count: 30, size: 1.1, kind: 'metal' });
  }

  /** `carrier strike <place>`: the vee (launching 6 first when nobody is up) flies to the ABSOLUTE point and dives in. */
  strike(r: ShipRec, ax: number, az: number, name: string): string {
    if (!this.wing || !this.leader()) {
      const rep = this.launchAll(r, 6, null);
      if (rep.startsWith('error')) return rep;
    }
    const W = this.wing!;
    const o = this.ctx.origin.offset;
    const x = ax - o.x;
    const z = az - o.z;
    const y = this.ctx.commands.aimAt?.(ax, az) ?? this.ctx.world.groundHeightAt(x, z);
    W.target = new THREE.Vector3(x, y, z);
    W.targetName = name;
    W.mode = 'strike';
    return `carrier strike: the vee is on its way to ${name} (${Math.round(len2(x - r.rail!.curP.x, z - r.rail!.curP.z))} m)`;
  }

  // ─────────────────────────────── SH05 arrestor landing ───────────────────────────────

  /** The nearest wired deck (Bastion / Dominion, intact, near) within `reach` m of a LOCAL point → wdRec / wdGeo. */
  private wireDeck(pos: THREE.Vector3, reach: number): boolean {
    let bd = reach * reach;
    this.wdRec = null;
    this.wdGeo = null;
    for (const r of this.sys.recs) {
      const g = DECK_GEO[r.type];
      const rail = r.rail;
      if (!g || !rail || r.dead || rail.piece) continue;
      const d = pos.distanceToSquared(rail.curP);
      if (d < bd) {
        bd = d;
        this.wdRec = r;
        this.wdGeo = g;
      }
    }
    return !!this.wdRec;
  }

  /** Root height of a plane type sitting on a deck (jets: the deck-park impostor's, others: their gear's static sag). */
  private restOf(type: PlaneTypeId): number {
    const j = JET_TYPES.indexOf(type as JetTypeId);
    if (j >= 0) return this.restH[j] + 0.12;
    let h = this.restCache.get(type);
    if (h === undefined) {
      const vis = this.planes.visual;
      h = vis && this.planes.state.type === type ? PlaneGear.restHeight(vis, planeCfg(type)) + 0.05 : 2;
      if (vis && this.planes.state.type === type) this.restCache.set(type, h);
    }
    return h;
  }

  /** Approach speed relative to the deck: jets 68 m/s, others 1.3 × their stall speed (≥ 28 m/s). */
  private vApp(type: PlaneTypeId): number {
    return JET_TYPES.includes(type as JetTypeId) ? 68 : Math.max(28, (1.3 * planeCfg(type).stallKmh) / 3.6);
  }

  /** root-space point of a deck (design x, z) at the deck of geometry g + h */
  private rootPtG(g: DeckGeo, r: ShipRec, x: number, z: number, h: number, out: THREE.Vector3): THREE.Vector3 {
    const com = r.rail!.tpl.com;
    return out.set(x - com.x, g.deckY - com.y + h, z - com.z);
  }

  private worldOfG(g: DeckGeo, r: ShipRec, x: number, z: number, h: number, out: THREE.Vector3): THREE.Vector3 {
    this.rootPtG(g, r, x, z, h, out);
    return r.rail ? r.rail.toWorld(out, out) : out;
  }

  /**
   * The plane you fly over a wired deck (Dominion or Bastion, any type: god mode): the hook drops by itself within 3 km
   * and 400 m above the deck, the lens shows the ball; crossing one of the 4 wires low (wheels within ~2.5 m of the
   * deck, on the angled deck, > 15 m/s relative) = TRAP: the plane rides the deck (PlaneSystem.rideFrom) and the wire
   * stops it in 95–83 m (≈ 3–3.5 g). Above 90 m/s (or a jumbo's energy) the wire SNAPS: the cable whips across the
   * deck through the parked jets and the plane rolls on off the angled deck. Low past the last wire = BOLTER.
   * Touching down anywhere else on the deck slower than 45 m/s relative = a braked rollout.
   */
  private trapCheck(): void {
    const ps = this.planes;
    if (this.trap || !ps.active || ps.onCatapult || ps.crashed || this.ctx.game.mode !== 'plane') {
      this.prevS = NaN;
      this.ball.hide();
      return;
    }
    const st = ps.state;
    const type = st.type;
    if (!type) return;
    const pos = st.position;
    if (!this.wireDeck(pos, 3200)) {
      if (this.hookAuto) {
        ps.setHook(false);
        this.hookAuto = false;
      }
      this.prevS = NaN;
      this.ball.hide();
      return;
    }
    const r = this.wdRec!;
    const g = this.wdGeo!;
    const rail = r.rail!;
    const com = rail.tpl.com;
    rail.frame(pos, _u);
    const x = _u.x + com.x;
    const z = _u.z + com.z;
    const h = _u.y - (g.deckY - com.y);
    // the hook comes down on the approach (god mode: nothing to remember)
    if (!this.hookAuto && (st.hook ?? 0) < 0.5 && h < 400 && h > -5) {
      ps.setHook(true);
      this.hookAuto = true;
    }
    _q.copy(rail.curQ).invert();
    _v.copy(st.velocity).sub(rail.vel).applyQuaternion(_q);
    const SA = Math.sin(g.angle);
    const CA = Math.cos(g.angle);
    const sAx = (x - g.ax0) * SA + (z - g.az0) * CA;
    const off = (x - g.ax0) * CA - (z - g.az0) * SA;
    const vAx = _v.x * SA + _v.z * CA;
    const rest = this.restOf(type);
    this.ball.update(r, g, sAx, h, rest);
    const prev = this.prevRec === r ? this.prevS : NaN;
    this.prevS = sAx;
    this.prevRec = r;
    const low = h < rest + 2.6 && h > rest - 3 && _v.y < 3;
    if (low && Math.abs(off) < g.wireHalf + 3 && vAx > 15 && prev === prev && this.clock > this.snapUntil) {
      for (let k = 0; k < g.wires.length; k++) {
        const ws = g.wires[k];
        if (prev < ws && sAx >= ws) {
          const E = 0.5 * planeCfg(type).mass * vAx * vAx;
          if (vAx > SNAP_V || E > SNAP_E) this.snapWire(r, g, k + 1, x, z, vAx);
          else this.engage(r, g, type, x, z, h, k + 1);
          return;
        }
      }
      const lastW = g.wires[g.wires.length - 1] + 12;
      if (prev < lastW && sAx >= lastW && this.clock > this.snapUntil) this.bolter(r, g, x, z);
    }
    // a rollout anywhere on the deck: wheels on it, slow relative to the ship
    const vh = Math.sqrt(_v.x * _v.x + _v.z * _v.z);
    if (h < rest + 1.2 && h > rest - 2 && vh < 45 && Math.abs(x) < g.halfX && Math.abs(z) < g.halfZ && (st.onGround || h < rest + 0.6)) this.engage(r, g, type, x, z, h, 0);
  }

  private engage(r: ShipRec, g: DeckGeo, type: PlaneTypeId, x: number, z: number, h: number, wire: number): void {
    const ctx = this.ctx;
    const vh = Math.sqrt(_v.x * _v.x + _v.z * _v.z);
    const dx = vh > 1 ? _v.x / vh : Math.sin(g.angle);
    const dz = vh > 1 ? _v.z / vh : Math.cos(g.angle);
    // the wire: the plane stops ~95 m past it whatever its speed (≈ v² / 190); a rollout brakes at 6 m/s²
    const runout = wire ? 95 - (wire - 1) * 4 : 0;
    const a = wire ? Math.max(8, (vh * vh) / (2 * runout)) : 6;
    const deck = this.decks.get(r.id) ?? null;
    // nose along the travel, the landing attitude easing onto the deck
    const T: Trap = { rec: r, geo: g, deck, type, x, z, dx, dz, yaw: Math.atan2(dx, dz), pitch: wire ? 0.12 : 0.04, h, v: vh, a, wire, t: 0, stopT: 0, launch: null };
    const ok = this.planes.rideFrom((dt, out) => this.trapFollow(T, dt, out));
    if (!ok) return;
    this.trap = T;
    this.prevS = NaN;
    this.ball.hide();
    this.endLso();
    const at = this.worldOfG(g, r, x, z, 0.3, new THREE.Vector3());
    if (wire) {
      const grade = wire === 3 ? 'OK 3-WIRE · perfect' : wire === 2 || wire === 4 ? `${wire}-WIRE · good` : '1-WIRE · a bit short';
      this.lastTrap = { wire, speed: Math.round(vh), runout, seconds: Math.round((vh / a) * 10) / 10, grade };
      ctx.events.emit('toast', { text: `🪝 TRAPPED · ${grade} (${Math.round(vh * 3.6)} km/h → 0)`, ms: 3200 });
      ctx.game.holdTimeScale('carrier.trap', 0.35);
      this.trapSlow = 0.75;
      ctx.cameraRig.shake(0.55, 0.7);
      this.snd.trap(at, Math.min(1, vh / 80));
      _w.set(0, 1, 0);
      ctx.fx.sparks(at, _w, 1);
      ctx.events.emit('carrierTrap', { position: at, wire, speed: vh });
      if (deck) this.crew.onLaunch(r, x, z);
      console.info(`[SH05] trap: ${type} caught wire ${wire} at ${vh.toFixed(1)} m/s relative, stops in ${(vh / a).toFixed(1)} s`);
    } else {
      ctx.events.emit('toast', { text: deck ? '🛬 On the deck: braking (full throttle later = taxi to a catapult)' : '🛬 On the deck: braking (full throttle later = take off again)', ms: 2600 });
      this.snd.hookup(at);
    }
    ctx.fx.dust(at, 0.8, 0xdddddd);
  }

  /**
   * Too fast (or too heavy) for the wire: it parts. Both halves whip across the deck for a second (the cable mesh), the
   * parked jets nearest the wire cook off, the deck crew scatters; the plane keeps rolling (off the angled deck's end).
   */
  private snapWire(r: ShipRec, g: DeckGeo, wire: number, x: number, z: number, v: number): void {
    const ctx = this.ctx;
    this.snapUntil = this.clock + 3;
    this.counts.snaps++;
    this.whip = { rec: r, geo: g, wire, t: 0, hit: false };
    const w = g.wires[wire - 1];
    axisPt(g, w, 0, _a2);
    const at = this.worldOfG(g, r, _a2.x, _a2.z, 0.4, new THREE.Vector3());
    ctx.events.emit('cableSnap', { position: at, speed: v });
    ctx.events.emit('toast', { text: `💥 WIRE ${wire} SNAPPED at ${Math.round(v * 3.6)} km/h: the cable whips across the deck!`, ms: 3200 });
    ctx.game.holdTimeScale('carrier.trap', 0.3);
    this.trapSlow = 1.1;
    ctx.cameraRig.shake(0.9, 1);
    this.snd.trap(at, 1);
    _w.set(0, 1, 0);
    ctx.fx.sparks(at, _w, 2);
    this.lastSnap = { wire, speed: Math.round(v), jets: 0 };
    this.endLso();
    this.crew.onBlast(r, x, z, 25);
    console.info(`[SH05] cable snap: wire ${wire} at ${v.toFixed(1)} m/s relative`);
  }

  /** Low over the deck past the last wire, nothing caught: BOLTER (you have the plane: full power, go around). */
  private bolter(r: ShipRec, g: DeckGeo, x: number, z: number): void {
    const ctx = this.ctx;
    this.counts.bolters++;
    const at = this.worldOfG(g, r, x, z, 1, new THREE.Vector3());
    ctx.events.emit('carrierBolter', { position: at });
    ctx.events.emit('toast', { text: '🔁 BOLTER, BOLTER: full power, go around!', ms: 2600 });
    this.endLso();
  }

  private endLso(): void {
    const ps = this.planes;
    if (this.lsoFn && ps.autopilot === this.lsoFn) ps.autopilot = null;
    if (this.lsoFn) ps.gearLock = null;
    if (ps.approachTarget === this.appFn) ps.approachTarget = null;
    this.lsoFn = null;
  }

  /** The trapped plane's pose each fixed step (LOCAL); later the taxi / catapult of a relaunch. */
  private trapFollow(T: Trap, dt: number, out: CatapultPose): boolean {
    if (T.launch) return this.follow(T.launch, dt, out);
    const r = T.rec;
    const rail = r.rail;
    const g = T.geo;
    if (!rail || r.dead) {
      out.vel.set(0, 0, 0);
      return false;
    }
    T.t += dt;
    T.v = Math.max(0, T.v - T.a * dt);
    T.x += T.dx * T.v * dt;
    T.z += T.dz * T.v * dt;
    const rest = this.restOf(T.type);
    const k = 1 - Math.exp(-dt / 0.12);
    T.h += (rest - T.h) * k;
    T.pitch += (0 - T.pitch) * (1 - Math.exp(-dt / 0.35));
    let dy = Math.atan2(T.dx, T.dz) - T.yaw;
    dy = Math.atan2(Math.sin(dy), Math.cos(dy));
    T.yaw += dy * (1 - Math.exp(-dt / 0.4));
    this.rootPtG(g, r, T.x, T.z, T.h, _w);
    rail.toWorld(_w, out.pos);
    out.yaw = r.yaw + T.yaw;
    out.pitch = T.pitch;
    _w.set(T.dx * T.v, 0, T.dz * T.v).applyQuaternion(rail.curQ);
    out.vel.copy(rail.vel).add(_w);
    // ran off the deck (a rollout too fast): it goes over the edge with its speed
    if (Math.abs(T.x) > g.halfX + 3 || Math.abs(T.z) > g.halfZ + 4) return false;
    if (T.v > 0) return true;
    T.stopT += dt;
    if (T.stopT <= 1.2 || (this.planes.throttleCmd ?? 0) < 0.97) return true;
    // stopped + full throttle: a Dominion jet taxis to the nearest free catapult; anything else is let go (take off)
    const deck = T.deck;
    if (!deck || !JET_TYPES.includes(T.type as JetTypeId)) return false;
    let cat = -1;
    let bd = Infinity;
    DOMINION.catapults.forEach((c, i) => {
      if (deck.busy[i]) return;
      const dd = (c.x - T.x) ** 2 + (c.z - T.z) ** 2;
      if (dd < bd) {
        bd = dd;
        cat = i;
      }
    });
    if (cat >= 0) {
      const L: Launch = {
        deck, slot: -1, cat, type: T.type as JetTypeId, phase: 'taxi', t: 0, auto: Infinity, player: true, skyId: -1,
        x0: T.x, z0: T.z, yaw0: T.yaw, goAt: -1, steamT: 0, slotI: -1, dead: false, dive: null, spd: 0, boom: null,
      };
      deck.busy[cat] = L;
      this.launches.push(L);
      T.launch = L;
      this.ctx.events.emit('toast', { text: `🛫 Taxiing to catapult ${cat + 1}…`, ms: 2200 });
    }
    return true;
  }

  /**
   * `carrier approach|land [type]` / `land carrier`: you in `type` (any plane: god mode) on final 2.6 km astern on the
   * angled deck's centreline, on the 3.5° glide path, at its approach speed relative to the ship. `auto` = the LSO
   * autopilot flies the ball down to a wire (any stick input hands it back to you).
   */
  approach(r: ShipRec, type: PlaneTypeId, auto: boolean): string {
    const ctx = this.ctx;
    const ps = this.planes;
    const rail = r.rail;
    const g = DECK_GEO[r.type];
    if (!rail || !g) return 'error: the carrier is too far (get within 2 km)';
    if (typeof ps.spawnAir !== 'function') return 'error: no plane system';
    if (ctx.game.mode !== 'plane') {
      const cm = ctx.control as unknown as { becomeNow?: (id: string) => string };
      const rep = cm.becomeNow?.(`plane.${type}`) ?? 'error: cannot become a plane';
      if (rep.startsWith('error')) return rep;
    }
    const SA = Math.sin(g.angle);
    const CA = Math.cos(g.angle);
    const back = 2600;
    const ts = touchS(g);
    // the touchdown point and the axis direction (LOCAL)
    axisPt(g, ts, 0, _a2);
    this.worldOfG(g, r, _a2.x, _a2.z, 0, _u);
    _w.set(SA, 0, CA).applyQuaternion(rail.curQ).setY(0).normalize();
    const deckY = _u.y;
    const x = _u.x - _w.x * back;
    const z = _u.z - _w.z * back;
    const vA = this.vApp(type);
    _v.copy(rail.vel).setY(0).addScaledVector(_w, vA);
    const sp = _v.length();
    _v.multiplyScalar(1 / Math.max(1, sp));
    const gy = Math.max(CONFIG.world.waterLevel, ctx.world.groundHeightAt(x, z));
    ps.spawnAir(type, x, z, Math.max(30, deckY + back * Math.tan(GLIDE) + 2 - gy), _v.x, _v.z, sp);
    ps.setHook(true);
    this.hookAuto = true;
    this.restCache.delete(type);
    if (auto) this.lso(r, g, type);
    const name = r.info.name;
    ctx.events.emit('toast', { text: auto ? `🛬 Carrier approach: the LSO flies the ball down to a wire (stick = take over)` : `🛬 On final for the ${name}: keep the orange ball level with the green bars`, ms: 3600 });
    return `${type} on final, ${back} m astern of the ${name}, ${Math.round(back * Math.tan(GLIDE))} m above her deck, ${Math.round(vA)} m/s relative${auto ? ': LSO autopilot on' : ''}`;
  }

  /** The LSO autopilot: centreline by lateral velocity, the 3.5° glide path by flight-path angle, gear down. */
  private lso(r: ShipRec, g: DeckGeo, type: PlaneTypeId): void {
    const ps = this.planes;
    if (ps.autopilot && ps.autopilot !== this.lsoFn) ps.autopilot = null;
    const SA = Math.sin(g.angle);
    const CA = Math.cos(g.angle);
    const ts = touchS(g);
    const slope = Math.tan(GLIDE);
    const vA = this.vApp(type);
    const pos = new THREE.Vector3();
    const rel = new THREE.Vector3();
    const qi = new THREE.Quaternion();
    // SH05 contract: the approach target the assist flies to (others may read it)
    const tgt = { point: new THREE.Vector3(), dir: new THREE.Vector3(), slope: GLIDE, deckVel: new THREE.Vector3() };
    const app = (): typeof tgt | null => {
      const rail = r.rail;
      if (!rail || r.dead) return null;
      axisPt(g, ts, 0, _a3);
      this.worldOfG(g, r, _a3.x, _a3.z, 0, tgt.point);
      tgt.dir.set(SA, 0, CA).applyQuaternion(rail.curQ).setY(0).normalize();
      tgt.deckVel.copy(rail.vel);
      return tgt;
    };
    let grace = 0.6;
    const fn: AutopilotFn = (dt, p, v, out) => {
      const rail = r.rail;
      const st = ps.state;
      grace -= dt;
      if (!rail || r.dead || this.trap || st.type !== type || (grace < 0 && ps.pilotInput > 0.3)) {
        if (!this.trap && rail && ps.pilotInput > 0.3) this.ctx.events.emit('toast', { text: '🛬 You have control', ms: 1400 });
        this.endLso();
        return false;
      }
      const com = rail.tpl.com;
      rail.frame(pos.set(p.x, p.y, p.z), rel);
      const x = rel.x + com.x;
      const z = rel.z + com.z;
      const h = rel.y - (g.deckY - com.y);
      qi.copy(rail.curQ).invert();
      rel.set(v.x - rail.vel.x, v.y - rail.vel.y, v.z - rail.vel.z).applyQuaternion(qi);
      const s = (x - g.ax0) * SA + (z - g.az0) * CA;
      const off = (x - g.ax0) * CA - (z - g.az0) * SA;
      const vAx = rel.x * SA + rel.z * CA;
      const vOff = rel.x * CA - rel.z * SA;
      const rest = this.restOf(type);
      const hT = rest + 0.5 + Math.max(0, ts - s) * slope;
      const vyDes = Math.max(-12, Math.min(4, -Math.max(20, vAx) * slope + 0.9 * (hT - h)));
      const vh = Math.sqrt(v.x * v.x + v.z * v.z);
      out.gamma = Math.atan2(vyDes + rail.vel.y, Math.max(20, vh));
      const vOffDes = Math.max(-9, Math.min(9, -0.22 * off));
      // + bank = right wing down = toward −x (starboard) in the ship frame
      out.bank = Math.max(-0.45, Math.min(0.45, -0.05 * (vOffDes - vOff)));
      out.speed = Math.max(vA * 0.6, vh - (vAx - vA));
      out.brake = vAx > vA + 8 ? Math.min(1, (vAx - vA - 8) / 12) : 0;
      return true;
    };
    ps.autopilot = fn;
    ps.gearLock = 1;
    this.lsoFn = fn;
    this.appFn = app;
    ps.approachTarget = app;
  }

  /** The engaged wire: two cable segments from the deck-edge sheaves to the hook while it pays out; a snapped wire's
   * two halves whipping across the deck. */
  private renderCable(dt: number): void {
    const m = this.cableMesh;
    if (!m) return;
    const W = this.whip;
    if (W) {
      W.t += dt;
      const rail = W.rec.rail;
      if (!rail || W.rec.dead || W.t > 1.3) this.whip = null;
      else {
        this.renderWhip(W, m);
        return;
      }
    }
    const T = this.trap;
    const rail = T?.rec.rail ?? null;
    if (!T || !T.wire || !rail || T.launch || T.stopT > 1.5) {
      if (m.visible) {
        m.visible = false;
        m.count = 0;
      }
      return;
    }
    const g = T.geo;
    const SA = Math.sin(g.angle);
    const CA = Math.cos(g.angle);
    axisPt(g, g.wires[T.wire - 1], 0, _a2);
    // the hook ~ 7 m behind the plane's origin, at the deck
    const hx = T.x - T.dx * 7;
    const hz = T.z - T.dz * 7;
    this.worldOfG(g, T.rec, hx, hz, 0.25, _u);
    for (let i = 0; i < 2; i++) {
      const sgn = i ? 1 : -1;
      this.worldOfG(g, T.rec, _a2.x + CA * g.wireHalf * sgn, _a2.z - SA * g.wireHalf * sgn, 0.2, _v);
      _w.subVectors(_u, _v);
      const len = _w.length();
      _q.setFromUnitVectors(Z1, _w.multiplyScalar(1 / Math.max(0.01, len)));
      _l.compose(_v, _q, _s2.set(0.09, 0.09, len));
      m.setMatrixAt(i, _l);
    }
    m.count = 2;
    m.visible = true;
    m.instanceMatrix.needsUpdate = true;
  }

  /** Each half of a parted wire swings from its sheave aft and across the deck (a damped whip, ~1 s). */
  private renderWhip(W: Whip, m: THREE.InstancedMesh): void {
    const g = W.geo;
    const r = W.rec;
    const SA = Math.sin(g.angle);
    const CA = Math.cos(g.angle);
    axisPt(g, g.wires[W.wire - 1], 0, _a2);
    const t = W.t;
    const th = 2.5 * (1 - Math.exp(-4 * t)) + 0.35 * Math.sin(17 * t) * Math.exp(-3 * t);
    const lenC = g.wireHalf * 1.15;
    for (let i = 0; i < 2; i++) {
      const sgn = i ? 1 : -1;
      const sx = _a2.x + CA * g.wireHalf * sgn;
      const sz = _a2.z - SA * g.wireHalf * sgn;
      // along the wire toward the middle (−sgn · (CA, −SA)) turning aft (−(SA, CA)), mirrored per side
      const ax = -sgn * CA;
      const az = sgn * SA;
      const ex = sx + lenC * (Math.cos(th) * ax - Math.sin(th) * SA);
      const ez = sz + lenC * (Math.cos(th) * az - Math.sin(th) * CA);
      this.worldOfG(g, r, sx, sz, 0.2, _v);
      this.worldOfG(g, r, ex, ez, 0.4 + 0.8 * Math.abs(Math.sin(9 * t)) * Math.exp(-2 * t), _u);
      _w.subVectors(_u, _v);
      const len = _w.length();
      _q.setFromUnitVectors(Z1, _w.multiplyScalar(1 / Math.max(0.01, len)));
      _l.compose(_v, _q, _s2.set(0.12, 0.12, len));
      m.setMatrixAt(i, _l);
      if (((t * 20) | 0) % 2 === 0) this.ctx.fx.sparks(_u, UP_V, 0.4);
    }
    m.count = 2;
    m.visible = true;
    m.instanceMatrix.needsUpdate = true;
    // the sweep reaches the deck park: the nearest parked jets are hit (cook-off: burning, then blown apart)
    if (!W.hit && t > 0.3) {
      W.hit = true;
      const d = this.decks.get(r.id);
      if (d) {
        const com = r.rail!.tpl.com;
        const near: { i: number; d: number }[] = [];
        for (let i = 0; i < N_PARK; i++) {
          if (d.status[i] !== PARKED) continue;
          const s = DOMINION.park[i];
          const dd = len2(s.x + d.slide[i] - _a2.x, s.z - _a2.z);
          if (dd < 90) near.push({ i, d: dd });
        }
        near.sort((a, b) => a.d - b.d);
        let n = 0;
        for (const e of near.slice(0, 3)) {
          d.burnAt[e.i] = this.clock + 0.05 + n * 0.25;
          n++;
        }
        if (!n) {
          // nothing within reach: the nearest parked jet anywhere takes the cable
          let bi = -1;
          let bd = Infinity;
          for (let i = 0; i < N_PARK; i++) {
            if (d.status[i] !== PARKED) continue;
            const s = DOMINION.park[i];
            const dd = len2(s.x - _a2.x, s.z - _a2.z);
            if (dd < bd) {
              bd = dd;
              bi = i;
            }
          }
          if (bi >= 0) {
            d.burnAt[bi] = this.clock + 0.1;
            n = 1;
          }
        }
        if (this.lastSnap) this.lastSnap.jets = n;
        void com;
      }
    }
  }

  /** SH05 agent state: hook / trap / bolter / snap. */
  arrestInfo(): Record<string, unknown> {
    const ps = this.planes;
    return {
      hook: ps.active ? (ps.state.hook ?? 0) : null, ball: this.ball.dev === this.ball.dev ? Math.round(this.ball.dev * 100) / 100 : null,
      trapped: this.trap ? { ship: this.trap.rec.id, wire: this.trap.wire, v: Math.round(this.trap.v * 10) / 10, stopped: this.trap.v <= 0 } : null,
      lso: !!this.lsoFn, bolters: this.counts.bolters, snaps: this.counts.snaps, lastSnap: this.lastSnap,
    };
  }

  // ─────────────────────────────── cook-off ───────────────────────────────

  private onBlast(pos: THREE.Vector3, radius: number, source: string): void {
    if (!this.ready) return;
    // a cook-off's own breakup fireball keeps the 1–3 s chain rhythm
    const cook = source === 'carrier.cookoff' || this.inCook;
    for (const d of this.decks.values()) {
      const r = d.rec;
      const rail = r.rail;
      if (!rail || r.dead) continue;
      if (rail.curP.distanceToSquared(pos) > 300 * 300) continue;
      rail.frame(pos, _u);
      const com = rail.tpl.com;
      const reach = 15 + radius * 0.3;
      if (!cook && Math.abs(_u.y - (DOMINION.deckY - com.y)) < 12 + radius) this.crew.onBlast(r, _u.x + com.x, _u.z + com.z, radius);
      for (let i = 0; i < N_PARK; i++) {
        if (d.status[i] !== PARKED || d.burnAt[i] !== Infinity) continue;
        const s = DOMINION.park[i];
        const dx = _u.x - (s.x - com.x + d.slide[i]);
        const dz = _u.z - (s.z - com.z);
        const dy = _u.y - (DOMINION.deckY - com.y);
        if (dx * dx + dz * dz + dy * dy > reach * reach) continue;
        d.burnAt[i] = this.clock + (cook ? 1 + Math.random() * 2 : 0.15 + Math.random() * 0.4);
      }
    }
  }

  /**
   * A cooking-off jet as a real airframe: adopted into the sky (P04) at its deck pose with the deck's velocity + a
   * kick, marked hit and blown apart (breakup.explodeTotal: torn wings / tail / burning fuselage pieces that land on
   * the deck or go over the side). Budget: 3 per 20 s (phones 1), within 900 m of the camera; the rest stay charred
   * instances.
   */
  private breakupJet(d: Deck, i: number, at: THREE.Vector3): boolean {
    const sky = this.ctx.skyTraffic;
    const rail = d.rec.rail;
    if (!sky || !rail) return false;
    if (this.clock - this.realCookT > 20) {
      this.realCookT = this.clock;
      this.realCooks = 0;
    }
    if (this.realCooks >= (this.ctx.quality.isMobile ? 1 : 3)) return false;
    if (at.distanceTo(this.ctx.engine.camera.position) > 900) return false;
    const s = DOMINION.park[i];
    const t = i % 3;
    this.rootPt(d.rec, s.x + d.slide[i], s.z, this.restH[t] + 0.4, _w);
    const pos = rail.toWorld(_w, new THREE.Vector3());
    _q2.setFromAxisAngle(Y, s.yaw);
    const quat = rail.curQ.clone().multiply(_q2);
    const vel = rail.vel.clone().add(_v.set((Math.random() - 0.5) * 6, 9 + Math.random() * 5, (Math.random() - 0.5) * 6));
    let id = -1;
    try {
      id = sky.adopt({ type: jetOfSlot(i), pos, quat, vel, pilotless: true });
    } catch {
      id = -1;
    }
    if (id < 0) return false;
    const p = sky.byId(id);
    if (!p) {
      sky.remove(id);
      return false;
    }
    this.realCooks++;
    this.inCook = true;
    try {
      sky.markHit(p);
      this.ctx.breakup.explodeTotal(p.tracked);
    } catch (err) {
      console.warn('[SH04] cook-off breakup failed', err);
    } finally {
      this.inCook = false;
    }
    return true;
  }

  /** `carrier cookoff`: light the jet nearest the island. */
  ignite(d: Deck, slot = -1): string {
    if (slot < 0) {
      for (let i = 0; i < N_PARK; i++) if (d.status[i] === PARKED) {
        slot = i;
        break;
      }
    }
    if (slot < 0) return 'error: no parked jets left';
    d.burnAt[slot] = this.clock;
    return `cook-off: jet ${slot + 1} (${jetOfSlot(slot)}) is burning; its neighbours go off every 1–3 s`;
  }

  private cookOff(d: Deck, i: number): void {
    const r = d.rec;
    const rail = r.rail;
    d.burnAt[i] = Infinity;
    if (!rail) return;
    d.status[i] = BURNT;
    this.counts.cookoffs++;
    const s = DOMINION.park[i];
    this.rootPt(r, s.x + d.slide[i], s.z, 1.5, _w);
    const at = rail.toWorld(_w, new THREE.Vector3());
    // the nearest few come apart for real (sky-plane breakup: wings, tail, burning pieces tumbling over the deck)
    if (this.breakupJet(d, i, at)) d.status[i] = GONE;
    this.ctx.fx.blast?.({ position: at, velocity: rail.vel, tier: 'medium', radius: 16, fireball: 9, impulse: 18, source: 'carrier.cookoff' });
    this.ctx.fx.debrisBurst?.({ position: at, velocity: _v.copy(rail.vel).setY(14), count: 16, size: 0.8, kind: 'metal' });
    this.ctx.events.emit('cookOff', { position: at });
    this.snd.cookoff(at);
    this.crew.onBlast(r, s.x, s.z, 16);
    // a fire stays on the charred airframe (it rides the ship)
    let fires = 0;
    for (const f of d.fires) if (f) fires++;
    if (fires < 6) {
      const o = new THREE.Object3D();
      this.rootPt(r, s.x, s.z, 1, o.position);
      rail.visual.root.add(o);
      d.fireObjs[i] = o;
      try {
        d.fires[i] = this.ctx.fx.attachFire(o, undefined, 1.6);
      } catch {
        d.fires[i] = null;
      }
    }
  }

  // ─────────────────────────────── per step / frame ───────────────────────────────

  update(dt: number): void {
    if (!this.ready) return;
    this.clock += dt;
    const ctx = this.ctx;
    // decks of the near supercarriers
    for (const r of this.sys.recs) if (r.type === 'supercarrier' && r.rail && !r.dead && !r.rail.piece) this.deckOf(r);
    for (const [id, d] of this.decks) {
      if (!d.rec.dead && d.rec.rail) continue;
      for (let i = 0; i < N_PARK; i++) this.putOut(d, i);
      for (const L of this.launches) if (L.deck === d && L.phase !== 'air') L.dead = true;
      this.decks.delete(id);
    }
    // the launch queue (2 at a time every 8 s)
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const q = this.queue[i];
      if (q.at > this.clock) continue;
      if (!this.decks.has(q.deck.rec.id)) {
        this.queue.splice(i, 1);
        continue;
      }
      if (this.launchAi(q.deck, q.type)) this.queue.splice(i, 1);
      else q.at = this.clock + 1;
    }
    // launches that ended
    for (let i = this.launches.length - 1; i >= 0; i--) {
      const L = this.launches[i];
      if (L.boom && !L.dead) this.impact(L, L.boom);
      if (L.player && L.phase !== 'air' && !this.planes.onCatapult) {
        // you left the jet / crashed / R on the deck: the catapult frees up
        L.dead = true;
      }
      if (!L.player && L.skyId >= 0) {
        const p = ctx.skyTraffic?.byId(L.skyId);
        if (!p || p.gone || p.hit) L.dead = true;
      }
      if (L.dead || (L.player && L.phase === 'air')) {
        if (L.deck.busy[L.cat] === L) {
          L.deck.busy[L.cat] = null;
          L.deck.jbdT[L.cat] = 0;
        }
        if (L.player || L.dead) this.launches.splice(i, 1);
      }
    }
    if (this.wing && this.wing.launches.length && this.wing.launches.every((l) => l.dead)) this.wing = null;
    if (this.trap && !this.planes.onCatapult) this.trap = null;
    this.trapCheck();
    if (this.trapSlow > 0) {
      this.trapSlow -= ctx.engine.realDt;
      if (this.trapSlow <= 0) ctx.game.holdTimeScale('carrier.trap', null);
    }
    // cook-offs, sliding, the deflectors
    for (const d of this.decks.values()) {
      for (let i = 0; i < N_PARK; i++) if (d.burnAt[i] <= this.clock) this.cookOff(d, i);
      this.slideStep(d, dt);
      for (let c = 0; c < 4; c++) d.jbd[c] += Math.max(-dt / 1.2, Math.min(dt / 1.2, d.jbdT[c] - d.jbd[c]));
      this.syncColliders(d);
      this.headStep(d, dt);
    }
    this.crewStep(dt);
    this.fallStep(dt);
    if (this.defence) this.defenceStep(dt);
    this.render(dt);
  }

  /**
   * Deck-park colliders: one cuboid per parked / charred jet on the ship's own body (G.WORLD member, filter without
   * PLANE: cars, people, props and debris hit them, taxiing jets and planes don't). Rebuilt when the body changes
   * (near-tier rebuild); disabled when the jet goes; moved with its slide.
   */
  private syncColliders(d: Deck): void {
    const rail = d.rec.rail;
    const body = rail?.body ?? null;
    if (!rail || !body || rail.piece || !this.jetBox.length) return;
    const w = this.ctx.physics.world;
    if (d.colBody !== body) {
      d.colBody = body;
      d.cols.fill(null);
    }
    const com = rail.tpl.com;
    for (let i = 0; i < N_PARK; i++) {
      const st = d.status[i];
      const want = st === PARKED || st === BURNT ? 1 : 0;
      let c = d.cols[i];
      if (c && !w.colliders.contains(c.handle)) c = d.cols[i] = null;
      if (!c) {
        if (!want) continue;
        const t = i % 3;
        const b = this.jetBox[t];
        const s = DOMINION.park[i];
        _q.setFromAxisAngle(Y, s.yaw);
        _v.copy(b.c).applyQuaternion(_q);
        const desc = RAPIER.ColliderDesc.cuboid(b.h.x, b.h.y, b.h.z)
          .setTranslation(s.x - com.x + d.slide[i] + _v.x, DOMINION.deckY - com.y + this.restH[t] + 0.05 + _v.y, s.z - com.z + _v.z)
          .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
          .setDensity(0)
          .setFriction(0.7)
          .setRestitution(0.1)
          .setCollisionGroups(groups(G.WORLD, G.PLAYER | G.NPC | G.PROP | G.PARKED | G.DEBRIS));
        try {
          c = w.createCollider(desc, body);
          this.ctx.physics.tag(c, { kind: 'misc', material: 'metal', data: { ship: d.rec.id, deckJet: i } });
        } catch {
          c = null;
        }
        d.cols[i] = c;
        d.colOn[i] = 1;
        d.colX[i] = d.slide[i];
        continue;
      }
      if (d.colOn[i] !== want) {
        c.setEnabled(!!want);
        d.colOn[i] = want;
      }
      if (want && d.colX[i] !== d.slide[i]) {
        const t = i % 3;
        const b = this.jetBox[t];
        const s = DOMINION.park[i];
        _q.setFromAxisAngle(Y, s.yaw);
        _v.copy(b.c).applyQuaternion(_q);
        _rt.x = s.x - com.x + d.slide[i] + _v.x;
        _rt.y = DOMINION.deckY - com.y + this.restH[t] + 0.05 + _v.y;
        _rt.z = s.z - com.z + _v.z;
        c.setTranslationWrtParent(_rt);
        d.colX[i] = d.slide[i];
      }
    }
  }

  /** Point-defence heads slew (2.2 rad/s yaw, 1.4 pitch) to their target, else a slow idle scan. */
  private headStep(d: Deck, dt: number): void {
    for (let i = 0; i < 4; i++) {
      if (this.clock - d.tSeen[i] > 2.5) {
        // idle: sweep the sky over the mount's own sector (outboard), barrels a little up
        const [tx, , tz] = DOMINION.turrets[i];
        const base = Math.atan2(tx, tz);
        d.aYaw[i] = base + Math.sin(this.clock * 0.23 + i * 1.7) * 1.1;
        d.aPitch[i] = 0.18 + 0.12 * Math.sin(this.clock * 0.31 + i);
      }
      let dy = d.aYaw[i] - d.tYaw[i];
      dy = Math.atan2(Math.sin(dy), Math.cos(dy));
      d.tYaw[i] += Math.max(-2.2 * dt, Math.min(2.2 * dt, dy));
      d.tPitch[i] += Math.max(-1.4 * dt, Math.min(1.4 * dt, d.aPitch[i] - d.tPitch[i]));
    }
  }

  /** The crew on the nearest supercarrier at LOD 0 within 1.2 km. */
  private crewStep(dt: number): void {
    let best: Deck | null = null;
    let bd = 1200;
    for (const d of this.decks.values()) {
      const rail = d.rec.rail;
      if (!rail || rail.visual.lod !== 0 || d.rec.dist > bd) continue;
      bd = d.rec.dist;
      best = d;
    }
    const rail = best?.rec.rail ?? null;
    this.crew.update(dt, best ? best.rec : null, rail ? rail.visual.root : null, rail ? rail.tpl.com : null, best ? this.listDeg(best) : 0);
  }

  /** |list| of a deck in degrees (the crew braces past 8°) */
  private listDeg(d: Deck): number {
    const rail = d.rec.rail;
    if (!rail) return 0;
    _q.copy(rail.curQ).invert();
    _v.set(0, -1, 0).applyQuaternion(_q);
    return (Math.asin(Math.min(1, Math.abs(_v.x))) * 180) / Math.PI;
  }

  /** 15 Hz per mount: the nearest plane within 2 km closing on the carrier and descending → a lead-computed burst. */
  private defenceStep(dt: number): void {
    const w = this.ctx.weapons;
    if (!w?.fireFrom || !w.targets) return;
    this.pdT -= dt;
    if (this.pdT > 0) return;
    this.pdT = 1 / 15;
    if (!this.pdHosts.length) {
      for (let i = 0; i < 4; i++) {
        const o = new THREE.Object3D();
        const vel = this.pdVel;
        this.pdHosts.push({
          id: `carrier.pd${i}`, kind: 'turret', team: 'carrier', object: o, aim: 'camera',
          mounts: [{ name: 'gun', local: new THREE.Vector3(0, 2.2, 0), dir: new THREE.Vector3(0, 0, 1) }],
          velocity: (out) => out.copy(vel),
        });
      }
    }
    for (const d of this.decks.values()) {
      const rail = d.rec.rail;
      if (!rail || d.rec.dead) continue;
      const list = w.targets(rail.curP, 2000, this.pdTargets);
      this.pdVel.copy(rail.vel);
      for (let i = 0; i < DOMINION.turrets.length; i++) {
        const [tx, ty, tz] = DOMINION.turrets[i];
        this.rootPt(d.rec, tx, tz, ty - DOMINION.deckY, _w);
        const at = rail.toWorld(_w, _w);
        let best: WeaponTarget | null = null;
        let bd = 2000 * 2000;
        for (const t of list) {
          if (t.kind !== 'plane' && t.kind !== 'heli') continue;
          // diving at the carrier: descending and closing
          _v.subVectors(rail.curP, t.pos);
          if (t.vel.y > -3 || _v.dot(t.vel) <= 0 || this.isOurs(t.pos)) continue;
          const dd = t.pos.distanceToSquared(at);
          if (dd < bd) {
            bd = dd;
            best = t;
          }
        }
        if (!best) continue;
        const h = this.pdHosts[i];
        h.object.position.copy(at);
        h.object.updateMatrixWorld();
        const lead = Math.sqrt(bd) / 1000;
        _u.copy(best.pos).addScaledVector(best.vel, lead).addScaledVector(rail.vel, -lead);
        // the head slews onto the lead point (root frame); it fires once the barrels are on it
        rail.frame(_u, _v);
        rail.frame(at, _w);
        _v.sub(_w);
        d.aYaw[i] = Math.atan2(_v.x, _v.z);
        d.aPitch[i] = Math.atan2(_v.y, Math.sqrt(_v.x * _v.x + _v.z * _v.z));
        d.tSeen[i] = this.clock;
        let ey = d.aYaw[i] - d.tYaw[i];
        ey = Math.atan2(Math.sin(ey), Math.cos(ey));
        if (Math.abs(ey) > 0.2 || Math.abs(d.aPitch[i] - d.tPitch[i]) > 0.2) continue;
        w.fireFrom(h, 'minigun', { at: _u, target: best });
        this.counts.pdRounds++;
      }
    }
  }

  /** a target position that is one of our own wing (never shoot our jets) */
  private isOurs(p: THREE.Vector3): boolean {
    const sky = this.ctx.skyTraffic;
    if (!sky) return false;
    for (const L of this.launches) {
      if (L.dead || L.player) continue;
      const q = sky.byId(L.skyId);
      if (q && q.pos.distanceToSquared(p) < 400) return true;
    }
    return false;
  }

  /** Past 12° of list the parked jets slide downhill (friction 0.25 g) and go over the edge. */
  private slideStep(d: Deck, dt: number): void {
    const rail = d.rec.rail;
    if (!rail) return;
    _q.copy(rail.curQ).invert();
    _v.set(0, -1, 0).applyQuaternion(_q);
    const gx = _v.x * 9.81;
    const steep = Math.abs(_v.x) > Math.sin((12 * Math.PI) / 180);
    const com = rail.tpl.com;
    for (let i = 0; i < N_PARK; i++) {
      const st = d.status[i];
      if (st !== PARKED && st !== BURNT) continue;
      if (!steep && d.slideV[i] === 0) continue;
      let a = gx - Math.sign(d.slideV[i] || gx) * 0.25 * 9.81;
      if (!steep && Math.abs(d.slideV[i]) < 0.3) {
        d.slideV[i] = 0;
        continue;
      }
      if (!steep) a = -Math.sign(d.slideV[i]) * 2.5;
      d.slideV[i] += a * dt;
      d.slide[i] += d.slideV[i] * dt;
      const s = DOMINION.park[i];
      const x = s.x + d.slide[i];
      if (Math.abs(x) > 47) {
        // over the edge: it falls
        d.status[i] = GONE;
        this.counts.slid++;
        this.putOut(d, i);
        if (this.falling.length < 24) {
          this.rootPt(d.rec, x, s.z, this.restH[i % 3], _w);
          const pos = rail.toWorld(_w, new THREE.Vector3());
          _q2.setFromAxisAngle(Y, d.rec.yaw + s.yaw);
          const vel = new THREE.Vector3(d.slideV[i], 0, 0).applyQuaternion(rail.curQ).add(rail.vel);
          this.falling.push({ type: i % 3, pos, vel, q: rail.curQ.clone().multiply(_q2.setFromAxisAngle(Y, s.yaw)), spin: new THREE.Vector3(Math.random() - 0.5, 0, Math.sign(x) * -1.2), charred: st === BURNT });
        }
      }
      void com;
    }
  }

  private fallStep(dt: number): void {
    const lvl = CONFIG.world.waterLevel;
    for (let i = this.falling.length - 1; i >= 0; i--) {
      const f = this.falling[i];
      f.vel.y -= 9.81 * dt;
      f.pos.addScaledVector(f.vel, dt);
      _e.set(f.spin.x * dt, f.spin.y * dt, f.spin.z * dt);
      f.q.multiply(_q.setFromEuler(_e));
      if (f.pos.y < lvl - 1) {
        this.ctx.fx.splash?.({ position: f.pos, velocity: f.vel, size: 6 });
        this.falling[i] = this.falling[this.falling.length - 1];
        this.falling.pop();
      }
    }
  }

  private render(dt: number): void {
    this.renderCable(dt);
    const meshes = this.meshes;
    if (!meshes.length) return;
    const n = [0, 0, 0];
    let nj = 0;
    const camP = this.ctx.engine.camera.position;
    for (const d of this.decks.values()) {
      const rail = d.rec.rail;
      if (!rail || rail.visual.lod > 1 || rail.curP.distanceTo(camP) > 3500) continue;
      const root = rail.visual.root;
      root.updateMatrixWorld();
      const com = rail.tpl.com;
      for (let i = 0; i < N_PARK; i++) {
        const st = d.status[i];
        if (st !== PARKED && st !== BURNT) continue;
        const t = i % 3;
        if (n[t] >= CAP) continue;
        const s = DOMINION.park[i];
        _q.setFromAxisAngle(Y, s.yaw);
        _v.set(s.x - com.x + d.slide[i], DOMINION.deckY - com.y + this.restH[t] + 0.05, s.z - com.z);
        _l.compose(_v, _q, _s);
        _m.multiplyMatrices(root.matrixWorld, _l);
        meshes[t].setMatrixAt(n[t], _m);
        meshes[t].setColorAt(n[t], st === BURNT ? _c.setRGB(0.13, 0.12, 0.11) : _c.setRGB(1, 1, 1));
        n[t]++;
      }
      // blast deflectors: hinged on the deck behind each catapult start, raised 55°
      if (this.jbdMesh) {
        for (let c = 0; c < 4; c++) {
          if (nj >= 8) break;
          const cd = DOMINION.catapults[c];
          const cyaw = Math.atan2(cd.dx, cd.dz);
          // the hinge 14 m behind the shuttle; the panel lies aft of it (yaw + 180°) and tilts up about its hinge
          _e.set(-d.jbd[c] * 0.96, cyaw + Math.PI, 0);
          _q.setFromEuler(_e);
          _v.set(cd.x - cd.dx * 14 - com.x, DOMINION.deckY - com.y + 0.2, cd.z - cd.dz * 14 - com.z);
          _l.compose(_v, _q, _s);
          _m.multiplyMatrices(root.matrixWorld, _l);
          this.jbdMesh.setMatrixAt(nj++, _m);
        }
      }
    }
    // point-defence heads (on the base cylinders' tops)
    let nh = 0;
    if (this.headMesh) {
      for (const d of this.decks.values()) {
        const rail = d.rec.rail;
        if (!rail || rail.visual.lod > 1 || rail.curP.distanceTo(camP) > 2500) continue;
        const root = rail.visual.root;
        const com = rail.tpl.com;
        for (let i = 0; i < 4 && nh < 8; i++) {
          const [tx, ty, tz] = DOMINION.turrets[i];
          _e.set(-d.tPitch[i], d.tYaw[i], 0);
          _q.setFromEuler(_e);
          _v.set(tx - com.x, ty + 1.6 + 0.8 - com.y, tz - com.z);
          _l.compose(_v, _q, _s);
          _m.multiplyMatrices(root.matrixWorld, _l);
          this.headMesh.setMatrixAt(nh++, _m);
        }
      }
      this.headMesh.count = nh;
      this.headMesh.visible = nh > 0;
      if (nh) this.headMesh.instanceMatrix.needsUpdate = true;
    }
    for (const f of this.falling) {
      if (n[f.type] >= CAP) continue;
      _l.compose(f.pos, f.q, _s);
      meshes[f.type].setMatrixAt(n[f.type], _l);
      meshes[f.type].setColorAt(n[f.type], f.charred ? _c.setRGB(0.13, 0.12, 0.11) : _c.setRGB(1, 1, 1));
      n[f.type]++;
    }
    for (let t = 0; t < 3; t++) {
      const m = meshes[t];
      m.count = n[t];
      m.visible = n[t] > 0;
      if (n[t]) {
        m.instanceMatrix.needsUpdate = true;
        if (m.instanceColor) m.instanceColor.needsUpdate = true;
      }
    }
    if (this.jbdMesh) {
      this.jbdMesh.count = nj;
      this.jbdMesh.visible = nj > 0;
      if (nj) this.jbdMesh.instanceMatrix.needsUpdate = true;
    }
  }

  /** Floating origin: falling jets are LOCAL (the decks ride their ships; the sky planes are core's). */
  shift(dx: number, dz: number): void {
    for (const f of this.falling) {
      f.pos.x -= dx;
      f.pos.z -= dz;
    }
    const W = this.wing;
    if (W?.target) {
      W.target.x -= dx;
      W.target.z -= dz;
    }
    for (const L of this.launches) {
      if (L.boom) {
        L.boom.x -= dx;
        L.boom.z -= dz;
      }
      if (L.dive) {
        L.dive.x -= dx;
        L.dive.z -= dz;
      }
    }
  }

  info(): Record<string, unknown> {
    const decks = [...this.decks.values()].map((d) => {
      let parked = 0;
      let burnt = 0;
      for (const s of d.status) {
        if (s === PARKED) parked++;
        else if (s === BURNT) burnt++;
      }
      return { id: d.rec.id, parked, burnt, flood: Math.round((d.rec.rail?.float?.floodFrac ?? 0) * 1000) / 10 };
    });
    const W = this.wing;
    return {
      decks, counts: { ...this.counts }, lastLaunch: this.lastLaunch, lastTrap: this.lastTrap, trapped: this.trap ? { wire: this.trap.wire, v: Math.round(this.trap.v), taxiing: !!this.trap.launch } : null, queued: this.queue.length,
      wing: W ? { mode: W.mode, jets: W.launches.filter((l) => !l.dead).length, airborne: W.launches.filter((l) => !l.dead && l.phase === 'air').length, formed: W.formedAt >= 0, target: W.targetName } : null,
    };
  }

  dispose(): void {
    for (const d of this.decks.values()) for (let i = 0; i < N_PARK; i++) this.putOut(d, i);
    this.decks.clear();
    for (const m of this.meshes) {
      m.removeFromParent();
      m.geometry.dispose();
      m.dispose();
    }
    this.meshes.length = 0;
    if (this.jbdMesh) {
      this.jbdMesh.removeFromParent();
      this.jbdMesh.geometry.dispose();
      this.jbdMesh.dispose();
    }
    this.jbdMesh = null;
    if (this.headMesh) {
      this.headMesh.removeFromParent();
      this.headMesh.geometry.dispose();
      this.headMesh.dispose();
    }
    this.headMesh = null;
    if (this.cableMesh) {
      this.cableMesh.removeFromParent();
      this.cableMesh.geometry.dispose();
      this.cableMesh.dispose();
    }
    this.cableMesh = null;
    if (this.trapSlow > 0) this.ctx.game.holdTimeScale('carrier.trap', null);
    this.endLso();
    this.ball.dispose();
    this.crew.dispose();
  }
}

function len(v: THREE.Vector3): number {
  return Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
}
function len2(x: number, z: number): number {
  return Math.sqrt(x * x + z * z);
}
void SHIPS_CFG;
