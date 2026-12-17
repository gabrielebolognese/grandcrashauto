import * as THREE from 'three';
import type { CameraOverride, CameraOverridePose, GameContext, HudButtonHandle } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { Handoff } from '../../game/registry';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { reportError } from '../../core/debugOverlay';
import type { CharacterHandle } from '../characters/types';
import { BQ } from './config';
import { FestivalSet, type BarInfo } from './Set';
import {
  BARRIER_Z, BOOTH_Z, DECK_H, DECK_Z, SCREEN_Z, Site, TOWER_X, archY, ARCH_Z, DELAY_X, DELAY_Z,
} from './Site';
import { Crowd, ST } from './Crowd';
import { Show } from './Show';
import { Screen } from './Screen';
import { Wreck, type WreckHost } from './Wreck';
import { dropPulse, reachOf } from './Drop';
import { Intruders, StageDive } from './Extras';
import { PAT } from '../fireworks/Patterns';

/**
 * T8-N11 · Bassquake: one festival at a time. Owns the site, the crowd, the show, the LED wall, the wreck and the set;
 * runs the drop pulse, the decks (TAKE THE DECKS: blocks the player's input and reads raw keys / pad / phone buttons),
 * the stage camera, the chip, the music duck, the player sweeping through the crowd / barrier / booth / wall.
 */

export interface BassquakeStart {
  /** LOCAL point (the field centre is placed around it) + the direction the crowd faces (toward the stage). */
  x: number;
  z: number;
  dirX: number;
  dirZ: number;
  n?: number;
  night?: boolean;
  dusk?: boolean;
  cam?: boolean;
  volume?: number;
}

export interface BassquakeStats {
  on: boolean;
  people: number;
  dancing: number;
  fleeing: number;
  flying: number;
  lying: number;
  surfing: number;
  pit: number;
  ragdolls: number;
  thrown: number;
  volume: number;
  phase: string;
  bar: number;
  drops: number;
  towers: number;
  tiles: number;
  trucksDown: number;
  fencesDown: number;
  atDecks: boolean;
  /** You crowd-surfing (the stage dive), dives so far, people knocked by other bodies. */
  surfingYou: boolean;
  dives: number;
  intruderHits: number;
  feed: string;
  feedFrames: number;
}

/** ctx.features.bassquake */
export interface BassquakeApi {
  readonly alive: boolean;
  start(o: BassquakeStart): string;
  drop(): string;
  build(): string;
  setVolume(n: number): string;
  pyro(): string;
  pit(): string;
  encore(): string;
  end(): string;
  stats(): BassquakeStats;
  decks(on?: boolean): string;
  stageDive(): string;
  /** T8 hook (footPlayable / HeroSystem.interact): F near the DJ booth takes the decks. */
  boardFrom(from: 'foot' | 'hero'): boolean;
  /** LOCAL world position of the stage front (centre), null when no festival. */
  stagePos(out: THREE.Vector3): THREE.Vector3 | null;
  gatePos(out: THREE.Vector3): THREE.Vector3 | null;
  crane(on?: boolean): string;
  wreckIt(what: 'tower' | 'truss' | 'tanks' | 'booth'): string;
}

declare module '../../game/features' {
  interface FeatureMap {
    bassquake: BassquakeApi;
  }
}

const _v = new THREE.Vector3();
/** T8-N11-b · the encore: 8 bars; shell patterns per bar (odd / even beats). */
const ENCORE_BEATS = 32;
const ENCORE_PATS: readonly (readonly [number, number])[] = [
  [PAT.PEONY, PAT.PEONY], [PAT.PEONY, PAT.RING], [PAT.RING, PAT.PALM], [PAT.PALM, PAT.CHRYS],
  [PAT.STROBE, PAT.CROSSETTE], [PAT.CROSSETTE, PAT.STROBE], [PAT.CRACKLE, PAT.WILLOW], [PAT.SALUTE, PAT.WILLOW],
];
const _w = new THREE.Vector3();
const _camP = new THREE.Vector3();
const _camT = new THREE.Vector3();
const _look = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _UP = new THREE.Vector3(0, 1, 0);
const _hd: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };
const _hd2: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };
const DECK_KEYS = ['Digit1', 'Digit2', 'Digit3', 'Digit4', 'BracketLeft', 'BracketRight', 'KeyF', 'Escape', 'Numpad1', 'Numpad2', 'Numpad3', 'Numpad4'];
const DECK_PADS = ['SPECIAL1', 'SPECIAL2', 'SPECIAL3', 'UP', 'DOWN', 'INTERACT'] as const;

export class BassquakeSystem implements FeatureSystem, BassquakeApi, WreckHost {
  readonly name = 'bassquake';
  readonly site: Site;
  crowd: Crowd | null = null;
  show: Show | null = null;
  screen: Screen | null = null;
  readonly wreck: Wreck;
  readonly set = new FestivalSet();
  private readonly intruders: Intruders;
  readonly dive: StageDive;
  volume = BQ.volume;
  drops = 0;
  private on = false;
  private t = 0;
  private offs: (() => void)[] = [];
  private timers: { t: number; fn: () => void }[] = [];
  private chip: HudButtonHandle | null = null;
  private btns: HudButtonHandle[] = [];
  private dj: CharacterHandle | null = null;
  private djX = 0;
  // decks
  atDecks = false;
  private keyPrev = new Uint8Array(DECK_KEYS.length);
  private padPrev = new Uint8Array(DECK_PADS.length);
  private wheelQ = 0;
  private onWheel = (e: WheelEvent): void => {
    if (this.atDecks) this.wheelQ += e.deltaY < 0 ? 1 : -1;
  };
  // camera
  private camOn = false;
  private camKind: 'crane' | 'decks' = 'crane';
  private camT = 0;
  private camInit = false;
  private readonly camPos = new THREE.Vector3();
  private readonly camAt = new THREE.Vector3();
  private readonly camO: CameraOverride;
  // the player
  private prevX = NaN;
  private prevZ = NaN;
  private readonly towerPos: THREE.Vector3[] = [];
  private aliveMask = 0xff;
  private readonly stage = new THREE.Vector3();
  private moment: THREE.Vector3 | null = null;
  private momentT = 0;
  private readonly momentP = new THREE.Vector3();
  private readonly crowdP = new THREE.Vector3();
  private lastBarPhase = '';
  private textT = 0;
  private duckK = 1;
  private readonly focusFn = (): THREE.Vector3 => this.crowdFocus();
  private ducking = false;
  private nightK = 0;
  /** T8-N11-b · the beat-synced encore: beats left, beats fired. */
  private encoreLeft = 0;
  private encoreI = 0;

