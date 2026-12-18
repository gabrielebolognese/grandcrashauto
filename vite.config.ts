import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';

/** Z13: the commit the build (or the dev server) started from, for the recorder's events.json ("dirty" = local edits). */
function buildId(): string {
  try {
    const r = (args: string[]) => spawnSync('git', args, { cwd: fileURLToPath(new URL('.', import.meta.url)), encoding: 'utf8' });
    const head = r(['rev-parse', '--short=10', 'HEAD']).stdout.trim();
    if (!head) return 'unknown';
    const dirty = r(['status', '--porcelain', '--untracked-files=no']).stdout.trim() ? '-dirty' : '';
    return head + dirty;
  } catch {
    return 'unknown';
  }
}

/** The endpoint contract version (public/endpoint.md, "Endpoint version: N") baked into the game as gca.version. */
function endpointVersion(): number {
  try {
    const m = /Endpoint version:\s*(\d+)/.exec(readFileSync(new URL('./public/endpoint.md', import.meta.url), 'utf8'));
    return m ? Number(m[1]) : 0;
  } catch {
    return 0;
  }
}

/**
 * LIVE_PREVIEW=1 (npm run live): while many agents edit files, collapse the flood of HMR updates into one full page
 * reload after changes settle (15 s quiet) — at most one reload per minute while edits keep coming.
 */
function debouncedReload(): Plugin {
  const QUIET = 15_000;
  const MAX = 60_000;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let first = 0;
  return {
    name: 'debounced-reload',
    apply: 'serve',
    handleHotUpdate({ server }) {
      if (!process.env.LIVE_PREVIEW) return;
      const now = Date.now();
      if (!first) first = now;
      if (timer) clearTimeout(timer);
      const wait = Math.max(0, Math.min(QUIET, first + MAX - now));
      timer = setTimeout(() => {
        first = 0;
        timer = null;
        server.ws.send({ type: 'full-reload' });
      }, wait);
      return [];
    },
  };
}

/**
 * LIVE_PREVIEW only (the user's preview on :5999): after every reload, a "JUST ADDED" card lists what landed since this
 * browser last looked (changelog of public/endpoint.md + lane/title from the lanes' landed.log). Never in the build.
 */
