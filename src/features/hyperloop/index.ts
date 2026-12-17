/**
 * Y09 · Hyperloop tube (T5, feature `hyperloop`, slot postCamera): glass tubes on slender white pylons 30 m above the
 * ground, dead straight for tens of kilometres between wonders (one guaranteed line from Lake City), capsule pods at
 * 1,000 km/h inside. Break a section and the next pod flies out of the gap like a bullet; the depressurisation shatters
 * the tube for 1–2 km both ways (the glass avalanche) and the pods inside brake hard and slam into each other.
 * F at a station (car) boards the next pod; in the pod Space / pad DOWN brake, F eject (or get off at a station),
 * X blows the tube ahead, C cycles cabin / chase / trackside. Commands `hyperloop`, `loop …`, `watch pod N`.
 */
import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import type { ICommands } from '../../game/commands';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerPlayable, registerTargetProvider, type PlaceDef } from '../../game/registry';
import { PodWatchCam } from './cam';
import { LOOP } from './config';
import { HyperloopSystem } from './HyperloopSystem';
import { Rider } from './Rider';
import type { LineRT, Pod } from './track';

const NAME = 'hyperloop';
const _tp = { x: 0, y: 0, z: 0 };
const _q = new THREE.Quaternion();

export interface HyperloopApi {
  readonly sys: HyperloopSystem;
  ride(lineId?: string): string;
  breakAt(rt: LineRT, k: number): boolean;
  reset(): void;
  watch(p: Pod): string;
}

declare module '../../game/features' {
  interface FeatureMap {
    hyperloop: HyperloopApi;
  }
}

let sys: HyperloopSystem | null = null;
let rider: Rider | null = null;
let watchCam: PodWatchCam | null = null;
let gctx: GameContext | null = null;
let cand: { rt: LineRT; i: number; d: number } | null = null;
let candT = 0;
let promptOn = false;

registerFeature({
  name: NAME,
  ids: ['Y09'],
  slot: 'postCamera',
  order: 8,
  create(ctx) {
    gctx = ctx;
    const s = new HyperloopSystem(ctx);
    sys = s;
    const r = new Rider(s);
    rider = r;
    s.riderShake = (k) => r.shake(k);
    watchCam = new PodWatchCam(ctx, s);
    ctx.ui.setMoveStick?.('pod', false);
    ctx.features.hyperloop = {
      sys: s,
      ride: (id) => ride(ctx, id),
      breakAt: (rt, k) => s.breakSection(rt, k, 'command', true),
      reset: () => s.repairAll(),
      watch: (p) => watch(p),
    };
    ctx.ui.addButton({
      id: 'hyperloop.board', slot: 'context', label: 'BOARD', icon: '🚄', modes: ['car'], priority: 4, action: 'interact',
      visible: () => !!cand,
    });
    return {
      name: NAME,
      init: () => {
        s.init();
        // F in a car at a station: board the next pod (chained in front of the other car-F hooks)
        const prev = ctx.carInteract;
        ctx.carInteract = () => boardHere(ctx) || (prev ? prev() : false);
      },
      update: (dt: number) => {
        s.update(dt);
        r.frame(ctx.engine.realDt);
      },
      uiUpdate: (rdt: number) => {
        wrapWatch(ctx);
        if ((candT -= rdt) <= 0) {
          candT = 0.3;
          cand = null;
          if (ctx.game.mode === 'car' && ctx.vehicle.active && ctx.game.state === 'driving') {
            const off = ctx.origin.offset;
            const p = ctx.vehicle.state.position;
            cand = s.stationNear(p.x + off.x, p.z + off.z);
          }
          const want = !!cand;
          if (want !== promptOn) {
            promptOn = want;
            ctx.events.emit('prompt', { id: 'hyperloop.board', show: want, text: want ? `F · board the hyperloop (${cand!.rt.L.stationNames[cand!.i]})` : undefined });
          }
        }
      },
      dispose: () => {
        watchCam?.stop();
        s.dispose();
      },
    };
  },
});

