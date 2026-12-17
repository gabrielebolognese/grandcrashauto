import * as THREE from 'three';
import { decodeShareCode } from '../../vehicle/customization/shareCode';
import type { Plant } from './Plant';
import type { GigaSystem } from './GigaSystem';

export const GIGA_DOC = [
  'giga go [city|nearest|<id>] · arrive on the entry road, facing the glowing entry plate and the hall',
  'giga here · a town-size plant (no silo) right in front of you',
  'giga build [surprise|order|franken|<fleet id>] · put your car on the line: the 40 s ride, it comes out as something else',
  'giga order <share code>|<fleet id>|clear · set the LINE ORDER (what every build makes; the garage\'s Factory order sets it too)',
  'giga haywire [on|off] · the robots grab, weld (Frankencars), throw and spray anything in reach; presses stamp',
  'giga silo open|ram|fall · open = 80 cars roll out · ram = your car at 200 km/h into the tower · fall = it pours now',
  'giga booth [1-3] · blow a paint booth (coral / mint / lilac fireball, the glass roof lifts) · giga control · smash the control room',
  'giga franken [n|<id,id,…>|drive|recent [i]] · spawn Frankencars ahead / drive one / respawn a saved one',
  'giga skip · fast-forward the ride · giga restore · rebuild everything · giga status',
].join('\n');

function pick(sys: GigaSystem, word: string | undefined): Plant | null {
  const f = sys.focus;
  if (!word || word === 'nearest') {
    let best: Plant | null = null, bd = Infinity;
    for (const p of sys.list) {
      p.sync(sys.ctx);
      const d = f ? p.position.distanceToSquared(f) : 0;
      if (d < bd) {
        bd = d;
        best = p;
      }
    }
    return best;
  }
  if (word === 'city') return sys.list.find((p) => p.size === 'city') ?? null;
  const n = Number(word);
  if (Number.isFinite(n)) return sys.byId(n);
  return sys.list.find((p) => p.name.toLowerCase().includes(word.toLowerCase())) ?? null;
}

const _v = new THREE.Vector3();

