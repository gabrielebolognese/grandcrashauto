/**
 * Y08 · Helicopter magnet (T6): a heavy electromagnet on a winch cable under the helicopter you fly (P05). M (or the
 * X01 tool weapon "Magnet": FIRE) switches it on: metal things within 6 m slam up against it and hang there; OFF
 * drops them with their speed (drop cam + slow-mo above 150 m, D01 impacts, craters). Hold M / ALT 1.5 s =
 * SUPERMAGNET (25 m, × 4, a clump of up to 12). V / T (pad D-pad → / ↑, phone WINCH ▼ / ▲) = winch. See Magnet.ts.
 */
import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlayable, registry, type Playable } from '../../game/registry';
import type { Weapons } from '../weapons/Weapons';
import type { WeaponDef } from '../weapons/types';
import type { FleetSystem } from '../fleet/FleetSystem';
import { Magnet } from './Magnet';
import { MAGNET } from './config';

const NAME = 'magnet';
const WEAPON_ID = 'magnet';
const M_HELI = ['heli'] as const;

declare module '../../core/events' {
  interface GameEvents {
    /** Something stuck to the magnet. position LOCAL (reused: copy it). */
    'magnet.grab': { position: THREE.Vector3; mass: number; count: number };
    /** A released load hit the ground / a building. */
    'magnet.impact': { position: THREE.Vector3; speed: number; mass: number; fallH: number };
  }
}

interface Pending {
  kind: 'grab' | 'up' | 'on' | 'super';
  arg: string;
  t: number;
}

class MagnetSystem implements FeatureSystem {
  readonly name = NAME;
  readonly magnet: Magnet;
  private def: WeaponDef;
  private mHeld = 0;
  private superFired = false;
  private altT = 0;
  private fireWas = false;
  private touchUp = false;
  private touchDown = false;
  private pending: Pending | null = null;
  private wasMode = '';

  constructor(readonly ctx: GameContext) {
    this.magnet = new Magnet(ctx);
    const live = () => !!this.magnet.disc;
    const inp = ctx.input;
    inp.registerAction('magnet.toggle', { label: 'Magnet on / off (hold 1.5 s: SUPERMAGNET)', keys: ['KeyM'], modes: [...M_HELI], kind: 'hold' });
    inp.registerAction('magnet.down', { label: 'Magnet winch down (pay out)', keys: ['KeyV'], pad: ['SPECIAL2'], modes: [...M_HELI], kind: 'hold', when: live });
    inp.registerAction('magnet.up', { label: 'Magnet winch up (reel in)', keys: ['KeyT'], pad: ['SPECIAL3'], modes: [...M_HELI], kind: 'hold', when: live });
    const ui = ctx.ui;
    ui.addButton({ id: 'magnet.toggle', slot: 'chip', label: 'MAGNET', icon: '🧲', modes: [...M_HELI], action: 'magnet.toggle', touchOnly: true, active: () => this.magnet.on });
    ui.addButton({
      id: 'magnet.down', slot: 'r6', label: 'WINCH', icon: '▼', modes: [...M_HELI], touchOnly: true, priority: 2,
      visible: live, onHold: (on) => (this.touchDown = on),
    });
    ui.addButton({
      id: 'magnet.up', slot: 'context', label: 'WINCH', icon: '▲', modes: [...M_HELI], touchOnly: true, priority: 5,
      visible: live, onHold: (on) => (this.touchUp = on),
    });
    this.def = {
      id: WEAPON_ID, name: 'Magnet', icon: '🧲', hosts: ['heli'], category: 'tool',
      fire: { mode: 'semi', rate: 4, spreadRad: 0 }, alt: 'charge', mag: 999, reloadS: 0.1, aim: 'camera',
      projectile: { kind: 'hitscan', speed: 1, life: 0.1, range: 1 },
      hit: { kind: 'impact', radius: 0, impulse: 0, fx: 'none' },
      color: 0x5ef2ff, sound: 'none',
      blurb: 'A winch magnet under your helicopter: FIRE on / off (drops the load), hold ALT 1.5 s = SUPERMAGNET, D-pad → / ↑ (V / T) winch.',
      custom: () => {}, // FIRE is read by the magnet itself (toggle on the press)
      counter: () => this.counter(),
      progress: () => (this.magnet.charge > 0 ? this.magnet.charge : this.magnet.superT > 0 ? this.magnet.superT / MAGNET.superS : -1),
    };
  }

  get weapons(): Weapons | null {
    return (this.ctx.weapons as Weapons | undefined) ?? null;
  }