  constructor(readonly ctx: GameContext) {
    this.site = new Site(ctx);
    this.wreck = new Wreck(ctx, this);
    this.intruders = new Intruders(ctx, this.site);
    this.dive = new StageDive(ctx, this.site, () => this.crowd);
    for (let i = 0; i < 8; i++) this.towerPos.push(new THREE.Vector3());
    this.camO = {
      owner: 'bassquake',
      blendIn: 1.4,
      blendOut: 1.2,
      pose: (dt, out) => this.camPose(dt, out),
      onEnd: () => {
        this.camOn = false;
      },
    };
    this.set.onBar = (b) => this.onBar(b);
    this.set.onDrop = (n) => this.onDrop(n);
    this.set.onBeat = (beat, b) => this.onBeat(beat, b);
  }

  init(): void {
    const ctx = this.ctx;
    this.chip = ctx.ui.addButton({
      id: 'bassquake.chip', slot: 'chip', label: 'BASSQUAKE', icon: '🔊', modes: 'all', priority: 5,
      visible: () => this.on,
      onPress: () => void this.crane(true),
      onLongPress: () => this.toast(this.drop()),
    });
    this.btns.push(ctx.ui.addButton({
      id: 'bassquake.decks', slot: 'context', label: 'TAKE THE DECKS', icon: '🎧', modes: ['foot', 'hero'], action: 'interact', priority: 4,
      visible: () => this.on && !this.atDecks && this.nearDecks(),
      onPress: () => void this.decks(true),
    }));
    const deckBtn = (id: string, slot: 'r1' | 'r2' | 'r3' | 'r4' | 'r5', label: string, icon: string, fn: () => void) =>
      this.btns.push(ctx.ui.addButton({ id: `bassquake.${id}`, slot, label, icon, modes: 'all', priority: 30, visible: () => this.atDecks, onPress: fn }));
    deckBtn('drop', 'r1', 'DROP', '💥', () => this.toast(this.drop()));
    deckBtn('pyro', 'r2', 'PYRO', '🔥', () => this.toast(this.pyro()));
    deckBtn('pit', 'r3', 'PIT', '🌀', () => this.toast(this.pit()));
    deckBtn('volUp', 'r4', 'VOL+', '🔊', () => this.toast(this.volume_(this.volume + 1)));
    deckBtn('volDown', 'r5', 'VOL−', '🔉', () => this.toast(this.volume_(this.volume - 1)));
    this.offs.push(
      ctx.events.on('damage.hit', (e) => {
        if (!this.on || !this.crowd) return;
        const inp = e.input;
        // our own drop, and shock-front annuli (F02 rings: they'd throw the whole field) are not blasts here
        if (inp.innerRadius !== undefined || (inp.source && (inp.source.startsWith('bassquake') || inp.source.startsWith('shockwave')))) return;
        const k = inp.kind;
        if (k !== 'explosion' && k !== 'impact' && k !== 'crush' && k !== 'beam') return;
        const S = this.site;
        const sx = S.sx(inp.position.x, inp.position.z), sz = S.sz(inp.position.x, inp.position.z);
        if (sx < -160 || sx > 160 || sz < -200 || sz > 160) return;
        const R = Math.max(4, inp.radius);
        this.crowd.radial(sx, sz, R * 0.7, Math.min(28, 5 + inp.impulse * 0.8), 6);
        this.crowd.radial(sx, sz, R * 2.2 + 20, 0, 0, true);
        ctx.audio.cineBassquake?.scream(inp.position, 15);
      }),
      ctx.events.on('carReset', () => {
        this.prevX = NaN;
      }),
    );
    window.addEventListener('wheel', this.onWheel, { passive: true });
  }

  get alive(): boolean {
    return this.on;
  }

  toast(r: string): void {
    this.ctx.events.emit('toast', { text: r.startsWith('error') ? r.slice(7) : `🔊 ${r.replace(/^bassquake: /, '')}`, ms: 2600 });
  }

  /** Run fn after `s` seconds (game time). */
  later(s: number, fn: () => void): void {
    this.timers.push({ t: this.t + s, fn });
  }

  night(): number {
    return this.nightK;
  }

  // ─────────────────────────────── API ───────────────────────────────

  start(o: BassquakeStart): string {
    const ctx = this.ctx;
    if (this.on) this.end(true);
    const site = this.site;
    if (!site.place(o.x, o.z, o.dirX, o.dirZ, BQ.fieldW, BQ.fieldD)) return 'error: no open ground here (all water): try somewhere else';
    try {
      site.build();
      ctx.engine.scene.add(site.root);
      const mobile = ctx.quality.isMobile;
      const cap = Math.max(200, Math.min(mobile ? BQ.capPhone : BQ.cap, Math.round(o.n ?? (mobile ? BQ.crowdPhone : ctx.quality.level === 'low' ? BQ.crowdLow : BQ.crowd))));
      this.crowd = new Crowd(ctx, site, cap);
      this.crowd.fill(cap);
      this.show = new Show(ctx, site);
      this.screen = new Screen(ctx, site);
      this.screen.onPass = (cam, before) => this.feedPass(cam, before);
      this.wreck.register();
    } catch (err) {
      reportError('[bassquake] build failed', err);
      this.teardown();
      return 'error: the festival could not be built';
    }
    this.volume = Math.max(1, Math.min(11, Math.round(o.volume ?? BQ.volume)));
    this.drops = 0;
    this.on = true;
    this.t = 0;
    this.timers.length = 0;
    this.prevX = NaN;
    this.aliveMask = 0xff;
    this.lastBarPhase = '';
    this.set.start();
    this.spawnDj();
    if (o.night || o.dusk) {
      try {
        ctx.env.setTime?.(o.night ? 22.5 : 19.6);
      } catch {
        /* optional */
      }
    }
    site.toWorld(0, 4, DECK_Z, this.stage);
    ctx.events.emit('perf.prewarm', { key: 'bassquake' });
    if (o.cam !== false) this.startCam('crane');
    const n = this.crowd?.top ?? 0;
    return `bassquake: ${n.toLocaleString('en-US').replace(/,/g, ' ')} people, 128 BPM, volume ${this.volume}. The drop comes in ${Math.round(((BQ.grooveBars + BQ.buildBars) * 4 * 60) / BQ.bpm)} s (or bassquake drop). Walk to the DJ booth: TAKE THE DECKS.`;
  }