export function gigaCommand(sys: GigaSystem, args: string[]): string {
  if (args[0] === 'giga' || args[0] === 'gigafactory') args = args.slice(1);
  const sub = (args[0] ?? 'status').toLowerCase();
  const ctx = sys.ctx;
  switch (sub) {
    case 'status':
    case 'list':
    case 'stats': {
      sys.ensureCity();
      if (!sys.list.length) return 'no gigafactory yet (the city plant is surveyed once you drive)';
      const f = sys.focus;
      const lines = sys.list.map((p) => {
        p.sync(ctx);
        const d = f ? Math.round(p.position.distanceTo(f)) : 0;
        return `#${p.id} ${p.name} (${p.size}): ${d} m, ${p.built ? `built${sys.isHaywire(p) ? ', HAYWIRE' : ''}, silo ${sys.line.siloCount(p)} cars` : 'not loaded'}`;
      });
      const s = sys.stats;
      lines.push(`builds ${s.builds} · haywires ${s.haywires} · welds ${s.welds} · thrown ${s.thrown} · stamped ${s.stamped} · poured ${s.poured} · order: ${sys.order ? (sys.order.defId ?? 'garage build') : 'surprise'}`);
      return lines.join('\n');
    }
    case 'go': {
      sys.ensureCity();
      const p = pick(sys, args[1] ?? 'city');
      if (!p) return 'error: no gigafactory found (giga status)';
      sys.prepare(p);
      const L = p.layout;
      const u = L.plate.u - 45, v = L.plate.v;
      const ax = p.ax + u * p.c + v * p.s, az = p.az - u * p.s + v * p.c;
      const heading = (Math.atan2(p.c, p.s) * 180) / Math.PI;
      const r = ctx.commands.exec(`teleport at ${ax.toFixed(1)} ${az.toFixed(1)} heading ${heading.toFixed(0)}`);
      return r.startsWith('error') ? r : `at ${p.name}: the glowing entry plate is straight ahead — drive onto it`;
    }
    case 'here': {
      const f = sys.focus;
      if (!f) return 'error: no player';
      const st = ctx.vehicle.state;
      const fwd = ctx.vehicle.active ? _v.set(st.forward.x, 0, st.forward.z).normalize() : _v.set(0, 0, 1);
      const yaw = Math.atan2(fwd.x, fwd.z) - Math.PI / 2; // the line runs away from you
      const id = sys.addSite({ position: new THREE.Vector3(f.x + fwd.x * 175, 0, f.z + fwd.z * 175), yaw, size: 'town', seed: (Math.random() * 1e9) >>> 0 });
      return `a plant (#${id}) rises 175 m ahead: its entry plate faces you`;
    }
    case 'build': {
      const w = (args[1] ?? '').toLowerCase();
      if (!w) return sys.build();
      if (w === 'surprise') return sys.build(null);
      if (w === 'order') return sys.build(sys.order);
      if (w === 'franken' || w === 'frankencar') {
        const id = sys.frankens.random();
        return id ? sys.build({ defId: id }) : 'error: no fleet';
      }
      const def = ctx.fleet?.def(w);
      if (!def) return `error: unknown vehicle "${w}" (fleet list)`;
      return sys.build({ defId: def.id });
    }
    case 'order': {
      const w = args[1];
      if (!w || w === 'clear' || w === 'surprise') {
        sys.order = null;
        return 'LINE ORDER cleared: every build is a surprise';
      }
      const def = ctx.fleet?.def(w);
      if (def) {
        sys.order = { defId: def.id };
        return `LINE ORDER: ${def.brand} ${def.name}`;
      }
      const b = decodeShareCode(args.slice(1).join(' '));
      if (!b) return 'error: not a share code or a fleet id';
      sys.order = { build: b };
      return `LINE ORDER: a ${b.model} in ${b.paint.color}`;
    }
    case 'haywire': {
      const w = (args[1] ?? 'on').toLowerCase();
      return sys.haywire(w !== 'off');
    }
    case 'silo': {
      const w = (args[1] ?? 'open').toLowerCase();
      if (w === 'open') return sys.openSilo();
      const p = sys.builtNear();
      if (!p || !p.layout.silo || p.dist > 450) return 'error: no plant with a silo nearby (giga go city)';
      if (w === 'fall' || w === 'topple' || w === 'pour') {
        p.toWorld(p.layout.silo.u - 20, 5, p.layout.silo.v - 20, _v);
        sys.breaks.siloFall(p, _v.clone());
        return 'the silo is going over';
      }
      if (w === 'ram') {
        if (ctx.game.mode !== 'car' || !ctx.vehicle.active) return 'error: drive a car first';
        const S = p.layout.silo;
        // 150 m out on the yard side, aimed at the tower, 200 km/h
        const u0 = S.u - 150, v0 = S.v + 6;
        p.toWorld(u0, 0.2, v0, _v);
        const yaw = p.worldYaw(Math.atan2(S.v - v0, S.u - u0));
        ctx.vehicle.reset({ position: { x: _v.x, y: _v.y + 0.3, z: _v.z }, yaw });
        const b = ctx.vehicle.chassis;
        const sp = 200 / 3.6;
        if (b) b.setLinvel({ x: Math.sin(yaw) * sp, y: 0, z: Math.cos(yaw) * sp }, true);
        return 'ramming the car silo at 200 km/h (3 s)';
      }
      return 'error: giga silo open|ram|fall';
    }
    case 'booth': {
      const p = sys.builtNear();
      if (!p) return 'error: no gigafactory loaded nearby';
      const i = Math.max(0, Math.min(p.layout.booths.length - 1, (Number(args[1]) || 1) - 1));
      const b = p.layout.booths[i];
      if (!b) return 'error: no booth';
      p.toWorld(b.u, 4, 0, _v);
      ctx.damage?.apply({ position: _v.clone(), radius: 4, impulse: 60, damage: 9999, kind: 'explosion', source: 'agent' });
      return `the ${b.name} booth goes up`;
    }
    case 'control': {
      const p = sys.builtNear();
      if (!p) return 'error: no gigafactory loaded nearby';
      const K = p.layout.control;
      p.toWorld(K.u, K.y + 1.5, K.v, _v);
      ctx.damage?.apply({ position: _v.clone(), radius: 3, impulse: 30, damage: 9999, kind: 'explosion', source: 'agent' });
      return 'the control room is smashed: HAYWIRE';
    }
    case 'franken':
    case 'frankencar': {
      const w = (args[1] ?? '1').toLowerCase();
      if (w === 'drive') {
        const id = sys.frankens.latest() ?? sys.frankens.random();
        if (!id) return 'error: no fleet';
        sys.frankens.pending = id;
        const ctl = ctx.control as { becomeNow?(id: string): string };
        return ctl.becomeNow?.('gigafactory.frankencar') ?? 'error: no control';
      }
      if (w === 'recent') {
        const i = Math.max(0, (Number(args[2]) || 1) - 1);
        const id = sys.frankens.fromRecent(i);
        if (!id) return `error: no recent Frankencar #${i + 1} (${sys.frankens.recent.length} saved)`;
        sys.frankens.pending = id;
        const ctl = ctx.control as { becomeNow?(id: string): string };
        ctl.becomeNow?.('gigafactory.frankencar');
        return `driving ${ctx.fleet?.def(id)?.name ?? id}`;
      }
      if (w.includes(',') || (ctx.fleet?.def(w) && !Number.isFinite(Number(w)))) {
        const id = sys.frankencar(w.split(','));
        return id ? `${ctx.fleet?.def(id)?.name ?? id} spawned ahead` : 'error: no fleet';
      }
      const n = Math.max(1, Math.min(6, Number(w) || 1));
      const names: string[] = [];
      for (let k = 0; k < n; k++) {
        const id = sys.frankencar();
        if (id) names.push(ctx.fleet?.def(id)?.name ?? id);
      }
      return names.length ? `spawned ${names.join(', ')}` : 'error: no fleet';
    }
    case 'skip':
      return sys.ride.skip();
    case 'restore':
    case 'reset':
      sys.restore();
      return 'every gigafactory rebuilt: line running, arms calm, booths, presses, roof and silo back';
    default:
      return `error: unknown giga command "${sub}"\n${GIGA_DOC}`;
  }
}
