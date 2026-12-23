/**
 * How a commit gets onto main: the endpoint bump, the fast-forward and the push. Shared by land.mjs (a lane lands) and
 * referee.mjs (a breaking merge is taken back). The caller holds the "land" lock around fastForwardMain + pushMain.
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CTRL, MAIN, appendLine, git, readJson, writeJson } from './paths.mjs';

const version = (s) => Number((/^Endpoint version:\s*(\d+)/m.exec(s) || [])[1] || 0);

/**
 * In `cwd`'s public/endpoint.md: "Endpoint version" + 1, a Changelog line, the features section compiled from
 * public/endpoint/features/*.md. Returns the new version; throws when the file has no Changelog.
 */
export function bumpEndpoint(cwd, changelog) {
  const epPath = join(cwd, 'public', 'endpoint.md');
  let ep = readFileSync(epPath, 'utf8');
  const N = Math.max(version(ep), version(readFileSync(join(MAIN, 'public', 'endpoint.md'), 'utf8'))) + 1;
  const d = new Date();
  const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  ep = ep.replace(/^Endpoint version:.*$/m, `Endpoint version: ${N} · ${date}`);
  const clHead = /^## Changelog.*$/m.exec(ep);
  if (!clHead) throw new Error('public/endpoint.md has no "## Changelog" heading.');
  const at = clHead.index + clHead[0].length;
  const entry = `\n\n- **v${N} · ${date}:** ${changelog.replace(/^\s+/, '')}`;
  ep = ep.slice(0, at) + entry + ep.slice(at).replace(/^\n+/, '\n\n');
  // generated part-4 features section
  const fragDir = join(cwd, 'public', 'endpoint', 'features');
  if (existsSync(fragDir)) {
    const frags = readdirSync(fragDir).filter((f) => f.endsWith('.md')).sort()
      .map((f) => readFileSync(join(fragDir, f), 'utf8').trim()).filter(Boolean);
    const body = frags.length ? frags.join('\n\n') : '_Nothing yet._';
    const B = '<!-- features:begin -->';
    const E = '<!-- features:end -->';
    if (ep.includes(B) && ep.includes(E)) {
      ep = ep.slice(0, ep.indexOf(B) + B.length) + '\n\n' + body + '\n\n' + ep.slice(ep.indexOf(E));
    }
  }
  writeFileSync(epPath, ep);
  return N;
}

/**
 * Fast-forward main to `rev` in the main checkout (what the live preview serves). Returns null when done, else
 * { dirty } (the main checkout has local changes: nobody may edit it) or { error }.
 */
export async function fastForwardMain(rev) {
  const dirty = git(['status', '--porcelain', '-uno'], MAIN).out;
  if (dirty) return { dirty };
  let ff = null;
  for (let i = 0; i < 4; i++) {
    ff = git(['merge', '--ff-only', '-q', rev], MAIN);
    if (ff.code === 0) return null;
    await new Promise((res) => setTimeout(res, 4000)); // OneDrive may hold a file briefly
  }
  return { error: ff.out + ff.err };
}

/** Push main to origin/<pushBranch> (never origin main: that is the live Netlify app), throttled by pushEveryMin. */
export function pushMain(cfg, hash) {
  const lastPush = readJson(join(CTRL, 'last-push.json'), { at: 0 });
  const every = cfg.pushEveryMin;
  if (!(every === 0 || (every > 0 && Date.now() - lastPush.at > every * 60_000))) return false;
  const branch = cfg.pushBranch && cfg.pushBranch !== 'main' ? cfg.pushBranch : 'part4'; // never the live app
  const p = git(['push', '-q', 'origin', `main:refs/heads/${branch}`], MAIN, { timeout: 180_000 });
  if (p.code === 0) {
    writeJson(join(CTRL, 'last-push.json'), { at: Date.now(), hash });
    return true;
  }
  appendLine(join(CTRL, 'alerts.md'), `- ${new Date().toISOString()} push failed: ${(p.err || p.out).slice(0, 300)}`);
  return false;
}