  private counterStr = 'OFF';
  private counterKey = -1;
  private counter(): string {
    const m = this.magnet;
    const key = (m.on ? 1 : 0) + (m.superT > 0 ? 2 : 0) + m.held.length * 4 + Math.round(m.loadMass / 100) * 256;
    if (key !== this.counterKey) {
      this.counterKey = key;
      this.counterStr = !m.on ? 'OFF' : m.held.length ? `${(m.loadMass / 1000).toFixed(1)} t` : m.superT > 0 ? 'SUPER' : 'ON';
    }
    return this.counterStr;
  }

  init(): void {
    this.magnet.init();
    this.weapons?.registerWeapon(this.def);
  }

  fixedUpdate(dt: number): void {
    if (this.ctx.game.state !== 'driving') return;
    this.magnet.fixedUpdate(dt);
  }

  postStep(): void {
    this.magnet.postStep();
  }

  update(dt: number, alpha: number): void {
    const ctx = this.ctx;
    const m = this.magnet;
    const realDt = ctx.engine.realDt;
    const inHeli = ctx.game.mode === 'heli';
    if (ctx.game.mode !== this.wasMode) {
      this.wasMode = ctx.game.mode;
      if (!inHeli) m.fitted = false; // the magnet belongs to that flight: Become something else = it goes
    }
    if (inHeli) this.readInput(realDt);
    else {
      m.charge = 0;
      m.winch = 0;
    }
    this.runPending(realDt);
    m.update(dt, alpha, realDt);
  }

  private readInput(realDt: number): void {
    const inp = this.ctx.input;
    const m = this.magnet;
    const C = MAGNET;
    // M: tap = toggle, hold = supermagnet
    let charging = false;
    if (inp.held('magnet.toggle')) {
      this.mHeld = inp.heldFor('magnet.toggle');
      charging = true;
      if (this.mHeld >= C.superHoldS && !this.superFired) {
        this.superFired = true;
        m.supercharge();
      }
    }
    if (inp.released('magnet.toggle')) {
      if (!this.superFired) m.toggle();
      this.superFired = false;
      this.mHeld = 0;
    }
    // X01 tool weapon: FIRE press = toggle, ALT held = charge
    const w = this.weapons;
    let alt = false;
    if (w && w.current?.id === WEAPON_ID && w.armed) {
      m.fitted = true;
      const fire = w.fireHeld();
      alt = w.altHeld();
      if (fire && !this.fireWas) m.toggle();
      this.fireWas = fire;
    } else this.fireWas = false;
    if (alt) {
      this.altT += realDt;
      charging = true;
      if (this.altT >= C.superHoldS && !this.superFired) {
        this.superFired = true;
        m.supercharge();
      }
    } else if (this.altT > 0) {
      this.altT = 0;
      if (!inp.held('magnet.toggle')) this.superFired = false;
    }
    const t = Math.max(this.mHeld, this.altT);
    m.charge = charging && !this.superFired && t > 0.25 ? Math.min(1, (t - 0.25) / (C.superHoldS - 0.25)) : 0;
    const up = inp.held('magnet.up') || this.touchUp;
    const down = inp.held('magnet.down') || this.touchDown;
    m.winch = (up ? 1 : 0) - (down ? 1 : 0);
  }

  // ───────────────────────── commands ─────────────────────────

  command(args: string[]): string {
    const m = this.magnet;
    const ctx = this.ctx;
    const sub = (args[0] ?? 'stats').toLowerCase();
    switch (sub) {
      case 'heli':
      case 'chopper':
      case 'fit': {
        m.fitted = true;
        if (ctx.game.mode === 'heli') return 'magnet fitted under your helicopter (M on/off, V/T winch)';
        const type = args[1] && ['mantis', 'atlas', 'skyline'].includes(args[1]) ? args[1] : 'atlas';
        const r = ctx.commands.run(`heli ${type} agl 40`);
        return `${r} · magnet fitted (it hangs as soon as you fly)`;
      }
      case 'on':
        if (!m.disc) return this.queue('on', '');
        m.setOn(true);
        return 'magnet ON';
      case 'off':
      case 'drop':
      case 'release': {
        const n = m.held.length;
        m.setOn(false);
        return `magnet OFF: ${n} dropped`;
      }
      case 'super':
        if (!m.disc) return this.queue('super', '');
        m.supercharge();
        return `SUPERMAGNET for ${MAGNET.superS} s (reach ${MAGNET.superReach} m, max ${MAGNET.superMax})`;
      case 'winch':
      case 'cable': {
        const v = Number(args[1]);
        if (!Number.isFinite(v)) return `cable ${m.cable.toFixed(1)} m (winch ${MAGNET.cableMin}–${MAGNET.cableMax})`;
        m.setCable(v);
        return `cable ${m.cable.toFixed(1)} m`;
      }
      case 'grab':
        if (!m.disc) return this.queue('grab', args[1] ?? 'nearest');
        return this.grab(args[1] ?? 'nearest');
      case 'up':
      case 'climb': {
        const v = Number(args[1]);
        if (!Number.isFinite(v) || v <= 0) return 'error: magnet up <metres above the ground>';
        if (!m.disc) return this.queue('up', String(v));
        return this.up(v);
      }
      case 'stats':
      case 'status':
        return this.statsLine();
      default:
        return 'error: magnet heli|on|off|super|winch <m>|grab <fleetId|nearest>|up <m>|stats';
    }
  }