  drop(): string {
    if (!this.on) return 'error: no festival (bassquake to start one)';
    const b = this.set.now;
    if (b.phase === 'build' && b.k >= b.len - 2) return 'bassquake: the drop is already coming';
    this.set.dropNow();
    return 'bassquake: DROP at the next bar (2-bar build)';
  }

  /** On foot at the stage lip, facing the crowd: run off it (W) and they catch you. */
  stageDive(): string {
    if (!this.on) return 'error: no festival';
    const ctx = this.ctx;
    void ctx.control.become('foot').then(() => {
      if (!this.on) return;
      this.site.toWorld(0, DECK_H + 0.3, DECK_Z + 1.5, _hd2.position);
      _hd2.velocity.set(0, 0, 0);
      _hd2.yaw = this.site.yaw + Math.PI;
      _hd2.pitch = 0;
      _hd2.agl = 0;
      _hd2.grounded = true;
      ctx.control.place(_hd2);
    });
    return 'bassquake: at the stage lip, facing 15 000 people: run off it (W / Space) and they catch you';
  }

  build(): string {
    if (!this.on) return 'error: no festival';
    this.set.buildNow();
    return 'bassquake: the build starts at the next bar (16 bars to the drop)';
  }

  volume_(n: number): string {
    if (!this.on && !Number.isFinite(n)) return 'error: no festival';
    this.volume = Math.max(1, Math.min(11, Math.round(n)));
    const what = this.volume >= 10 ? 'WEAPON: the drop flattens fences, tips trucks, blows out windows' : this.volume >= 6 ? 'cars rock, windows crack' : 'cosmetic';
    return `bassquake: volume ${this.volume}${this.volume === 11 ? ' (it goes to eleven)' : ''}: ${what}`;
  }

  setVolume(n: number): string {
    return this.volume_(n);
  }

  pyro(): string {
    if (!this.on || !this.show) return 'error: no festival';
    this.show.pyro(1.5);
    this.show.co2Blast();
    this.site.toWorld(0, DECK_H + 3, DECK_Z, _v);
    this.ctx.audio.cineBassquake?.fx('whoosh', _v, 1.2);
    this.ctx.audio.cineBassquake?.fx('hiss', _v, 1);
    return 'bassquake: PYRO';
  }

  pit(): string {
    const C = this.crowd;
    if (!this.on || !C) return 'error: no festival';
    if (C.pitAlive()) return 'error: the wall of death is already open';
    const toDrop = this.set.beatsToDrop() * this.set.spb;
    const chargeIn = toDrop > 3 && toDrop < 16 ? toDrop : 6;
    const n = C.openPit(30, C.t + chargeIn * Math.max(0.05, this.ctx.engine.timeScale));
    if (n === 0) return 'error: nobody in the pit box (the crowd is gone)';
    return `bassquake: WALL OF DEATH: ${n} people split into two walls 60 m apart; they charge in ${chargeIn.toFixed(1)} s`;
  }

  encore(): string {
    if (!this.on) return 'error: no festival';
    const fw = this.ctx.features.fireworks;
    if (!fw) return 'error: fireworks are off';
    if (!fw.shell) {
      // older fireworks API: the plain finale over the stage
      this.site.toWorld(0, 0, DECK_Z + 80, _v);
      try {
        fw.start('finale', _v.clone(), true);
      } catch (err) {
        reportError('[bassquake] encore', err);
        return 'error: the fireworks failed';
      }
      return 'bassquake: ENCORE: the fireworks finale over the stage';
    }
    // T8-N11-b: 8 bars of shells launched from the PA towers + the deck, every burst landing ON the beat
    this.encoreI = 0;
    this.encoreLeft = ENCORE_BEATS;
    return `bassquake: ENCORE: ${ENCORE_BEATS / 4} bars of beat-synced shells from the PA towers, a wall of salutes on the last downbeat`;
  }

