/**
 * T5-N12 · Zenith (feature `zenith`, slot postVehicle order 15, `ctx.features.zenith`): a 1.2 km supertall on its
 * own plaza east of downtown Lake City (CityGen reserves ZENITH_CELLS). Three glass lobes round a core, 8 setbacks,
 * a 180 m needle; a glass car elevator to a café deck (560 m) and the top deck (1 020 m: ramp at the lake, glass
 * floor); a 900 t damper ball you can cut loose; sway with wind and blasts; topple (bending arc across the city) or
 * implosion; a window cradle playable; at night the facade is a 1.2 km LED screen with a ticker of your chaos.
 * Files: gen.ts (pure model) · geo.ts · facade.ts · Sway.ts · Damper.ts · Fall.ts · Elevator.ts · Cradle.ts ·
 * Zenith.ts · config.ts.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import {
  registerAgentCommand, registerAgentState, registerAimProvider, registerCodex, registerGodItem, registerPlace, registerPlayable,
  registerSpawnable, registerTargetProvider, type PlaceDef, type SpawnHandle,
} from '../../game/registry';
import { ZEN } from './config';
import { CAFE, H_ROOF, LIFT, MOD_H, N_BODY, homeSite } from './gen';
import { Zenith } from './Zenith';
import * as LY from '../../world/gen/layout';

const NAME = 'zenith';

declare module '../../core/events' {
  interface GameEvents {
    /** The tower is built (boot). */
    'zenith.built': { name: string };
    /** A damper cable snapped (cut = how many so far). */
    'zenith.cable': { cut: number };
    /** The damper ball: dropping | out | bounce | landed | lake. */
    'zenith.damper': { state: string };
    /** The falling ball crushed an atrium / office floor. */
    'zenith.floor': { floor: number };
    /** Topple / implode / joint / land / done. */
    'zenith.fall': { kind: string; module: number; why: string };
    /** The car elevator set off. */
    'zenith.lift': { dir: 'up' | 'down'; to: number };
    /** A car left the top-deck ramp (m/s). */
    'zenith.launch': { speed: number };
  }
}

/** Public API (ctx.features.zenith). */
export interface ZenithApi {
  readonly built: boolean;
  /** Roof sway (m). */
  readonly swayM: number;
  cutDamper(n?: number): number;
  topple(dir?: number, module?: number): string;
  implode(): string;
  reset(): void;
}

declare module '../../game/features' {
  interface FeatureMap {
    zenith: ZenithApi;
  }
}

let sys: Zenith | null = null;
let gctx: GameContext | null = null;

const toast = (ctx: GameContext, text: string, ms = 2200): void => {
  ctx.events.emit('toast', { text, ms });
};

/** On the tower: a deck, the cab, or high up close to it. */
function onTower(s: Zenith): boolean {
  if (s.lift.riding) return true;
  return s.dist < 75 && s.focusT.y > 25;
}

function onDeck(s: Zenith): boolean {
  const y = s.focusT.y;
  return s.dist < 75 && (Math.abs(y - H_ROOF) < 8 || Math.abs(y - LIFT.lower) < 8);
}

