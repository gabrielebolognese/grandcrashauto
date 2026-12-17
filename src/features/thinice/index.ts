/**
 * T6-N05 · Thin Ice: freeze any lake or sea bay; weight × speed (with the flexural-wave peak at √(g·depth)) and
 * blasts put stress into the sheet, cracks race across it with whale-song booms, tiles break into buoyant floes that
 * tilt and dump cars into black water; the player car going through gets the under-ice camera. Cold-biome lakes
 * (arctic / alpine) and snowstorms freeze by themselves. Ice roads with fuel-tanker convoys, fishing huts, skaters.
 * Slot postVehicle (after the fleet / trucks / damage cores).
 */
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerBookmarkPart, registerCodex, registerGodItem, registerPlace, registerSpawnable, type PlaceDef } from '../../game/registry';
import { ICE } from './config';
import { ICE_DOC, IceSystem, type IThinIce } from './IceSystem';

declare module '../../game/features' {
  interface FeatureMap {
    thinice: IThinIce;
  }
}

let sys: IceSystem | null = null;

registerFeature({
  name: 'thinice',
  ids: ['T6-N05'],
  slot: 'postVehicle',
  order: 8,
  create(ctx) {
    sys = new IceSystem(ctx);
    ctx.ui.addButton({
      id: 'thinice.freeze', slot: 'context', label: 'FREEZE', icon: '❄️', modes: ['car', 'foot'], priority: 1, touchOnly: true,
      visible: () => !!sys && sys.freezeVisible(),
      onPress: () => sys?.freezeNow(),
    });
    return sys;
  },
});

registerAgentCommand('ice', (_a, raw) => (sys ? sys.command(raw) : 'error: thin ice not ready'), ICE_DOC, { feature: 'thinice', aliases: ['thinice'] });
registerAgentState('thinice', () => sys?.stateJson() ?? null);
registerBookmarkPart('thinice', () => sys?.bookmark() ?? '');

registerPlace(() => {
  if (!sys) return [];
  const out: PlaceDef[] = [];
  for (const s of sys.list) {
    if (!s.ready || s.thawing) continue;
    const r = s.road;
    let ax = s.seedAbs.x;
    let az = s.seedAbs.z;
    let heading = 0;
    if (r) {
      const dx = r.bx - r.ax;
      const dz = r.bz - r.az;
      const L = Math.max(1, Math.sqrt(dx * dx + dz * dz));
      ax = r.ax + (dx / L) * 20;
      az = r.az + (dz / L) * 20;
      heading = 180 - (Math.atan2(dx, dz) * 180) / Math.PI;
    }
    out.push({
      id: `thinice.${s.id}`, name: r ? `Ice road (${s.name})` : `${s.name} (ice)`, icon: '🧊', category: 'site', feature: 'thinice',
      ax, az, ay: s.top + 1.2, arrive: { heading },
      blurb: `${s.n} tiles of ${s.thickness} m ice: drive it, crack it, fall through it`,
    });
    const rk = sys.rinkOf(s.id);
    if (rk) {
      // beside the boards (the side away from the benches), looking across the rink
      const vx = Math.sin(rk.theta);
      const vz = Math.cos(rk.theta);
      const px = rk.cx - vx * 30;
      const pz = rk.cz - vz * 30;
      out.push({
        id: `thinice.rink.${s.id}`, name: `Hockey rink (${s.name})`, icon: '🏒', category: 'site', feature: 'thinice',
        ax: px, az: pz, ay: s.top + 1.2, arrive: { heading: 180 - (Math.atan2(vx, vz) * 180) / Math.PI },
        blurb: 'boards, goals, floodlights and a 3-on-3 game on the ice: crash the party',
      });
    }
  }
  return out;
});

registerSpawnable({
  id: 'thinice.pond', name: 'Frozen pond (120 m, hockey rink)', icon: '🧊', group: 'Props', feature: 'thinice', footprint: 95, cost: { bodies: 0, draws: 4 },
  spawn: (at, ctx) => {
    if (!sys) return null;
    const o = ctx.origin.offset;
    const R = 60;
    const fx = Math.sin(at.yaw);
    const fz = Math.cos(at.yaw);
    // the snow berm runs ~35 m beyond the ice: stand clear of it
    const cx = at.position.x + fx * (R + 42);
    const cz = at.position.z + fz * (R + 42);
    let top = -Infinity;
    let low = Infinity;
    for (let i = 0; i < 9; i++) {
      const a = (i / 8) * Math.PI * 2;
      const rr = i === 8 ? 0 : R;
      let h = at.position.y;
      try {
        h = ctx.terrain ? ctx.terrain.heightAt(cx + Math.cos(a) * rr, cz + Math.sin(a) * rr) : h;
      } catch {
        /* keep */
      }
      top = Math.max(top, h);
      low = Math.min(low, h);
    }
    const level = top + ICE.pondDepth;
    const r = sys.freeze(cx + o.x, cz + o.z, ICE.thickness, { pond: { radius: R, level, ground: low }, name: 'Ice pond', uniform: true });
    if (r.startsWith('error')) return null;
    const id = () => sys?.list.find((s) => s.pond && s.spec.ax === cx + o.x)?.id ?? -1;
    return {
      get alive() {
        return id() >= 0;
      },
      get position() {
        return null;
      },
      despawn: () => {
        const i = id();
        if (i >= 0) sys?.thaw(i);
      },
    };
  },
});