  /** One encore beat: shells timed (rise = whole beats × spb, in game time) so every burst lands on a later beat. */
  private encoreBeat(): void {
    const fw = this.ctx.features.fireworks;
    const S = this.site;
    const i = this.encoreI++;
    this.encoreLeft--;
    if (!fw?.shell) return;
    const ts = Math.max(0.05, this.ctx.engine.timeScale);
    const beatG = this.set.spb * ts;
    const bar = i >> 2, bt = i & 3;
    // pattern + colour per bar: peonies → rings / palms → strobes / crossettes → crackle → the wall
    const pats = ENCORE_PATS[Math.min(ENCORE_PATS.length - 1, bar)];
    const c = (bar * 2 + (bt & 1)) % 6;
    const lastBar = bar === ENCORE_BEATS / 4 - 1;
    // mirrored tower pair (outer → inner, then back), rising 5 beats, bursting over the stage
    if (!lastBar || bt < 2) {
      const k = bt === 3 ? 1 : bt === 1 ? 2 : bt === 2 ? 1 : 0;
      for (let side = 0; side < 2; side++) {
        const ti = side === 0 ? k : 5 - k;
        const sx = side === 0 ? -1 : 1;
        this.encoreFrom(ti, _v);
        S.dirToWorld(sx * (8 + 6 * k), 30 + 10 * (bar & 1), _w);
        fw.shell(_v, 5 * beatG, { dx: _w.x, dz: _w.z, pat: pats[bt & 1], c1: c, c2: (c + 3) % 6, big: 1, whistle: bt === 3 });
      }
    }
    // the downbeat: a big gold one from the deck, 6 beats up (bursts on beat 3 of the next bar)
    if (bt === 0 && !lastBar) {
      S.toWorld(0, DECK_H + 1, DECK_Z + 6, _v);
      S.dirToWorld(0, 40, _w);
      fw.shell(_v, 6 * beatG, { dx: _w.x, dz: _w.z, pat: bar >= 4 ? PAT.CHRYS : PAT.PEONY, c1: 4, c2: 5, big: 1.3, whistle: true });
    }
    // the last bar: everything left goes up so it all bursts TOGETHER on the downbeat after the encore
    if (lastBar && bt >= 2) {
      const rise = (ENCORE_BEATS + 4 - i) * beatG; // i 30 → 6 beats, 31 → 5 beats
      for (let t = 0; t < 8; t++) {
        if ((t & 1) !== bt - 2) continue;
        this.encoreFrom(t, _v);
        const sx = t < 3 ? -1 : t < 6 ? 1 : t === 6 ? -1 : 1;
        S.dirToWorld(sx * (10 + 4 * t), 45, _w);
        fw.shell(_v, rise, { dx: _w.x, dz: _w.z, pat: (t & 1) === 0 ? PAT.SALUTE : PAT.WILLOW, c1: 5, c2: 4, big: 1.35, whistle: true });
      }
      S.toWorld(0, DECK_H + 1, DECK_Z + 6, _v);
      fw.shell(_v, rise, { pat: bt === 2 ? PAT.SALUTE : PAT.HEART, c1: bt === 2 ? 5 : 0, c2: 4, big: 1.5, whistle: true, h: 150 + 40 * (bt - 2) });
    }
    // the flame bars answer every downbeat of the encore
    if (bt === 0) this.show?.pyro(0.25);
  }

  /** Launch point of an encore shell: tower i's top (0..5 hanging, 6..7 delay), the deck when it is down. */
  private encoreFrom(i: number, out: THREE.Vector3): THREE.Vector3 {
    const p = this.site.towerP[i];
    if (p && p.state === 0) return this.site.toWorld(p.x, p.y + 2, p.z, out);
    return this.site.toWorld(TOWER_X[Math.min(5, i)] * 0.5, DECK_H + 1, DECK_Z + 4, out);
  }

  end(quiet = false): string {
    if (!this.on) return 'error: no festival';
    this.teardown();
    if (!quiet) this.toast('bassquake: the festival is over');
    return 'bassquake: the festival is over';
  }

  private teardown(): void {
    const ctx = this.ctx;
    this.on = false;
    if (this.atDecks) this.decks(false);
    this.stopCam();
    this.dive.sync(false);
    this.intruders.clear();
    this.set.stop();
    this.wreck.unregister();
    this.crowd?.dispose();
    this.crowd = null;
    this.show?.dispose();
    this.show = null;
    this.screen?.dispose();
    this.screen = null;
    this.site.dispose();
    this.dj?.dispose();
    this.dj = null;
    this.timers.length = 0;
    this.encoreLeft = 0;
    ctx.audio.cineBassquake?.feed(null, this.stage, this.towerPos, 0, this.volume, 0);
    if (this.ducking) {
      this.ducking = false;
      ctx.audio.music?.duck('bassquake', null);
    }
    this.duckK = 1;
    if (this.moodLvl >= 0) this.setMood(-1);
  }

  stats(): BassquakeStats {
    const c = this.crowd?.stats();
    const b = this.set.now;
    return {
      on: this.on,
      people: c?.people ?? 0,
      dancing: c?.dancing ?? 0,
      fleeing: c?.fleeing ?? 0,
      flying: c?.flying ?? 0,
      lying: c?.lying ?? 0,
      surfing: c?.surfing ?? 0,
      pit: c?.pit ?? 0,
      ragdolls: this.crowd?.ragdolls ?? 0,
      thrown: this.crowd?.thrown ?? 0,
      volume: this.volume,
      phase: this.on ? b.phase + (this.set.stopBars > 0 ? ' (scratched)' : '') : 'off',
      bar: b.bar,
      drops: this.drops,
      towers: 8 - this.wreck.towersDown,
      tiles: this.screen?.alive ?? 0,
      trucksDown: this.wreck.trucksDown,
      fencesDown: this.wreck.fencesDown,
      atDecks: this.atDecks,
      surfingYou: this.dive.surfing,
      dives: this.dive.dives,
      intruderHits: this.intruders.hits,
      feed: this.screen ? (this.screen.feed ? this.screen.framing : 'visualiser') : 'off',
      feedFrames: this.screen?.frames ?? 0,
    };
  }

  stagePos(out: THREE.Vector3): THREE.Vector3 | null {
    if (!this.on) return null;
    return this.site.toWorld(0, DECK_H, DECK_Z, out);
  }

  gatePos(out: THREE.Vector3): THREE.Vector3 | null {
    if (!this.on) return null;
    return this.site.toWorld(0, 0, -150, out);
  }

  wreckIt(what: 'tower' | 'truss' | 'tanks' | 'booth'): string {
    if (!this.on) return 'error: no festival';
    return this.wreck.kill(what);
  }