registerFeature({
  name: NAME,
  ids: ['T5-N12'],
  slot: 'postVehicle',
  order: 15,
  create(ctx) {
    gctx = ctx;
    const s = new Zenith(ctx);
    sys = s;
    ctx.features.zenith = {
      get built() {
        return s.built;
      },
      get swayM() {
        return s.sway.amp;
      },
      cutDamper: (n = 8) => s.damper.cutSome(n, 0.25),
      topple: (dir = Math.PI, module = 7) => s.fall.topple(module, dir, 'api'),
      implode: () => s.fall.implode(),
      reset: () => s.reset(),
    };
    const driving = () => ctx.game.state === 'driving' && s.built;
    // context: elevator (highest), cut the damper, fly me to Zenith (lowest: other features win the slot)
    const lift = ctx.ui.addButton({
      id: 'zenith.lift', slot: 'context', label: '⬆ ELEVATOR', icon: '🛗', modes: 'all', priority: 7,
      visible: () => {
        if (!driving() || s.lift.broken) return false;
        const L = s.lift;
        const show = (L.riding && !L.moving) || (L.riding && L.moving && L.target === 2 && L.y < LIFT.lower - 40 && !L.stopDeck) || (!L.riding && L.near >= 0 && L.near !== L.at);
        if (show) lift.setLabel(L.moving ? '⏸ STOP 560 m' : L.riding ? (L.at === 2 ? '⬇ ELEVATOR' : '⬆ ELEVATOR') : 'CALL ELEVATOR');
        return show;
      },
      onPress: () => {
        const L = s.lift;
        if (!L.riding && L.near >= 0) L.pending = -1;
        toast(ctx, L.go(), 1800);
      },
    });
    ctx.ui.addButton({
      id: 'zenith.cutd', slot: 'context', label: '⛓ CUT DAMPER', icon: '⛓', modes: 'all', priority: 6,
      visible: () => {
        if (!driving() || s.damper.state !== 'hung' || !s.standing) return false;
        if (onDeck(s)) return true;
        const dy = s.focusT.y - 940;
        return s.dist * s.dist + dy * dy < 400 * 400;
      },
      onPress: () => toast(ctx, damperCmd(s, 8), 2600),
    });
    // HUD: ↔ SWAY 6.8 m while it moves (or the damper is gone), within 3 km
    const chip = ctx.ui.addButton({
      id: 'zenith.sway', slot: 'chip', label: 'SWAY', icon: '↔', modes: 'all', priority: 3,
      visible: () => {
        if (!driving() || s.dist > 3000 || !s.standing) return false;
        const a = s.sway.amp;
        const show = a > 1 || s.damper.state !== 'hung' || s.stormT > 0;
        if (show) chip.setLabel(`SWAY ${a.toFixed(1)} m${s.damper.state !== 'hung' ? ' · NO DAMPER' : ''}`);
        return show;
      },
    });
    ctx.ui.addButton({
      id: 'zenith.go', slot: 'context', label: '🏙 ZENITH', icon: '🏙', modes: 'all', priority: 1,
      visible: () => driving() && s.standing && s.dist < ZEN.buttonRange && s.dist > 160 && !onTower(s),
      onPress: () => void ctx.commands.exec('zenith go top'),
    });
    return s;
  },
});

registerPlayable({
  id: 'zenith.cradle', name: 'Window cradle (Zenith)', icon: '🪟', group: 'Other', mode: 'cradle', feature: NAME,
  get: () => {
    if (!sys) throw new Error('zenith not created');
    return sys.cradle.playable();
  },
});

// ─────────────────────────────── commands ───────────────────────────────

function damperCmd(s: Zenith, n: number): string {
  if (!s.built) return 'error: Zenith is not built yet';
  if (s.damper.state !== 'hung') return `error: the damper is already ${s.damper.state} (zenith reset)`;
  const before = s.damper.cut;
  const did = s.damper.cutSome(n, 0.25);
  return before + did >= ZEN.damper.dropAt
    ? `⛓ cutting ${did} cable${did === 1 ? '' : 's'} (0.25 s apart): the 900 t damper drops through the atrium, breaks out at ~640 m, bounces down the setbacks and rolls for the lake · the tower starts to resonate`
    : `⛓ ${did} cable${did === 1 ? '' : 's'} cut (${s.damper.cut}/8): the ball swings wider · ${ZEN.damper.dropAt} cut = it falls`;
}

function dirOf(word: string | undefined): number | null {
  if (!word || word === 'downtown' || word === 'west' || word === 'city') return Math.PI;
  if (word === 'lake' || word === 'south' || word === 'sea') return Math.PI / 2;
  if (word === 'north') return -Math.PI / 2;
  if (word === 'east') return 0;
  const d = parseFloat(word);
  if (!Number.isFinite(d)) return null;
  // compass heading (0 = north, 90 = east) → atan2(z, x)
  const h = (d * Math.PI) / 180;
  return Math.atan2(-Math.cos(h), Math.sin(h));
}

