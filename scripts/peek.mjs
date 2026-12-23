// node scripts/peek.mjs <smoke pid> "<js returning a value, g = window.__game>": evaluates in the page of a running smoke
const [pid, js] = [Number(process.argv[2]), process.argv[3]];
const list = () => fetch('http://127.0.0.1:9229/json').then((r) => r.json()).catch(() => null);
let l = await list();
if (!l) { process._debugProcess(pid); for (let i = 0; i < 20 && !l; i++) { await new Promise((r) => setTimeout(r, 250)); l = await list(); } }
if (!l) { console.log('no inspector'); process.exit(1); }
const ws = new WebSocket(l[0].webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
const expression = `(async () => {
  if (process.pid !== ${pid}) return 'wrong process ' + process.pid;
  const pw = process.getBuiltinModule('module').createRequire(process.cwd() + '/scripts/smoke.mjs')('playwright');
  const objs = [...pw.chromium._connection._objects.values()];
  const page = objs.find((o) => o._type === 'Page');
  if (!page) return 'no page: ' + [...new Set(objs.map((o) => o._type))];
  const t = Date.now();
  return Promise.race([
    page.evaluate((c) => new Function('g', c)(window.__game), ${JSON.stringify(js)}).then((v) => JSON.stringify(v) + ' in ' + (Date.now() - t) + ' ms'),
    new Promise((r) => setTimeout(r, 40000, 'page did not answer in 40 s')),
  ]);
})()`;
ws.onmessage = (m) => { const r = JSON.parse(m.data); if (r.id === 1) { console.log(r.result?.result?.value ?? JSON.stringify(r)); process.exit(0); } };
ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
setTimeout(() => { console.log('timeout'); process.exit(1); }, 50000);
