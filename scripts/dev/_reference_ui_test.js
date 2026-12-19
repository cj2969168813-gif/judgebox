// Real-browser regression for the "standard answer" unlock flow.
// Flow: learner opens a user-created public problem -> sample button active but
// reference withheld -> clicking sample/tab gives "submit once to unlock" hint ->
// learner submits wrong code through the UI (WS judge) -> reference unlocks and
// can be viewed + filled into the editor.
const { spawn } = require('child_process');
const os = require('os');
const path = require('path');
const fs = require('fs');

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9337;
const BASE = process.env.JB_URL || 'http://127.0.0.1:8000';
const URL = BASE + '/';
const PROBLEMS_DIR = 'D:\\黑客松\\judgebox\\problems';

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

async function openBrowser() {
  const profile = path.join(os.tmpdir(), 'jb-ref-' + Date.now());
  const proc = spawn(CHROME, [
    '--headless=new', '--disable-gpu', `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`, '--no-first-run', '--window-size=1400,950', URL,
  ], { stdio: 'ignore' });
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
  return { proc, ws, cdp, errors, consoleMsgs };
}

async function login(cdp, user) {
  await cdp.waitFor(`document.querySelectorAll('.problem-card').length > 0`, 15000);
  await cdp.click('[data-action="showAuthModal"]');
  await cdp.waitFor(`!!document.getElementById('authOverlay')`);
  await cdp.type('#authUsername', user.username);
  await cdp.type('#authPassword', user.password);
  await cdp.click('#authSubmitBtn');
  return await cdp.waitFor(`!!document.querySelector('.user-badge-click')`, 10000);
}

const SOLUTION = `nums = list(map(int, input().split()))\ntarget = int(input())\nseen = {}\nfor i, n in enumerate(nums):\n    c = target - n\n    if c in seen:\n        print(seen[c], i)\n        break\n    seen[n] = i`;