const DOC =
  'zenith [go top|deck|plaza|lake | sway <m> | storm | damper | cut <n> | topple [downtown|lake|north|east|<heading°>] [floor N] | implode | elevator [top|deck|street] | cradle | reset | info] · ' +
  'Zenith: a 1 200 m supertall on its plaza east of downtown Lake City (three glass lobes, 8 setbacks, a 180 m needle with a red beacon) · ' +
  'go top = on the 1 020 m top deck facing the ramp (gas: it launches you at the lake) · go deck = the 560 m café deck · go plaza / lake = street level / the beach looking up · ' +
  'sway N = set the roof sway (m) · storm = 60 s of 30 m/s gusts on the tower only (with the damper it holds ~2–4 m; without, it resonates and sheds glass) · ' +
  'damper = cut all 8 cables: the 900 t gold ball drops through the atrium floors, punches out at ~640 m, bounces down the setbacks, craters the plaza and rolls down the street into the lake · cut N = cut N cables (each lets it swing wider; 5 = it falls) · ' +
  'topple = the hinge (default floor 70) goes in a fireball, the top bends into an arc and falls across the city module by module, the needle spears in last (≈ 12 s) · implode = pancakes into its own footprint · ' +
  'elevator = the glass car lift (≈ 45 s to the top; stop on it for 1 s does the same) · cradle = become the window-cleaning cradle (W/S up-down, A/D along, X smash, G cut a rope) · reset = rebuilt, damper re-hung, glass back';

registerAgentCommand(
  NAME,
  (args, _raw, ctx) => {
    const s = sys;
    if (!s) return 'error: the zenith feature is not running';
    const sub = args[0] ?? 'info';
    if (sub === 'go' || sub === 'tp') {
      const where = args[1] ?? 'top';
      const id = where === 'deck' || where === 'cafe' || where === 'lower' ? 'zenith-deck' : where === 'plaza' || where === 'base' ? 'zenith-plaza' : where === 'lake' || where === 'beach' ? 'zenith-lake' : 'zenith-top';
      const r = ctx.commands.exec(`teleport ${id}`);
      return r.startsWith('error') ? r : `${r} · ${id === 'zenith-top' ? 'top deck, 1 020 m: the ramp ahead points at the lake (gas)' : id === 'zenith-deck' ? '560 m café deck, the elevator behind you' : id === 'zenith-plaza' ? 'the plaza: the elevator canopy ahead' : 'the beach: Zenith across the city'}`;
    }
    if (!s.built) return 'error: Zenith is not built yet (a second after the start)';
    if (sub === 'sway') {
      const m = parseFloat(args[1] ?? '');
      if (!Number.isFinite(m)) return `sway ${s.sway.amp.toFixed(2)} m (peak ${s.sway.peak.toFixed(2)} m) · zenith sway <m> sets it`;
      s.sway.setAmp(Math.max(0, Math.min(ZEN.sway.max, m)));
      return `↔ Zenith swaying ${m.toFixed(1)} m at the roof${m > ZEN.sway.popAbove ? ' (above 3 m the facade sheds panels)' : ''}`;
    }
    if (sub === 'storm') {
      s.stormT = parseFloat(args[1] ?? '') || 60;
      return `🌪 storm on Zenith: ${Math.round(s.stormT)} s of 30 m/s gusts on the tower only${s.damper.state === 'hung' ? ' (the damper holds it to a few metres: cut it to see the resonance)' : ' (no damper: it resonates and sheds glass)'}`;
    }
    if (sub === 'damper' || sub === 'drop') return damperCmd(s, 8);
    if (sub === 'cut') {
      const n = Math.max(1, Math.min(8, Math.round(parseFloat(args[1] ?? '1')) || 1));
      return damperCmd(s, n);
    }
    if (sub === 'topple' || sub === 'fall') {
      let floor = 70;
      let dw: string | undefined;
      for (let i = 1; i < args.length; i++) {
        if (args[i] === 'floor' && Number.isFinite(parseFloat(args[i + 1] ?? ''))) floor = parseFloat(args[++i]);
        else if (args[i] !== 'toward' && args[i] !== 'towards' && args[i] !== 'to') dw = args[i];
      }
      const d = dirOf(dw);
      if (d === null) return 'error: zenith topple [downtown|lake|north|east|<heading°>] [floor N]';
      const k = Math.max(1, Math.min(N_BODY - 3, Math.floor((floor * 5.1) / MOD_H)));
      return s.fall.topple(k, d, 'command');
    }
    if (sub === 'implode') return s.fall.implode();
    if (sub === 'elevator' || sub === 'lift' || sub === 'ride') {
      const w = args[1];
      const to = w === 'deck' || w === 'cafe' ? 1 : w === 'street' || w === 'down' || w === 'plaza' ? 0 : 2;
      const L = s.lift;
      if (L.broken) return 'error: the elevator is wrecked (zenith reset)';
      if (L.riding) return L.go(to as 0 | 1 | 2);
      L.pending = to as 0 | 1 | 2;
      const r = ctx.commands.exec('teleport zenith-lift');
      return `${r} · 🛗 onto the glass car elevator: it sets off as soon as you stand on it`;
    }
    if (sub === 'cradle') {
      void ctx.control.become('zenith.cradle');
      return '🪟 into the window cradle hanging from the roof · W/S up-down · A/D along the lobe · X smash · G cut a rope';
    }
    if (sub === 'reset' || sub === 'rebuild') {
      s.reset();
      return '♻️ Zenith rebuilt: modules back, glass mask cleared, damper re-hung, sway zero';
    }
    return JSON.stringify(state(s));
  },
  DOC,
  { feature: NAME, aliases: ['supertall'] },
);

