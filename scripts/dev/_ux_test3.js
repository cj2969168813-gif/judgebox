// UX feature checks: onboarding guide, next-step advice, load-failure retry, status retry, cancel judge.
const { spawn } = require('child_process');
const os = require('os');
const path = require('path');

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9337;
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
  async waitFor(fnExpr, timeout = 8000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      if (await this.eval(fnExpr)) return true;
      await sleep(200);
    }
    return false;
  }
}

async function main() {
  const results = {};
  const profile = path.join(os.tmpdir(), 'jb-ux3-' + Date.now());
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

    await cdp.waitFor(`document.querySelectorAll('.problem-card').length > 0`, 15000);

    // 1. Onboarding guide visible on first visit and can be dismissed + remembered
    results.onboarding = {
      visible: await cdp.eval(`getComputedStyle(document.getElementById('onboardingGuide')).display !== 'none'`),
      steps: await cdp.eval(`document.querySelectorAll('#onboardingGuide .onboarding-steps li').length`),
    };
    await cdp.click('[data-action="dismissOnboarding"]');
    await sleep(200);
    results.onboarding.dismissed = await cdp.eval(`getComputedStyle(document.getElementById('onboardingGuide')).display === 'none'`);
    await cdp.send('Page.reload');
    await sleep(1000);
    await cdp.waitFor(`document.readyState === 'complete' && document.querySelectorAll('.problem-card').length > 0 && !!document.getElementById('onboardingGuide')`, 15000);
    results.onboarding.staysDismissedAfterReload = await cdp.eval(`getComputedStyle(document.getElementById('onboardingGuide')).display === 'none'`);
    await cdp.click('[data-action="showOnboarding"]');
    await sleep(200);
    results.onboarding.reopenedByButton = await cdp.eval(`getComputedStyle(document.getElementById('onboardingGuide')).display !== 'none'`);

    // 2. Status retry: simulate API failure then click status
    await cdp.eval(`(() => { const orig = window.fetch; window._origFetch = orig; window.fetch = (u, o) => (String(u).includes('/api/health') ? Promise.reject(new Error('net')) : orig(u, o)); })()`);
    await cdp.click('#statusText');
    await sleep(800);
    results.healthFail = { text: await cdp.eval(`document.getElementById('statusText').textContent`) };
    await cdp.eval(`window.fetch = window._origFetch`);
    await cdp.click('#statusText');
    await sleep(800);
    results.healthRecover = { text: await cdp.eval(`document.getElementById('statusText').textContent`) };

    // 3. Problem load failure shows error state + retry works
    await cdp.eval(`(() => { const orig = window.fetch; window._origFetch2 = orig; window.fetch = (u, o) => (String(u).endsWith('/api/problems') ? Promise.reject(new Error('net-down')) : orig(u, o)); })()`);
    await cdp.eval(`retryLoadProblems()`);
    await sleep(800);
    results.loadFail = {
      landingHasError: await cdp.eval(`document.getElementById('landingGrid').innerText.includes('题目列表加载失败')`),
      retryBtn: await cdp.eval(`!!document.querySelector('[data-action="retryLoadProblems"]')`),
    };
    await cdp.eval(`window.fetch = window._origFetch2`);
    await cdp.click('[data-action="retryLoadProblems"]');
    results.loadRecover = await cdp.waitFor(`document.querySelectorAll('.problem-card').length > 0`, 8000);

    // 4. Next-step advice: open two-sum, submit wrong code, check advice box
    await cdp.eval(`(() => { const c = [...document.querySelectorAll('.problem-card')].find(el => el.dataset.problemId === 'two-sum'); (c || document.querySelector('.problem-card')).click(); })()`);
    await cdp.waitFor(`!!currentProblem && currentProblem.id === 'two-sum'`, 8000);
    await sleep(600);
    results.editorHasAdviceOnOpen = await cdp.eval(`!!document.querySelector('#resultsBody .next-step-box')`);
    await cdp.eval(`editor.setValue('print(0)')`);
    await cdp.click('#submitBtn');
    results.cancelBtnShown = await cdp.waitFor(`!!document.getElementById('cancelJudgeBtn')`, 8000);
    const wrongDone = await cdp.waitFor(`!!document.querySelector('#resultsBody .score-card')`, 60000);
    await sleep(500);
    results.wrongSubmit = {
      done: wrongDone,
      advice: await cdp.eval(`document.querySelector('#resultsBody .next-step-box')?.innerText || ''`),
    };

    // 5. Cancel a judge in flight
    await cdp.eval(`editor.setValue('print(0)')`);
    await cdp.click('#submitBtn');
    await cdp.waitFor(`!!document.getElementById('cancelJudgeBtn')`, 8000);
    await cdp.click('#cancelJudgeBtn');
    await sleep(600);
    results.cancel = {
      progressHasCancelMsg: await cdp.eval(`document.getElementById('resultsBody').innerText.includes('已停止等待')`),
      btnReenabled: await cdp.eval(`!document.getElementById('submitBtn').disabled`),
      cancelBtnRemoved: await cdp.eval(`!document.getElementById('cancelJudgeBtn')`),
    };

    results.jsErrors = errors;
    results.consoleMsgs = consoleMsgs;
    console.log(JSON.stringify(results, null, 2));
  } finally {
    if (ws) try { ws.close(); } catch (e) {}
    proc.kill();
  }
}
main().catch(e => { console.error('FAILED', e); process.exit(1); });