  private queue(kind: Pending['kind'], arg: string): string {
    if (!this.magnet.fitted) return 'error: no magnet (magnet heli first)';
    this.pending = { kind, arg, t: 6 };
    return `magnet ${kind} ${arg} queued (the heli is on its way)`;
  }

  private runPending(realDt: number): void {
    const p = this.pending;
    if (!p) return;
    if (this.magnet.disc) {
      this.pending = null;
      const r = p.kind === 'grab' ? this.grab(p.arg) : p.kind === 'up' ? this.up(Number(p.arg)) : p.kind === 'super' ? (this.magnet.supercharge(), 'super') : (this.magnet.setOn(true), 'on');
      if (r.startsWith('error')) this.ctx.events.emit('toast', { text: `🧲 ${r}`, ms: 2000 });
      return;
    }
    p.t -= realDt;
    if (p.t <= 0) this.pending = null;
  }

  private grab(which: string): string {
    const m = this.magnet;
    const h = m.heli;
    const fleet = this.ctx.fleet as FleetSystem | undefined;
    if (!h?.body || !fleet) return 'error: no heli / fleet';
    const hp = h.pos;
    let best: FleetSystem['vehicles'][number] | null = null;
    const id = Number(which);
    if (Number.isFinite(id) && which !== '') best = fleet.vehicles.find((v) => v.id === id && v.alive) ?? null;
    else {
      let bd = 2000 * 2000;
      for (const v of fleet.vehicles) {
        if (!v.alive || v.dead || v.editor || !v.body) continue;
        const d = v.position.distanceToSquared(hp);
        if (d < bd) {
          bd = d;
          best = v;
        }
      }
    }
    if (!best || !best.body) return `error: no fleet vehicle ${which === 'nearest' ? 'within 2 km' : `#${which}`} (fleet spawn bus ahead 20)`;
    if (best.frozen) best.unfreeze();
    const b = best.body;
    const t = b.translation();
    // the top of the vehicle: a ray down onto its own colliders
    const ray = new RAPIER.Ray({ x: t.x, y: t.y + 30, z: t.z }, { x: 0, y: -1, z: 0 });
    const bh = b.handle;
    const hit = this.ctx.physics.world.castRay(ray, 60, true, undefined, undefined, undefined, undefined, (c) => c.parent()?.handle === bh);
    const top = hit ? t.y + 30 - hit.timeOfImpact : t.y + 2;
    m.hoverOver(t.x, top, t.z);
    m.setOn(true);
    return `magnet over ${best.def.name} #${best.id} (${(b.mass() / 1000).toFixed(1)} t): ON`;
  }

  private up(agl: number): string {
    const m = this.magnet;
    const h = m.heli;
    if (!h?.body) return 'error: no heli';
    const g = this.ctx.world.groundHeightAt(h.pos.x, h.pos.z);
    const t = h.body.translation();
    const target = (Number.isFinite(g) ? g : 0) + agl;
    m.shiftRig(0, target - t.y, 0);
    return `climbed to ${Math.round(agl)} m with ${m.held.length} on the magnet (${(m.loadMass / 1000).toFixed(1)} t)`;
  }

  statsLine(): string {
    const m = this.magnet;
    const s = m.stats;
    return `magnet ${m.fitted ? (m.disc ? (m.on ? (m.superT > 0 ? 'SUPER' : 'ON') : 'OFF') : 'fitted (no heli)') : 'not fitted'} · cable ${m.cable.toFixed(1)} m · held ${m.held.length} (${(m.loadMass / 1000).toFixed(1)} t / ${MAGNET.capacity / 1000} t) · grabs ${s.grabs} drops ${s.drops} impacts ${s.impacts} swing hits ${s.hits} · clump max ${s.clumpMax} · refused (too heavy) ${s.refused} · last drop ${s.lastDropH} m, ${s.lastImpactSpeed} m/s · watching ${m.dropsLive}`;
  }