function whatsNew(): Plugin {
  const control = process.env.GCA_CONTROL || 'C:/gca/control';
  const script = `(async () => {
  const KEY = 'gca.preview.seenVersion';
  let list = [];
  try { list = await (await fetch('/__whatsnew.json', { cache: 'no-store' })).json(); } catch { return; }
  if (!list.length) return;
  const latest = list[0].v;
  const raw = localStorage.getItem(KEY);
  localStorage.setItem(KEY, String(latest));
  if (raw === null) return; // first visit: start counting from now
  const seen = Number(raw);
  const fresh = list.filter((e) => e.v > seen).slice(0, 10);
  if (!fresh.length) return;
  const el = (tag, css, text) => { const n = document.createElement(tag); n.style.cssText = css; if (text) n.textContent = text; return n; };
  const card = el('div', 'position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:2147483000;width:min(620px,94vw);max-height:70vh;overflow:auto;background:rgba(255,244,224,.97);color:#2b2a3a;border-left:6px solid #ff7a6b;border-radius:14px;box-shadow:0 10px 40px rgba(0,0,0,.35);font:14px/1.4 system-ui,sans-serif;padding:12px 16px;transition:opacity .6s');
  const head = el('div', 'display:flex;justify-content:space-between;align-items:center;margin-bottom:6px');
  head.append(el('b', 'font-size:13px;letter-spacing:.12em;color:#ff7a6b', 'JUST ADDED · ' + fresh.length + (fresh.length > 1 ? ' changes' : ' change')));
  const x = el('button', 'border:0;background:none;font-size:20px;cursor:pointer;color:#2b2a3a', '×');
  x.onclick = () => card.remove();
  head.append(x);
  card.append(head);
  for (const e of fresh) {
    const row = el('div', 'padding:6px 0;border-top:1px solid rgba(0,0,0,.08)');
    const t = el('div', 'font-weight:700');
    t.textContent = e.title || e.text.split('. ')[0];
    t.append(el('span', 'font-weight:400;font-size:12px;color:#7a7690;margin-left:8px', [e.lane, e.id, 'v' + e.v].filter(Boolean).join(' · ')));
    row.append(t);
    if (e.title) row.append(el('div', 'color:#3d3b52', e.text));
    card.append(row);
  }
  document.body.append(card);
  setTimeout(() => { card.style.opacity = '0'; setTimeout(() => card.remove(), 700); }, 45000);
})();`;
  return {
    name: 'whats-new',
    apply: 'serve',
    transformIndexHtml(html) {
      return process.env.LIVE_PREVIEW ? html.replace('</body>', `<script type="module">${script}</script></body>`) : html;
    },
    configureServer(server) {
      server.middlewares.use('/__whatsnew.json', (_req, res) => {
        const lanes = new Map<number, { lane: string; id: string; title: string }>();
        try {
          for (const line of readFileSync(control + '/landed.log', 'utf8').split('\n')) {
            const [, lane, id, , v, title] = line.split('\t');
            if (v) lanes.set(Number(v.slice(1)), { lane, id, title });
          }
        } catch {
          /* no lanes on this machine */
        }
        let md = '';
        try {
          md = readFileSync(server.config.root + '/public/endpoint.md', 'utf8');
        } catch {}
        const out: object[] = [];
        for (const m of md.matchAll(/^- \*\*v(\d+) · ([^*]+):\*\* (.*)$/gm)) {
          const v = Number(m[1]);
          const text = m[3].replace(/\*\*|`/g, '').trim();
          const l = lanes.get(v);
          if ((l && l.lane === 'T0') || /no gameplay change/i.test(text)) continue; // lead/infra lands
          out.push({ v, date: m[2], text, ...l });
        }
        out.sort((a, b) => (b as { v: number }).v - (a as { v: number }).v);
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');
        res.end(JSON.stringify(out.slice(0, 40)));
      });
    },
  };
}

// base './' => the build works from any static host or sub-path (GitHub Pages, Netlify, Vercel, file server).
export default defineConfig({
  base: './',
  define: { __ENDPOINT_VERSION__: JSON.stringify(endpointVersion()), __BUILD_ID__: JSON.stringify(buildId()) },
  plugins: [debouncedReload(), whatsNew()],
  server: {
    host: false,
    port: 5999,
    watch: { ignored: ['**/.smoke/**', '**/docs/**', '**/scripts/**', '**/dist/**'] },
  },
  build: {
    target: 'es2022',
    outDir: process.env.OUT_DIR || 'dist',
    emptyOutDir: true,
    chunkSizeWarningLimit: 4000,
    assetsInlineLimit: 0,
    // Z02: scripts/perf/profile.mjs + hitch-tour.mjs build with GCA_SOURCEMAP=1 so CDP profiles resolve to src/ files
    // Z12: the big, rarely changing libraries in their own chunks: fetched in parallel with the game code and still
    // cached by returning players after a deploy (Rapier's inlined WASM is ~4 MB of the old single 22 MB chunk)
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'rapier', test: /node_modules[\\/]@dimforge[\\/]rapier3d-compat/, priority: 20 },
            { name: 'three', test: /node_modules[\\/]three[\\/]/, priority: 10 },
          ],
        },
      },
    },
    // Z12: scripts/perf/bundle.mjs builds with GCA_SOURCEMAP=hidden (maps on disk, no sourceMappingURL comment)
    sourcemap: process.env.GCA_SOURCEMAP === '1' ? true : process.env.GCA_SOURCEMAP === 'hidden' ? 'hidden' : false,
  },
});