registerPlayable({
  id: 'hyperloop.pod', name: 'Hyperloop pod', icon: '🚄', group: 'Other', mode: 'pod', feature: NAME,
  get: () => {
    if (!rider) throw new Error('hyperloop not created');
    return rider.playable();
  },
});

// ─────────────────────────────── boarding ───────────────────────────────

function boardHere(ctx: GameContext): boolean {
  if (!sys || !rider || ctx.game.mode !== 'car') return false;
  const off = ctx.origin.offset;
  const p = ctx.vehicle.state.position;
  const c = sys.stationNear(p.x + off.x, p.z + off.z);
  if (!c) return false;
  const pod = sys.podAtStation(c.rt, c.i, 4);
  if (!pod) return false;
  rider.pending = pod;
  ctx.ui.fade(() => {
    void ctx.control.become('hyperloop.pod').then((r) => {
      if (r.startsWith('error')) ctx.events.emit('toast', { text: `🚄 ${r}`, ms: 2200 });
    });
  });
  return true;
}

function nearestRt(ctx: GameContext, word?: string): { rt: LineRT; dist: number; s: number } | null {
  if (!sys) return null;
  if (word && word !== 'nearest' && word !== 'near') {
    const rt = sys.lines.get(word) ?? [...sys.lines.values()].find((x) => x.L.id.toLowerCase() === word || x.L.name.toLowerCase().includes(word));
    if (!rt || !rt.ready) return null;
    const f = focusAbs(ctx);
    const ex = rt.L.ax - f.x, ez = rt.L.az - f.z;
    return { rt, dist: Math.sqrt(ex * ex + ez * ez), s: 0 };
  }
  const f = focusAbs(ctx);
  return sys.nearestLine(f.x, f.z);
}

function focusAbs(ctx: GameContext): { x: number; z: number } {
  const fp = ctx.control?.active?.focus ?? ctx.engine.camera.position;
  return { x: fp.x + ctx.origin.offset.x, z: fp.z + ctx.origin.offset.z };
}

function ride(ctx: GameContext, word?: string): string {
  if (!sys || !rider) return 'error: the hyperloop feature is off';
  const n = nearestRt(ctx, word);
  if (!n) return `error: no hyperloop line surveyed yet${sys.lines.size ? ` (lines: ${[...sys.lines.keys()].join(', ')})` : ' (the Lake City line is being surveyed: try again in a few seconds)'}`;
  const L = n.rt.L;
  let bi = 0, bd = Infinity;
  for (let i = 0; i < L.stations.length; i++) {
    const d = Math.abs(L.stations[i] * L.secLen - n.s);
    if (d < bd) {
      bd = d;
      bi = i;
    }
  }
  const pod = sys.podAtStation(n.rt, bi, 2);
  if (!pod) return 'error: no pod in service on that line';
  rider.pending = pod;
  const r = rider;
  ctx.ui.fade(() => {
    void ctx.control.become('hyperloop.pod').then((res) => {
      if (res.startsWith('error')) {
        r.pending = null;
        ctx.events.emit('toast', { text: `🚄 ${res}`, ms: 2200 });
      }
    });
  });
  return `boarding pod ${pod.no} at ${L.stationNames[bi]} (${L.name}, ${Math.round(L.len / 100) / 10} km): departs in 2 s, cruise ${Math.round(LOOP.vmax * 3.6)} km/h · Space brake · F eject · X blow the tube ahead`;
}

function watch(p: Pod): string {
  if (!watchCam) return 'error: the hyperloop feature is off';
  watchCam.start(p);
  return `watching pod ${p.no} of ${p.line.L.name} (${p.mode}, ${Math.round(p.speed * 3.6)} km/h) · C hands the camera back`;
}

// ─────────────────────────────── commands ───────────────────────────────

const DOC =
  'loop break <line|nearest> [ahead of pod N | at km K] · loop ride [nearest|<line>] · loop watch N (= watch pod N) · loop reset · loop lines — ' +
  'Y09 hyperloop: glass tubes 30 m up on white pylons, dead straight 20–60 km between wonders (line "home" from Lake City), 8 pods per line at up to 1,000 km/h. ' +
  'A broken section is a gap: the next pod flies out at speed, skips across the land and ploughs into whatever is there; the break shatters the tube 1–2 km both ways (glass avalanche, stops at stations) and pods inside brake hard and slam. ' +
  'In a pod: Space brake, F eject (station: get off), X blow the tube 600 m ahead, C cabin / chase / trackside.';

