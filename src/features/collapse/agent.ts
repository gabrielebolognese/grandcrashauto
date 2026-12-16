import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { CityDamage } from '../citydamage/CityDamage';
import type { LotRec } from '../citydamage/lots';
import { focusPose, groundAt } from '../damage/agent';
import { forceTopple, halfAlong } from './buildingTopple';
import type { Bridges } from './Bridges';
import type { Chimneys } from './Chimneys';
import type { Collapse } from './Collapse';
import { S_INTACT, type Structure } from './Structure';

export const COLLAPSE_DOC =
  'collapse topple tallest|nearest|ahead|<lotId> [toward nearest | dir DEG | away | at me] [floor N] · a city building: the charge blows out that side of floor N (default 2) and the tower topples that way (default: onto its nearest neighbour, which may fall on: DOMINO) · ' +
  'collapse spawn chimney [ahead 80] [h 120] · a 120 m brick chimney (blast or ram its base: it topples away from you) · ' +
  'collapse spawn column [1000] [ahead 300] [stand] · a 1 km concrete test column that topples at once (stand = it waits) · ' +
  'collapse spawn bridge [ahead 70] [spans 5] [span 36] [h 16] [cars 4] · a viaduct across your view with parked cars on it · collapse topple bridge [pier N] · blow a pier (default the middle one): both spans on it swing down, cars and all · ' +
  'collapse topple chimney|column|#<id> [dir DEG | toward nearest | away | at me] [segment N] · cut a structure at that segment and fell it (DEG: 0 = north, 90 = east; default: to the right of your view) · ' +
  'collapse break <id> <segment> · destroy one segment (support solve) · collapse list · collapse stats → registered, falling, toppled, domino · collapse restore';

