import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { groundAt } from '../../camera/director/Shots';
import { chaosRegistry } from '../chaos/registry';
import type { LiveFeeds } from './LiveFeeds';

/**
 * T2-N02 · What pops up a live feed. Other lanes' events are read duck-typed (their owners declare them), each mapped
 * to a magnitude ("size" in score = size × 1 / (1 + d / 800) × offscreen; ≥ 1.2 = an inset, ≥ 4 = BREAKING) and a
 * radius (m, frames the lens). Event rate only: allocation here is fine.
 *  F03 bigMoment · F01 blast (large+) · F04 meteorImpact (big+) · planeExplosion / planeBreak (sky planes followed)
 *  W04 giantFall · D01 damage.destroyed (building / structure / wonder) · D03 collapse.fall · citydamage.collapse ·
 *  wonders.collapse · landmarkDestroyed · bones.collapse · F06 chaosEvent · F07 tornado (spawn) · E01 eruptionStage /
 *  eruption.landfall · dams.breach · H orbBlast · chain.blast (big)
 */

type Vec = { x: number; y: number; z: number };
const vecOf = (e: unknown): THREE.Vector3 | null => {
  const p = (e as Record<string, unknown> | null)?.position as Partial<Vec> | undefined;
  return p && Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z) ? (p as THREE.Vector3) : null;
};
const num = (v: unknown, d: number) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};

const BLAST: Record<string, number> = { large: 1.25, huge: 2.4, nuke: 5.5 };
const METEOR: Record<string, number> = { big: 1.8, giant: 3.2, extinction: 6 };
const PLANE: Record<string, number> = { total: 2.6, nuke: 5.5, middle: 1.6, tail: 1.6, missile: 1.3 };
const TORNADO: Record<string, number> = { small: 1.4, big: 2.4, monster: 4.2 };
const MOMENT_TITLE: Record<string, string> = {
  meteor: 'METEOR STRIKE', collapse: 'COLLAPSE', blast: 'EXPLOSION', nuke: 'NUCLEAR BLAST', chaos: 'CHAOS',
  tornado: 'TORNADO', eruption: 'ERUPTION', giant: 'GIANT DOWN', planeExplosion: 'PLANE DOWN', crash: 'CRASH',
  lightning: 'LIGHTNING STRIKE', tsunami: 'TSUNAMI', quake: 'QUAKE', airstrike: 'AIRSTRIKE',
};

const _p = new THREE.Vector3();

