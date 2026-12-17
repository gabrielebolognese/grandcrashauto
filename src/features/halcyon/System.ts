import * as THREE from 'three';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import type { Handoff, Playable } from '../../game/registry';
import { blankHandoff } from '../../game/control/carPlayable';
import { libMaterial, sharedMaterial } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import { G } from '../../core/Physics';
import { len2 } from '../../core/math';
import { skyGround, naturalHeightAbs } from '../../missiles/ground';
import type { PlaneFactory } from '../../plane/models/PlaneFactory';
import type { WeaponDef, WeaponHost, WeaponTarget } from '../weapons/types';
import { HCFG } from './config';
import { CATS, DECK_Y, FAN_Z, FLAK, PODS, buildKit, type HalcyonKit } from './model';
import { Halcyon } from './Halcyon';
import { DeckPilot, ST_FALL, ST_PARKED, ST_SLIDE } from './Deck';
import { Pieces } from './Fall';
import { Fighters } from './Fighters';
import { HalcyonCam } from './Cam';
import { HalcyonSound } from './Sound';
import { HalcyonTargets } from './Target';
import { buildImpLights, impLightMaterial } from './ImpLights';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';

/**
 * T7-N02 · HALCYON system: the ships (≤ 1 AI patrol, 2 on desktop high, + the one you fly), the shared GPU kit and
 * instanced meshes (pods, fans, flak heads, deck jets, helis, crew: one draw each for every Halcyon), the far
 * impostors, pieces and sections of falls, the scrambled / escort jets, flak, the deck pilot (trap / catapult), the
 * cameras, the sound, the Become playable and the X01 host + target source.
 */

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _qy = new THREE.Quaternion();
const _s = new THREE.Vector3(1, 1, 1);
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _m3 = new THREE.Matrix4();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _c = new THREE.Color();
const UPV = new THREE.Vector3(0, 1, 0);

function fin(im: THREE.InstancedMesh, n: number): void {
  im.count = n;
  if (n) im.instanceMatrix.needsUpdate = true;
}

interface Burst {
  t: number;
  readonly pos: THREE.Vector3;
  player: boolean;
}

export class HalcyonSystem {
  readonly ships: Halcyon[] = [];
  player: Halcyon | null = null;
  /** The player's focus (LOCAL) this frame, null when unknown; its velocity. */
  playerPos: THREE.Vector3 | null = null;
  readonly playerVel = new THREE.Vector3();
  private readonly pp = new THREE.Vector3();
  private prevPP = new THREE.Vector3();
  readonly pieces: Pieces;
  readonly fighters: Fighters;
  readonly pilot: DeckPilot;
  readonly cam: HalcyonCam;
  readonly sound: HalcyonSound;
  /** P02 SHOOT DOWN candidates (N02-b). */
  readonly targets: HalcyonTargets;
  private K: HalcyonKit | null = null;
  hullMat!: THREE.Material;
  lightMat!: THREE.Material;
  podMat!: THREE.Material;
  private impWarm: THREE.MeshLambertMaterial | null = null;
  /** N02-b: the impostor's night light dots (shared geometry; a never-disposed warm copy keeps the program alive). */
  impLightGeo: THREE.BufferGeometry | null = null;
  private impLightWarm: THREE.ShaderMaterial | null = null;
  private meshes: { pods: THREE.InstancedMesh; fans: THREE.InstancedMesh; flak: THREE.InstancedMesh; jets: THREE.InstancedMesh; helis: THREE.InstancedMesh; crew: THREE.InstancedMesh } | null = null;
  private jetRest = 1.6;
  private bursts: Burst[] = [];
  private flakT = 0;
  private flakI = 0;
  private scrambleT = 0;
  private patrolT = 3;
  private droneT = 0;
  private slowT = 0;
  private btns: HudButtonHandle[] = [];
  private playableObj: Playable | null = null;
  private focusV = new THREE.Vector3();
  private host: WeaponHost | null = null;
  private offs: (() => void)[] = [];
  /** First sky patrol spawned (it waits ~20 s after boot). */
  clock = 0;
  readonly stats = { spawned: 0, falls: 0, impacts: 0, lastImpact: '', flakBursts: 0, maxTilt: 0 };

  constructor(readonly ctx: GameContext) {
    this.pieces = new Pieces(this);
    this.fighters = new Fighters(this);
    this.pilot = new DeckPilot(() => this.ships);
    this.cam = new HalcyonCam(ctx, this);
    this.sound = new HalcyonSound(ctx);
    this.targets = new HalcyonTargets(this);
    const inp = ctx.input;
    const M = ['halcyon'] as const;
    inp.registerAction('halcyon.scramble', { label: 'Halcyon: scramble the next jet (AI escort)', keys: ['KeyG'], pad: ['SPECIAL1'], touch: 'r3', modes: M });
    inp.registerAction('halcyon.horn', { label: 'Halcyon: fog horn', keys: ['KeyH'], pad: ['SPECIAL2'], modes: M });
    inp.registerAction('halcyon.abandonPad', { label: 'Halcyon: hold 1 s = ABANDON SHIP (X)', pad: ['SPECIAL3'], touch: 'r4', modes: M, kind: 'hold' });
    const CUT_KEYS = ['Digit1', 'Digit2', 'Digit3', 'Digit4', 'KeyT', 'KeyV'];
    CUT_KEYS.forEach((k, i) => inp.registerAction(`halcyon.cut${i + 1}`, { label: `Halcyon: cut fan pod ${i + 1}`, keys: [k], modes: M }));
    const ui = ctx.ui;
    this.btns.push(
      ui.addButton({ id: 'halcyon.up', slot: 'r1', label: 'CLIMB', icon: '▲', modes: M, touchOnly: true, onHold: (on) => (ctx.input.touch.up = on ? 1 : 0) }),
      ui.addButton({ id: 'halcyon.down', slot: 'r2', label: 'DESCEND', icon: '▼', modes: M, touchOnly: true, onHold: (on) => (ctx.input.touch.down = on ? 1 : 0) }),
      ui.addButton({ id: 'halcyon.scramble', slot: 'r3', label: 'SCRAMBLE', icon: '✈', modes: M, action: 'halcyon.scramble' }),
      ui.addButton({
        id: 'halcyon.escort', slot: 'context', label: 'JUMP INTO AN ESCORT JET', icon: '✈', modes: M, priority: 25,
        visible: () => !!this.player && (this.player.falling || this.player.abandoning) && this.fighters.live > 0,
        onPress: () => {
          const r = this.jumpToEscort();
          if (r.startsWith('error')) ctx.events.emit('toast', { text: r.slice(7), ms: 1600 });
        },
      }),
      ui.addButton({
        id: 'halcyon.abandon', slot: 'r4', label: 'ABANDON (hold)', icon: '💥', modes: M, touchOnly: true, longPressMs: 1000,
        onPress: () => ctx.events.emit('toast', { text: '💥 Hold ABANDON for 1 s', ms: 1200 }),
        onLongPress: () => this.player?.abandon(),
      }),
    );
    this.offs.push(
      ctx.events.on('originShift', (e) => {
        this.pieces.shift(e.delta.x, e.delta.z);
        this.prevPP.x -= e.delta.x;
        this.prevPP.z -= e.delta.z;
        for (const b of this.bursts) {
          b.pos.x -= e.delta.x;
          b.pos.z -= e.delta.z;
        }
        for (const S of this.ships) {
          for (const L of [S.deck.jets, S.deck.crew]) for (const it of L) if (it.st === ST_FALL) {
            it.wp.x -= e.delta.x;
            it.wp.z -= e.delta.z;
          }
        }
      }),
      ctx.events.on('physicsBudget.cleanup', (e) => {
        if (!e.owner || e.owner === 'halcyon') this.pieces.clear();
      }),
      ctx.events.on('modeChanged', () => {
        // left the plane on the deck: the ride is over (the ship keeps holding station while you walk it)
        if (this.pilot.ride && this.ctx.game.mode !== 'plane') this.pilot.cancel();
      }),
    );
  }