const THICK = [
  { value: '0.15', label: 'Eggshell 0.15 m' },
  { value: '0.5', label: 'Normal 0.5 m' },
  { value: '1.2', label: 'Truck road 1.2 m' },
  { value: '3', label: 'Jumbo runway 3 m' },
];

registerGodItem({
  id: 'thinice.freeze', tab: 'world', section: 'Thin Ice', label: 'Freeze the nearest lake', icon: '❄️', feature: 'thinice', kind: 'button',
  onPress: () => sys?.command('freeze nearest'), command: 'ice freeze nearest',
});
registerGodItem({
  id: 'thinice.thickness', tab: 'world', section: 'Thin Ice', label: 'Ice thickness', icon: '🧊', feature: 'thinice', kind: 'choice', options: THICK,
  get: () => String(sys?.thicknessWanted ?? ICE.thickness),
  set: (v) => sys?.setThickness(Number(v)),
  command: 'ice thickness 0.5',
});
registerGodItem({
  id: 'thinice.thaw', tab: 'world', section: 'Thin Ice', label: 'Thaw', icon: '💧', feature: 'thinice', kind: 'button',
  onPress: () => sys?.thaw('all'), command: 'ice thaw all',
});
registerGodItem({
  id: 'thinice.convoy', tab: 'world', section: 'Thin Ice', label: 'Ice road convoy', icon: '🚛', feature: 'thinice', kind: 'button',
  onPress: () => {
    if (!sys) return;
    const r = sys.convoy();
    sys.ctxToast(r);
  },
  command: 'ice convoy',
});
registerGodItem({
  id: 'thinice.crack', tab: 'world', section: 'Thin Ice', label: 'Crack it all', icon: '💥', feature: 'thinice', kind: 'button',
  onPress: () => sys?.crackAll(), command: 'ice crack all',
});
registerGodItem({
  id: 'thinice.go', tab: 'world', section: 'Thin Ice', label: 'Go to the ice road', icon: '🧊', feature: 'thinice', kind: 'button',
  onPress: () => {
    if (!sys) return;
    sys.ctxToast(sys.command('go'));
  },
  command: 'ice go',
});

registerGodItem({
  id: 'thinice.rink', tab: 'world', section: 'Thin Ice', label: 'Go to the hockey rink', icon: '🏒', feature: 'thinice', kind: 'button',
  onPress: () => {
    if (!sys) return;
    sys.ctxToast(sys.command('rink go'));
  },
  command: 'ice rink go',
});
registerGodItem({
  id: 'thinice.ridge', tab: 'world', section: 'Thin Ice', label: 'Pressure ridge around me', icon: '🏔️', feature: 'thinice', kind: 'button',
  onPress: () => {
    if (!sys) return;
    sys.ctxToast(sys.command('ridge here 45'));
  },
  command: 'ice ridge here 45',
});

registerCodex({
  id: 'T6-N05',
  title: 'Thin Ice',
  pitch: 'Freeze any lake and drive on it. Weight and speed crack it; blasts shatter it into floes and pile pressure ridges; a hockey game waits on the ice.',
  category: 'World',
  feature: 'thinice',
  controls: {
    pc: 'Drive on it like any road, only slipperier (handbrake = 360° spins). Heavy and fast is dangerous: ~60 km/h on shallow ice makes the flexural wave that cracks it. X on the ice blows a hole. Tab ▸ World ▸ Thin Ice: freeze, thickness, thaw, convoy, crack it all, go to the hockey rink, pressure ridge around me.',
    pad: 'Drive normally. GOD ▸ World ▸ Thin Ice (freeze, thickness, thaw, convoy, crack it all, hockey rink, pressure ridge).',
    phone: 'Stop near a lake or the sea: the FREEZE ❄️ button appears for 8 s. ☰ GOD ▸ World ▸ Thin Ice for the rest.',
  },
  actions: [],
  tryIt: 'ice rink go; wait 4; ice rink go; wait 3; gas 6',
});