export function subscribeTriggers(ctx: GameContext, f: LiveFeeds): () => void {
  const unsubs: (() => void)[] = [];
  const on = (name: string, fn: (e: unknown) => void) => unsubs.push(ctx.events.on(name as never, fn as never));
  const sky = (p: THREE.Vector3) => p.y - groundAt(ctx, p.x, p.z) > 40;
  /** The hit sky plane near a point (an airliner breaking up), to follow it down. */
  const skyNear = (p: THREE.Vector3): number => {
    const st = ctx.skyTraffic;
    if (!st) return -1;
    let best = -1;
    let bestD = 250 * 250;
    for (const s of st.all()) {
      if (s.down) continue;
      const d = s.pos.distanceToSquared(p);
      if (d < bestD) {
        bestD = d;
        best = s.id;
      }
    }
    return best;
  };

  on('bigMoment', (e) => {
    const p = vecOf(e);
    const m = e as { score?: unknown; kind?: unknown; subject?: unknown; radius?: unknown };
    const score = num(m.score, 0);
    if (!p || !(score > 0)) return;
    const kind = String(m.kind ?? 'moment');
    const obj = m.subject instanceof THREE.Object3D ? m.subject : null;
    f.consider(kind, MOMENT_TITLE[kind] ?? kind.toUpperCase().replace(/[._-]+/g, ' '), p, score, num(m.radius, 20), sky(p), obj);
  });
  on('blast', (e) => {
    const p = vecOf(e);
    const tier = String((e as { tier?: unknown }).tier ?? '');
    if (p && BLAST[tier]) f.consider(tier === 'nuke' ? 'nuke' : 'blast', tier === 'nuke' ? 'NUCLEAR BLAST' : 'MASSIVE EXPLOSION', p, BLAST[tier], num((e as { radius?: unknown }).radius, 30), false);
  });
  on('meteorImpact', (e) => {
    const p = vecOf(e);
    const size = String((e as { size?: unknown }).size ?? '');
    if (p && METEOR[size] && !(e as { fragment?: unknown }).fragment) f.consider('meteor', size === 'extinction' ? 'EXTINCTION EVENT' : 'METEOR STRIKE', p, METEOR[size], num((e as { radius?: unknown }).radius, 40));
  });
  on('planeExplosion', (e) => {
    const p = vecOf(e);
    const kind = String((e as { kind?: unknown }).kind ?? '');
    if (!p || !PLANE[kind] || (e as { replay?: unknown }).replay) return;
    const air = sky(p);
    f.consider('plane', kind === 'nuke' ? 'NUCLEAR BLAST' : air ? 'PLANE EXPLODES' : 'PLANE DOWN', p, PLANE[kind], num((e as { radius?: unknown }).radius, 40), air, null, air ? skyNear(p) : -1);
  });
  on('planeBreak', (e) => {
    const p = vecOf(e);
    if (!p) return;
    const air = sky(p);
    f.consider('plane', air ? 'PLANE BREAKING UP' : 'PLANE DOWN', p, 1.6 + Math.min(1.2, num((e as { intensity?: unknown }).intensity, 0.5)), 40, air, null, air ? skyNear(p) : -1);
  });
  on('giantFall', (e) => {
    const p = vecOf(e);
    if (!p) return;
    const h = num((e as { height?: unknown }).height, 300);
    _p.copy(p).setY(p.y + h * 0.4);
    f.consider('giant', 'TIMBER!', _p, h > 600 ? 4.5 : 3, h * 0.5);
  });
  on('damage.destroyed', (e) => {
    const p = vecOf(e);
    const kind = String((e as { kind?: unknown }).kind ?? '');
    if (!p || (kind !== 'building' && kind !== 'structure' && kind !== 'wonder')) return;
    const size = num((e as { size?: unknown }).size, 20);
    f.consider('collapse', kind === 'wonder' ? 'WONDER DESTROYED' : 'BUILDING DESTROYED', p, kind === 'wonder' ? 3.5 : 1.3 + size / 80, Math.max(15, size));
  });
  on('collapse.fall', (e) => {
    const p = vecOf(e);
    if (!p) return;
    const h = num((e as { height?: unknown }).height, 40);
    f.consider('collapse', h > 250 ? 'TOWER COLLAPSE' : 'COLLAPSE', p, 1.4 + h / 100, Math.max(20, h * 0.6));
  });
  on('citydamage.collapse', (e) => {
    const p = vecOf(e);
    if (!p) return;
    const h = num((e as { height?: unknown }).height, 30);
    f.consider('collapse', 'BUILDING COLLAPSE', p, 1.4 + h / 100, Math.max(20, h * 0.6));
  });
  on('wonders.collapse', (e) => {
    const p = vecOf(e);
    if (p) f.consider('collapse', `${String((e as { name?: unknown }).name ?? 'WONDER').toUpperCase()} FALLS`, p, 3.6, 120);
  });
  on('landmarkDestroyed', (e) => {
    const p = vecOf(e);
    if (p) f.consider('collapse', `${String((e as { name?: unknown }).name ?? 'LANDMARK').toUpperCase()} DESTROYED`, p, 3, 80);
  });
  on('bones.collapse', (e) => {
    const p = vecOf(e);
    if (p) f.consider('collapse', `${String((e as { name?: unknown }).name ?? 'GIANT BONES').toUpperCase()} COLLAPSES`, p, 2.4, 80);
  });
  on('chaosEvent', (e) => {
    const p = vecOf(e);
    if (!p) return;
    const id = String((e as { id?: unknown }).id ?? '');
    let title = 'CHAOS';
    try {
      title = (chaosRegistry.event(id)?.title ?? id).toUpperCase();
    } catch {
      /* chaos off */
    }
    f.consider('chaos', title, p, 1 + 0.45 * num((e as { level?: unknown }).level, 1), 40);
  });
  on('tornado', (e) => {
    const p = vecOf(e);
    const t = e as { state?: unknown; size?: unknown };
    if (!p || (t.state !== 'spawn' && t.state !== 'firenado')) return;
    f.consider('tornado', t.state === 'firenado' ? 'FIRENADO' : 'TORNADO TOUCHDOWN', p, (TORNADO[String(t.size)] ?? 2) + (t.state === 'firenado' ? 0.8 : 0), 80);
  });
  on('eruptionStage', (e) => {
    const p = vecOf(e);
    const t = e as { stage?: unknown; scale?: unknown };
    if (!p) return;
    if (t.stage === 'blast') f.consider('eruption', 'VOLCANO ERUPTS', p, t.scale === 'paroxysm' ? 5 : t.scale === 'eruption' ? 3 : 1.2, 250);
    else if (t.stage === 'collapse') f.consider('eruption', 'VOLCANO COLLAPSES', p, 3, 300);
  });
  on('eruption.landfall', (e) => {
    const p = vecOf(e);
    if (p) f.consider('tsunami', 'TSUNAMI LANDFALL', p, 4.2, 200);
  });
  on('dams.breach', (e) => {
    const p = vecOf(e);
    if (p) f.consider('flood', 'DAM BREACH', p, 3, Math.max(40, num((e as { height?: unknown }).height, 60)));
  });
  on('orbBlast', (e) => {
    const p = vecOf(e);
    if (p) f.consider('blast', 'SKY ORB IMPACT', p, 2 + num((e as { radius?: unknown }).radius, 100) / 150, num((e as { radius?: unknown }).radius, 100));
  });
  on('chain.blast', (e) => {
    const p = vecOf(e);
    if (p && (e as { big?: unknown }).big) f.consider('blast', 'CHAIN REACTION', p, 2.2, num((e as { radius?: unknown }).radius, 40));
  });
  return () => {
    for (const u of unsubs) u();
    unsubs.length = 0;
  };
}
