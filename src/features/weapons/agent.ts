import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { missileSystem } from './compat';
import { weaponDef, weaponDefs } from './registry';
import type { HostKind, TargetKind, WeaponTarget } from './types';
import type { Weapons } from './Weapons';
import { registerAgentCommand, registerAgentState } from '../../game/registry';

const HOSTS: HostKind[] = ['car', 'truck', 'plane', 'jet', 'heli', 'ship', 'foot', 'hero', 'turret', 'ai'];
const KINDS: Record<string, TargetKind> = {
  plane: 'plane', planes: 'plane', jet: 'plane', car: 'car', cars: 'car', vehicle: 'car', truck: 'truck', building: 'building',
  buildings: 'building', tower: 'building', heli: 'heli', ship: 'ship', boat: 'ship', person: 'person', people: 'person',
  animal: 'animal', cow: 'animal', prop: 'prop', structure: 'structure', creature: 'creature',
};

const _t = new THREE.Vector3();
/** Words → weapon ids (the first one the current host can use wins). */
const ALIAS: Record<string, string[]> = {
  missile: ['aam', 'homing'], missiles: ['aam', 'homing'], heatseeker: ['aam', 'homing'], seeker: ['aam', 'homing'],
  rockets: ['rocketPod', 'rocket'], pod: ['rocketPod'], pods: ['rocketPod'], cluster: ['clusterBomb'], guided: ['guidedBomb'],
  gun: ['cannon', 'mg'], guns: ['cannon', 'mg'],
};

/** An id, an alias or a prefix: `weapon cannon` in a jet = that jet's own cannon (the loadout first, then every def). */
function findWeaponId(w: Weapons, word: string): string | undefined {
  const host = w.loadout?.host;
  for (const cand of ALIAS[word] ?? [word]) {
    const lo = cand.toLowerCase();
    const ok = (d: { id: string; hosts: readonly string[] }) => !host || d.hosts.includes(host);
    const exact = weaponDefs().find((d) => d.id.toLowerCase() === lo);
    if (exact && ok(exact)) return exact.id;
    const own = w.loadout?.slots.find((s) => s.def.id.toLowerCase().startsWith(lo));
    if (own) return own.def.id;
    const any = weaponDefs().find((d) => d.id.toLowerCase().startsWith(lo) && ok(d));
    if (any) return any.id;
    if (exact) return exact.id;
  }
  return undefined;
}
const f1 = (n: number) => (Math.round(n * 10) / 10).toString();