  private readonly savedCam = new THREE.Vector4();
  private savedNear2 = 0;
  /** The drone's pass: the far billboards face the drone, every person is a far quad (no near pick for it). */
  private feedPass(cam: THREE.PerspectiveCamera, before: boolean): void {
    const C = this.crowd;
    if (!C) return;
    const U = C.R.U;
    if (before) {
      const S = this.site;
      this.savedCam.set(U.uCamXZ.value.x, U.uCamXZ.value.y, U.uCamR.value.x, U.uCamR.value.y);
      this.savedNear2 = U.uNear2.value;
      // the drone is a child of the site root: its local position / x axis ARE site-frame
      U.uCamXZ.value.set(cam.position.x, cam.position.z);
      _v.set(1, 0, 0).applyQuaternion(cam.quaternion);
      const l = Math.sqrt(_v.x * _v.x + _v.z * _v.z) || 1;
      U.uCamR.value.set(_v.x / l, _v.z / l);
      U.uNear2.value = 0;
      C.R.near.visible = false;
      void S;
    } else {
      U.uCamXZ.value.set(this.savedCam.x, this.savedCam.y);
      U.uCamR.value.set(this.savedCam.z, this.savedCam.w);
      U.uNear2.value = this.savedNear2;
      C.R.near.visible = C.R.nearN > 0;
    }
  }

  // ─────────────────────────────── the DJ ───────────────────────────────

  private spawnDj(): void {
    const chars = this.ctx.characters;
    if (!chars) return;
    try {
      this.dj = chars.create({ look: 'random', seed: 1107, clip: 'dance', rubberneck: false });
      this.djX = 0;
      this.placeDj();
    } catch {
      this.dj = null;
    }
  }

  private placeDj(): void {
    const dj = this.dj;
    if (!dj) return;
    const S = this.site;
    const want = this.atDecks ? 4.2 : 0;
    this.djX += (want - this.djX) * 0.05;
    S.toWorld(this.djX, DECK_H + 0.05, BOOTH_Z + 1.2, _v);
    // facing the crowd (−z of the site) = site yaw + π
    dj.setPose(_v.x, _v.y, _v.z, S.yaw + Math.PI);
  }

  // ─────────────────────────────── the decks ───────────────────────────────

  private nearDecks(): boolean {
    const hd = this.ctx.control.handoff(_hd);
    const S = this.site;
    const x = S.sx(hd.position.x, hd.position.z), z = S.sz(hd.position.x, hd.position.z);
    const y = hd.position.y - S.y0;
    return Math.abs(x) < 8 && Math.abs(z - BOOTH_Z) < 8 && y > DECK_H - 2 && y < DECK_H + 6 && !this.site.boothDown;
  }

  boardFrom(from: 'foot' | 'hero'): boolean {
    void from;
    if (!this.on) return false;
    if (this.atDecks) {
      this.decks(false);
      return true;
    }
    if (!this.nearDecks()) return false;
    this.decks(true);
    return true;
  }

  decks(on?: boolean): string {
    const want = on ?? !this.atDecks;
    const ctx = this.ctx;
    if (want === this.atDecks) return `bassquake: ${want ? 'already at' : 'not at'} the decks`;
    if (want) {
      if (!this.on) return 'error: no festival';
      if (this.site.boothDown) return 'error: the DJ booth is gone';
      const m = ctx.game.mode;
      if (m !== 'foot' && m !== 'hero') {
        // the command takes you there: on foot, behind the booth
        void ctx.control.become('foot').then(() => {
          if (!this.on) return;
          this.site.toWorld(0, DECK_H + 0.3, BOOTH_Z + 2.2, _hd2.position);
          _hd2.velocity.set(0, 0, 0);
          _hd2.yaw = this.site.yaw + Math.PI;
          _hd2.pitch = 0;
          _hd2.agl = 0;
          _hd2.grounded = true;
          ctx.control.place(_hd2);
          this.later(0.6, () => {
            if (this.on && !this.atDecks) this.toast(this.decks(true));
          });
        });
        return 'bassquake: on your way to the decks';
      }
      this.atDecks = true;
      ctx.game.blockInput('bassquake', true);
      this.keyPrev.fill(1);
      this.padPrev.fill(1);
      this.wheelQ = 0;
      this.startCam('decks');
      return 'bassquake: AT THE DECKS · 1 build · 2 drop · 3 pyro · 4 wall of death · wheel / [ ] volume · F leave';
    }
    this.atDecks = false;
    ctx.game.blockInput('bassquake', false);
    if (this.camKind === 'decks') this.stopCam();
    return 'bassquake: you leave the decks';
  }

  /** At the decks: raw keys / pad (input is blocked for everything else), edges only. */
  private deckInput(): void {
    const inp = this.ctx.input;
    for (let k = 0; k < DECK_KEYS.length; k++) {
      const down = inp.isKeyDown(DECK_KEYS[k]) ? 1 : 0;
      const edge = down && !this.keyPrev[k];
      this.keyPrev[k] = down;
      if (!edge) continue;
      const c = DECK_KEYS[k];
      if (c === 'Digit1' || c === 'Numpad1') this.toast(this.build());
      else if (c === 'Digit2' || c === 'Numpad2') this.toast(this.drop());
      else if (c === 'Digit3' || c === 'Numpad3') this.toast(this.pyro());
      else if (c === 'Digit4' || c === 'Numpad4') this.toast(this.pit());
      else if (c === 'BracketRight') this.toast(this.volume_(this.volume + 1));
      else if (c === 'BracketLeft') this.toast(this.volume_(this.volume - 1));
      else if (c === 'KeyF' || c === 'Escape') this.toast(this.decks(false));
      if (!this.atDecks) return;
    }
    for (let k = 0; k < DECK_PADS.length; k++) {
      const down = inp.padDown(DECK_PADS[k]) ? 1 : 0;
      const edge = down && !this.padPrev[k];
      this.padPrev[k] = down;
      if (!edge) continue;
      const b = DECK_PADS[k];
      if (b === 'SPECIAL1') this.toast(this.drop());
      else if (b === 'SPECIAL2') this.toast(this.pyro());
      else if (b === 'SPECIAL3') this.toast(this.pit());
      else if (b === 'UP') this.toast(this.volume_(this.volume + 1));
      else if (b === 'DOWN') this.toast(this.volume_(this.volume - 1));
      else if (b === 'INTERACT') this.toast(this.decks(false));
      if (!this.atDecks) return;
    }
    if (this.wheelQ !== 0) {
      const q = this.wheelQ;
      this.wheelQ = 0;
      this.toast(this.volume_(this.volume + Math.sign(q)));
    }
  }