function state(s: Zenith): Record<string, unknown> {
  let standing = 0;
  for (let k = 0; k < s.modState.length; k++) if (s.modState[k] === 0) standing++;
  return {
    sway: Math.round(s.sway.amp * 100) / 100,
    damper: { cut: s.damper.cut, state: s.damper.state },
    modules: standing,
    broken: s.broken,
    falling: s.fall.falling,
    fall: s.fall.kind,
    elevator: { y: Math.round(s.lift.y), at: s.lift.at, moving: s.lift.moving, riding: s.lift.riding },
    storm: Math.round(s.stormT),
    dist: Math.round(s.dist),
  };
}

registerAgentState(NAME, () => (sys && sys.built ? state(sys) : null));

// ─────────────────────────────── places / targets / aim ───────────────────────────────
registerPlace(
  Object.assign(
    (): PlaceDef[] => {
      const S = homeSite();
      const y0 = S.y0;
      return [
        { id: 'zenith-top', name: 'Zenith top deck', icon: '🏙', category: 'tower', feature: NAME, ax: S.ax, az: S.az - 30, ay: y0 + H_ROOF + 0.6, blurb: '1 020 m up, the launch ramp ahead points at the lake', arrive: { heading: 180 } },
        { id: 'zenith-deck', name: 'Zenith lower deck', icon: '☕', category: 'tower', feature: NAME, ax: S.ax + CAFE.x0 + 10, az: S.az + 6, ay: y0 + LIFT.lower + 0.6, blurb: 'The 560 m café deck by the glass elevator', arrive: { heading: 90 } },
        { id: 'zenith-lift', name: 'Zenith elevator', icon: '🛗', category: 'tower', feature: NAME, ax: S.ax + LIFT.x, az: S.az, ay: y0 + (sys?.lift.y ?? 0) + 0.6, blurb: 'In the glass car elevator', arrive: { heading: 270 } },
        { id: 'zenith-plaza', name: 'Zenith plaza', icon: '🏙', category: 'city', feature: NAME, ax: LY.X_LINES[9] + 2, az: S.az + 2, blurb: 'The drive-in lift canopy ahead, 1.2 km of glass above', arrive: { heading: 270 } },
        { id: 'zenith-lake', name: 'Zenith from the lake', icon: '🌊', category: 'city', feature: NAME, ax: S.ax - 70, az: LY.Z_LINES[LY.BEACH_LINE] - 4, blurb: 'The beach boulevard: the whole tower across the city', arrive: { heading: 27 } },
      ];
    },
    { feature: NAME },
  ),
);

registerTargetProvider((words, ctx) => {
  const q = words.join(' ').trim().replace(/^the /, '');
  if (!['zenith', 'supertall', 'zenith tower', 'damper', 'tower', 'skyscraper'].includes(q)) return null;
  const S = homeSite();
  if (q === 'tower' || q === 'skyscraper') {
    const f = ctx.control?.active?.focus;
    const o = ctx.origin.offset;
    if (!f || Math.abs(f.x + o.x - S.ax) + Math.abs(f.z + o.z - S.az) > 9000) return null;
  }
  return { x: S.ax, z: S.az, name: q === 'damper' ? 'Zenith damper' : 'Zenith' };
}, NAME);

/** Fly at Zenith: aim at floor 70 (the hinge), the damper band when asked for it via `target damper`. */
registerAimProvider((ax, az) => {
  const S = homeSite();
  const dx = ax - S.ax, dz = az - S.az;
  if (dx * dx + dz * dz > 60 * 60) return null;
  if (sys && !sys.standing) return null;
  return S.y0 + 70 * 5.1;
}, NAME);

