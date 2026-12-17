import './bookmarks.css';
import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import type { FeatureSave } from '../../core/Save';
import type { GameContext, WeatherKind } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { registry, type Handoff, type PlaceDef } from '../../game/registry';
import { hashString } from '../../core/rng';
import { h } from '../../ui/dom';
import { destAt } from '../teleport/places';
import { codeOf, decode, decodeSync, encode, encodeSync, MAX_CODE, type BookmarkPayload } from './codec';
import { BM } from './config';
import { len2 } from '../../core/math';

/** One saved moment (ctx.save.feature('bookmarks').list, newest first). */
export interface BookmarkEntry {
  /** Display name (unique in the list, case-insensitive). */
  name: string;
  /** bm1 (or bm0) code: the link is `…?autostart#bm=<code>`. */
  code: string;
  /** Saved at (unix seconds). */
  t: number;
  /** The script (kept so the menu and `bookmark script` need no async decode). */
  s: string;
  /** Where (ABSOLUTE), how high (m AGL, 0 = on the ground), what you were (playable id), its icon: for the cards. */
  ax: number;
  az: number;
  alt: number;
  as: string;
  icon: string;
  /** Reopens frozen "on the edge" (5 % time until the first press). */
  edge?: boolean;
  /** Received from a link (somebody else's moment). */
  got?: boolean;
}

interface BookmarkSave {
  list: BookmarkEntry[];
}

/** ctx.features.bookmarks (G14): save any moment as a gca script / code / link, load it back, share it. */
export interface BookmarksApi {
  /** Bumps whenever the list changes (the god menu rebuilds its Bookmarks cards). */
  readonly version: number;
  /** Frozen on the edge, waiting for the first press. */
  readonly frozen: boolean;
  /** A bookmark is loading (its script is running). */
  readonly loading: boolean;
  list(): readonly BookmarkEntry[];
  /** `last`, `#n` / `n`, a name, or a code → a saved entry. */
  find(ref: string): BookmarkEntry | null;
  /** Capture this moment (`edge` = it reopens frozen); the entry, or 'error: …'. */
  save(name?: string, edge?: boolean): BookmarkEntry | string;
  /**
   * U02 (map 🔖 Bookmark): a bookmark of a spot on the map, not of this moment: one G02 line (`teleport at X Z alt A
   * as <playable>`, road search / run-up as usual) that brings you there as what you are now.
   */
  savePlace?(o: { name: string; ax: number; az: number; agl: number; as?: string }): BookmarkEntry | string;
  /**
   * Load a saved bookmark / a code / a link: runs its script (teleport, become, time, weather, every part…).
   * `hold` = an edge freeze lets go by itself after that many real seconds (filming).
   */
  load(ref: string, o?: { hold?: number }): string;
  remove(ref: string | BookmarkEntry): string;
  /** The share link of an entry. */
  link(e: BookmarkEntry): string;
  /** Copy the link (clipboard). Resolves to the report line. */
  copy(e: BookmarkEntry): Promise<string>;
  /** Phone share sheet when there is one, else copy. */
  share(e: BookmarkEntry): Promise<string>;
  /** Release an "on the edge" freeze; false when nothing was frozen. */
  unleash(): boolean;
}

const OWNER = 'bookmark';
const TELEPORT_WORDS = new Set(['teleport', 'goto', 'tp']);
/** G07: these start a G02 warp too (into / out of a flat world): the rest waits for the arrival. */
const FLAT_WORDS = new Set(['flat', 'earth']);
const SELF_WORDS = new Set(['bookmark', 'bookmarks', 'bm']);
/** G04's part: one `spawn <id> at X Z yaw D quiet` per live object (the first to go under the size cap). */
const SPAWN_LINE = /^spawn\s/i;
/** Views worth saving (`cam <view>`; chase is what every arrival starts in). */
const CAM_VIEWS = new Set(['hood', 'orbit', 'cockpit', 'wing']);
/** Same words as core's 'core.weather' part (the `weather` command). */
const WEATHER_WORD: Record<WeatherKind, string> = {
  clear: 'clear', fewClouds: 'clouds', cloudy: 'cloudy', overcast: 'overcast', lightRain: 'drizzle', heavyRain: 'rain', storm: 'storm', fog: 'fog', snow: 'snow',
  sandstorm: 'sandstorm', // T3 hook (B05-b): G10 sandstorm
  blizzard: 'blizzard', thickFog: 'thickfog', hail: 'hail', // G10
};