  // ─────────────────────────────── the set's cues ───────────────────────────────

  private onBar(b: BarInfo): void {
    if (!this.on) return;
    const C = this.crowd;
    // the wall of death opens 4 bars before every 4th drop
    if (b.phase === 'build' && b.k === b.len - 4 && C && (this.set.drops + 1) % BQ.pitEvery === 0 && !C.pitAlive()) {
      C.openPit(30, C.t + this.set.beatsToDrop() * this.set.spb * Math.max(0.05, this.ctx.engine.timeScale));
    }
    if (b.phase === 'build' && b.k === b.len - 1) {
      this.show?.co2Blast();
      this.site.toWorld(0, DECK_H + 1, DECK_Z, _v);
      this.ctx.audio.cineBassquake?.fx('hiss', _v, 0.8);
    }
    this.lastBarPhase = b.phase;
  }

  private onBeat(beat: number, b: BarInfo): void {
    if (!this.on) return;
    if (this.encoreLeft > 0) this.encoreBeat();
    // streetlights for a kilometre stutter on every beat of a loud drop
    if (b.phase === 'drop' && this.volume >= 6) {
      try {
        this.ctx.features.shockwave?.surge?.(this.stage.x, this.stage.z, BQ.lampReach * (this.volume / 11), 0.22, this.volume >= 10 ? 0.8 : 0.45);
      } catch {
        /* optional */
      }
    }
    // flame bars punch on the drop's downbeats (every 2 beats in its first 2 bars)
    if (b.phase === 'drop' && b.k < 2 && (beat & 1) === 0 && b.k + beat > 0) {
      this.show?.pyro(0.35);
      this.site.toWorld(0, DECK_H + 2, DECK_Z, _v);
      this.ctx.audio.cineBassquake?.fx('whoosh', _v, 0.6);
    }
  }

  private onDrop(n: number): void {
    if (!this.on) return;
    dropPulse(this, n);
    this.site.toWorld(0, DECK_H + 2, DECK_Z, _v);
    this.ctx.audio.cineBassquake?.fx('pop', _v, 1);
    if (this.nightK > 0.5 && n % BQ.encoreEvery === 0) this.toast(this.encore());
  }

  /** Car alarms in a ring expanding at 343 m/s out to BQ.alarmRing (LOCAL centre). */
  alarmRing(cx: number, cz: number): void {
    const steps = 14;
    for (let i = 1; i <= steps; i++) {
      const r = 80 + ((BQ.alarmRing - 80) * i) / steps;
      this.later(r / 343, () => {
        for (let k = 0; k < 3; k++) {
          const a = Math.random() * Math.PI * 2;
          const x = cx + Math.cos(a) * r, z = cz + Math.sin(a) * r;
          let y = 0;
          try {
            y = this.ctx.world.groundHeightAt(x, z);
          } catch {
            y = this.site.y0;
          }
          _w.set(x, y + 1, z);
          this.ctx.events.emit('shockwave.alarm', { position: _w });
        }
      });
    }
  }

  // ─────────────────────────────── WreckHost ───────────────────────────────

  towerDown(i: number): void {
    this.aliveMask &= ~(1 << i);
    this.ctx.audio.cineBassquake?.scratch();
    if (this.show) this.show.power = Math.max(0.25, 1 - this.wreck.towersDown / 8);
    // the crowd under it scatters
    const p = this.site.towerP[i];
    this.crowd?.radial(p.x, Math.min(p.z - 6, BARRIER_Z - 2), 30, 0, 0, true);
    if (this.wreck.towersDown >= 8) this.set.stopBars = 1e9;
    else this.set.stopBars = Math.max(this.set.stopBars, 1);
  }

  trussDown(side: number): void {
    void side;
    this.set.stopBars = Math.max(this.set.stopBars, 2);
    this.ctx.audio.cineBassquake?.scratch();
    this.crowd?.radial(0, BARRIER_Z - 10, 60, 0, 0, true);
    if (this.show) this.show.power = Math.max(0.2, this.show.power - 0.35);
  }

  boothDown(): void {
    if (this.atDecks) this.toast(this.decks(false));
    const dj = this.dj;
    if (dj && this.ctx.ragdolls) {
      const S = this.site;
      S.toWorld(this.djX, DECK_H + 0.05, BOOTH_Z + 1.2, _v);
      S.dirToWorld((Math.random() - 0.5) * 6, -9, _w, 8);
      try {
        this.ctx.ragdolls.launch({ seed: 1107, from: { x: _v.x, y: _v.y, z: _v.z, yaw: S.yaw + Math.PI, clip: 'dance' }, velocity: _w, source: 'blast' });
        dj.dispose();
        this.dj = null;
      } catch {
        /* keep the DJ */
      }
    }
    this.set.stopBars = Math.max(this.set.stopBars, 1);
    this.ctx.audio.cineBassquake?.scratch();
  }

  tankDown(i: number): void {
    if (this.show) this.show.tankLive &= ~(1 << i);
  }

  sound(kind: 'clang' | 'crash' | 'squeal' | 'thud', p: THREE.Vector3, k: number): void {
    this.ctx.audio.cineBassquake?.fx(kind, p, k);
  }

  // ─────────────────────────────── camera ───────────────────────────────

  crane(on = true): string {
    if (!this.on) return 'error: no festival';
    if (!on) {
      this.stopCam();
      return 'bassquake: camera back';
    }
    this.startCam('crane');
    return 'bassquake: the crane over the crowd (C takes it back)';
  }

  private startCam(kind: 'crane' | 'decks'): void {
    this.camKind = kind;
    this.camT = 0;
    this.camInit = false;
    this.camOn = true;
    this.ctx.cameraRig.setOverride?.(this.camO);
  }

  private stopCam(): void {
    if (!this.camOn) return;
    this.camOn = false;
    if (this.ctx.cameraRig.override === this.camO) this.ctx.cameraRig.setOverride?.(null, 1);
  }

