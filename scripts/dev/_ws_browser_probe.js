// Probe in-page WebSocket judge events with timestamps and close codes.
const { spawn } = require('child_process');
const os = require('os');
const path = require('path');
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9337;
const BASE = process.env.JB_URL || 'http://127.0.0.1:8000';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function getTarget() {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const list = await r.json();
      const page = list.find(t => t.type === 'page');
      if (page) return page.webSocketDebuggerUrl;
    } catch (e) {}
    await sleep(250);
  }
  throw new Error('no chrome target');
}

async function api(pathname, opts = {}) {
  const r = await fetch(BASE + pathname, {
    method: opts.method || 'GET',
    headers: { 'Content-Type': 'application/json', ...(opts.token ? { Authorization: 'Bearer ' + opts.token } : {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  let data = null; try { data = await r.json(); } catch (e) {}
  return { status: r.status, data };
}

async function main() {
  const stamp = Date.now().toString().slice(-6);
  const u = { username: 'probe_' + stamp, password: 'Password123!' };
  const reg = await api('/api/register', { method: 'POST', body: u });
  const token = reg.data?.token;
  const profile = path.join(os.tmpdir(), 'jb-wsprobe-' + Date.now());
  const proc = spawn(CHROME, ['--headless=new', '--disable-gpu', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, '--no-first-run', BASE + '/'], { stdio: 'ignore' });
  let ws;
  try {
    const wsUrl = await getTarget();
    ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
    let id = 0; const pending = new Map();
    ws.addEventListener('message', (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); p(m); } });
    const send = (method, params = {}) => new Promise((resolve) => { const i = ++id; pending.set(i, resolve); ws.send(JSON.stringify({ id: i, method, params })); });
    const ev = async (expr) => {
      const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      return r.result?.result?.value;
    };
    await sleep(1500);
    const out = await ev(`new Promise((resolve) => {
      const events = []; const t0 = Date.now();
      const w = new WebSocket((location.protocol === 'https:' ? 'wss:' : 'ws:') + '//' + location.host + '/api/ws/judge');
      w.onopen = () => { events.push({ t: Date.now() - t0, ev: 'open' }); w.send(JSON.stringify({ problem_id: 'two-sum', code: 'print(0)', language: 'python', use_adversarial: true, use_analysis: true, token: ${JSON.stringify(token)} })); };
      w.onmessage = (e) => { let d = e.data; try { const j = JSON.parse(d); d = j.phase + ':' + (j.message || j.type || ''); } catch (_) {} events.push({ t: Date.now() - t0, ev: 'msg', d: String(d).slice(0, 120) }); };
      w.onerror = () => events.push({ t: Date.now() - t0, ev: 'error' });
      w.onclose = (e) => { events.push({ t: Date.now() - t0, ev: 'close', code: e.code, reason: e.reason, wasClean: e.wasClean }); resolve(events); };
      setTimeout(() => resolve(events.concat([{ t: Date.now() - t0, ev: 'timeout' }])), 90000);
    })`);
    console.log(JSON.stringify(out, null, 2));
  } finally {
    if (ws) try { ws.close(); } catch (e) {}
    proc.kill();
  }
}
main().catch(e => { console.error('FAILED', e); process.exit(1); });
