// User-perspective E2E: judge submission via UI (WS), publish solution, export report, comment delete confirm.
// No npm deps (Node 22 global WebSocket/fetch).
const { spawn } = require('child_process');
const os = require('os');
const path = require('path');

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9336;
const BASE = process.env.JB_URL || 'http://127.0.0.1:8000';
const URL = BASE + '/';

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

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
    if (res.exceptionDetails) throw new Error('eval error: ' + JSON.stringify(res.exceptionDetails.exception && res.exceptionDetails.exception.description || res.exceptionDetails));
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
    headers: { 'Content-Type': 'application/json', ...(opts.token ? { Authorization: 'Bearer ' + opts.token } : {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  let data = null;
  try { data = await r.json(); } catch (e) {}
  return { status: r.status, data };
}

async function main() {
  const stamp = Date.now().toString().slice(-7);
  const results = {};
  const created = { users: [] };
  const dave = { username: 'ux_dave_' + stamp, password: 'Password123!' };
  const reg = await api('/api/register', { method: 'POST', body: dave });
  if (reg.status !== 200) throw new Error('seed register failed ' + JSON.stringify(reg));
  created.users.push(dave.username);
  const login = await api('/api/login', { method: 'POST', body: dave });
  const token = login.data.token;
  const uid = login.data.user_id;

  const profile = path.join(os.tmpdir(), 'jb-ux2-' + Date.now());
  const proc = spawn(CHROME, [
    '--headless=new', '--disable-gpu', `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`, '--no-first-run', '--window-size=1400,950', URL,
  ], { stdio: 'ignore' });
  let ws;
  try {
    const wsUrl = await getTarget();
    ws = new WebSocket(wsUrl);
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

    await cdp.waitFor(`document.querySelectorAll('.problem-card').length > 0`, 15000);

    // Login via UI
    await cdp.click('[data-action="showAuthModal"]');
    await cdp.waitFor(`!!document.getElementById('authOverlay')`);
    await cdp.type('#authUsername', dave.username);
    await cdp.type('#authPassword', dave.password);
    await cdp.click('#authSubmitBtn');
    results.login = { loggedIn: await cdp.waitFor(`!!document.querySelector('.user-badge-click')`, 10000) };

    // Open public problem two-sum
    await cdp.eval(`(() => { const c = [...document.querySelectorAll('.problem-card')].find(el => el.dataset.problemId === 'two-sum'); (c || document.querySelector('.problem-card')).click(); })()`);
    await cdp.waitFor(`!!currentProblem && currentProblem.id === 'two-sum'`, 8000);
    await sleep(700);
    results.openProblem = { title: await cdp.eval(`document.getElementById('problemTitle')?.innerText || ''`) };

    // Wrong answer first: submit incorrect code
    await cdp.eval(`editor.setValue('print(0)')`);
    await cdp.click('#submitBtn');
    const wrongDone = await cdp.waitFor(`!!document.querySelector('#resultsBody .score-card')`, 60000);
    await sleep(600);
    results.wrongSubmit = {
      done: wrongDone,
      scoreCard: await cdp.eval(`document.querySelector('#resultsBody .score-card')?.innerText || ''`),
      hasExportBtn: await cdp.eval(`!!document.querySelector('#resultsBody [data-action="downloadReport"]')`),
      progress: await cdp.eval(`[...document.querySelectorAll('#resultsBody .progress-step')].map(e => e.innerText.trim()).slice(-4)`),
    };

    // Correct code: two-sum sample solution
    const solRes = await api('/api/problems/two-sum');
    const sample = solRes.data?.sample_solution || '';
    results.hasSampleFromOwnerApi = !!sample;
    await cdp.eval(`editor.setValue(${JSON.stringify(sample || 'nums = list(map(int, input().split()))\ntarget = int(input())\nseen = {}\nfor i, n in enumerate(nums):\n    c = target - n\n    if c in seen:\n        print(seen[c], i)\n        break\n    seen[n] = i')})`);
    await sleep(300);
    await cdp.click('#submitBtn');
    const acDone = await cdp.waitFor(`!!document.querySelector('#resultsBody .score-card') && document.querySelector('#resultsBody .score-big')?.innerText.trim() === '100'`, 180000);
    await sleep(800);
    results.acSubmit = {
      done: acDone,
      scoreCard: await cdp.eval(`document.querySelector('#resultsBody .score-card')?.innerText || ''`),
      shareBtn: await cdp.eval(`document.querySelector('#resultsBody [data-action="toggleShareSolution"]')?.innerText || 'MISSING'`),
      exportBtn: await cdp.eval(`!!document.querySelector('#resultsBody [data-action="downloadReport"]')`),
      progress: await cdp.eval(`[...document.querySelectorAll('#resultsBody .progress-step')].map(e => e.innerText.trim()).slice(-4)`),
    };

    // Publish solution via UI
    const shared = await cdp.eval(`(() => { const b = document.querySelector('#resultsBody [data-action="toggleShareSolution"]'); if (b) { b.click(); return true; } return false; })()`);
    await sleep(900);
    results.share = {
      clicked: shared,
      btnText: await cdp.eval(`document.querySelector('#resultsBody [data-action="toggleShareSolution"]')?.innerText || 'MISSING'`),
    };
    await cdp.click('.ptab[data-ptab="solutions"]');
    await sleep(900);
    results.solutionsTab = {
      hasDave: await cdp.eval(`document.getElementById('solutionsBox')?.innerText?.includes(${JSON.stringify(dave.username)}) || false`),
      text: await cdp.eval(`document.getElementById('solutionsBox')?.innerText?.slice(0,300) || ''`),
    };

    // Export report via API (same as button fetch)
    const report = await fetch(BASE + '/api/report/' + (await cdp.eval(`document.querySelector('#resultsBody [data-action="downloadReport"]')?.dataset.id || ''`)), { headers: { Authorization: 'Bearer ' + token } });
    results.report = { status: report.status, contentType: report.headers.get('content-type') || '' };

    // Comment post + delete with inline confirm
    await cdp.click('.ptab[data-ptab="comments"]');
    await sleep(900);
    await cdp.eval(`(() => { const el = document.querySelector('#commentsBox textarea, #commentsBox input'); el.value = 'E2E 评论 ' + ${JSON.stringify(stamp)}; el.dispatchEvent(new Event('input',{bubbles:true})); return true; })()`);
    await cdp.click('#commentSendBtn');
    await sleep(1000);
    const myComment = `E2E 评论 ${stamp}`;
    results.commentPost = { posted: await cdp.eval(`document.getElementById('commentsBox')?.innerText?.includes(${JSON.stringify(myComment)}) || false`) };
    await cdp.eval(`(() => { const del = [...document.querySelectorAll('#commentsBox [data-action="deleteComment"]')].find(b => (b.closest('.comment-item')?.innerText || '').includes(${JSON.stringify(myComment)})); if (del) { del.click(); return true; } return false; })()`);
    await sleep(400);
    results.commentConfirm = { shown: await cdp.eval(`!!document.querySelector('.inline-confirm')`) };
    await cdp.eval(`document.querySelector('.inline-confirm .inline-confirm-ok')?.click()`);
    await sleep(1000);
    results.commentDelete = {
      stillThere: await cdp.eval(`document.getElementById('commentsBox')?.innerText?.includes(${JSON.stringify(myComment)}) || false`),
      text: await cdp.eval(`document.getElementById('commentsBox')?.innerText?.slice(0,400) || ''`),
    };

    // My submissions list shows the two submissions
    await cdp.click('[data-action="enterSubmissionsMode"]');
    await sleep(1200);
    results.mySubmissions = { text: await cdp.eval(`document.getElementById('submissionsPanel')?.innerText?.slice(0,400) || ''`) };

    // Leaderboard shows dave
    await cdp.click('[data-action="goHome"]');
    await sleep(700);
    await cdp.eval(`(() => { const c = [...document.querySelectorAll('.problem-card')].find(el => el.dataset.problemId === 'two-sum'); (c || document.querySelector('.problem-card')).click(); })()`);
    await cdp.waitFor(`!!currentProblem && currentProblem.id === 'two-sum'`, 8000);
    await sleep(500);
    await cdp.click('.ptab[data-ptab="leaderboard"]');
    await sleep(900);
    results.leaderboard = { hasDave: await cdp.eval(`document.getElementById('leaderboardBox')?.innerText?.includes(${JSON.stringify(dave.username)}) || false`), text: await cdp.eval(`document.getElementById('leaderboardBox')?.innerText?.slice(0,300) || ''`) };

    results.jsErrors = errors;
    results.consoleMsgs = consoleMsgs;
    console.log(JSON.stringify({ results, created, stamp, uid }, null, 2));
  } finally {
    if (ws) try { ws.close(); } catch (e) {}
    proc.kill();
  }
}
main().catch(e => { console.error('FAILED', e); process.exit(1); });