  private camPose(dt: number, out: CameraOverridePose): boolean {
    if (!this.on || !this.camOn) return false;
    this.camT += dt;
    const S = this.site;
    if (this.camKind === 'decks') {
      if (!this.atDecks) return false;
      // over the DJ's shoulder, the crowd below, a slow sway on the beat
      const sway = Math.sin(this.set.vbeat * Math.PI * 0.25) * 1.5;
      S.toWorld(sway, DECK_H + 3.2, BOOTH_Z + 5.5, _camP);
      S.toWorld(sway * 0.3, 2, 20, _camT);
      return this.camOut(dt, out, 58);
    }
    // the crane: a long rise over the crowd toward the stage, then a slow arc
    const T = this.camT;
    const k = Math.min(1, T / 14);
    const a = T * 0.04;
    S.toWorld(Math.sin(a) * 60 - 30 + 60 * k * 0, 8 + 32 * k, -30 + 55 * k, _camP);
    S.toWorld(0, DECK_H + 10, SCREEN_Z, _camT);
    if (T > 40) return false;
    return this.camOut(dt, out, 52);
  }

  private camOut(dt: number, out: CameraOverridePose, fov: number): boolean {
    if (!this.camInit) {
      this.camInit = true;
      this.camPos.copy(_camP);
      this.camAt.copy(_camT);
    } else {
      const k = 1 - Math.exp(-dt * 1.8);
      this.camPos.lerp(_camP, k);
      this.camAt.lerp(_camT, k);
    }
    _look.lookAt(this.camPos, this.camAt, _UP);
    _q.setFromRotationMatrix(_look);
    out.pos.copy(this.camPos);
    out.quat.copy(_q);
    out.fov = fov;
    return true;
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  update(dt: number): void {
    if (!this.on) return;
    const ctx = this.ctx;
    const realDt = ctx.engine.realDt;
    this.t += dt;
    for (let i = this.timers.length - 1; i >= 0; i--) {
      if (this.timers[i].t > this.t) continue;
      const tm = this.timers[i];
      this.timers.splice(i, 1);
      try {
        tm.fn();
      } catch (err) {
        reportError('[bassquake] timer', err);
      }
    }
    if (!this.on) return;
    this.nightK = Math.min(1, Math.max(0, GLOBAL_UNIFORMS.uNight.value));
    this.set.update(realDt, ctx.engine.timeScale);
    const S = this.site;
    const C = this.crowd!;
    C.update(dt);
    this.playerStep(dt);
    this.intruders.update(dt, C);
    this.wreck.update(dt);
    // the GPU beat
    const energy = this.set.energy();
    const b = this.set.now;
    const mode = this.set.stopBars > 0 ? 4 : b.phase === 'drop' ? 3 : b.phase === 'build' ? (energy === 0 ? 2 : 1) : 0;
    const U = C.R.U;
    U.uBeat.value = this.set.vbeat;
    U.uEnergy.value += (energy - U.uEnergy.value) * Math.min(1, dt * (energy > U.uEnergy.value ? 14 : 5));
    const handsK = b.phase === 'drop' ? (b.k < 2 ? 0.7 : 0.4) : b.phase === 'build' && b.k >= b.len - 4 ? 0.85 : 0.08;
    U.uHands.value += (handsK - U.uHands.value) * Math.min(1, dt * 3);
    U.uNight.value = this.nightK;
    // camera in the site frame
    const cam = ctx.engine.camera;
    const cx = S.sx(cam.position.x, cam.position.z), cz = S.sz(cam.position.x, cam.position.z);
    cam.getWorldDirection(_v);
    // right = forward × up (world) → site frame
    const rwx = -_v.z, rwz = _v.x;
    const rl = Math.sqrt(rwx * rwx + rwz * rwz) || 1;
    const rx = (rwx * S.cos - rwz * S.sin) / rl, rz = (rwx * S.sin + rwz * S.cos) / rl;
    C.R.update(C, C.t, cx, cz, rx, rz, true);
    this.show?.update(dt, this.set.vbeat, energy, mode, b.phase === 'build' ? b.k / b.len : 0);
    S.update(this.t, 1 + (mode === 3 ? 0.6 : 0));
    // the LED wall
    if (this.screen) {
      this.screen.step(dt);
      const hd = ctx.control.handoff(_hd);
      const px = S.sx(hd.position.x, hd.position.z), pz = S.sz(hd.position.x, hd.position.z), py = hd.position.y - S.y0;
      const pvx = hd.velocity.x * S.cos - hd.velocity.z * S.sin, pvz = hd.velocity.x * S.sin + hd.velocity.z * S.cos;
      const seen = px * px + (pz - DECK_Z) * (pz - DECK_Z) < BQ.droneRange * BQ.droneRange && !this.atDecks;
      this.momentT -= dt;
      if (C.struck > 0) {
        this.momentP.copy(C.lastHit);
        this.momentT = 3;
      }
      this.moment = this.momentT > 0 ? this.momentP : null;
      this.textT -= realDt;
      if (this.textT <= 0) {
        this.textT = 0.25;
        this.screen.setText(this.lowerThird(seen, px, pz));
      }
      this.screen.update(realDt, this.t, this.set.vbeat, energy, this.show?.strobe ?? 0, this.nightK, px, py, pz, pvx, pvz, seen, this.moment, this.focusFn);
    }
    this.placeDj();
    this.dive.energy = U.uEnergy.value;
    this.dive.beat = this.set.vbeat;
    this.dive.sync(true);
    if (this.atDecks) this.deckInput();
    // sound: the PA channels at the hang points
    for (let i = 0; i < 8; i++) {
      const p = S.towerP[i];
      S.toWorld(p.x, p.y - 6, p.z, this.towerPos[i]);
    }
    S.toWorld(0, DECK_H + 6, DECK_Z, this.stage);
    ctx.audio.cineBassquake?.feed(this.set, this.stage, this.towerPos, this.aliveMask, this.volume, C.R.hear);
    if (C.struck > 0) {
      S.toWorld(C.lastHit.x, C.lastHit.y, C.lastHit.z, _v);
      ctx.audio.cineBassquake?.scream(_v, C.struck * 3);
    }
    // the soundtrack steps aside near the stage
    const d = cam.position.distanceTo(this.stage);
    const duck = d < BQ.duckRange ? Math.min(1, Math.max(0, (d - BQ.duckRange * 0.6) / (BQ.duckRange * 0.4))) : 1;
    if ((duck < 0.999 || this.ducking) && Math.abs(duck - this.duckK) > 0.02) {
      this.duckK = duck;
      this.ducking = duck < 0.999;
      ctx.audio.music?.duck('bassquake', this.ducking ? duck : null);
    }
    // T8-N11-b · 1.5–3 km out the soundtrack falls in with the festival (its level follows the set)
    const ph = this.set.now.phase;
    const lvl = d < BQ.moodRange * (this.moodLvl >= 0 ? 1.1 : 1) ? (ph === 'drop' ? 3 : ph === 'build' ? 2 : 1) : -1;
    if (lvl !== this.moodLvl) this.setMood(lvl);
  }

  /** T8-N11-b · F14 scene mood: -1 = released. */
  private moodLvl = -1;
  private setMood(lvl: number): void {
    this.moodLvl = lvl;
    try {
      if (lvl < 0) this.ctx.audio.music?.sceneMood?.('bassquake', null);
      else this.ctx.audio.music?.sceneMood?.('bassquake', 'festival', lvl);
    } catch {
      /* F14 optional */
    }
  }

  private chipVol = -1;
  uiUpdate(): void {
    if (!this.on || !this.chip || this.chipVol === this.volume) return;
    this.chipVol = this.volume;
    this.chip.setLabel(`BASSQUAKE ${this.volume}`);
  }

  private lowerThird(seen: boolean, px: number, pz: number): string {
    if (this.screen?.framing === 'crowd') return 'KISS CAM ♥ BASSQUAKE';
    if (this.atDecks) return `ON THE DECKS · VOLUME ${this.volume}`;
    if (seen && px * px + (pz - DECK_Z) * (pz - DECK_Z) < 160 * 160) {
      let name = '';
      try {
        name = this.ctx.features.customizer?.current().name ?? '';
      } catch {
        name = '';
      }
      return `NOW ON STAGE · ${(name || 'YOU').toUpperCase()}`;
    }
    if (this.screen?.framing === 'moment') return 'BASSQUAKE LIVE · CROWD SURFING';
    return `BASSQUAKE LIVE · VOLUME ${this.volume}`;
  }

  /** A face for the kiss cam: somebody dancing near the front (site frame). */
  private crowdFocus(): THREE.Vector3 {
    const C = this.crowd;
    if (!C || C.top === 0) return this.crowdP.set(0, 0, 60);
    for (let k = 0; k < 20; k++) {
      const i = (Math.random() * C.top) | 0;
      if (C.st[i] !== ST.home || C.hz[i] < 20) continue;
      return this.crowdP.set(C.hx[i], C.hy[i], C.hz[i]);
    }
    return this.crowdP.set(0, 0, 70);
  }

  /** You (whatever you are) sweep through the crowd, the barrier, the booth, the wall, the trucks. */
  private playerStep(dt: number): void {
    if (dt <= 0) return;
    const ctx = this.ctx;
    const S = this.site;
    const hd = ctx.control.handoff(_hd);
    const px = S.sx(hd.position.x, hd.position.z), pz = S.sz(hd.position.x, hd.position.z), py = hd.position.y - S.y0;
    const sx = Number.isFinite(this.prevX) ? this.prevX : px, sz = Number.isFinite(this.prevZ) ? this.prevZ : pz;
    this.prevX = px;
    this.prevZ = pz;
    if ((px - sx) ** 2 + (pz - sz) ** 2 > 60 * 60) return;
    if (px < -170 || px > 170 || pz < -210 || pz > 170) return;
    const vx = hd.velocity.x * S.cos - hd.velocity.z * S.sin, vz = hd.velocity.x * S.sin + hd.velocity.z * S.cos;
    const speed = Math.sqrt(vx * vx + vz * vz);
    const mode = ctx.game.mode;
    let r = 2.3;
    if (mode === 'foot') r = 0.6;
    else if (mode === 'hero') r = 1.2;
    else if (mode === 'plane') r = hd.agl < 8 ? 6 : 0;
    else if (mode !== 'car') r = 3;
    const agl = hd.agl;
    if (r > 0 && agl < 6) this.crowd?.sweep(sx, sz, px, py, pz, vx, vz, r, mode !== 'foot');
    if (speed > 8 && agl < 5) {
      this.wreck.bodyThroughFences(px, pz, vz);
      this.wreck.bodyIntoTrucks(px, pz, vx, speed);
      this.wreck.bodyIntoBooth(px, py, pz);
      // through the LED wall: the drone already showed you coming (it framed 'incoming')
      if (this.screen && Math.abs(pz - SCREEN_Z) < 2.5 && py > DECK_H - 1) {
        const n = this.screen.hitAt(px, py + 1.5, SCREEN_Z, 6, speed * 0.55, vx / speed, vz / speed);
        if (n > 0) {
          S.toWorld(px, py + 1.5, SCREEN_Z, _v);
          ctx.fx.sparks(_v, _w.set(0, 0.4, 1), 2);
          ctx.audio.cineBassquake?.fx('crash', _v, 1.2);
          this.set.stopBars = Math.max(this.set.stopBars, 1);
          ctx.audio.cineBassquake?.scratch();
          if (!ctx.ui.cinematic) ctx.game.slowMo(0.3, 1.6);
        }
      }
    }
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    window.removeEventListener('wheel', this.onWheel);
    if (this.on) this.teardown();
  }
}

/** The PA hang points (site frame) for docs / places. */
export const PA_POINTS = TOWER_X.map((x) => ({ x, y: archY(x), z: ARCH_Z })).concat([{ x: -DELAY_X, y: 14, z: DELAY_Z }, { x: DELAY_X, y: 14, z: DELAY_Z }]);
export { reachOf };