function podLine(p: Pod): string {
  const L = p.line.L;
  const km = Math.round((p.free ? 0 : p.s) / 100) / 10;
  const st = p.free ? `${p.mode === 'fly' ? 'escaped, flying' : p.mode === 'slide' ? 'escaped, ploughing' : p.mode === 'wreck' ? 'escaped, wrecked' : 'escaped, sunk'} ${Math.round(p.flown)} m from the tube` : `${p.mode} at km ${km} → ${p.d > 0 ? L.endB : L.endA}`;
  return `pod ${p.no}${p.rider ? ' (you)' : ''}: ${st} · ${Math.round(p.speed)} m/s${p.escaped ? ' · escaped' : ''}`;
}

function status(ctx: GameContext, word?: string): string {
  if (!sys) return 'error: the hyperloop feature is off';
  const n = nearestRt(ctx, word);
  if (!n) return `no hyperloop line surveyed yet (${sys.lines.size} lines known) · the Lake City line appears a few seconds after start`;
  const rt = n.rt, L = rt.L;
  const broken: number[] = [];
  let sh = 0;
  for (let k = 0; k < L.n; k++) {
    if (rt.sec[k] === 2) broken.push(k);
    else if (rt.sec[k] === 1) sh++;
  }
  return [
    `${L.id} · ${L.name} · ${Math.round(L.len / 100) / 10} km · ${Math.round(n.dist)} m from you · A ${Math.round(L.ax)} ${Math.round(L.az)} → B ${Math.round(L.bx)} ${Math.round(L.bz)} (absolute)`,
    `stations: ${L.stationNames.map((s, i) => `${s} (km ${Math.round((L.stations[i] * L.secLen) / 100) / 10})`).join(', ')}`,
    ...rt.pods.map(podLine),
    `broken sections: ${broken.length ? broken.slice(0, 20).join(', ') + (broken.length > 20 ? '…' : '') : 'none'} · shattered: ${sh}${rt.cascades.length ? ' · glass avalanche running' : ''}`,
  ].join('\n');
}