async function main() {
  const stamp = Date.now().toString().slice(-7);
  const results = {};
  const owner = { username: 'ref_owner_' + stamp, password: 'Password123!' };
  const learner = { username: 'ref_learner_' + stamp, password: 'Password123!' };
  const regO = await api('/api/register', { method: 'POST', body: owner });
  const regL = await api('/api/register', { method: 'POST', body: learner });
  if (regO.status !== 200 || regL.status !== 200) throw new Error('seed failed ' + JSON.stringify([regO, regL]));
  const ownerToken = regO.data.token;
  const ownerId = regO.data.user_id;
  const pid = 'refui_' + stamp;
  const pdir = path.join(PROBLEMS_DIR, pid);
  fs.mkdirSync(pdir, { recursive: true });
  fs.writeFileSync(path.join(pdir, 'problem.json'), JSON.stringify({
    id: pid, title: '参考题解回归题 ' + stamp, description: '给定数组与目标和，输出两个下标，用空格分隔。输入：第一行数组，第二行目标和。',
    difficulty: 'easy', time_limit_ms: 2000, memory_limit_mb: 128, tags: ['test'], user_id: ownerId,
    is_public: true, starter_code: '', sample_solution: SOLUTION,
    public_cases: [{ case_id: 'pub1', stdin: '2 7 11 15\n9\n', expected: '0 1' }], created_at: Date.now() / 1000,
  }, null, 2), 'utf8');
  fs.writeFileSync(path.join(pdir, 'hidden.json'), JSON.stringify({ cases: [] }), 'utf8');
  results.problemId = pid;

  const browser = await openBrowser();
  const { cdp, errors, consoleMsgs } = browser;
  try {
    results.learnerLogin = await login(cdp, learner);

    // open the user-created problem
    await cdp.eval(`(() => { const c = [...document.querySelectorAll('.problem-card')].find(el => el.dataset.problemId === ${JSON.stringify(pid)}); if (c) c.click(); })()`);
    await cdp.waitFor(`!!currentProblem && currentProblem.id === ${JSON.stringify(pid)}`, 8000);
    await sleep(600);
    results.beforeSubmit = await cdp.eval(`(() => {
      const b = document.getElementById('sampleBtn');
      return { sampleBtnDisabled: b.disabled, hasReference: !!currentProblem.has_reference, hasSolution: !!currentProblem.sample_solution };
    })()`);

    // click sample button before any submission -> 403 toast, editor untouched
    await cdp.eval(`editor.setValue('# my attempt\\nprint(0)\\n')`);
    await cdp.click('#sampleBtn');
    await sleep(600);
    results.preSubmitClick = await cdp.eval(`(() => {
      const toasts = [...document.querySelectorAll('.toast')].map(t => t.textContent);
      return { toast: toasts.join(' | '), editor: editor.getValue() };
    })()`);

    // solutions tab shows the locked reference card
    await cdp.click('.ptab[data-ptab="solutions"]');
    await sleep(900);
    results.lockedCard = await cdp.eval(`(() => {
      const card = document.querySelector('.reference-card');
      return { shown: !!card, text: card ? card.innerText.slice(0,200) : '' };
    })()`);
    await cdp.click('#referenceToggleBtn');
    await sleep(700);
    results.preSubmitToggle = await cdp.eval(`(() => ({
      toast: [...document.querySelectorAll('.toast')].map(t => t.textContent).join(' | '),
      codeVisible: document.getElementById('referenceCode')?.style.display !== 'none',
      codeText: (document.getElementById('referenceCode')?.textContent || '').slice(0,60),
    }))()`);

    // real user submission via WS with adversarials/analysis off for a quick run
    await cdp.eval(`(() => { const a = document.getElementById('adversarialToggle'); if (a.checked) a.click(); const b = document.getElementById('analysisToggle'); if (b.checked) b.click(); })()`);
    await cdp.eval(`editor.setValue('print(0)')`);
    await sleep(200);
    await cdp.click('#submitBtn');
    const submitted = await cdp.waitFor(`!!document.querySelector('#resultsBody .score-card') && !!document.querySelector('#resultsBody .score-big')`, 90000);
    await sleep(700);
    results.submit = {
      done: submitted,
      scoreCard: await cdp.eval(`document.querySelector('#resultsBody .score-card')?.innerText || ''`),
      progressTail: await cdp.eval(`[...document.querySelectorAll('#resultsBody .progress-step')].map(e => e.innerText.trim()).slice(-4)`),
      toast: await cdp.eval(`[...document.querySelectorAll('.toast')].map(t => t.textContent).join(' | ')`),
    };

    // after one submission the sample button should now load the reference (inline confirm overwrites code)
    await cdp.click('#sampleBtn');
    await sleep(700);
    results.postSubmitClick = await cdp.eval(`(() => ({
      confirmShown: !!document.querySelector('.inline-confirm'),
      confirmText: document.querySelector('.inline-confirm')?.innerText || '',
      hasSolution: !!currentProblem.sample_solution,
      toast: [...document.querySelectorAll('.toast')].map(t => t.textContent).join(' | '),
    }))()`);
    if (results.postSubmitClick.confirmShown) {
      await cdp.eval(`document.querySelector('.inline-confirm .inline-confirm-ok')?.click()`);
      await sleep(500);
    }
    results.editorAfterFill = await cdp.eval(`editor.getValue().slice(0, 120)`);
    results.filled = await cdp.eval(`editor.getValue().includes('seen')`);

    // solutions tab now shows unlocked card + code
    await cdp.click('.ptab[data-ptab="solutions"]');
    await sleep(900);
    await cdp.click('#referenceToggleBtn');
    await sleep(700);
    results.unlockedCard = await cdp.eval(`(() => {
      const card = document.querySelector('.reference-card');
      const code = document.getElementById('referenceCode');
      return { text: card ? card.innerText.slice(0,160) : '', codeShown: code ? code.style.display !== 'none' : false, code: code ? code.textContent.slice(0,60) : '' };
    })()`);

    // 375px mobile no horizontal overflow with reference card visible
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 375, height: 780, deviceScaleFactor: 1, mobile: true });
    await sleep(500);
    results.mobile = await cdp.eval(`({ innerWidth: window.innerWidth, scrollWidth: document.documentElement.scrollWidth })`);
    await cdp.send('Emulation.clearDeviceMetricsOverride');

    results.jsErrors = errors;
    results.consoleMsgs = consoleMsgs;
    console.log(JSON.stringify(results, null, 2));
  } finally {
    try { browser.ws.close(); } catch (e) {}
    browser.proc.kill();
    // cleanup: problem directory + test users handled by caller script
    try { fs.rmSync(pdir, { recursive: true, force: true }); } catch (e) {}
    console.error('CLEANUP_USERS=' + owner.username + ',' + learner.username);
  }
}
main().catch(e => { console.error('FAILED', e); process.exit(1); });