/** `collapse …` agent command. args = words after "collapse" (lowercased). */
export function runCollapseCommand(ctx: GameContext, sys: Collapse, chim: Chimneys | null, args: string[], bridges: Bridges | null = null): string {
  const w = args;
  const sub = w[0] ?? 'stats';
  const num = (key: string, d: number): number => {
    const i = w.indexOf(key);
    if (i < 0) return d;
    const n = parseFloat(w[i + 1] ?? '');
    return Number.isFinite(n) ? n : d;
  };
  const pos = new THREE.Vector3();
  const fwd = new THREE.Vector3();
  focusPose(ctx, pos, fwd);
  const o = ctx.origin.offset;
  const ahead = (d: number): THREE.Vector3 => {
    const p = pos.clone().addScaledVector(fwd, d);
    p.y = groundAt(ctx, p.x, pos.y, p.z);
    return p;
  };
  const label = (st: Structure): string => {
    let off = 0;
    for (let i = 0; i < st.n; i++) if (st.state[i] !== S_INTACT) off++;
    const d = Math.hypot(st.hc.x - pos.x, st.hc.z - pos.z);
    return `#${st.id} ${st.name} (${st.spec.kind}, ${Math.round(st.topY - st.baseY)} m, ${st.n} segments${off ? `, ${off} down` : ''}, ${Math.round(d)} m away)`;
  };
  const pick = (q: string | undefined): Structure | null => {
    const list = sys.structs;
    if (!list.length) return null;
    if (!q || q === 'nearest' || q === 'near' || q === 'it' || q === 'chimney' || q === 'column' || q === 'tallest') {
      let best: Structure | null = null, bs = Infinity;
      for (const st of list) {
        if (q === 'chimney' && st.name !== 'chimney') continue;
        if (q === 'column' && !st.name.startsWith('column')) continue;
        const d = Math.hypot(st.hc.x - pos.x, st.hc.z - pos.z);
        const s = q === 'tallest' ? -(st.topY - st.baseY) + d * 0.01 : d;
        if (s < bs) {
          bs = s;
          best = st;
        }
      }
      return best;
    }
    const id = parseInt(q.replace('#', ''), 10);
    return Number.isFinite(id) ? sys.byIdOf(id) : null;
  };
  const dirFrom = (st: Structure, out: THREE.Vector3): THREE.Vector3 => {
    const di = w.indexOf('dir');
    if (di >= 0 && Number.isFinite(parseFloat(w[di + 1] ?? ''))) {
      // compass: 0 = north (-Z), 90 = east (+X)
      const a = (parseFloat(w[di + 1]) * Math.PI) / 180;
      return out.set(Math.sin(a), 0, -Math.cos(a));
    }
    const ti = w.indexOf('toward');
    if (ti >= 0) {
      // toward the nearest other structure (or away from you)
      let best: Structure | null = null, bd = Infinity;
      for (const s of sys.structs) {
        if (s === st) continue;
        const d = Math.hypot(s.hc.x - st.hc.x, s.hc.z - st.hc.z);
        if (d < bd) {
          bd = d;
          best = s;
        }
      }
      if (best) return out.set(best.hc.x - st.hc.x, 0, best.hc.z - st.hc.z).normalize();
    }
    if (w.includes('away')) return out.set(st.hc.x - pos.x, 0, st.hc.z - pos.z).normalize();
    if (w.includes('at') || w.includes('me')) return out.set(pos.x - st.hc.x, 0, pos.z - st.hc.z).normalize();
    return sys.sideOfView(out);
  };
  switch (sub) {
    case 'stats':
    case 'state': {
      const s = sys.stats;
      const cs = ctx.cityDamage?.stats;
      return `registered ${s.registered}, falling ${s.falling}, toppled ${s.toppled}, domino ${s.domino}, rigid ${s.rigid}, landed ${s.landed}${cs ? ` · city collapsed ${cs.collapsed}, live ${cs.live}` : ''}`;
    }
    case 'list': {
      if (!sys.structs.length) return 'no structures registered (collapse spawn chimney ahead 80)';
      const all = [...sys.structs].sort((a, b) => Math.hypot(a.hc.x - pos.x, a.hc.z - pos.z) - Math.hypot(b.hc.x - pos.x, b.hc.z - pos.z));
      return all.slice(0, 10).map(label).join(' · ');
    }
    case 'restore':
    case 'repair':
    case 'reset': {
      if (ctx.damage) ctx.damage.restoreAll();
      else for (const st of sys.structs) st.restore();
      return 'structures restored';
    }
    case 'spawn': {
      const what = w[1] ?? 'chimney';
      if (what === 'bridge' || what === 'viaduct') {
        if (!bridges) return 'error: bridges not ready';
        const at = ahead(num('ahead', 70));
        const axis = new THREE.Vector3(-fwd.z, 0, fwd.x);
        const b = bridges.spawn(at, axis, num('spans', 5), num('span', 36), num('h', 16), num('cars', 4));
        if (!b) return 'error: no room for a bridge';
        return `bridge #${b.st.id}: ${b.nPier} piers, ${b.nDeck} deck pieces at (${Math.round(at.x + o.x)}, ${Math.round(at.z + o.z)}) across your view · collapse topple bridge`;
      }
      if (!chim) return 'error: demo structures not ready';
      if (what === 'column' || what === 'pillar' || what === 'test') {
        const hNum = parseFloat(w[2] ?? '');
        const H = Math.max(100, Math.min(5000, Number.isFinite(hNum) ? hNum : num('h', 1000)));
        const at = ahead(num('ahead', Math.max(200, H * 0.3)));
        const c = chim.spawn(at, 'column', H);
        if (!c) return 'error: no room for a column';
        if (!w.includes('stand')) {
          // the test fall: to the right of your view, from 4° with a nudge
          const d = sys.sideOfView(new THREE.Vector3());
          c.st.topple?.(d, { segment: 0, omega0: 0.03 });
        }
        return `column #${c.st.id} ${Math.round(H)} m at (${Math.round(at.x + o.x)}, ${Math.round(at.z + o.z)})${w.includes('stand') ? ' standing' : ' toppling to the right of your view'}`;
      }
      const at = ahead(num('ahead', 80));
      const H = num('h', num('height', 120));
      const c = chim.spawn(at, 'chimney', H);
      if (!c) return 'error: no room for a chimney';
      return `chimney #${c.st.id} ${Math.round(H)} m at (${Math.round(at.x + o.x)}, ${Math.round(at.z + o.z)}): blast or ram its base`;
    }
    case 'topple':
    case 'fell':
    case 'drop': {
      const q = w[1];
      if (q === 'bridge' || q === 'viaduct') {
        const br = bridges?.nearest(pos);
        if (!br || !br.nPier) return 'error: no bridge (collapse spawn bridge ahead 70)';
        const pi = w.indexOf('pier');
        const pn = pi >= 0 && Number.isFinite(parseFloat(w[pi + 1] ?? '')) ? Math.round(parseFloat(w[pi + 1])) - 1 : Math.floor(br.nPier / 2);
        const seg = br.nDeck + Math.max(0, Math.min(br.nPier - 1, pn));
        if (!br.st.alive(seg)) return `pier ${pn + 1} of bridge #${br.st.id} is already gone`;
        // the charge on the pier (visual), then the pier goes
        const fxA = ctx.fx as unknown as { blast?: (o: Record<string, unknown>) => unknown; explosion: (p: THREE.Vector3, s: number) => void };
        const bp = new THREE.Vector3(br.st.rx[seg], br.st.ry[seg] - br.st.hy[seg] * 0.4, br.st.rz[seg]);
        try {
          if (typeof fxA.blast === 'function') fxA.blast.call(ctx.fx, { position: bp, radius: 7, impulse: 8, damage: false, source: 'collapse' });
          else fxA.explosion(bp, 2);
        } catch {
          /* fx */
        }
        br.st.breakSegment(seg);
        return `pier ${pn + 1}/${br.nPier} of bridge #${br.st.id} blown: the spans on it swing down`;
      }
      const isStruct = !!q && (q === 'chimney' || q === 'column' || q.startsWith('#') || q === 'structure');
      if (!isStruct && ctx.cityDamage) return toppleLot(ctx, sys, w, pos);
      const st = pick(q === 'structure' ? w[2] : q);
      if (!st) return 'error: collapse topple <id|nearest|chimney|column> [dir DEG | toward nearest | away]';
      const seg = Math.max(0, Math.min(st.n - 1, Math.round(num('segment', 0))));
      const d = dirFrom(st, new THREE.Vector3());
      st.topple?.(d, { segment: seg });
      const deg = Math.round(((Math.atan2(d.x, -d.z) * 180) / Math.PI + 360) % 360);
      return `toppling ${label(st)} from segment ${seg} toward ${deg}°`;
    }
    case 'break':
    case 'cut': {
      const st = pick(w[1]);
      if (!st) return 'error: collapse break <id> <segment>';
      const seg = Math.max(0, Math.min(st.n - 1, Math.round(parseFloat(w[2] ?? '0') || 0)));
      st.breakSegment(seg);
      return `segment ${seg} of ${label(st)} destroyed`;
    }
    case 'state-of':
    case 'segments': {
      const st = pick(w[1]);
      if (!st) return 'error: collapse segments <id>';
      const ch = ['intact', 'broken', 'falling', 'landed', 'doomed'];
      let s = '';
      for (let i = 0; i < st.n; i++) s += `${i}:${ch[st.state[i]] ?? '?'} `;
      return `${label(st)} · ${s.trim()}`;
    }
    default:
      return `error: unknown "collapse ${sub}". ${COLLAPSE_DOC}`;
  }
}