  // ─────────────────────────────── kit ───────────────────────────────
  kit(): HalcyonKit {
    if (this.K) return this.K;
    const K = buildKit();
    this.K = K;
    const ctx = this.ctx;
    this.hullMat = sharedMaterial('halcyon.hull', () => new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: true, roughness: 0.55, metalness: 0.35 }));
    this.lightMat = libMaterial('emissive.neon', ctx);
    this.podMat = sharedMaterial('halcyon.pod', () => new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: true, roughness: 0.5, metalness: 0.3, side: THREE.DoubleSide }));
    const flat = libMaterial('vc.flat', ctx);
    const mk = (name: string, g: THREE.BufferGeometry, m: THREE.Material, cap: number, shadow: boolean) => {
      const im = new THREE.InstancedMesh(g, m, cap);
      im.name = `halcyon:${name}`;
      im.count = 0;
      im.frustumCulled = false;
      im.userData.noOriginShift = true;
      im.userData.owner = 'halcyon';
      im.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      im.castShadow = shadow && ctx.quality.level !== 'low';
      ctx.engine.scene.add(im);
      return im;
    };
    // deck jets: P04's impostor geometry of the Viper (one draw), like SH04's parked decks
    let jetGeo: THREE.BufferGeometry = new THREE.BoxGeometry(10, 2.5, 15);
    const pf = ctx.planeModels as unknown as PlaneFactory;
    if (typeof pf.impostorGeometry === 'function') {
      try {
        const g = pf.impostorGeometry('viper').clone();
        for (const a of Object.keys(g.attributes)) if (a !== 'position' && a !== 'color') g.deleteAttribute(a);
        g.computeVertexNormals();
        g.computeBoundingBox();
        this.jetRest = -(g.boundingBox?.min.y ?? -1.6);
        jetGeo = g;
      } catch {
        /* box */
      }
    }
    if (!jetGeo.getAttribute('color')) {
      const n = jetGeo.getAttribute('position').count;
      jetGeo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(n * 3).fill(0.75), 3));
    }
    this.meshes = {
      pods: mk('pods', K.pod, this.podMat, 24, true),
      fans: mk('fans', K.fan, flat, 48, false),
      flak: mk('flak', K.flak, flat, 12, false),
      jets: mk('jets', jetGeo, libMaterial('vc.glossy', ctx), 24, true),
      helis: mk('helis', K.heli, flat, 4, false),
      crew: mk('crew', K.crew, flat, 24, false),
    };
    this.impWarm = new THREE.MeshLambertMaterial({ vertexColors: true, fog: false });
    this.impLightGeo = buildImpLights();
    this.impLightWarm = impLightMaterial(3);
    try {
      warmMaterials(ctx, [
        { material: this.hullMat, geometry: K.intact },
        { material: this.lightMat },
        { material: this.podMat, instanced: true, geometry: K.pod },
        { material: flat, instanced: true },
        { material: libMaterial('vc.glossy', ctx), instanced: true },
        { material: this.impWarm, geometry: K.impostor },
        { material: this.impLightWarm, points: true, geometry: this.impLightGeo },
      ]);
    } catch {
      /* best effort */
    }
    return K;
  }

  init(): void {
    /* weapons: first update (X01 is up by then) */
  }

  // ─────────────────────────────── ships ───────────────────────────────

  /** A new Halcyon at a LOCAL pose (pos.y = its altitude). The oldest AI one goes past the cap. */
  spawn(pos: THREE.Vector3, yaw: number, o: { speed?: number; hostile?: boolean } = {}): Halcyon {
    this.kit();
    const cap = this.ctx.quality.level === 'high' ? 3 : 2;
    while (this.ships.filter((s) => !s.split).length >= cap) {
      const old = this.ships.find((s) => s !== this.player && !s.split && !s.falling) ?? this.ships.find((s) => s !== this.player);
      if (!old) break;
      this.remove(old);
    }
    const S = new Halcyon(this, pos, yaw, o.speed ?? HCFG.cruise);
    // a racetrack through here along the heading (ABSOLUTE)
    const off = this.ctx.origin.offset;
    const ax = pos.x + off.x, az = pos.z + off.z;
    S.route.ax = ax + Math.sin(yaw) * 4000;
    S.route.az = az + Math.cos(yaw) * 4000;
    S.route.bx = ax - Math.sin(yaw) * 4000;
    S.route.bz = az - Math.cos(yaw) * 4000;
    S.route.leg = 0;
    this.ships.push(S);
    this.stats.spawned++;
    if (o.hostile) this.setHostile(S);
    this.ctx.events.emit('perf.prewarm', { key: 'spawned:halcyon' });
    return S;
  }

  remove(S: Halcyon): void {
    const i = this.ships.indexOf(S);
    if (i >= 0) this.ships.splice(i, 1);
    if (this.player === S) this.player = null;
    if (this.pilot.ride?.ship === S) this.pilot.cancel();
    if (this.cam.auto === S) this.cam.auto = null;
    S.dispose();
  }

  /** Every Halcyon that is not yours (+ pieces with `all`). */
  clear(all = false): void {
    for (const S of this.ships.slice()) if (S !== this.player) this.remove(S);
    if (all) {
      this.pieces.clear();
      this.fighters.clear(false);
    }
  }

  byId(id: number): Halcyon | null {
    return this.ships.find((s) => s.id === id) ?? null;
  }

  /** The ship a command means: the one you fly, else the nearest intact one. */
  nearest(): Halcyon | null {
    if (this.player && !this.player.split) return this.player;
    const cam = this.ctx.engine.camera.position;
    let best: Halcyon | null = null, bd = Infinity;
    for (const S of this.ships) {
      if (S.split) continue;
      const d = S.root.position.distanceToSquared(cam);
      if (d < bd) {
        bd = d;
        best = S;
      }
    }
    return best;
  }

  camNear(p: THREE.Vector3, r: number): boolean {
    return this.ctx.engine.camera.position.distanceToSquared(p) < r * r;
  }

  setHostile(S: Halcyon): void {
    if (S.hostile || S.pilot === 'player') return;
    S.hostile = true;
    this.scrambleT = 4;
    this.ctx.events.emit('halcyon.hostile', { id: S.id });
    this.ctx.events.emit('toast', { text: '🚨 The Halcyon turns broadside · jets scrambling · flak opens within 2.5 km', ms: 3200 });
    this.sound.horn(S.root.position);
  }

  onPodFire(S: Halcyon, i: number): void {
    if (S.real) {
      // N02-b: the crew nearest the burning pod are blown off their feet (C03 ragdolls)
      S.podWorld(i, _p);
      S.deck.blastCrew(_p, 70, 12);
    }
    if (S === this.player || this.camNear(S.root.position, 2500)) {
      this.ctx.game.holdTimeScale('halcyon.pod', 0.4);
      this.slowT = 1.4;
      this.cam.shakeIt(0.4);
      this.ctx.events.emit('toast', { text: `🔥 Halcyon fan pod ${i + 1} is burning · the fans spool down`, ms: 2200 });
    }
  }

  onFall(S: Halcyon): void {
    this.stats.falls++;
    this.sound.groan(S.root.position, 1);
    this.ctx.events.emit('toast', { text: '⚠️ THE HALCYON IS GOING DOWN', ms: 3000 });
    this.ctx.events.emit('bigMoment', { position: S.root.position.clone(), score: 3, kind: 'halcyon', subject: S.root, predictedAt: Math.min(60, S.agl / 18), radius: 400 });
    if (S === this.player || S.doom || this.camNear(S.root.position, 5000)) this.cam.startAuto(S);
  }

  /** Ground / water contact: the hull breaks into five, the sections take over. */
  impact(S: Halcyon): void {
    if (S.split) return;
    const { ctx } = this;
    const water = skyGround(ctx, S.root.position.x, S.root.position.z) < (ctx.terrain?.waterAt?.(S.root.position.x, S.root.position.z) ?? -Infinity);
    S.root.updateMatrixWorld();
    // pose of the body this step (not the interpolated one)
    const b = S.body;
    if (b) {
      const t = b.translation();
      const r = b.rotation();
      S.root.position.set(t.x, t.y, t.z);
      S.root.quaternion.set(r.x, r.y, r.z, r.w);
    }
    // N02-b: whoever is still on the deck is thrown forward off it (C03 ragdolls), before the hull goes
    for (const c of S.deck.crew) {
      if (c.st !== ST_PARKED && c.st !== ST_SLIDE) continue;
      _v.set(S.vel.x * 0.8 + (Math.random() - 0.5) * 8, 10 + Math.random() * 10, S.vel.z * 0.8 + (Math.random() - 0.5) * 8);
      S.deck.ragdoll(c, _v, 0);
    }
    S.split = true;
    S.root.visible = false;
    S.impostor.visible = false;
    this.pieces.split(S, water);
    S.removeBody();
    this.stats.impacts++;
    const o = ctx.origin.offset;
    this.stats.lastImpact = `${Math.round(S.root.position.x + o.x)} ${Math.round(S.root.position.z + o.z)} at ${Math.round(S.speed)} m/s, sink ${Math.round(-S.vel.y)} m/s${water ? ' (water)' : ''}`;
    ctx.events.emit('halcyon.impact', { id: S.id, position: S.root.position.clone(), water, speed: S.vel.length() });
    ctx.events.emit('bigMoment', { position: S.root.position.clone(), score: 4, kind: 'halcyon.impact', subject: null, radius: 600 });
    ctx.game.holdTimeScale('halcyon.impact', 0.35);
    this.slowT = 2.2;
    this.cam.shakeIt(1);
    this.cam.onImpact(S);
    this.sound.groan(S.root.position, 1);
    ctx.events.emit('vibrate', { pattern: [120, 60, 200, 80, 300] });
    // a dust wall rolling out
    for (let k = 0; k < 10; k++) {
      const a = (k / 10) * Math.PI * 2;
      _p.copy(S.root.position).add(_v.set(Math.sin(a) * 160, 0, Math.cos(a) * 160));
      _p.y = skyGround(ctx, _p.x, _p.z) + 2;
      if (!water) ctx.fx.dust(_p, 5);
    }
  }

  // ─────────────────────────────── loop ───────────────────────────────

  fixedUpdate(dt: number): void {
    const P = this.player;
    if (P && this.ctx.game.mode === 'halcyon') {
      const st = this.ctx.input.state;
      const I = P.input;
      I.pitch = st.moveY || 0;
      I.yaw = st.moveX || 0;
      I.up = st.up || 0;
      I.down = st.down || 0;
      I.boost = !!st.boost;
      P.speedCmd = THREE.MathUtils.clamp(P.speedCmd + I.pitch * 6 * dt, HCFG.minSpeed, HCFG.maxSpeed); // W = nose down + faster
    }
    for (const S of this.ships) S.fixedUpdate(dt);
    this.pieces.fixedUpdate(dt);
  }

  postStep(): void {
    for (const S of this.ships) S.postStep();
  }

  update(dt: number, alpha: number): void {
    const ctx = this.ctx;
    this.clock += dt;
    if (!this.host && ctx.weapons) this.registerWeapons(); // X01 inits after us (postCamera): register on the first frame
    this.targets.attach();
    // the player (focus + velocity) for flak, fighters, the broadside
    const f = ctx.control.active?.focus ?? null;
    if (f) {
      this.pp.copy(f);
      if (this.playerPos && dt > 0) this.playerVel.copy(this.pp).sub(this.prevPP).divideScalar(Math.max(1e-3, dt));
      this.prevPP.copy(this.pp);
      this.playerPos = this.pp;
      if (ctx.game.mode === 'plane' && ctx.planes.active) this.playerVel.copy(ctx.planes.state.velocity);
    } else this.playerPos = null;
    for (const S of this.ships) S.update(dt, alpha);
    this.pieces.update(dt);
    this.fighters.update();
    this.pilot.check(ctx);
    this.deckGuests();
    this.playerActions();
    this.patrol(dt);
    this.downwash(dt);
    this.hostileStep(dt);
    this.burstStep(dt);
    this.render();
    // the drone of the nearest real one (10 Hz)
    this.droneT -= dt;
    if (this.droneT <= 0) {
      this.droneT = 0.1;
      let best: Halcyon | null = null, bd = 4000 * 4000;
      for (const S of this.ships) {
        if (S.split) continue;
        const d = S.root.position.distanceToSquared(ctx.engine.camera.position);
        if (d < bd) {
          bd = d;
          best = S;
        }
      }
      let sp = 0;
      if (best) for (const P of best.pods) sp += P.spool;
      this.sound.updateDrone(best ? best.root.position : null, sp);
      for (const S of this.ships) this.stats.maxTilt = Math.max(this.stats.maxTilt, Math.round(S.tilt));
    }
    if (this.slowT > 0) {
      this.slowT -= ctx.engine.realDt;
      if (this.slowT <= 0) {
        ctx.game.holdTimeScale('halcyon.pod', null);
        ctx.game.holdTimeScale('halcyon.impact', null);
      }
    }
    // pieces + split ships done: forget the husk
    for (let i = this.ships.length - 1; i >= 0; i--) {
      const S = this.ships[i];
      if (S.split && S !== this.player && !this.pieces.sections.some((x) => x.ship === S)) this.remove(S);
    }
  }

  /** On the deck in a car / on foot: the ship holds station for you (a teleport onto a moving deck stops it dead). */
  private deckGuests(): void {
    const ctx = this.ctx;
    const mode = ctx.game.mode;
    for (const S of this.ships) {
      if (S.split || S.pilot === 'player') continue;
      if (this.pilot.ride?.ship === S) continue;
      const on = (mode === 'foot' || mode === 'car') && !!this.playerPos && S.onDeck(this.playerPos, 6, _w);
      if (on && !S.heaveTo) {
        S.heaveTo = true;
        const b = S.body;
        if (b && S.speed > 3) {
          const v = b.linvel();
          b.setLinvel({ x: 0, y: v.y, z: 0 }, true);
        }
      } else if (!on && S.heaveTo && !this.pilot.ride) S.heaveTo = false;
    }
  }

  private playerActions(): void {
    const ctx = this.ctx;
    const S = this.player;
    if (!S || ctx.game.mode !== 'halcyon' || S.split) return;
    const inp = ctx.input;
    if (inp.pressed('halcyon.scramble')) {
      const i = S.deck.jetsLeft ? this.launchEscort(S) : -1;
      ctx.events.emit('toast', { text: i >= 0 ? `✈ Jet ${i + 1} off the catapult · ${S.deck.jetsLeft} left on deck` : '✈ No jets left on the deck', ms: 1400 });
    }
    if (inp.pressed('halcyon.horn')) {
      this.sound.horn(S.root.position);
      this.horn(S);
    }
    if (inp.held('halcyon.abandonPad') && inp.heldFor('halcyon.abandonPad') > 1 && !S.falling && !S.abandoning) S.abandon();
    for (let i = 0; i < 6; i++) if (inp.pressed(`halcyon.cut${i + 1}`)) S.cutPod(i);
  }

  /** The fog horn rattles windows: glass bursts in the city under it (D01 glass, light). */
  horn(S: Halcyon): void {
    const ctx = this.ctx;
    this.cam.shakeIt(0.15);
    _p.copy(S.root.position);
    _p.y = skyGround(ctx, _p.x, _p.z) + 20;
    if (S.agl < 700) {
      try {
        ctx.damage?.apply({ position: _p.clone(), radius: 260, impulse: 0, damage: 4, kind: 'impact', source: 'halcyon.horn', sourceRef: S, falloff: 'smooth', push: false });
      } catch {
        /* D01 off */
      }
    }
  }

  launchEscort(S: Halcyon): number {
    for (let i = 0; i < S.deck.jets.length; i++) {
      const j = S.deck.jets[i];
      if (j.st !== ST_PARKED) continue;
      if (!this.fighters.launch(S, i, S.pilot === 'player' ? 'escort' : 'hostile')) return -1;
      j.st = 4;
      return i;
    }
    return -1;
  }

  /**
   * Twelve fans low over the ground: a dust storm under each pod and a shove that rolls cars and props away (below
   * 220 m; the force fades with height). 4 Hz.
   */
  private washT = 0;
  private downwash(dt: number): void {
    this.washT -= dt;
    if (this.washT > 0) return;
    this.washT = 0.25;
    const ctx = this.ctx;
    for (const S of this.ships) {
      if (S.split || !S.real || S.agl > 500) continue;
      const k = 1 - Math.max(0, S.agl) / 500;
      for (let i = 0; i < 6; i++) {
        const P = S.pods[i];
        if (P.lost || P.spool < 0.2) continue;
        S.podWorld(i, _p);
        _p.y = skyGround(ctx, _p.x, _p.z) + 1;
        ctx.fx.dust(_p, (1 + 2.5 * k) * P.spool);
        ctx.physics.applyRadialImpulse(_p, 30 + 20 * k, 900 * k * P.spool, G.PROP | G.PARKED | G.NPC | G.DEBRIS | G.PLAYER, 0.15);
      }
    }
  }

  /** Into the cockpit of the nearest escort / scrambled jet (the ship goes on without you). Report text. */
  jumpToEscort(): string {
    const sky = this.ctx.skyTraffic;
    if (!sky) return 'error: no sky traffic';
    const cam = this.ctx.engine.camera.position;
    let best = -1, bd = Infinity;
    for (const f of this.fighters.list) {
      if (f.done) continue;
      const p = sky.byId(f.id);
      if (!p || p.hit || p.down) continue;
      const d = p.pos.distanceToSquared(cam);
      if (d < bd) {
        bd = d;
        best = f.id;
      }
    }
    if (best < 0) return 'error: no Halcyon jet in the air (G scrambles one, X abandons ship)';
    this.fighters.releaseId(best);
    return sky.board(best);
  }

  // ─────────────────────────────── patrol ───────────────────────────────

  private patrol(dt: number): void {
    this.patrolT -= dt;
    if (this.patrolT > 0) return;
    this.patrolT = 2;
    const ctx = this.ctx;
    const cam = ctx.engine.camera.position;
    // far AI ships leave (a new one comes)
    for (const S of this.ships.slice()) {
      if (S === this.player || S.split || S.falling || S.doom || S.hostile) continue;
      if (S.root.position.distanceTo(cam) > HCFG.patrolMax * 1.6) this.remove(S);
    }
    if (!HCFG.patrol || ctx.game.state !== 'driving' || this.clock < 20) return;
    const cap = ctx.quality.level === 'high' ? 2 : 1;
    let ai = 0;
    for (const S of this.ships) if (S !== this.player && !S.split) ai++;
    if (ai >= cap) return;
    // 9–16 km out, crossing your way somewhere ahead
    const o = ctx.origin.offset;
    const a = Math.random() * Math.PI * 2;
    const d = HCFG.patrolMin + 3000 + Math.random() * (HCFG.patrolMax - HCFG.patrolMin - 6000);
    _p.set(cam.x + Math.sin(a) * d, 0, cam.z + Math.cos(a) * d);
    const g = Math.max(0, naturalHeightAbs(_p.x + o.x, _p.z + o.z));
    _p.y = g + 22 + HCFG.patrolAgl;
    // heading: across the line to you, a bit toward you
    const yaw = Math.atan2(cam.x - _p.x, cam.z - _p.z) + (Math.random() < 0.5 ? 1 : -1) * (0.9 + Math.random() * 0.5);
    this.spawn(_p, yaw);
  }

  // ─────────────────────────────── hostile: scramble + flak ───────────────────────────────

  private hostileStep(dt: number): void {
    const pl = this.playerPos;
    for (const S of this.ships) {
      if (S.split) continue;
      const near = pl ? S.root.position.distanceTo(pl) : Infinity;
      const aim = S.hostile && pl && near < HCFG.flakR * 1.4 ? pl : null;
      if (S.real) S.deck.aimFlak(aim, dt);
      if (!S.hostile || !pl || S.pilot === 'player') continue;
      if (near > 15000) continue;
      // scramble
      this.scrambleT -= dt;
      if (this.scrambleT <= 0 && !S.falling) {
        this.scrambleT = HCFG.scrambleS;
        let n = 0;
        for (let k = 0; k < HCFG.scramblePer; k++) if (S.deck.scramble() >= 0) n++;
        if (n) this.ctx.events.emit('toast', { text: `🚨 ${n} jet${n > 1 ? 's' : ''} scrambled off the Halcyon`, ms: 1600 });
      }
      // flak: one head at a time, every flakEvery s
      if (near > HCFG.flakR || S.falling) continue;
      this.flakT -= dt;
      if (this.flakT > 0) continue;
      this.flakT = HCFG.flakEvery;
      const i = this.flakI++ % FLAK.length;
      S.deck.flakMuzzle(i, _p, _v);
      _w.copy(pl).addScaledVector(this.playerVel, near / 750);
      const err = 8 + near * 0.012;
      _w.x += (Math.random() - 0.5) * 2 * err;
      _w.y += (Math.random() - 0.5) * 2 * err;
      _w.z += (Math.random() - 0.5) * 2 * err;
      this.fireBurst(_p, _w, false);
    }
  }

  /** A flak round from muzzle → it bursts at `at` after its flight time. */
  fireBurst(muzzle: THREE.Vector3, at: THREE.Vector3, player: boolean): void {
    if (this.bursts.length > 48) return;
    const d = muzzle.distanceTo(at);
    this.bursts.push({ t: d / 750, pos: at.clone(), player });
    this.ctx.fx.sparks(muzzle, UPV, 0.6);
  }

  private burstStep(dt: number): void {
    const ctx = this.ctx;
    for (let i = this.bursts.length - 1; i >= 0; i--) {
      const B = this.bursts[i];
      B.t -= dt;
      if (B.t > 0) continue;
      this.bursts.splice(i, 1);
      this.stats.flakBursts++;
      ctx.fx.explosionEx?.({ position: B.pos, radius: 4, kind: 'secondary', nearSurface: null, light: false });
      ctx.fx.smoke(B.pos, 1.3);
      this.sound.flak(B.pos);
      try {
        ctx.damage?.apply({ position: B.pos.clone(), radius: HCFG.flakRadius, impulse: 4, damage: HCFG.flakDp, kind: 'explosion', source: B.player ? 'halcyon.flakwall' : 'halcyon.flak', sourceRef: B.player ? this.host : null, falloff: 'linear' });
      } catch {
        /* D01 off */
      }
    }
  }

  // ─────────────────────────────── render ───────────────────────────────

  private render(): void {
    const M = this.meshes;
    if (!M) return;
    const ctx = this.ctx;
    const cam = ctx.engine.camera;
    let nP = 0, nF = 0, nK = 0, nJ = 0, nH = 0, nC = 0;
    const far = cam.far;
    const fog = (ctx.engine.scene.fog as THREE.Fog | THREE.FogExp2 | null)?.color ?? _c.setRGB(0.81, 0.9, 0.94);
    for (const S of this.ships) {
      if (S.split) continue;
      const d = S.root.position.distanceTo(cam.position);
      const real = d < Math.min(HCFG.realR, far * 0.88);
      S.real = real;
      S.root.visible = real;
      // the far stand-in: squashed inside the far plane (same angular size), hazed by distance
      const imp = !real && d < HCFG.impostorR;
      S.impostor.visible = imp;
      if (imp) {
        const lim = far * 0.85;
        const k = d > lim ? lim / d : 1;
        S.impostor.position.copy(S.root.position).sub(cam.position).multiplyScalar(k).add(cam.position);
        S.impostor.quaternion.copy(S.root.quaternion);
        S.impostor.scale.setScalar(k);
        const h = Math.min(0.88, 1 - Math.exp(-d / (9000 / Math.max(0.3, ctx.env?.weather?.fog ?? 1))));
        S.impMat.color.setScalar(1 - h);
        S.impMat.emissive.copy(fog).multiplyScalar(h);
        // N02-b: light dots after dusk (0 draws by day); a burning / lost pod's lights go dark
        const lit = GLOBAL_UNIFORMS.uNight.value > 0.1;
        S.impLights.visible = lit;
        if (lit) for (let i = 0; i < 6; i++) S.impPod[i] = S.pods[i].burning || S.pods[i].lost ? 0 : 1;
      }
      if (!real) continue;
      S.root.updateMatrixWorld();
      const W = S.root.matrixWorld;
      for (let i = 0; i < 6; i++) {
        const P = S.pods[i];
        if (P.lost) continue;
        _m.makeTranslation(PODS[i].x, PODS[i].y, PODS[i].z).premultiply(W);
        M.pods.setMatrixAt(nP++, _m);
        for (let k = 0; k < 2; k++) {
          _m2.makeRotationY(k ? -P.spinA : P.spinA).setPosition(0, 0, FAN_Z[k]).premultiply(_m);
          M.fans.setMatrixAt(nF++, _m2);
        }
      }
      for (let i = 0; i < FLAK.length; i++) {
        const fh = S.deck.flak[i];
        _e.set(-fh.pitch, fh.yaw, 0);
        _q.setFromEuler(_e);
        _m.compose(_v.set(FLAK[i].x, DECK_Y + 1.4, FLAK[i].z), _q, _s).premultiply(W);
        M.flak.setMatrixAt(nK++, _m);
      }
      for (const j of S.deck.jets) {
        if (j.st !== ST_PARKED && j.st !== ST_SLIDE) continue;
        _qy.setFromAxisAngle(UPV, j.yaw);
        _m.compose(_v.set(j.x, DECK_Y + this.jetRest, j.z), _qy, _s).premultiply(W);
        if (nJ < 24) M.jets.setMatrixAt(nJ++, _m);
      }
      for (const h of S.deck.helis) {
        if (h.st !== ST_PARKED) continue;
        _qy.setFromAxisAngle(UPV, h.yaw);
        _m.compose(_v.set(h.x, DECK_Y, h.z), _qy, _s).premultiply(W);
        if (nH < 4) M.helis.setMatrixAt(nH++, _m);
      }
      for (const c of S.deck.crew) {
        if (c.st !== ST_PARKED && c.st !== ST_SLIDE) continue;
        _qy.setFromAxisAngle(UPV, c.st === ST_SLIDE ? Math.atan2(-c.vx, -c.vz) : c.yaw);
        const bob = c.st === ST_SLIDE ? Math.abs(Math.sin(c.t)) * 0.25 : 0;
        _m.compose(_v.set(c.x, DECK_Y + bob, c.z), _qy, _s).premultiply(W);
        if (nC < 24) M.crew.setMatrixAt(nC++, _m);
      }
    }
    // falling things (drawn wherever they are)
    for (const S of this.ships) {
      for (const j of S.deck.jets) if (j.st === ST_FALL && nJ < 24) M.jets.setMatrixAt(nJ++, _m.compose(j.wp, j.wq, _s));
      for (const c of S.deck.crew) if (c.st === ST_FALL && nC < 24) M.crew.setMatrixAt(nC++, _m.compose(c.wp, c.wq, _s));
    }
    for (const p of this.pieces.pods) {
      if (p.done || nP >= 24) continue;
      _m.compose(p.pos, p.quat, _s);
      M.pods.setMatrixAt(nP++, _m);
      for (let k = 0; k < 2 && nF < 48; k++) {
        _m3.makeRotationY(k ? -p.spinA : p.spinA).setPosition(0, 0, FAN_Z[k]).premultiply(_m);
        M.fans.setMatrixAt(nF++, _m3);
      }
    }
    fin(M.pods, nP);
    fin(M.fans, nF);
    fin(M.flak, nK);
    fin(M.jets, nJ);
    fin(M.helis, nH);
    fin(M.crew, nC);
  }

  // ─────────────────────────────── the camera feature ───────────────────────────────
  camera(realDt: number): void {
    this.cam.update(realDt);
  }

  // ─────────────────────────────── weapons ───────────────────────────────

  private registerWeapons(): void {
    const w = this.ctx.weapons;
    if (!w || this.host) return;
    const flakDef: WeaponDef = {
      id: 'halcyonFlak', name: 'Flak wall', icon: '🎆', hosts: ['ship'], category: 'gun',
      fire: { mode: 'auto', rate: 3, spreadRad: 0 },
      alt: 'zoom', mag: 30, reloadS: 2,
      projectile: { kind: 'hitscan', speed: 750, life: 4, range: 4000 },
      hit: { kind: 'explosion', radius: HCFG.flakRadius, impulse: 2000, fx: 'none', dp: HCFG.flakDp },
      color: 0x2a2a2a, sound: 'cannon', blurb: 'Every flak head on the deck fires at once: a wall of black bursts where you aim.',
      custom: (c) => {
        const S = this.player;
        if (!S) return;
        const d = Math.min(4000, c.muzzle.distanceTo(c.aim));
        for (let i = 0; i < FLAK.length; i++) {
          S.deck.flakMuzzle(i, _p, _v);
          _w.copy(c.aim);
          const a = (i / FLAK.length) * Math.PI * 2 + Math.random();
          _w.x += Math.sin(a) * (12 + d * 0.01);
          _w.y += Math.cos(a) * (12 + d * 0.01);
          _w.z += (Math.random() - 0.5) * 20;
          this.fireBurst(_p, _w, true);
        }
      },
    };
    const battery: WeaponDef = {
      id: 'halcyonBattery', name: 'Deck missile battery', icon: '🎯', hosts: ['ship'], category: 'launcher',
      fire: { mode: 'salvo', rate: 0.5, spreadRad: 0.04, perShot: 6, salvoS: 1.2 },
      alt: 'lock', mag: 12, reloadS: 6,
      projectile: { kind: 'homing', speed: 230, boostS: 0.6, life: 14, model: 'missile', trail: 'smoke', seek: { cone: 0.6, range: 3500, turnRate: 2.2, terminal: 45 } },
      hit: { kind: 'explosion', radius: 9, impulse: 12000, fx: 'big', dp: 260 },
      lock: { range: 3500, cone: 0.25, time: 0.8, kinds: ['plane', 'heli', 'car', 'truck', 'ship', 'building', 'structure', 'creature'] },
      color: 0xffc27a, sound: 'rocket', blurb: 'Six seekers off the deck at once: lock with ALT, then FIRE.',
    };
    try {
      w.registerWeapon(flakDef);
      w.registerWeapon(battery);
    } catch {
      /* duplicate on hot reload */
    }
    const m = (name: string, x: number, y: number, z: number) => ({ name, local: new THREE.Vector3(x, y, z), dir: new THREE.Vector3(0, 0, 1) });
    const host: WeaponHost = {
      id: 'player.halcyon', kind: 'ship', team: 'player', object: new THREE.Object3D(), aim: 'camera',
      mounts: [m('bowL', 14, DECK_Y + 3, 200), m('bowR', -12, DECK_Y + 3, 200), m('islandTop', -36, 52, 10), m('sternL', 30, DECK_Y + 3, -200), m('sternR', -30, DECK_Y + 3, -200)],
      velocity: (out) => out.copy(this.player?.vel ?? out.set(0, 0, 0)),
      excludeBody: null,
    };
    this.host = host;
    w.registerHostProvider('halcyon', () => {
      const S = this.player;
      if (!S || S.split || this.ctx.game.mode !== 'halcyon') return null;
      host.object = S.root;
      host.excludeBody = S.body;
      return host;
    });
    // lock source: every alive pod of every Halcyon (heat 0.9: the fans are hot), not your own
    const tg: WeaponTarget[] = [];
    w.registerTargetSource({
      id: 'halcyon',
      collect: (center, radius, out) => {
        let k = 0;
        for (const S of this.ships) {
          if (S.split || S === this.player) continue;
          if (S.root.position.distanceTo(center) > radius + 300) continue;
          for (let i = 0; i < 6; i++) {
            if (S.pods[i].lost) continue;
            let t = tg[k];
            if (!t) {
              const tt: WeaponTarget = {
                key: '', kind: 'plane', label: '', pos: new THREE.Vector3(), vel: new THREE.Vector3(), radius: 16, heat: 0.9, stealth: 0,
                alive: () => {
                  const o = tt as WeaponTarget & { ship?: Halcyon; pod?: number };
                  return !!o.ship && !o.ship.split && !o.ship.dead && !o.ship.pods[o.pod ?? 0].lost;
                },
              };
              tt.refresh = () => {
                const o = tt as WeaponTarget & { ship?: Halcyon; pod?: number };
                if (o.ship && !o.ship.split) {
                  o.ship.podWorld(o.pod ?? 0, tt.pos);
                  tt.vel.copy(o.ship.vel);
                }
              };
              t = tg[k] = tt;
            }
            const o = t as WeaponTarget & { ship?: Halcyon; pod?: number };
            o.ship = S;
            o.pod = i;
            o.key = `halcyon:${S.id}:${i}`;
            o.label = `Halcyon pod ${i + 1}`;
            S.podWorld(i, t.pos);
            t.vel.copy(S.vel);
            t.heat = S.pods[i].burning ? 1 : 0.9;
            out.push(t);
            k++;
          }
        }
      },
    });
  }

  // ─────────────────────────────── the deck pilot / boarding ───────────────────────────────

  /** F on foot next to a parked jet on a Halcyon deck: into it, taxi to the catapult. */
  boardFrom(from: 'foot' | 'car'): boolean {
    if (from !== 'foot' || !this.playerPos) return false;
    for (const S of this.ships) {
      if (S.split || !S.onDeck(this.playerPos, 6, _w)) continue;
      let best = -1, bd = 16 * 16;
      S.deck.jets.forEach((j, i) => {
        if (j.st !== ST_PARKED) return;
        const d = (j.x - _w.x) ** 2 + (j.z - _w.z) ** 2;
        if (d < bd) {
          bd = d;
          best = i;
        }
      });
      if (best < 0) continue;
      return this.launchPlayer(S, best) === '';
    }
    return false;
  }

  /** You in deck jet `slot` of S (taxi → catapult). '' or an error. */
  launchPlayer(S: Halcyon, slot: number): string {
    const ctx = this.ctx;
    if (ctx.game.mode !== 'car' && ctx.game.mode !== 'plane') {
      const cm = ctx.control as unknown as { becomeNow?: (id: string) => string };
      const rep = cm.becomeNow?.('car') ?? 'error: cannot leave this mode';
      if (rep.startsWith('error')) return rep;
    }
    const type = slot % 4 === 1 ? 'hammerhead' : 'viper';
    if (!this.pilot.launchFrom(ctx, S, slot, type)) return 'error: the plane system is busy';
    return '';
  }

  /** `catapult` on a Halcyon: '' when there is nothing of ours to launch. */
  catapult(): string {
    if (this.pilot.go()) return '🚀 catapult: the shuttle fires';
    const S = this.nearest();
    if (!S || !this.playerPos) return '';
    if (!S.onDeck(this.playerPos, 8, _w)) return '';
    const slot = S.deck.jets.findIndex((j) => j.st === ST_PARKED);
    if (slot < 0) return 'error: no jets left on the Halcyon';
    const rep = this.launchPlayer(S, slot);
    if (rep) return rep;
    this.pilot.go();
    return `🛫 jet ${slot + 1} taxis to the bow catapult and launches`;
  }

  /** `halcyon land`: your plane put on the deck (stopped, engines idle) of the nearest Halcyon. */
  land(): string {
    const ctx = this.ctx;
    const S = this.nearest();
    if (!S || !S.body) return 'error: no Halcyon (halcyon spawn here)';
    if (ctx.game.mode !== 'plane' || !ctx.planes.active) return 'error: fly a plane first (plane viper)';
    const P = ctx.planes as unknown as { rideFrom?: (f: (dt: number, out: unknown) => boolean) => boolean };
    if (!P.rideFrom) return 'error: no deck ride in the plane system';
    // put it right over a free spot of the landing strip, then let the ride hold it there
    const pos = ctx.planes.state.position;
    S.toWorld(_p.set(2, DECK_Y + 3, -140), _p);
    const body = (ctx.planes as unknown as { body?: { setTranslation(v: { x: number; y: number; z: number }, w: boolean): void; setLinvel(v: { x: number; y: number; z: number }, w: boolean): void } | null }).body;
    if (body) {
      body.setTranslation(_p, true);
      body.setLinvel(S.vel, true);
    }
    pos.copy(_p);
    const vel = ctx.planes.state.velocity;
    vel.copy(S.vel);
    S.real = true;
    this.pilot.forceStop(ctx, S, 2, -140);
    return `🛬 on the Halcyon's deck (${S.deck.jetsLeft} jets parked) · full throttle or \`catapult\` = launch off the bow`;
  }

  // ─────────────────────────────── playable ───────────────────────────────
  playable(): Playable {
    if (this.playableObj) return this.playableObj;
    const self = this;
    const pl: Playable = {
      id: 'halcyon',
      mode: 'halcyon',
      enter: (h) => self.enter(h),
      exit: () => self.exit(),
      place: (h) => {
        const S = self.player;
        if (!S?.body) return;
        _p.copy(h.position);
        _p.y = Math.max(_p.y, skyGround(self.ctx, _p.x, _p.z) + 22 + HCFG.minAgl);
        S.body.setTranslation(_p, true);
        S.interp.reset(S.body);
        self.cam.chase.snap();
      },
      handoff: (out) => self.handoff(out),
      get focus() {
        const S = self.player;
        if (!S) return null;
        if (S.split) return self.pieces.centroid(S, self.focusV) ?? self.focusV.copy(S.root.position);
        return self.focusV.copy(S.root.position);
      },
      explode: () => {
        const S = self.player;
        if (!S || S.split) return;
        if (!S.falling && !S.abandoning) S.abandon();
        else {
          // again: cut the next pod still turning
          const i = S.pods.findIndex((p) => !p.lost && !p.burning);
          if (i >= 0) S.cutPod(i);
        }
      },
      reset: () => {
        const S = self.player;
        if (!S) return;
        if (!S.split) {
          S.repair();
          self.ctx.events.emit('toast', { text: '🔧 Halcyon repaired: every pod back, deck restocked', ms: 1800 });
          return;
        }
        _p.copy(self.pieces.centroid(S, _p) ?? S.root.position);
        _p.y = skyGround(self.ctx, _p.x, _p.z) + 22 + HCFG.patrolAgl;
        const yaw = S.heading;
        self.remove(S);
        const N = self.spawn(_p, yaw);
        N.pilot = 'player';
        self.player = N;
        self.cam.chase.snap();
      },
      get crashed() {
        return !!self.player?.split;
      },
    };
    this.playableObj = pl;
    return pl;
  }

  private enter(h: Handoff): void {
    _p.copy(h.position);
    const g = skyGround(this.ctx, _p.x, _p.z);
    _p.y = Math.max(_p.y, g + 22 + HCFG.minAgl + 100);
    const hs = len2(h.velocity.x, h.velocity.z);
    const yaw = hs > 2 ? Math.atan2(h.velocity.x, h.velocity.z) : h.yaw;
    // the nearest intact Halcyon within 3 km is yours, else a new one here
    let S: Halcyon | null = null;
    let bd = 3000;
    for (const o of this.ships) {
      if (o.split || o.falling) continue;
      const d = o.root.position.distanceTo(h.position);
      if (d < bd) {
        bd = d;
        S = o;
      }
    }
    if (!S) S = this.spawn(_p, yaw, { speed: HCFG.cruise });
    S.pilot = 'player';
    S.hostile = false;
    S.doom = null;
    S.speedCmd = HCFG.cruise;
    this.player = S;
    this.cam.view = 0;
    this.cam.chase.snap();
    this.ctx.events.emit('perf.prewarm', { key: 'became:halcyon' });
    this.ctx.events.emit('toast', { text: '🛳 HALCYON · W/S nose (speed) · A/D turn · Space/Ctrl climb/descend · Shift fans 120 % · G scramble · H horn · 1-4 T V cut pods · X abandon ship · C views', ms: 5000 });
  }

  private exit(): Handoff {
    const out = this.handoff(blankHandoff());
    const S = this.player;
    if (S) {
      S.pilot = 'ai';
      S.input.pitch = S.input.yaw = S.input.up = S.input.down = 0;
      S.input.boost = false;
      S.altHold = S.root.position.y;
      S.speedCmd = HCFG.cruise;
      // it flies on along its heading from here
      const o = this.ctx.origin.offset;
      S.route.ax = S.root.position.x + o.x + Math.sin(S.heading) * 6000;
      S.route.az = S.root.position.z + o.z + Math.cos(S.heading) * 6000;
      S.route.bx = S.root.position.x + o.x;
      S.route.bz = S.root.position.z + o.z;
      S.route.leg = 0;
    }
    this.player = null;
    const t = this.ctx.input.touch;
    t.up = t.down = 0;
    if (this.cam.auto === S) this.cam.end();
    return out;
  }

  handoff(out: Handoff): Handoff {
    const S = this.player;
    if (!S) {
      out.position.copy(this.ctx.engine.camera.position);
      out.velocity.set(0, 0, 0);
      out.yaw = out.pitch = out.agl = 0;
      out.grounded = true;
      return out;
    }
    if (S.split) {
      const c = this.pieces.centroid(S, out.position) ?? out.position.copy(S.root.position);
      c.y += 40;
      out.velocity.set(0, 0, 0);
      out.agl = 40;
      out.grounded = false;
    } else {
      // 80 m over the bow: whatever comes next is clear of the ship
      S.toWorld(_p.set(0, DECK_Y + 80, 260), out.position);
      out.velocity.copy(S.vel);
      out.agl = Math.max(0, S.agl + 100);
      out.grounded = false;
    }
    out.yaw = S.heading;
    out.pitch = 0;
    return out;
  }

  info(): string {
    const S = this.nearest() ?? this.ships[this.ships.length - 1];
    if (!S) return 'no Halcyon in the sky (halcyon spawn here)';
    const o = this.ctx.origin.offset;
    const pods = S.pods.map((p, i) => `${i + 1}:${p.lost ? 'LOST' : p.burning ? `🔥${Math.round(p.hp)}` : p.off ? 'off' : Math.round(p.hp)}`).join(' ');
    const d = Math.round(S.root.position.distanceTo(this.ctx.engine.camera.position));
    return `Halcyon #${S.id}${S === this.player ? ' (yours)' : S.hostile ? ' HOSTILE' : ''} at ${Math.round(S.root.position.x + o.x)} ${Math.round(S.root.position.z + o.z)}, ${Math.round(S.agl)} m up, ${Math.round(S.speed)} m/s, tilt ${Math.round(S.tilt)}°, ${d} m from the camera${S.real ? '' : ' (impostor)'} · pods ${pods} · lift ${Math.round(S.liftFrac * 100)} % · jets on deck ${S.deck.jetsLeft}${S.falling ? ` · FALLING (${S.fallWhy})` : ''}${S.split ? ' · DOWN (five sections)' : ''}${S.doom ? ` · doomed over ${S.doom.name}` : ''}${S.lastHit ? ` · last hit ${S.lastHit}` : ''}`;
  }

  dispose(): void {
    this.cam.end();
    for (const S of this.ships.slice()) this.remove(S);
    this.pieces.clear();
    this.fighters.clear(false);
    for (const b of this.btns) b.remove();
    this.btns.length = 0;
    for (const o of this.offs) o();
    this.offs.length = 0;
    if (this.meshes) for (const m of Object.values(this.meshes)) m.removeFromParent();
    this.meshes = null;
    this.sound.dispose();
    this.targets.dispose();
    this.ctx.game.holdTimeScale('halcyon.pod', null);
    this.ctx.game.holdTimeScale('halcyon.impact', null);
    this.ctx.game.holdTimeScale('halcyon.trap', null);
  }
}

export { CATS };