interface Job {
  name: string;
  lines: string[];
  i: number;
  edge: boolean;
  skipped: string[];
  errors: string[];
  /** Game seconds left of a `wait` line. */
  waitT: number;
  /** performance.now() when a teleport line started (0 = not waiting for one). */
  tpSince: number;
  /** Real seconds an edge freeze lasts by itself (undefined = until a press / edgeMaxS). */
  hold?: number;
}

const altWords = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(m % 1000 >= 100 ? 1 : 0)} km up` : `${Math.round(m)} m up`);

/** The code in the page's URL (`#bm=…` or `?bm=…`), once at boot. */
function bootCode(): string | null {
  try {
    const hm = /[#&]bm=([A-Za-z0-9._-]+)/.exec(location.hash);
    if (hm) return codeOf(hm[1]);
    const q = new URLSearchParams(location.search).get('bm');
    return q ? codeOf(q) : null;
  } catch {
    return null;
  }
}

/** Where a script's place line puts you (ABSOLUTE) and as what: for received codes (cards, distances). */
function metaOf(script: string): { ax: number; az: number; alt: number; as: string } {
  const m = /teleport\s+at\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/i.exec(script);
  const a = /\balt\s+(\d+(?:\.\d+)?)/i.exec(script);
  const as = /\bas\s+([a-z0-9._-]+)/i.exec(script);
  return { ax: m ? Number(m[1]) : 0, az: m ? Number(m[2]) : 0, alt: a ? Number(a[1]) : 0, as: as ? as[1].toLowerCase() : 'car' };
}

/**
 * G14 · Bookmarks & share links (slice A, landed with G02-b). A bookmark is a gca script that recreates the moment:
 * the clock and the weather first (the warp reveal already shows them), then ONE G02 teleport line that puts you
 * there exactly, as what you were, at your speed / height / heading (`teleport at X Z alt A heading H speed V as
 * <playable> exact quiet`), then every part other features register (`registerBookmarkPart`: chaos level, director,
 * bullet time, traffic, lightning, meteor showers…), then `bookmark edge` for "on the edge" moments. The code is that
 * script compressed (codec.ts); the link opens the game straight into it. Loading runs the script line by line and
 * waits for the teleport to arrive before the rest; unknown commands (a newer build's parts) are skipped with a toast.
 * Edge bookmarks freeze at 5 % time behind a pulsing ⏸ TAP TO UNLEASH until the first tap / key / pad button.
 * Spawned objects come from G04's part ('spawn', ≤ 32 lines; the first to go when a code passes the 6,000-char cap);
 * the camera view right after the place line; every bookmark is a 🔖 pin on the map (`places()`, map action
 * `bookmark.open`). Not yet: thumbnails.
 */
export class Bookmarks implements FeatureSystem, BookmarksApi {
  readonly name = 'bookmarks';
  version = 0;
  private store: FeatureSave<BookmarkSave>;
  private h: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };
  private job: Job | null = null;
  private boot: string | null = null;
  private bootDone = true;
  // ── on the edge ──
  private edgeOn = false;
  private edgeT = 0;
  private edgeMax = 30;
  private relT = -1;
  private armed = false;
  private padPrev: boolean[] = [];
  private prompt: HTMLDivElement | null = null;
  private promptSub: HTMLElement | null = null;
  private lastLoaded = '';
  private loads = 0;
  private placeCache: PlaceDef[] = [];
  private placeCacheV = -1;

  constructor(private ctx: GameContext) {
    this.store = ctx.save.feature<BookmarkSave>('bookmarks', { list: [] });
    // a save from a newer / broken build: keep only well-formed entries
    const ok = (e: BookmarkEntry) => !!e && typeof e.name === 'string' && typeof e.code === 'string' && typeof e.s === 'string';
    if (!Array.isArray(this.store.data.list) || !this.store.data.list.every(ok)) {
      this.store.update((d) => (d.list = Array.isArray(d.list) ? d.list.filter(ok) : []));
    }
  }

  init(): void {
    this.boot = bootCode();
    this.bootDone = !this.boot;
  }

  // ─────────────────────────────── API ───────────────────────────────
  get frozen(): boolean {
    return this.edgeOn;
  }

  get loading(): boolean {
    return !!this.job;
  }

  list(): readonly BookmarkEntry[] {
    return this.store.data.list;
  }

  find(ref: string): BookmarkEntry | null {
    const list = this.store.data.list;
    const r = String(ref ?? '').trim();
    if (!r || !list.length) return null;
    const lc = r.toLowerCase();
    if (lc === 'last' || lc === 'latest' || lc === 'newest') return list[0];
    const n = /^#?(\d{1,3})$/.exec(r);
    if (n) return list[Number(n[1]) - 1] ?? null;
    const code = codeOf(r);
    if (code) return list.find((e) => e.code === code) ?? null;
    return list.find((e) => e.name.toLowerCase() === lc) ?? list.find((e) => e.name.toLowerCase().startsWith(lc)) ?? list.find((e) => e.name.toLowerCase().includes(lc)) ?? null;
  }

  save(name?: string, edge = false): BookmarkEntry | string {
    const cap = this.capture(edge);
    if (typeof cap === 'string') return cap;
    const t = Math.floor(Date.now() / 1000);
    const nm = this.uniqueName((name ?? '').trim().slice(0, 60) || this.autoName(cap));
    const lines = cap.lines;
    let payload: BookmarkPayload = { v: 1, n: nm, s: lines.join('\n'), t };
    let code = encodeSync(payload);
    // hard cap (shareable URLs): the spawned list goes first (newest kept), then the last optional parts (the look +
    // the place line + the camera + edge always stay)
    let dropped = 0;
    while (code.length > MAX_CODE && lines.length > cap.keep + (edge ? 1 : 0)) {
      let k = -1;
      for (let i = cap.keep; i < lines.length; i++) {
        if (SPAWN_LINE.test(lines[i])) {
          k = i;
          break;
        }
      }
      if (k < 0) k = lines.length - (edge ? 2 : 1);
      // drop a chunk of spawn lines at once (each re-encode is a full JSON + base64 pass)
      const n = k >= 0 && SPAWN_LINE.test(lines[k]) ? Math.max(1, Math.ceil((code.length - MAX_CODE) / 60)) : 1;
      let c = 0;
      while (c < n && k < lines.length && (c === 0 || SPAWN_LINE.test(lines[k]))) {
        lines.splice(k, 1);
        c++;
      }
      dropped += c;
      payload = { ...payload, s: lines.join('\n') };
      code = encodeSync(payload);
    }
    if (dropped) this.toast(`🔖 Link too long: ${dropped} line${dropped === 1 ? '' : 's'} left out (spawned objects first)`, 2600);
    const e: BookmarkEntry = { name: nm, code, t, s: payload.s, ax: Math.round(cap.ax), az: Math.round(cap.az), alt: cap.alt, as: cap.as, icon: cap.icon };
    if (edge) e.edge = true;
    this.store.update((d) => {
      d.list.unshift(e);
      if (d.list.length > BM.maxSaved) d.list.length = BM.maxSaved;
    });
    this.version++;
    // the short code a moment later (deflate-raw is async)
    const done = payload;
    encode(done).then(
      (c) => {
        if (c.length >= e.code.length) return;
        e.code = c;
        this.store.update(() => undefined);
        this.version++;
      },
      () => undefined,
    );
    return e;
  }

  savePlace(o: { name: string; ax: number; az: number; agl: number; as?: string }): BookmarkEntry | string {
    if (!Number.isFinite(o.ax) || !Number.isFinite(o.az)) return 'error: bad coordinates';
    const as = o.as && /^[a-z0-9._-]+$/.test(o.as) && registry.playable(o.as) ? o.as : this.ctx.control.active.id;
    const alt = Math.max(0, Math.round(o.agl || 0));
    const ax = Math.round(o.ax);
    const az = Math.round(o.az);
    const t = Math.floor(Date.now() / 1000);
    const nm = this.uniqueName((o.name || `${ax} ${az}`).trim().slice(0, 60));
    const payload: BookmarkPayload = { v: 1, n: nm, s: `teleport at ${ax} ${az} alt ${alt > 0 ? alt : 'ground'} as ${as}`, t };
    const def = registry.playable(as);
    const e: BookmarkEntry = { name: nm, code: encodeSync(payload), t, s: payload.s, ax, az, alt, as, icon: def?.icon ?? '🔖' };
    this.store.update((d) => {
      d.list.unshift(e);
      if (d.list.length > BM.maxSaved) d.list.length = BM.maxSaved;
    });
    this.version++;
    encode(payload).then(
      (c) => {
        if (c.length >= e.code.length) return;
        e.code = c;
        this.store.update(() => undefined);
        this.version++;
      },
      () => undefined,
    );
    return e;
  }

  load(ref: string, o?: { hold?: number }): string {
    const hold = o?.hold !== undefined && Number.isFinite(o.hold) ? Math.max(0, o.hold) : undefined;
    const r = String(ref ?? '').trim();
    if (!r) return 'error: bookmark load <code | link | name | #n | last>';
    const e = this.find(r);
    if (e) {
      this.start(e.name, e.s, hold);
      return `loading "${e.name}"${e.edge ? ' (opens frozen on the edge: any press, or `bookmark unleash`)' : ''} · takes 1–3 s`;
    }
    const code = codeOf(r);
    if (!code) return `error: no bookmark "${r}" (bookmark list) and no code in it (bm0. / bm1.)`;
    const p = decodeSync(code);
    if (p) {
      this.adopt(p, code);
      this.start(p.n, p.s, hold);
      return `loading "${p.n}" · takes 1–3 s`;
    }
    decode(code).then(
      (q) => {
        this.adopt(q, code);
        this.start(q.n, q.s, hold);
      },
      (err) => this.toast(`⚠ Broken bookmark: ${(err as Error)?.message ?? err}`, 2600),
    );
    return 'decoding the code, then loading · takes 1–3 s';
  }

  remove(ref: string | BookmarkEntry): string {
    if (typeof ref !== 'string') {
      const had = this.store.data.list.includes(ref);
      if (!had) return `error: "${ref.name}" is already gone`;
      this.store.update((d) => (d.list = d.list.filter((x) => x !== ref)));
      this.version++;
      return `🗑 deleted "${ref.name}"`;
    }
    const r = String(ref ?? '').trim().toLowerCase();
    if (r === 'all') {
      const n = this.store.data.list.length;
      this.store.update((d) => (d.list = []));
      this.version++;
      return `deleted ${n} bookmark${n === 1 ? '' : 's'}`;
    }
    const e = this.find(ref);
    if (!e) return `error: no bookmark "${ref}" (bookmark list)`;
    this.store.update((d) => (d.list = d.list.filter((x) => x !== e)));
    this.version++;
    return `🗑 deleted "${e.name}"`;
  }

  link(e: BookmarkEntry): string {
    let base = 'https://grandcrashauto.netlify.app/';
    try {
      base = `${location.origin}${location.pathname}`;
    } catch {
      /* no location */
    }
    return `${base}?autostart#bm=${e.code}`;
  }

  async copy(e: BookmarkEntry): Promise<string> {
    const url = this.link(e);
    try {
      await navigator.clipboard.writeText(url);
      return `🔗 link to "${e.name}" copied`;
    } catch {
      // no clipboard permission: the old way
      try {
        const ta = h('textarea', { style: 'position:fixed;left:-9999px;top:0;opacity:0' });
        ta.value = url;
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        if (ok) return `🔗 link to "${e.name}" copied`;
      } catch {
        /* nothing left */
      }
      console.info(`[bookmarks] ${e.name}: ${url}`);
      return 'error: the clipboard is blocked (the link is in the console: bookmark code <name>)';
    }
  }

  async share(e: BookmarkEntry): Promise<string> {
    const nav = navigator as Navigator & { share?: (d: ShareData) => Promise<void> };
    if (typeof nav.share === 'function') {
      try {
        await nav.share({ title: `Grand Crash Auto · ${e.name}`, text: `${e.edge ? 'On the edge: tap to unleash it. ' : ''}My moment in Grand Crash Auto`, url: this.link(e) });
        return `📤 shared "${e.name}"`;
      } catch (err) {
        if ((err as Error)?.name === 'AbortError') return 'share cancelled';
      }
    }
    return this.copy(e);
  }

  unleash(quiet = false): boolean {
    if (!this.edgeOn) return false;
    this.edgeOn = false;
    this.disarm();
    this.relT = 0;
    this.prompt?.classList.add('out');
    if (!quiet) this.ctx.events.emit('vibrate', { pattern: [25, 30, 60] });
    return true;
  }

  // ─────────────────────────────── map pins ───────────────────────────────
  /** Stable place id of an entry (names are unique in the list): `bm.<base36 hash>`. */
  placeId(e: BookmarkEntry): string {
    return `bm.${(hashString(e.name.toLowerCase()) >>> 0).toString(36)}`;
  }

  /** The entry behind a map pin / place id. */
  byPlaceId(id: string): BookmarkEntry | null {
    if (!id || !id.startsWith('bm.')) return null;
    for (const e of this.store.data.list) if (this.placeId(e) === id) return e;
    return null;
  }

  /**
   * Every bookmark as a registry place (category 'custom', feature 'bookmarks'): 🔖 pins on the map whose card opens
   * the whole moment (map action `bookmark.open`), `teleport <bm.id>` / `places custom`, `fly … target <name>`.
   * Flat-world bookmarks are left out (the map is Earth's). Cached per list version (providers run on every query).
   */
  places(): PlaceDef[] {
    if (this.placeCacheV === this.version) return this.placeCache;
    const out: PlaceDef[] = [];
    for (const e of this.store.data.list) {
      if (!Number.isFinite(e.ax) || !Number.isFinite(e.az) || /^\s*flat\s/im.test(e.s)) continue;
      const as = registry.playable(e.as)?.name ?? e.as;
      out.push({
        id: this.placeId(e),
        name: e.name,
        icon: '🔖',
        category: 'custom',
        feature: 'bookmarks',
        ax: e.ax,
        az: e.az,
        arrive: { agl: e.alt },
        blurb: `Bookmark${e.edge ? ' ⏸ on the edge' : ''}${e.got ? ' (received)' : ''} · as ${as}${e.alt > 0 ? ` · ${altWords(e.alt)}` : ''} · Open moment replays it all`,
      });
    }
    this.placeCache = out;
    this.placeCacheV = this.version;
    return out;
  }

  // ─────────────────────────────── capture ───────────────────────────────
  /** The moment as gca lines + where / what (for the card). `keep` = leading lines the size cap never drops. */
  private capture(edge: boolean): { lines: string[]; keep: number; ax: number; az: number; alt: number; as: string; icon: string; name: string } | string {
    const { ctx } = this;
    const st = ctx.game.state;
    if (st !== 'driving' && st !== 'paused') return 'error: start playing first (a bookmark saves where you are)';
    const lines: string[] = [];
    const parts = registry.bookmarkParts();
    // G07: saved in a flat world: the floor comes first (its own warp), the G02 line then stays in it (`flat`)
    const fw = ctx.features.flatworld;
    const flat = fw?.active && fw.kind ? fw.kind : null;
    if (flat) lines.push(`flat ${flat}`);
    const add = (key: string, fn: ((c: GameContext) => string) | undefined) => {
      if (!fn) return;
      try {
        const s = fn(ctx);
        if (s) for (const l of String(s).split(/[;\n]+/)) if (l.trim()) lines.push(l.trim());
      } catch (err) {
        reportError(`[bookmarks] part "${key}" failed`, err);
      }
    };
    // 1 · the look first (the warp's reveal already shows it)
    add('core.time', parts.get('core.time'));
    const n0 = lines.length;
    add('core.weather', parts.get('core.weather'));
    if (lines.length === n0) {
      // weather on 'auto': keep what the sky does right now (the storm rolling in IS the moment)
      const k = ctx.env.weather?.kind;
      if (k && WEATHER_WORD[k]) lines.push(`weather ${WEATHER_WORD[k]}`);
    }
    // 2 · where, as what, how fast: one G02 line, all of it behind the warp
    const p = this.placeLine();
    lines.push(flat ? `${p.line} flat` : p.line);
    // 2b · the camera view (car / plane: hood, orbit, cockpit, wing; every arrival starts in chase)
    const gm = ctx.game.mode;
    if ((gm === 'car' || gm === 'plane') && ctx.control.active.mode === gm) {
      const v = ctx.cameraRig.view ?? ctx.cameraRig.mode;
      if (CAM_VIEWS.has(v)) lines.push(`cam ${v}`);
    }
    const keep = lines.length;
    // 3 · every other registered part, in registration order (core.player is replaced by the line above)
    for (const [key, fn] of parts) if (key !== 'core.time' && key !== 'core.weather' && key !== 'core.player' && key !== 'flat') add(key, fn);
    if (edge) lines.push('bookmark edge');
    return { lines, keep, ...p };
  }

  private placeLine(): { line: string; ax: number; az: number; alt: number; as: string; icon: string; name: string } {
    const { ctx } = this;
    const a = ctx.control.active;
    const hh = ctx.control.handoff(this.h);
    const o = ctx.origin.offset;
    const ax = hh.position.x + o.x;
    const az = hh.position.z + o.z;
    const heading = ((((Math.PI - hh.yaw) * 180) / Math.PI) % 360 + 360) % 360;
    const speed = len2(hh.velocity.x, hh.velocity.z);
    let g = hh.position.y - hh.agl;
    try {
      const gg = ctx.world.groundHeightAt(hh.position.x, hh.position.z);
      if (Number.isFinite(gg)) g = gg;
    } catch {
      /* world */
    }
    const above = Math.max(0, hh.position.y - g);
    const air = !hh.grounded && above > 1.5;
    const alt = air ? Math.round(above) : 0;
    // standing on something above the terrain (a bridge deck, a roof, a tower): keep that height
    const deck = !air && above > 2.5 ? ` y ${hh.position.y.toFixed(1)}` : '';
    const def = registry.playable(a.id);
    const line = `teleport at ${Math.round(ax)} ${Math.round(az)} alt ${air ? alt : 'ground'} heading ${Math.round(heading)} speed ${speed.toFixed(1)}${deck} as ${a.id} exact quiet`;
    return { line, ax, az, alt, as: a.id, icon: def?.icon ?? '🔖', name: def?.name ?? a.id };
  }

  /** "Jumbo · Stone Arch · 3 km up": what you are, the nearest place (≤ 2.5 km) or the biome, the height. */
  private autoName(c: { ax: number; az: number; alt: number; name: string }): string {
    let where = '';
    let best = 2500 * 2500;
    try {
      for (const p of registry.placesCached(this.ctx)) { // T1 hook (Z09-g): no cold provider sweep
        const d = (p.ax - c.ax) ** 2 + (p.az - c.az) ** 2;
        if (d < best && p.category !== 'biome') {
          best = d;
          where = p.name;
        }
      }
    } catch {
      /* providers */
    }
    if (!where) where = destAt(c.ax, c.az).name;
    return [c.name, where, c.alt > 0 ? altWords(c.alt) : ''].filter(Boolean).join(' · ');
  }

  private uniqueName(base: string): string {
    const taken = new Set(this.store.data.list.map((e) => e.name.toLowerCase()));
    if (!taken.has(base.toLowerCase())) return base;
    for (let i = 2; i < 999; i++) if (!taken.has(`${base} ${i}`.toLowerCase())) return `${base} ${i}`;
    return `${base} ${Date.now() % 1000}`;
  }

  /** A code opened from a link / a command that is not in the list yet: keep it (newest first, marked received). */
  adopt(p: BookmarkPayload, code: string): void {
    if (this.store.data.list.some((e) => e.code === code)) return;
    const m = metaOf(p.s);
    const def = registry.playable(m.as);
    const e: BookmarkEntry = { name: this.uniqueName(p.n), code, t: p.t || Math.floor(Date.now() / 1000), s: p.s, ax: m.ax, az: m.az, alt: m.alt, as: m.as, icon: def?.icon ?? '🔖', got: true };
    if (/^\s*bookmark\s+edge\b/im.test(p.s)) e.edge = true;
    this.store.update((d) => {
      d.list.unshift(e);
      if (d.list.length > BM.maxSaved) d.list.length = BM.maxSaved;
    });
    this.version++;
  }

  // ─────────────────────────────── load ───────────────────────────────
  private start(name: string, script: string, hold?: number): void {
    const { ctx } = this;
    this.unleash(true); // an edge from before ends
    const lines = String(script ?? '').split(/[;\n]+/).map((s) => s.trim()).filter(Boolean);
    if (BM.clearStage) {
      // the stage is reset first (spec: despawn all, cleanup) when those commands exist (G04 / Z05)
      if (ctx.commands.has('cleanup')) lines.unshift('cleanup');
      if (ctx.commands.has('despawn')) lines.unshift('despawn all');
    }
    this.job = { name, lines, i: 0, edge: false, skipped: [], errors: [], waitT: 0, tpSince: 0, hold };
    this.loads++;
    const st = ctx.game.state;
    if (st === 'title' || st === 'menu') ctx.game.play();
    else if (st === 'paused') ctx.game.resume();
  }

  private stepJob(): void {
    const j = this.job;
    if (!j) return;
    const { ctx } = this;
    if (ctx.game.state !== 'driving') return; // paused / garage / menus: it goes on when you are back
    if (j.tpSince) {
      if (ctx.features.teleport?.busy && performance.now() - j.tpSince < BM.teleportWaitS * 1000) return;
      j.tpSince = 0;
    }
    if (j.waitT > 0) return; // counted down on game time in update()
    while (j.i < j.lines.length) {
      const line = j.lines[j.i++];
      const word = (line.split(/\s+/)[0] ?? '').toLowerCase();
      const wm = /^(wait|sleep|after)\s+([\d.]+)\s*s?$/i.exec(line);
      if (wm) {
        j.waitT = Math.max(0, Number(wm[2]) || 0);
        if (j.waitT > 0) return;
        continue;
      }
      if (SELF_WORDS.has(word)) {
        // never a bookmark inside a bookmark; `bookmark edge` freezes once everything else ran
        if (/\bedge\b/i.test(line)) j.edge = true;
        continue;
      }
      if (!ctx.commands.has(word)) {
        j.skipped.push(line);
        continue;
      }
      let rep = '';
      try {
        rep = ctx.commands.exec(line);
      } catch (err) {
        rep = `error: ${(err as Error)?.message ?? err}`;
      }
      if (/^error/.test(rep)) j.errors.push(`${line} → ${rep}`);
      else if ((TELEPORT_WORDS.has(word) || FLAT_WORDS.has(word)) && ctx.features.teleport?.busy) {
        j.tpSince = performance.now();
        return; // the rest once you are there
      }
    }
    this.job = null;
    this.finish(j);
  }

  private finish(j: Job): void {
    this.lastLoaded = j.name;
    const n = j.skipped.length;
    this.toast(`🔖 Bookmark: ${j.name}${n ? ` · ${n} part${n === 1 ? '' : 's'} not supported by this version` : ''}`, n ? 3200 : 2200);
    if (n) console.info(`[bookmarks] "${j.name}": skipped (unknown commands)`, j.skipped);
    if (j.errors.length) console.info(`[bookmarks] "${j.name}": errors`, j.errors);
    if (j.edge) this.freezeEdge(j.name, j.hold);
  }

  // ─────────────────────────────── on the edge ───────────────────────────────
  /** Freeze on the edge now (the loader calls it once a bookmark's script ran; `bookmark edge` typed directly too). */
  freezeEdge(name: string, hold?: number): void {
    const { ctx } = this;
    this.edgeOn = true;
    this.edgeT = 0;
    this.edgeMax = hold !== undefined && hold > 0 ? Math.min(hold, BM.edgeMaxS) : BM.edgeMaxS;
    this.relT = -1;
    this.armed = false;
    this.padPrev.length = 0;
    ctx.game.holdTimeScale(OWNER, BM.edgeScale);
    if (!this.prompt) {
      this.promptSub = h('span', { class: 'bm-sub' });
      this.prompt = h(
        'div',
        { class: 'feat-bookmarks bm-edge', 'data-feature': 'bookmarks', 'aria-live': 'polite' },
        h('div', { class: 'bm-ring' }),
        h('div', { class: 'bm-pill' }, h('span', { class: 'bm-ic', text: '⏸' }), h('b', { text: 'TAP TO UNLEASH' }), this.promptSub),
      );
      (document.getElementById('ui-root') ?? document.body).appendChild(this.prompt);
    }
    if (this.promptSub) this.promptSub.textContent = `${name} · any key, tap or button`;
    this.prompt.classList.remove('out');
    this.prompt.classList.add('on');
    window.addEventListener('keydown', this.onPress, true);
    window.addEventListener('pointerdown', this.onPress, true);
    ctx.events.emit('vibrate', { pattern: [15] });
  }

  private onPress = (e: Event): void => {
    if (!this.edgeOn || !this.armed) return;
    if (e instanceof KeyboardEvent && (e.repeat || e.key === 'Shift' || e.key === 'Control' || e.key === 'Alt' || e.key === 'Meta')) return;
    this.unleash();
  };

  private disarm(): void {
    window.removeEventListener('keydown', this.onPress, true);
    window.removeEventListener('pointerdown', this.onPress, true);
  }

  private pollPad(): boolean {
    const pads = navigator.getGamepads?.();
    if (!pads) return false;
    let hit = false;
    for (const gp of pads) {
      if (!gp || !gp.connected) continue;
      for (let i = 0; i < gp.buttons.length; i++) {
        const now = gp.buttons[i]?.pressed ?? false;
        const k = gp.index * 32 + i;
        const was = this.padPrev[k] ?? true; // held when it froze = not a press
        this.padPrev[k] = now;
        if (now && !was) hit = true;
      }
    }
    return hit;
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number): void {
    const j = this.job;
    if (j && j.waitT > 0) j.waitT = Math.max(0, j.waitT - dt);
  }

  uiUpdate(realDt: number): void {
    const { ctx } = this;
    if (!this.bootDone && ctx.game.state === 'driving') {
      // a shared link: the game reached 'driving' (?autostart or after the menu) → load it once
      this.bootDone = true;
      const code = this.boot;
      this.boot = null;
      if (code) {
        const r = this.load(code);
        if (r.startsWith('error')) this.toast(`⚠ ${r.slice(6).trim()}`, 2600);
      }
    }
    if (this.job) this.stepJob();
    if (this.edgeOn) {
      this.edgeT += Math.min(0.1, realDt);
      if (!this.armed && this.edgeT > 0.3) this.armed = true; // a key still held from the load is not a press
      if ((this.armed && this.pollPad()) || this.edgeT > this.edgeMax) this.unleash();
      else if (!this.armed) this.pollPad();
    }
    if (this.relT >= 0) {
      this.relT += Math.min(0.1, realDt);
      const k = Math.min(1, this.relT / Math.max(0.01, BM.unleashS));
      if (k >= 1) {
        this.relT = -1;
        ctx.game.holdTimeScale(OWNER, null);
        this.prompt?.classList.remove('on', 'out');
      } else ctx.game.holdTimeScale(OWNER, BM.edgeScale + (1 - BM.edgeScale) * k * k);
    }
  }

  private toast(text: string, ms = 2200): void {
    this.ctx.events.emit('toast', { text, ms });
  }

  /** A toast from the commands (async results). */
  note(text: string): void {
    this.toast(text, 2600);
  }

  // ─────────────────────────────── agent ───────────────────────────────
  json(): Record<string, unknown> {
    return {
      count: this.store.data.list.length,
      frozen: this.edgeOn,
      loading: this.job?.name ?? null,
      last: this.lastLoaded || null,
      loads: this.loads,
      newest: this.store.data.list[0]?.name ?? null,
    };
  }

  dispose(): void {
    this.disarm();
    if (this.edgeOn || this.relT >= 0) this.ctx.game.holdTimeScale(OWNER, null);
    this.edgeOn = false;
    this.relT = -1;
    this.job = null;
    this.prompt?.remove();
    this.prompt = null;
  }
}
