// Real-browser check: code analysis panel must display Chinese labels/text.
const { spawn } = require('child_process');
const os = require('os');
const path = require('path');
const fs = require('fs');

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

class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map(); this.handlers = {};
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error))); else resolve(msg.result);
      } else if (msg.method) {
        (this.handlers[msg.method] || []).forEach(fn => fn(msg.params));
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  on(method, fn) { (this.handlers[method] = this.handlers[method] || []).push(fn); }
  async eval(expr) {
    const res = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) throw new Error('eval error: ' + JSON.stringify(res.exceptionDetails));
    return res.result.value;
  }
  async click(sel) {
    return await this.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if(!el) return 'NOT_FOUND'; el.click(); return 'OK'; })()`);
  }
  async type(sel, val) {
    return await this.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if(!el) return 'NOT_FOUND'; el.value = ${JSON.stringify(val)}; el.dispatchEvent(new Event('input',{bubbles:true})); el.dispatchEvent(new Event('change',{bubbles:true})); return 'OK'; })()`);
  }
  async waitFor(fnExpr, timeout = 8000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      if (await this.eval(fnExpr)) return true;
      await sleep(200);
    }
    return false;
  }
}

async function api(pathname, opts = {}) {
  const r = await fetch(BASE + pathname, {
    method: opts.method || 'GET',
    headers: { 'Content-Type': 'application/json' },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  let data = null;
  try { data = await r.json(); } catch (e) {}
  return { status: r.status, data };
}

async function main() {
  const stamp = Date.now().toString().slice(-8);
  const user = { username: 'ux_lang_' + stamp, password: 'Password123!' };
  const reg = await api('/api/register', { method: 'POST', body: user });
  if (reg.status !== 200) throw new Error('register failed ' + JSON.stringify(reg));

  const profile = path.join(os.tmpdir(), 'jb-lang-' + Date.now());
  const proc = spawn(CHROME, [
    '--headless=new', '--disable-gpu', `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`, '--no-first-run', '--window-size=1400,950', BASE + '/',
  ], { stdio: 'ignore' });

  let ws;
  try {
    ws = new WebSocket(await getTarget());
    await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
    const cdp = new CDP(ws);
    const errors = [];
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    cdp.on('Runtime.exceptionThrown', p => errors.push(p.exceptionDetails.exception?.description || p.exceptionDetails.text));

    await cdp.waitFor(`document.querySelectorAll('.problem-card').length > 0`, 15000);
    await cdp.click('[data-action="showAuthModal"]');
    await cdp.waitFor(`!!document.getElementById('authOverlay')`);
    await cdp.type('#authUsername', user.username);
    await cdp.type('#authPassword', user.password);
    await cdp.click('#authSubmitBtn');
    const loggedIn = await cdp.waitFor(`!!document.querySelector('.user-badge-click')`, 10000);

    await cdp.eval(`(() => { const c = [...document.querySelectorAll('.problem-card')].find(el => el.dataset.problemId === 'two-sum'); if (c) c.click(); })()`);
    await cdp.waitFor(`!!currentProblem && currentProblem.id === 'two-sum'`, 8000);
    await sleep(500);

    // adversarial off for a faster run; analysis stays on
    await cdp.eval(`(() => { const a = document.getElementById('adversarialToggle'); if (a.checked) a.click(); })()`);
    await cdp.eval(`editor.setValue('a, b = map(int, input().split())\\nprint(a + b)')`);
    await cdp.click('#submitBtn');
    const done = await cdp.waitFor(`!!document.querySelector('#resultsBody .score-card') && !!document.querySelector('#resultsBody .analysis-panel')`, 120000);
    await sleep(500);

    const panel = await cdp.eval(`(() => {
      const p = document.querySelector('#resultsBody .analysis-panel');
      return p ? p.innerText : '';
    })()`);
    console.log(JSON.stringify({
      loggedIn,
      done,
      panel,
      panelPresent: panel.length > 0,
      jsErrors: errors,
      username: user.username,
    }, null, 2));
  } finally {
    try { ws && ws.close(); } catch (e) {}
    proc.kill();
  }
}
main().catch(e => { console.error('FAILED', e); process.exit(1); });