// ─────────────────────────────── spawnable / god / codex ───────────────────────────────
registerSpawnable({
  id: 'zenith.ball', name: 'Damper ball (900 t)', icon: '🟡', group: 'Props', feature: NAME, footprint: 18, cost: { bodies: 0, draws: 1 },
  spawn: (at) => {
    const s = sys;
    if (!s || !s.built) return null;
    s.damper.spawnFree(at.position, 300);
    const h: SpawnHandle = {
      get alive() {
        return s.damper.state !== 'gone' && s.damper.state !== 'hung';
      },
      get position() {
        return s.damper.ball ? s.damper.ball.getWorldPosition(new THREE.Vector3()) : null;
      },
      despawn: () => s.damper.reset(),
    };
    return h;
  },
});

const run = (cmd: string) => gctx?.commands.exec(cmd);
registerGodItem({ id: 'zenith.top', tab: 'world', section: 'Zenith', label: 'Zenith top deck (ramp)', icon: '🏙', feature: NAME, kind: 'button', onPress: () => run('zenith go top'), command: 'zenith go top' });
registerGodItem({ id: 'zenith.lift', tab: 'world', section: 'Zenith', label: 'Ride the car elevator', icon: '🛗', feature: NAME, kind: 'button', onPress: () => run('zenith elevator'), command: 'zenith elevator' });
registerGodItem({ id: 'zenith.cradle', tab: 'world', section: 'Zenith', label: 'Window cradle', icon: '🪟', feature: NAME, kind: 'button', onPress: () => run('zenith cradle'), command: 'zenith cradle' });
registerGodItem({ id: 'zenith.reset', tab: 'world', section: 'Zenith', label: 'Rebuild Zenith', icon: '♻️', feature: NAME, kind: 'button', onPress: () => run('zenith reset'), command: 'zenith reset' });
registerGodItem({ id: 'zenith.damper', tab: 'world', section: 'Destruction', label: 'Cut the damper', icon: '⛓', feature: NAME, kind: 'button', hold: 0.4, onPress: () => run('zenith damper'), command: 'zenith damper' });
registerGodItem({ id: 'zenith.topple', tab: 'world', section: 'Destruction', label: 'Topple Zenith (toward downtown)', icon: '🏙', feature: NAME, kind: 'button', hold: 0.5, onPress: () => run('zenith topple downtown'), command: 'zenith topple downtown' });
registerGodItem({ id: 'zenith.toppleLake', tab: 'world', section: 'Destruction', label: 'Topple Zenith (toward the lake)', icon: '🌊', feature: NAME, kind: 'button', hold: 0.5, onPress: () => run('zenith topple lake'), command: 'zenith topple lake' });
registerGodItem({ id: 'zenith.implode', tab: 'world', section: 'Destruction', label: 'Implode Zenith', icon: '💥', feature: NAME, kind: 'button', hold: 0.5, onPress: () => run('zenith implode'), command: 'zenith implode' });
registerGodItem({ id: 'zenith.storm', tab: 'world', section: 'Weather', label: 'Storm on Zenith', icon: '🌪', feature: NAME, kind: 'button', onPress: () => run('zenith storm'), command: 'zenith storm' });

registerCodex({
  id: 'T5-N12', title: 'Zenith', category: 'Places', feature: NAME,
  pitch: 'A 1.2 km supertall over Lake City: drive up its glass elevator, jump off the top, cut its 900-tonne damper ball loose, and watch the whole thing fall across downtown.',
  controls: {
    pc: 'Drive onto the glass elevator by the east canopy and stop (or ⬆ ELEVATOR) · on the 1 020 m deck hold W down the ramp · ⛓ CUT DAMPER / 🏙 ZENITH context prompts · Become → Window cradle: W/S up-down, A/D along, X smash, G cut a rope',
    pad: 'Same: stop on the elevator (or the context prompt) · RT down the ramp · cradle: left stick, Y smash, D-pad ↑ cut a rope',
    phone: 'Stop on the elevator or tap ⬆ ELEVATOR · gas down the ramp · tap ⛓ CUT DAMPER / 🏙 ZENITH · cradle: stick, SMASH, CUT ROPE',
  },
  tryIt: 'zenith go lake; zenith damper',
});

