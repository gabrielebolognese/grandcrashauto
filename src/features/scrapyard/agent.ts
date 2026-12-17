import type { Site } from './Site';
import type { YardSystem } from './YardSystem';

export const YARD_DOC = [
  'yard go [city|nearest|<id>] · arrive outside the west gate, facing down the main aisle (the canyon of car towers)',
  'yard topple [all|aisle|N] · bring the towers down (every column / the canyon along the aisle / N random columns)',
  'yard crush · put your car on the crusher bed and press it: 3 strokes → the CUBE car (R = your car back)',
  'yard shred [on|off|jam] · toggle the shredder · jam = drop a bus + a heavy truck in: it stalls, overloads and EXPLODES',
  'yard feed <fleet id> [x N] · drop vehicles into the shredder hopper from 20 m (yard feed bus x 3)',
  'yard tyres · light the tyre mountain (black smoke column, minutes of fire)',
  'yard drums · cook off the fuel drum row (it chains)',
  'yard crane · take the yard\'s magnet crane (A/D slew, W/S trolley, V/T winch, M magnet, Shift supermagnet, F out)',
  'yard list · the yards and their state',
].join('\n');

function pick(sys: YardSystem, word: string | undefined): Site | null {
  const f = sys.focus;
  if (!word || word === 'nearest') {
    let best: Site | null = null, bd = Infinity;
    for (const s of sys.list) {
      s.sync(sys.ctx);
      const d = f ? s.position.distanceToSquared(f) : 0;
      if (d < bd) {
        bd = d;
        best = s;
      }
    }
    return best;
  }
  if (word === 'city') return sys.list.find((s) => s.size === 'city') ?? null;
  const n = Number(word);
  if (Number.isFinite(n)) return sys.byId(n);
  return sys.list.find((s) => s.name.toLowerCase().includes(word.toLowerCase())) ?? null;
}

/** The built yard nearest the player. */
function builtNear(sys: YardSystem): Site | null {
  const f = sys.focus;
  let best: Site | null = null, bd = Infinity;
  for (const s of sys.list) {
    if (!s.built) continue;
    const d = f ? s.position.distanceToSquared(f) : 0;
    if (d < bd) {
      bd = d;
      best = s;
    }
  }
  return best;
}

export function yardCommand(sys: YardSystem, args: string[], _raw: string): string {
  if (args[0] === 'yard' || args[0] === 'scrapyard') args = args.slice(1);
  const sub = (args[0] ?? 'list').toLowerCase();
  const ctx = sys.ctx;
  switch (sub) {
    case 'list':
    case 'status':
    case 'stats': {
      sys.ensureCity();
      if (!sys.list.length) return 'no scrapyards yet (the city yard is surveyed once you drive)';
      const f = sys.focus;
      const lines = sys.list.map((s) => {
        s.sync(ctx);
        const d = f ? Math.round(s.position.distanceTo(f)) : 0;
        return `#${s.id} ${s.name}: ${d} m, ${s.built ? `built, ${s.cols.filter((c) => c.n > 0).length}/${s.cols.length} towers standing` : 'not loaded'}`;
      });
      const st = sys.stateJson();
      lines.push(`physical slabs ${st.physical}, crushed ${st.crushed}, shredded ${st.shredded}, jams ${st.jammed}`);
      return lines.join('\n');
    }
    case 'go': {
      sys.ensureCity();
      const s = pick(sys, args[1] ?? 'city');
      if (!s) return 'error: no scrapyard found (yard list)';
      const u = -s.W / 2 - 30;
      const ax = s.ax + u * s.c, az = s.az - u * s.s;
      const heading = (Math.atan2(s.c, s.s) * 180) / Math.PI;
      const r = ctx.commands.exec(`teleport at ${ax.toFixed(1)} ${az.toFixed(1)} heading ${heading.toFixed(0)}`);
      return r.startsWith('error') ? r : `at ${s.name}: the main aisle is straight ahead (west gate)`;
    }
    case 'topple': {
      const s = builtNear(sys);
      if (!s) return 'error: no scrapyard loaded nearby (yard go, then wait 2)';
      const w = args[1] ?? 'aisle';
      let n = 0;
      if (w === 'all') n = sys.topple(s.id);
      else if (w === 'aisle' || w === 'canyon') {
        for (let i = 0; i < s.cols.length; i++) if (Math.abs(s.cols[i].v) < 9 && sys.toppleCol(s, i)) n++;
      } else {
        const k = Math.max(1, Math.min(40, Number(w) || 3));
        const idx = s.cols.map((_c, i) => i).filter((i) => s.cols[i].n > 0);
        for (let j = 0; j < k && idx.length; j++) {
          const i = idx.splice(Math.floor(Math.random() * idx.length), 1)[0];
          if (sys.toppleCol(s, i)) n++;
        }
      }
      return `${n} tower(s) coming down at ${s.name}`;
    }
    case 'crush':
      return sys.crush();
    case 'shred': {
      const w = args[1] ?? 'on';
      if (w === 'jam') return sys.shredder.jamNow();
      sys.shred(w !== 'off');
      return `shredders ${w === 'off' ? 'off' : 'on'}`;
    }
    case 'feed': {
      let def = (args[1] ?? 'sedan').replace(/^fleet\./, '');
      const xi = args.indexOf('x');
      const n = xi > 0 ? Math.max(1, Math.min(8, Number(args[xi + 1]) || 1)) : 1;
      if (def === 'x') def = 'sedan';
      return sys.shredder.feed(def, n);
    }
    case 'tyres':
    case 'tires':
    case 'fire': {
      const s = builtNear(sys);
      if (!s) return 'error: no scrapyard loaded nearby (yard go, then wait 2)';
      return sys.extras.ignite(s) ? `the tyre mountain at ${s.name} is burning` : 'it is already burning';
    }
    case 'crane': {
      const s = builtNear(sys);
      if (!s) return 'error: no scrapyard loaded nearby (yard go, then wait 2)';
      sys.crane.prefer = s;
      void ctx.control.become('scrapyard.crane');
      return `in the magnet crane at ${s.name}: A/D slew, W/S trolley, V/T winch, M magnet`;
    }
    case 'drums': {
      const s = builtNear(sys);
      if (!s) return 'error: no scrapyard loaded nearby';
      return sys.extras.cookOff(s);
    }
    default:
      return `error: unknown yard command "${sub}"\n${YARD_DOC}`;
  }
}