const _cut = new THREE.Vector3();

/** `collapse topple <building> …`: blow out one side of floor N and fell the tower that way (D02 + D03). */
function toppleLot(ctx: GameContext, sys: Collapse, w: string[], pos: THREE.Vector3): string {
  const cd = ctx.cityDamage as unknown as CityDamage | undefined;
  if (!cd || typeof cd.lots !== 'function') return 'error: destructible cities not ready';
  const o = ctx.origin.offset;
  const fx0 = pos.x + o.x, fz0 = pos.z + o.z;
  const lots = cd.lots();
  const dist = (l: LotRec) => Math.hypot(l.ax - fx0, l.az - fz0);
  const q = w[1] ?? 'tallest';
  let lot: LotRec | null = null;
  if (q === 'tallest' || q === 'tall' || q === 'tower') {
    let g: LotRec | null = null;
    for (const l of lots) {
      if (l.ruined || l.live?.collapsing) continue;
      if (!g || l.top > g.top) g = l;
      if (dist(l) < 1500 && (!lot || l.top > lot.top)) lot = l;
    }
    lot = lot ?? g;
  } else if (q === 'ahead' || q === 'view' || q === 'front') {
    const cam = ctx.engine.camera;
    const dir = cam.getWorldDirection(new THREE.Vector3());
    const hl = Math.hypot(dir.x, dir.z) || 1;
    const vx = dir.x / hl, vz = dir.z / hl;
    const cx = cam.position.x + o.x, cz = cam.position.z + o.z;
    let bs = Infinity;
    for (const l of lots) {
      if (l.ruined || l.top < 15) continue;
      const dx = l.ax - cx, dz = l.az - cz;
      const d = Math.hypot(dx, dz);
      if (d < 25 || d > 600) continue;
      const c = (dx * vx + dz * vz) / d;
      if (c < 0.8) continue;
      const sc = Math.acos(Math.min(1, c)) + d / 700;
      if (sc < bs) {
        bs = sc;
        lot = l;
      }
    }
  } else if (q === 'nearest' || q === 'near') {
    let bd = Infinity;
    for (const l of lots) {
      if (l.ruined || l.top < 20) continue;
      const d = dist(l);
      if (d < bd) {
        bd = d;
        lot = l;
      }
    }
  } else {
    const id = parseInt(q, 10);
    const si = w.indexOf('set');
    if (Number.isFinite(id)) lot = cd.lotOf(si >= 0 ? w[si + 1] ?? 'city' : 'city', id);
  }
  if (!lot) return 'error: no building found (collapse topple tallest|nearest|ahead|<lotId>; city list shows ids)';
  // direction
  const d = new THREE.Vector3();
  let onto: LotRec | null = null;
  const di = w.indexOf('dir');
  if (di >= 0 && Number.isFinite(parseFloat(w[di + 1] ?? ''))) {
    const a = (parseFloat(w[di + 1]) * Math.PI) / 180;
    d.set(Math.sin(a), 0, -Math.cos(a));
  } else if (w.includes('away')) d.set(lot.ax - fx0, 0, lot.az - fz0);
  else if (w.includes('me') || w.includes('at')) d.set(fx0 - lot.ax, 0, fz0 - lot.az);
  else {
    // toward the nearest real neighbour (default): the domino setup
    let bd = Infinity;
    for (const l of lots) {
      if (l === lot || l.ruined || l.top < 12) continue;
      const dd = Math.hypot(l.ax - lot.ax, l.az - lot.az);
      if (dd < 4 || dd > Math.max(60, lot.top * 1.1)) continue;
      // prefer tall neighbours a little
      const sc = dd - Math.min(20, l.top * 0.15);
      if (sc < bd) {
        bd = sc;
        onto = l;
      }
    }
    if (onto) d.set(onto.ax - lot.ax, 0, onto.az - lot.az);
    else sys.sideOfView(d);
  }
  if (d.lengthSq() < 1e-6) d.set(1, 0, 0);
  d.normalize();
  const floor = (() => {
    const fi = w.indexOf('floor');
    const n = fi >= 0 ? parseFloat(w[fi + 1] ?? '') : NaN;
    return Number.isFinite(n) ? Math.max(1, Math.round(n)) : 2;
  })();
  const k = Math.max(0, Math.min(lot.nSlabs - 1, lot.slabAt(lot.floorMid(floor))));
  forceTopple(sys, lot, d.x, d.z);
  if (!cd.activateLot(lot)) return `error: #${lot.id} could not go live (budget)`;
  const b = lot.live;
  if (!b) return 'error: activation failed';
  if (b.collapsing) return `#${lot.id} is already coming down`;
  const cut = b.cutSide(k, d.x, d.z);
  cd.collapse(lot.set.name, lot.id, k);
  // the charges going off on that side
  const ha = halfAlong(lot, d.x, d.z);
  _cut.set(lot.ax - o.x + d.x * (ha + 0.5), lot.y + lot.floorMid(floor), lot.az - o.z + d.z * (ha + 0.5));
  const fx = ctx.fx as unknown as { blast?: (o: Record<string, unknown>) => unknown; explosion: (p: THREE.Vector3, s: number) => void };
  try {
    if (typeof fx.blast === 'function') fx.blast.call(ctx.fx, { position: _cut, radius: 9, impulse: 9, damage: false, source: 'collapse' });
    else fx.explosion(_cut, 2.5);
  } catch {
    /* fx */
  }
  const deg = Math.round(((Math.atan2(d.x, -d.z) * 180) / Math.PI + 360) % 360);
  const toppling = !!lot.live?.toppling;
  return `${toppling ? 'toppling' : 'collapsing (it pancaked: too short or wide to tip)'} ${lot.set.name} #${lot.id} (${Math.round(lot.top)} m) toward ${deg}°${onto ? ` onto #${onto.id} (${Math.round(onto.top)} m)` : ''} · floor ${floor} cut (${cut} chunks)`;
}
