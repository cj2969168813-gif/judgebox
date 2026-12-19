// Focused browser regression: "填入参考答案" button on a built-in problem + /api/run debug sample.
const { spawn } = require('child_process');
const os = require('os');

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
  async waitFor(fnExpr, timeout = 8000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      if (await this.eval(fnExpr)) return true;
      await sleep(150);
    }
    return false;
  }
}

async function main() {
  const results = {};
  const profile = require('path').join(os.tmpdir(), 'jb-sample-' + Date.now());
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
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    cdp.on('Runtime.exceptionThrown', p => errors.push('EXC: ' + (p.exceptionDetails.exception?.description || p.exceptionDetails.text)));

    await cdp.waitFor(`document.querySelectorAll('.problem-card').length > 0`, 15000);
    // open built-in public problem "two-sum"
    const opened = await cdp.eval(`(() => { const c = [...document.querySelectorAll('.problem-card')].find(el => el.dataset.problemId === 'two-sum'); if (!c) return false; c.click(); return true; })()`);
    results.opened = opened;
    await cdp.waitFor(`!!(currentProblem && currentProblem.id === 'two-sum')`, 8000);
    await cdp.waitFor(`document.getElementById('sampleBtn') && !document.getElementById('sampleBtn').disabled`, 5000);
    results.sampleBtn = await cdp.eval(`(() => { const b = document.getElementById('sampleBtn'); return { disabled: b.disabled, opacity: getComputedStyle(b).opacity, hasSample: !!(currentProblem && currentProblem.sample_solution) }; })()`);

    // put some custom code first, click sample, then confirm inline bubble
    await cdp.eval(`(() => { editor.setValue('# custom code\\nprint(0)\\n'); })()`);
    await cdp.eval(`document.getElementById('sampleBtn').click()`);
    await sleep(400);
    results.confirmShown = await cdp.eval(`!!document.querySelector('.inline-confirm')`);
    results.confirmButtons = await cdp.eval(`[...document.querySelectorAll('.inline-confirm button')].map(b => b.className + '|' + b.textContent.trim())`);
    if (results.confirmShown) {
      await cdp.eval(`(() => { const ok = document.querySelector('.inline-confirm .inline-confirm-ok'); if (ok) ok.click(); })()`);
      await sleep(500);
    }
    results.editorAfterFill = await cdp.eval(`editor.getValue().slice(0, 90)`);
    results.fillWorked = await cdp.eval(`editor.getValue().includes('def two_sum') || editor.getValue().includes('class Solution') || editor.getValue().trim().length > 30`);

    // debug sample run (/api/run) to verify the _time fix
    await cdp.eval(`document.getElementById('debugInputBtn').click()`);
    const runDone = await cdp.waitFor(`/输出|WA|AC|RE|TLE|错误|失败/.test(document.getElementById('resultsBody').innerText)`, 20000);
    results.debugRun = { done: runDone, text: await cdp.eval(`document.getElementById('resultsBody').innerText.slice(0, 240)`) };
    results.jsErrors = errors;
    console.log(JSON.stringify(results, null, 2));
  } finally {
    if (ws) try { ws.close(); } catch (e) {}
    proc.kill();
  }
}
main().catch(e => { console.error('FAILED', e); process.exit(1); });