  dispose(): void {
    this.magnet.dispose();
  }
}

let sys: MagnetSystem | null = null;
registerFeature({ name: NAME, ids: ['Y08'], slot: 'postVehicle', order: 1, create: (ctx) => (sys = new MagnetSystem(ctx)) });

// Become ▸ Helicopters ▸ Magnet chopper = the Atlas with the magnet fitted
registerPlayable({
  id: 'magnet.chopper', name: 'Magnet chopper · Atlas + winch magnet', icon: '🧲', group: 'Helicopters', mode: 'heli', feature: NAME,
  air: true, minAgl: 40, cruise: 40,
  get: (ctx): Playable => {
    const def = registry.playable('heli.atlas');
    if (!def) throw new Error('the heli feature is off');
    const base = def.get(ctx);
    return {
      id: 'magnet.chopper',
      mode: 'heli',
      enter(h) {
        base.enter(h);
        if (sys) sys.magnet.fitted = true;
      },
      exit: () => base.exit(),
      place: (h) => base.place(h),
      handoff: (o) => base.handoff(o),
      get focus() {
        return base.focus;
      },
      explode: () => base.explode?.(),
      reset: () => base.reset?.(),
      interact: () => base.interact?.() ?? false,
      get crashed() {
        return base.crashed;
      },
    };
  },
});

registerAgentCommand('magnet', (args) => (sys ? sys.command(args) : 'error: the magnet feature is off'),
  'magnet heli [mantis|atlas|skyline] (become a heli with the magnet; in a heli: fit it) · magnet on|off · magnet super · magnet winch <6–40> · magnet grab <fleetId|nearest> (puts the magnet on it and switches on) · magnet up <m> (climb, load and all, to that height above the ground) · magnet stats',
  { feature: NAME });

registerAgentState(NAME, () => {
  const m = sys?.magnet;
  if (!m) return null;
  return { fitted: m.fitted, hung: !!m.disc, on: m.on, super: m.superT > 0, cable: Math.round(m.cable * 10) / 10, held: m.held.length, loadKg: Math.round(m.loadMass), watching: m.dropsLive, ...m.stats };
});

registerCodex({
  id: 'Y08', title: 'Helicopter magnet', category: 'Vehicles', feature: NAME, icon: '🧲',
  pitch: 'Pick up cars, trucks and wrecks with a chopper magnet, then drop them from a kilometre up.',
  controls: {
    pc: 'in any helicopter: M magnet on / off (OFF drops the load) · hold M 1.5 s = SUPERMAGNET (everything metal within 25 m clumps into one ball) · V / T winch down / up · or pick Magnet in the weapon wheel (FIRE / hold ALT)',
    pad: 'pick Magnet (WHEEL): FIRE on / off · hold ALT 1.5 s = SUPERMAGNET · D-pad → / ↑ winch down / up',
    phone: '🧲 MAGNET chip: tap on / off, hold = SUPERMAGNET · WINCH ▼ / ▲ buttons · or Magnet in the weapon list (FIRE / hold ALT)',
  },
  actions: ['magnet.toggle', 'magnet.down', 'magnet.up'],
  tryIt: 'teleport city.downtown; fleet spawn bus ahead 20; magnet heli; wait 3; magnet grab nearest; wait 1; magnet up 600',
});

registerGodItem({
  id: 'magnet.chopper', tab: 'world', section: 'Helicopters', label: 'Magnet chopper (fly a heli with a winch magnet)', icon: '🧲', feature: NAME, kind: 'button',
  onPress: () => void sys?.ctx.commands.run('magnet heli'),
  command: 'magnet heli',
});
registerGodItem({
  id: 'magnet.super', tab: 'chaos', section: 'Helicopters', label: 'SUPERMAGNET (clump every car within 25 m)', icon: '⚡', feature: NAME, kind: 'button',
  onPress: () => void sys?.ctx.commands.run('magnet super'),
  command: 'magnet super',
});
registerGodItem({
  id: 'magnet.drop', tab: 'chaos', section: 'Helicopters', label: 'Magnet: drop everything', icon: '⬇', feature: NAME, kind: 'button',
  onPress: () => void sys?.ctx.commands.run('magnet off'),
  command: 'magnet off',
});