/** Video-maker commands: weapon · trigger · aim · loadout (+ gca.json().features.weapons). */
export function registerWeaponCommands(w: Weapons): void {
  const describe = () => {
    const d = w.current, s = w.slot;
    if (!d || !s) return 'no weapon (this controllable has no loadout)';
    return `${d.id} · ${d.name} · mag ${s.ammo}/${d.mag}${s.reloadT > 0 ? ' (reloading)' : ''}`;
  };

  registerAgentCommand('weapon', (args) => {
    const a = (args[0] ?? '').toLowerCase();
    if (!a) return describe();
    if (a === 'list') {
      const L = w.loadout;
      if (!L) return `weapons: ${weaponDefs().map((d) => d.id).join(', ')} (no armed controllable right now)`;
      return `${L.host}: ${L.slots.map((s, i) => `${i === L.current ? '▶' : ''}${s.def.id} (${s.def.name})`).join(', ')}`;
    }
    const id = a === 'next' || a === 'prev' ? a : findWeaponId(w, a);
    if (!id) return `error: unknown weapon "${a}" — ${weaponDefs().map((d) => d.id).join(', ')}`;
    if (!w.loadout) return 'error: nothing armed right now (car, plane or on foot)';
    if (!w.select(id)) return `error: ${a} is not available for ${w.loadout.host}`;
    w.switchT = 0; // commands switch instantly (films)
    return describe();
  }, 'weapon [list | <id> | next | prev] — pick a weapon (mg, rocket, minigun, homing, grenadeLauncher, stickyBomb, laser, bomb; X03: twinMg (car hood pair), minigun (on foot), heliGun; X04: c4, timedBomb, mine; jets: cannon, aam, rocketPod, clusterBomb, guidedBomb — a prefix or missile / rockets / cluster / guided works too)', { feature: 'weapons' });

  registerAgentCommand('trigger', (args) => {
    const a = (args[0] ?? '').toLowerCase();
    if (!w.loadout) return 'error: nothing armed right now';
    if (a === 'off' || a === 'release' || a === 'stop') {
      w.agentFireT = w.agentAltT = 0;
      w.agentTaps = 0;
      w.trigger(false, false);
      return 'trigger released';
    }
    if (a === 'tap' || a === '') {
      const n = Math.max(1, Math.min(20, Math.round(Number(args[1]) || 1)));
      w.agentTaps += n;
      return `${n} shot${n > 1 ? 's' : ''} · ${describe()}`;
    }
    if (a === 'alt') {
      const s = Number(args[1]);
      const secs = Number.isFinite(s) && s > 0 ? Math.min(30, s) : 1;
      w.agentAltT = secs;
      return `alt held ${f1(secs)} s (${w.current?.alt ?? 'none'})`;
    }
    if (a === 'both' || a === 'all') {
      const s = Number(args[1]);
      const secs = Number.isFinite(s) && s > 0 ? Math.min(30, s) : 1.3;
      w.agentFireT = w.agentAltT = secs;
      return `fire + alt held ${f1(secs)} s (everything at once after 1 s)`;
    }
    const s = Number(a);
    if (!Number.isFinite(s) || s <= 0) return 'error: trigger <seconds> | tap [n] | alt <seconds> | both <seconds> | off';
    w.agentFireT = Math.min(60, s);
    return `fire held ${f1(w.agentFireT)} s · ${describe()}`;
  }, 'trigger <s> | tap [n] | alt <s> | both <s> | off — hold FIRE / ALT for the current weapon', { feature: 'weapons' });

  registerAgentCommand('aim', (args, _raw, ctx) => {
    const a = (args[0] ?? '').toLowerCase();
    if (!a || a === 'off' || a === 'free' || a === 'stop') {
      w.aimAt(null);
      return 'aim: back to the player';
    }
    const host = w.host;
    const from = host ? host.object.getWorldPosition(new THREE.Vector3()) : ctx.engine.camera.position.clone();
    if (a.startsWith('#')) {
      const id = parseInt(a.slice(1), 10);
      const list = w.targets(from, 30000, []);
      const t = list.find((x) => x.skyId === id);
      if (!t) return `error: no sky plane #${id} — see "traffic"`;
      const partWord = args[1];
      if (partWord) {
        // P03: one part of it (aim #12 engine2): the shots (and the jet gunsight's lead) go to that part
        const sp = missileSystem(ctx)?.traffic.byId(id);
        const names = sp ? sp.visual.parts.map((p) => p.name) : [];
        const pw = partWord.toLowerCase();
        const name = names.find((n) => n.toLowerCase() === pw) ?? names.find((n) => n.toLowerCase().startsWith(pw));
        const info = sp && name ? sp.visual.partByName[name] : null;
        if (!sp || !info) return `error: no part "${partWord}" on #${id} — parts: ${names.join(', ')}`;
        const pt: WeaponTarget = {
          key: `sky:${id}:${info.name}`, kind: 'plane', label: `${t.label} · ${info.name}`, pos: new THREE.Vector3(), vel: new THREE.Vector3(),
          radius: Math.max(1.5, Math.min(6, info.halfExtents.length())), heat: t.heat, stealth: t.stealth, skyId: id,
          alive: () => t.alive() && !!info.object.parent,
        };
        pt.refresh = () => {
          const par = info.object.parent;
          if (par) pt.pos.copy(info.boxCenter).applyMatrix4(par.matrixWorld);
          const q = missileSystem(ctx)?.traffic.byId(id);
          if (q) pt.vel.copy(q.vel);
        };
        pt.refresh();
        w.aimAt(pt);
        return `aim: ${pt.label} #${id} (${f1(pt.pos.distanceTo(from) / 1000)} km)`;
      }
      w.aimAt(t);
      return `aim: ${t.label} #${id} (${f1(t.pos.distanceTo(from) / 1000)} km)`;
    }
    if (a === 'nearest' || KINDS[a]) {
      const kindWord = a === 'nearest' ? (args[1] ?? 'car').toLowerCase() : a;
      const kind = KINDS[kindWord];
      if (!kind) return `error: aim nearest plane|car|building|ship|person|animal`;
      const t = nearest(w, ctx, from, kind);
      if (!t) return `error: no ${kindWord} in range`;
      w.aimAt(t);
      return `aim: ${t.label} at ${f1(t.pos.distanceTo(from))} m`;
    }
    const nums = args.map(Number);
    if (nums.length >= 3 && nums.slice(0, 3).every(Number.isFinite)) {
      const o = ctx.origin.offset;
      const p = new THREE.Vector3(nums[0] - o.x, nums[1], nums[2] - o.z);
      w.aimAt(p);
      return `aim: point (${nums[0]}, ${nums[1]}, ${nums[2]}) at ${f1(p.distanceTo(from))} m`;
    }
    if (nums.length >= 2 && nums.slice(0, 2).every(Number.isFinite)) {
      const o = ctx.origin.offset;
      const x = nums[0] - o.x, z = nums[1] - o.z;
      const p = new THREE.Vector3(x, ctx.world.groundHeightAt(x, z) + 1, z);
      w.aimAt(p);
      return `aim: ground at (${nums[0]}, ${nums[1]}), ${f1(p.distanceTo(from))} m`;
    }
    return 'error: aim nearest plane|car|building · aim #<sky id> · aim X Y Z (absolute) · aim off';
  }, 'aim nearest plane|car|building | #<sky id> [part] | X Y Z | off — point every mount at a target (agent aim override); a part of a sky plane (aim #12 engine2, wingL3, fin…): jet cannons lead it', { feature: 'weapons' });

  registerAgentCommand('loadout', (args) => {
    const host = (args[0] ?? '').toLowerCase() as HostKind;
    if (!host) {
      const L = w.loadout;
      return L ? `${L.host}: ${L.slots.map((s) => s.def.id).join(',')}` : 'no armed controllable';
    }
    if (!HOSTS.includes(host)) return `error: host one of ${HOSTS.join(', ')}`;
    const ids = (args.slice(1).join(',') || '').split(/[,\s]+/).filter(Boolean);
    if (!ids.length) {
      const L = w.loadoutFor(host);
      return `${host}: ${L.slots.map((s) => s.def.id).join(',')}`;
    }
    const bad = ids.filter((id) => !weaponDef(id));
    if (bad.length) return `error: unknown ${bad.join(', ')}`;
    w.setLoadout(host, ids);
    return `${host}: ${w.loadoutFor(host).slots.map((s) => s.def.id).join(',')}`;
  }, 'loadout <host> <id,id,…> — set the weapons of car | plane | foot | jet | heli | ship | hero | truck (loadout <host> = show)', { feature: 'weapons' });

  registerAgentState('weapons', () => ({
    host: w.host?.kind ?? null,
    current: w.current?.id ?? null,
    live: w.live,
    ammo: w.slot?.ammo ?? null,
    mag: w.current?.mag ?? null,
    reloading: (w.slot?.reloadT ?? 0) > 0,
    overheated: w.overheatT > 0,
    lock: w.lock.target ? { target: w.lock.target.label, kind: w.lock.target.kind, locked: w.lock.locked, progress: Math.round(w.lock.progress * 100) / 100 } : null,
    aim: w.override ? 'override' : (w.current?.aim ?? w.host?.aim ?? null),
    loadout: w.loadout?.slots.map((s) => s.def.id) ?? [],
    shots: w.shots,
    hits: w.hits,
  }));
}

function nearest(w: Weapons, ctx: GameContext, from: THREE.Vector3, kind: TargetKind): WeaponTarget | null {
  const radius = kind === 'plane' ? 30000 : kind === 'building' ? 1500 : 3000;
  const list = w.targets(from, radius, []);
  const fwd = w.host ? new THREE.Vector3(0, 0, 1).applyQuaternion(w.host.object.getWorldQuaternion(new THREE.Quaternion())) : null;
  let best: WeaponTarget | null = null;
  let bd = Infinity;
  for (const t of list) {
    if (t.kind !== kind || !t.alive() || t.key === 'player') continue;
    if (kind === 'plane') {
      const ms = missileSystem(ctx);
      const p = t.skyId !== undefined ? ms?.traffic.planes.find((x) => x.id === t.skyId) : null;
      if (p?.hit) continue;
    }
    let d = t.pos.distanceToSquared(from);
    if (d < 25) continue;
    // prefer what is in front of the host (films: "the car ahead")
    if (fwd && kind !== 'plane' && _t.copy(t.pos).sub(from).dot(fwd) < 0) d *= 9;
    if (d < bd) {
      bd = d;
      best = t;
    }
  }
  return best;
}