function loopCmd(args: string[], _raw: string, ctx: GameContext): string {
  if (!sys) return 'error: the hyperloop feature is off';
  const a0 = args[0] ?? 'status';
  if (a0 === 'status' || a0 === 'info') return status(ctx, args[1]);
  if (a0 === 'lines' || a0 === 'list') {
    if (!sys.lines.size) return 'no lines surveyed yet';
    const f = focusAbs(ctx);
    return [...sys.lines.values()]
      .map((rt) => `${rt.L.id}: ${rt.L.name} · ${Math.round(rt.L.len / 1000)} km · A ${Math.round((Math.sqrt((rt.L.ax - f.x) ** 2 + (rt.L.az - f.z) ** 2)) / 100) / 10} km away${rt.ready ? '' : ' (surveying)'}`)
      .join('\n');
  }
  if (a0 === 'reset' || a0 === 'repair') {
    sys.repairAll();
    return 'every hyperloop line repaired, pods back in service';
  }
  if (a0 === 'ride' || a0 === 'board') return ride(ctx, args[1]);
  if (a0 === 'watch' || a0 === 'cam') {
    const n = nearestRt(ctx);
    if (!n) return 'error: no hyperloop line surveyed yet';
    const p = sys.pod(n.rt, parseInt(args[1] ?? '1', 10) || 1);
    return p ? watch(p) : 'error: no such pod (1–8)';
  }
  if (a0 === 'break' || a0 === 'blow' || a0 === 'smash') {
    const words = args.slice(1);
    let lineWord: string | undefined;
    if (words.length && words[0] !== 'ahead' && words[0] !== 'at') lineWord = words.shift();
    const n = nearestRt(ctx, lineWord);
    if (!n) return 'error: no hyperloop line surveyed yet (or unknown line)';
    const rt = n.rt, L = rt.L;
    const ai = words.indexOf('pod');
    if (words[0] === 'ahead' && ai >= 0) {
      const no = parseInt(words[ai + 1] ?? '1', 10) || 1;
      const p = sys.pod(rt, no);
      if (!p) return 'error: no such pod (1–8)';
      if (p.free) return `error: pod ${no} already left the tube (${podLine(p)})`;
      const r = sys.breakAheadOf(p);
      if (!r) return `error: no breakable section ahead of pod ${no} (station / tunnel / line end)`;
      return `section ${r.k} of ${L.id} blown ${r.dist} m ahead of pod ${no} (${Math.round(p.v * 3.6)} km/h): it leaves the tube in ~${Math.max(1, Math.round(r.dist / Math.max(50, p.v)))} s · watch pod ${no}`;
    }
    let k: number;
    const ki = words.indexOf('km');
    if (words[0] === 'at' && (ki >= 0 || Number.isFinite(parseFloat(words[1])))) {
      const km = parseFloat(words[ki >= 0 ? ki + 1 : 1]);
      if (!Number.isFinite(km)) return `error: at km K · ${DOC}`;
      k = Math.floor((km * 1000) / L.secLen);
    } else {
      k = Math.floor(n.s / L.secLen);
    }
    // the nearest breakable section from there
    for (let d = 0; d < 60; d++) {
      for (const kk of [k + d, k - d]) {
        if (sys.breakable(rt, kk) && rt.sec[kk] !== 2) {
          sys.breakSection(rt, kk, 'command', true);
          return `section ${kk} of ${L.id} (km ${Math.round((kk * L.secLen) / 100) / 10}) blown open: the glass avalanche runs 1–2 km both ways, pods brake`;
        }
      }
    }
    return 'error: no breakable section there (stations and tunnels are not breakable)';
  }
  return `error: unknown loop command · ${DOC}`;
}

registerAgentCommand('loop', loopCmd, DOC, { feature: NAME });
registerAgentCommand(
  NAME,
  (args, _raw, ctx) => status(ctx, args[0]),
  'hyperloop [line] — Y09: the nearest hyperloop line: id, endpoints, stations, every pod (mode, speed, km, escaped, metres flown) and the broken sections. See `loop`.',
  { feature: NAME },
);

/** `watch pod N` (the built-in `watch` is the missiles' spectator): ONE flag-guarded exec wrap, like boulder / chain. */
function wrapWatch(ctx: GameContext): void {
  const cmds = ctx.commands as (ICommands & { __y09?: boolean }) | undefined;
  if (!cmds || cmds.__y09 || typeof cmds.exec !== 'function') return;
  cmds.__y09 = true;
  const orig = cmds.exec.bind(cmds);
  cmds.exec = (raw: string) => {
    const m = /^\s*watch\s+pods?(?:\s+(\d+))?\s*$/i.exec(String(raw ?? ''));
    if (m) return loopCmd(['watch', m[1] ?? '1'], String(raw), ctx);
    return orig(raw);
  };
}

registerTargetProvider((words, ctx) => {
  if (!sys || !words.length) return null;
  const w0 = words[0];
  if (w0 !== 'hyperloop' && w0 !== 'tube' && w0 !== 'pod' && w0 !== 'loop') return null;
  const n = nearestRt(ctx);
  if (!n) return null;
  const s = sys;
  if (w0 === 'pod') {
    const p = s.pod(n.rt, parseInt(words[1] ?? '1', 10) || 1);
    if (!p) return null;
    s.podPose(p, _tp, _q);
    return { x: _tp.x, z: _tp.z, name: `hyperloop pod ${p.no}`, track: () => (s.podPose(p, _tp, _q), { x: _tp.x, y: _tp.y, z: _tp.z }) };
  }
  const L = n.rt.L;
  return { x: L.ax + L.dx * n.s, z: L.az + L.dz * n.s, name: L.name };
}, NAME);

