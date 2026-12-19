const { spawn } = require('child_process');
const os = require('os');
const path = require('path');
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9341;
const BASE = process.env.JB_URL || 'http://127.0.0.1:8000';
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
(async () => {
  const profile = path.join(os.tmpdir(), 'jb-dbg-' + Date.now());
  const proc = spawn(CHROME, ['--headless=new', '--disable-gpu', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, '--no-first-run', BASE + '/'], { stdio: 'ignore' });
  let wsUrl;
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      const page = list.find(t => t.type === 'page');
      if (page) { wsUrl = page.webSocketDebuggerUrl; break; }
    } catch (e) {}
    await sleep(250);
  }
  console.log('wsUrl', wsUrl);
  const ws = new WebSocket(wsUrl);
  await new Promise(r => ws.addEventListener('open', r));
  let id = 0; const pend = new Map();
  ws.addEventListener('message', ev => { const m = JSON.parse(ev.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } });
  const ev = (expr) => new Promise(res => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method: 'Runtime.evaluate', params: { expression: expr, awaitPromise: true, returnByValue: true } })); });
  const r = await ev(`JSON.stringify({ready:document.readyState, onb:!!document.getElementById('onboardingGuide'), display: document.getElementById('onboardingGuide') ? getComputedStyle(document.getElementById('onboardingGuide')).display : null, cards:document.querySelectorAll('.problem-card').length, title:document.title, url:location.href, scripts:[...document.scripts].map(s=>s.src)})`);
  console.log(JSON.stringify(r.result));
  await sleep(1500);
  const r2 = await ev(`JSON.stringify({ready:document.readyState, onb:!!document.getElementById('onboardingGuide'), cards:document.querySelectorAll('.problem-card').length})`);
  console.log('after 1.5s', JSON.stringify(r2.result));
  ws.close(); proc.kill();
  process.exit(0);
})();
