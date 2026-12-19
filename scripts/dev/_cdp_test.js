// Lightweight CDP driver for headless verification (no deps; Node 22 global WebSocket/fetch).
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9333;
const URL = process.env.JB_URL || 'http://127.0.0.1:8000/';

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function getTarget() {
  for (let i = 0; i < 60; i++) {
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
    if (res.exceptionDetails) throw new Error('eval error: ' + JSON.stringify(res.exceptionDetails.exception && res.exceptionDetails.exception.description || res.exceptionDetails));
    return res.result.value;
  }
}

async function main() {
  const profile = path.join(os.tmpdir(), 'jb-cdp-' + Date.now());
  const proc = spawn(CHROME, [
    '--headless=new', '--disable-gpu', `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`, '--no-first-run', '--window-size=1400,950', URL,
  ], { stdio: 'ignore' });
  try {
    const wsUrl = await getTarget();
    const ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
    const cdp = new CDP(ws);
    const errors = [];
    const consoleMsgs = [];
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await cdp.send('Log.enable');
    cdp.on('Runtime.exceptionThrown', p => errors.push('EXC: ' + (p.exceptionDetails.exception?.description || p.exceptionDetails.text)));
    cdp.on('Runtime.consoleAPICalled', p => {
      if (p.type === 'error' || p.type === 'warning') consoleMsgs.push(p.type.toUpperCase() + ': ' + p.args.map(a => a.value ?? a.description ?? '').join(' '));
    });
    cdp.on('Log.entryAdded', p => {
      if (p.entry.level === 'error' || p.entry.level === 'warning') consoleMsgs.push('LOG ' + p.entry.level + ': ' + p.entry.text + ' ' + (p.entry.url || ''));
    });

    await sleep(1500);
    const out = {};
    out.title = await cdp.eval('document.title');
    out.cards = await cdp.eval('document.querySelectorAll(".problem-card").length');
    out.mode = await cdp.eval('document.querySelector("#mainArea").className');
    out.csp = await cdp.eval('document.querySelector("meta[http-equiv=Content-Security-Policy]")?.content || "header"');

    // Test search input binding
    await cdp.eval(`(() => { const el = document.getElementById('landingSearch'); el.value = 'spring'; el.dispatchEvent(new Event('input', {bubbles:true})); })()`);
    await sleep(300);
    out.searchCards = await cdp.eval('document.querySelectorAll(".problem-card").length');
    out.sidebarSynced = await cdp.eval('document.getElementById("sidebarSearch").value');
    await cdp.eval(`(() => { const el = document.getElementById('landingSearch'); el.value = ''; el.dispatchEvent(new Event('input', {bubbles:true})); })()`);

    // Difficulty filter
    await cdp.eval(`document.querySelector('#landingFilters [data-filter="easy"]').click()`);
    await sleep(200);
    out.easyActive = await cdp.eval(`document.querySelector('#landingFilters [data-filter="easy"]').classList.contains('active')`);
    await cdp.eval(`document.querySelector('#landingFilters [data-filter="all"]').click()`);

    // Algo filter toggle
    await cdp.eval(`document.getElementById('algoFilterToggle').click()`);
    await sleep(200);
    out.algoOpen = await cdp.eval(`document.getElementById('algoFilter').style.display`);
    const firstTag = await cdp.eval(`(() => { const b = document.querySelector('#algoFilter [data-action="setAlgoFilter"]:not([data-algo="all"])'); if (b) { b.click(); return b.dataset.algo; } return null; })()`);
    out.firstTag = firstTag;
    await sleep(200);
    out.tagActive = await cdp.eval(`document.querySelector('#algoFilter .filter-btn.active')?.dataset.algo || null`);

    // Auth modal open/close via data-action
    await cdp.eval(`document.querySelector('[data-action="showAuthModal"]').click()`);
    await sleep(300);
    out.authModalShown = await cdp.eval(`!!document.getElementById('authOverlay')`);
    await cdp.eval(`document.querySelector('[data-action="switchAuthMode"]').click()`);
    await sleep(200);
    out.authModeRegister = await cdp.eval(`document.getElementById('authSubmitBtn').dataset.mode`);
    await cdp.eval(`document.querySelector('[data-action="closeAuthModal"]').click()`);
    await sleep(200);
    out.authModalClosed = await cdp.eval(`!document.getElementById('authOverlay')`);

    // Generate panel opening
    await cdp.eval(`document.querySelector('#landingPage [data-action="enterGenerateMode"]').click()`);
    await sleep(300);
    out.genPanelShown = await cdp.eval(`document.getElementById('generatePanel').style.display !== 'none'`);
    await cdp.eval(`document.getElementById('genPublicCount').value = '7'; document.getElementById('genPublicCount').dispatchEvent(new Event('input', {bubbles:true}));`);
    out.genPublicVal = await cdp.eval(`document.getElementById('genPublicVal').textContent`);
    await cdp.eval(`document.querySelector('[data-action="toggleGenSettings"]').click()`);
    await sleep(150);
    out.genSettingsOpen = await cdp.eval(`document.getElementById('genSettings').classList.contains('open')`);

    // Go home
    await cdp.eval(`document.querySelector('[data-action="goHome"]').click()`);
    await sleep(200);
    out.afterHomeLanding = await cdp.eval(`document.getElementById('landingPage').style.display !== 'none'`);

    // Select a problem card
    await cdp.eval(`document.querySelector('.problem-card').click()`);
    await sleep(1200);
    out.problemSelected = await cdp.eval(`!!currentProblem && currentProblem.id`);
    out.problemPanelShown = await cdp.eval(`document.getElementById('problemPanel').style.display !== 'none'`);
    // Tabs
    await cdp.eval(`document.querySelector('.ptab[data-ptab="solutions"]').click()`);
    await sleep(600);
    out.solTabShown = await cdp.eval(`document.getElementById('ptab-solutions').style.display !== 'none'`);
    // Debug sample run button if present
    const dbg = await cdp.eval(`!!document.querySelector('[data-action="debugSampleRun"]')`);
    out.hasDebugBtn = dbg;

    // Keyboard activation of a data-action div (user badge/clickable) if exists
    await cdp.eval(`document.querySelector('[data-action="enterFeedMode"]').click()`).catch(() => {});

    out.jsErrors = errors;
    out.consoleMsgs = consoleMsgs;
    console.log(JSON.stringify(out, null, 2));
    ws.close();
  } finally {
    proc.kill();
  }
}
main().catch(e => { console.error('FAILED', e); process.exit(1); });