registerAgentState(NAME, (ctx) => {
  if (!sys) return null;
  const n = nearestRt(ctx);
  const st = sys.stats();
  return {
    ...st,
    riding: rider?.pod ? { line: rider.pod.line.L.id, pod: rider.pod.no, mode: rider.pod.mode, speed: Math.round(rider.pod.speed) } : null,
    nearest: n
      ? {
          id: n.rt.L.id,
          name: n.rt.L.name,
          dist: Math.round(n.dist),
          len: Math.round(n.rt.L.len),
          endpoints: [
            [Math.round(n.rt.L.ax), Math.round(n.rt.L.az)],
            [Math.round(n.rt.L.bx), Math.round(n.rt.L.bz)],
          ],
          pods: n.rt.pods.map((p) => ({ no: p.no, mode: p.mode, speed: Math.round(p.speed), km: p.free ? null : Math.round(p.s / 100) / 10, escaped: p.escaped, flown: Math.round(p.flown) })),
          broken: brokenList(n.rt),
          shattered: n.rt.shattered,
        }
      : null,
  };
});

function brokenList(rt: LineRT): number[] {
  const out: number[] = [];
  for (let k = 0; k < rt.sec.length && out.length < 40; k++) if (rt.sec[k] === 2) out.push(k);
  return out;
}

// ─────────────────────────────── places ───────────────────────────────

const placeCache: { t: number; list: PlaceDef[] } = { t: -1e9, list: [] };
registerPlace((ctx: GameContext): PlaceDef[] => {
  if (!sys || !ctx.origin) return [];
  const now = performance.now();
  if (now - placeCache.t < 3000) return placeCache.list;
  const out: PlaceDef[] = [];
  try {
    for (const rt of sys.lines.values()) {
      if (!rt.ready) continue;
      const L = rt.L;
      for (let i = 0; i < L.stations.length; i++) {
        sys.stationPoint(rt, i, _tp);
        out.push({
          id: `loop-${L.id}-${i}`,
          name: `${L.stationNames[i]} hyperloop station`,
          icon: '🚄',
          category: 'road',
          feature: NAME,
          ax: _tp.x,
          az: _tp.z,
          arrive: { heading: ((Math.atan2(-L.dz, -L.dx) * 180) / Math.PI + 360) % 360 },
          blurb: `${L.name}: pods at 1,000 km/h in a glass tube 30 m up. F in a car boards the next pod; break the tube and watch one fly out.`,
        });
      }
    }
  } catch (err) {
    reportError('[hyperloop] places failed', err);
  }
  placeCache.t = now;
  placeCache.list = out;
  return out;
});

// ─────────────────────────────── god menu + codex ───────────────────────────────

const god = (id: string, label: string, icon: string, command: string) =>
  registerGodItem({ id: `hyperloop.${id}`, tab: 'world', section: 'Hyperloop', label, icon, feature: NAME, kind: 'button', command, onPress: () => gctx && gctx.commands.run(command) });
god('ride', 'Ride the nearest pod', '🚄', 'loop ride');
god('bullet', 'Pod bullet (break ahead of pod 1 + watch)', '💥', 'loop break nearest ahead of pod 1; watch pod 1');
god('avalanche', 'Glass avalanche (break the tube nearest you)', '🧊', 'loop break nearest');
god('reset', 'Repair the tubes', '🛠️', 'loop reset');

registerCodex({
  id: 'Y09',
  title: 'Hyperloop tube',
  pitch: '1,000 km/h pods in a glass tube. Break the tube.',
  category: 'World',
  feature: NAME,
  controls: {
    pc: 'F in a car at a station (the lift beside the hall) boards the next pod · in the pod: Space emergency brake, F eject (at a station: get off), X blow the tube 600 m ahead, C cabin / chase / trackside · shoot any section with any weapon',
    pad: 'INTERACT at a station boards · DOWN (LT) brake · INTERACT eject · the explode button blows the tube ahead · CAM cycles the views',
    phone: 'BOARD (context button at a station) · in the pod BRAKE (right column 1), EJECT (right column 2)',
  },
  tryIt: 'loop break nearest ahead of pod 1; wait 0.3; watch pod 1',
});
