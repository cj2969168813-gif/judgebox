// User-perspective browser regression via CDP. No npm deps (Node 22 global WebSocket/fetch).
const { spawn } = require('child_process');
const os = require('os');
const path = require('path');

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9335;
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
      await sleep(150);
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
  const created = { users: [], problems: [] };
  const results = {};
  const listRes = await api('/api/problems');
  const allProblems = listRes.data?.problems || [];
  // 内置题（无出题人）对所有人提供参考答案；用内置题验证「填入参考答案」流程。
  const targetProblem = allProblems.find(p => p.is_public && p.user_id == null) || allProblems.find(p => p.is_public);

  const alice = { username: 'ux_alice_' + stamp, password: 'Password123!' };
  const bob = { username: 'ux_bob_' + stamp, password: 'Password123!' };
  for (const u of [alice, bob]) {
    const r = await api('/api/register', { method: 'POST', body: u });
    if (r.status !== 200) throw new Error('seed register failed ' + JSON.stringify(r));
    created.users.push(u.username);
  }
  const aliceLogin = await api('/api/login', { method: 'POST', body: alice });
  const bobLogin = await api('/api/login', { method: 'POST', body: bob });
  const aliceToken = aliceLogin.data.token, bobToken = bobLogin.data.token;
  const gen = await api('/api/generate-problem', { method: 'POST', token: aliceToken, body: { description: '求两个整数之和', difficulty: 'easy', is_public: true, language: 'python' } });
  results.apiGenerate = { status: gen.status, id: gen.data?.id || null };
  let aliceProblem = gen.status === 200 && gen.data?.id ? gen.data : null;
  if (aliceProblem) created.problems.push(aliceProblem.id);

  const profile = path.join(os.tmpdir(), 'jb-ux-' + Date.now());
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
    results.landing = {
      cards: await cdp.eval(`document.querySelectorAll('.problem-card').length`),
      search: await cdp.eval(`!!document.getElementById('landingSearch')`),
    };

    // 1. Register carol through UI
    const carol = { username: 'ux_carol_' + stamp, password: 'Password123!' };
    await cdp.click('[data-action="showAuthModal"]');
    await cdp.waitFor(`!!document.getElementById('authOverlay')`);
    await cdp.click('[data-action="switchAuthMode"]');
    await cdp.waitFor(`document.querySelector('#authSubmitBtn')?.dataset.mode === 'register'`);
    await cdp.type('#authUsername', carol.username);
    await cdp.type('#authPassword', carol.password);
    await cdp.click('#authSubmitBtn');
    const loggedIn = await cdp.waitFor(`!!document.querySelector('.user-badge-click')`, 10000);
    created.users.push(carol.username);
    results.register = { loggedIn };

    // 2. Profile modal via badge
    await cdp.click('.user-badge-click');
    const profileOpen = await cdp.waitFor(`!!document.getElementById('userProfileOverlay')`, 5000);
    results.profile = {
      open: profileOpen,
      text: await cdp.eval(`document.getElementById('userProfileOverlay')?.innerText?.slice(0,260) || ''`),
    };
    await cdp.eval(`document.querySelector('#userProfileOverlay [data-action="closeUserProfile"]')?.click()`);
    await sleep(300);

    // 3. Feed mode -> recommended creators -> follow alice
    await cdp.click('[data-action="enterFeedMode"]');
    const feedOpen = await cdp.waitFor(`document.getElementById('feedPanel') && document.getElementById('feedPanel').style.display !== 'none'`, 5000);
    await sleep(800);
    results.feed = {
      open: feedOpen,
      hasAlice: await cdp.eval(`document.getElementById('feedPanel')?.innerText?.includes(${JSON.stringify(alice.username)}) || false`),
      text: await cdp.eval(`document.getElementById('feedPanel')?.innerText?.slice(0,300) || ''`),
    };
    const followBtn = await cdp.eval(`(() => { const btn = [...document.querySelectorAll('#feedPanel [data-action="toggleFollow"]')].find(b => b.dataset.followUser === String(${aliceLogin.data.user_id})); if (btn) { btn.click(); return true; } return false; })()`);
    await sleep(900);
    results.followAction = {
      clicked: followBtn,
      panelText: await cdp.eval(`document.getElementById('feedPanel')?.innerText?.slice(0,350) || ''`),
    };

    // 4. Profile shows following count=1, click following count opens list
    await cdp.click('.user-badge-click');
    await cdp.waitFor(`!!document.getElementById('userProfileOverlay')`, 5000);
    await sleep(700);
    results.profileAfterFollow = {
      text: await cdp.eval(`document.getElementById('userProfileOverlay')?.innerText?.slice(0,200) || ''`),
    };
    const followCountClick = await cdp.eval(`(() => { const a = [...document.querySelectorAll('#userProfileOverlay [data-action="showFollowList"]')].find(x => x.dataset.kind === 'following'); if (a) { a.click(); return true; } return false; })()`);
    const followListOpen = await cdp.waitFor(`!!document.getElementById('userFollowOverlay')`, 4000);
    results.followList = {
      clicked: followCountClick,
      open: followListOpen,
      text: await cdp.eval(`document.getElementById('userFollowOverlay')?.innerText?.slice(0,200) || ''`),
    };
    await cdp.eval(`document.querySelector('#userFollowOverlay [data-action="closeFollowList"]')?.click()`);
    await sleep(200);
    await cdp.eval(`document.querySelector('#userProfileOverlay [data-action="closeUserProfile"]')?.click()`);
    await sleep(300);

    // 5. Carol opens public problem (target)
    await cdp.click('[data-action="goHome"]');
    await sleep(500);
    await cdp.eval(`(() => { const c = [...document.querySelectorAll('.problem-card')].find(el => el.dataset.problemId === ${JSON.stringify(targetProblem.id)}); (c || document.querySelector('.problem-card')).click(); })()`);
    await cdp.waitFor(`!!currentProblem && currentProblem.id`, 8000);
    await sleep(600);
    results.problem = {
      id: await cdp.eval(`currentProblem?.id || null`),
      title: await cdp.eval(`document.getElementById('problemTitle')?.innerText || ''`),
      samples: await cdp.eval(`document.querySelectorAll('#problemSamples .sample-card').length`),
      sampleSolutionAvailable: await cdp.eval(`!!currentProblem?.sample_solution`),
    };
    results.editor = {
      submitDisabled: await cdp.eval(`document.getElementById('submitBtn')?.disabled`),
      sampleBtnDisabled: await cdp.eval(`document.getElementById('sampleBtn')?.disabled`),
    };

    // Samples tab: solutions display / like if any
    await cdp.click('.ptab[data-ptab="solutions"]');
    await sleep(900);
    const solText = await cdp.eval(`document.getElementById('solutionsBox')?.innerText?.slice(0,200) || ''`);
    results.solutionsTab = { shown: await cdp.eval(`document.getElementById('ptab-solutions')?.style.display !== 'none'`), text: solText };
    const likeRes = await cdp.eval(`(() => { const b = document.querySelector('#solutionsBox [data-action="toggleSolutionLike"]'); if (!b) return 'no-like-btn'; b.click(); return 'clicked'; })()`);
    await sleep(700);
    results.like = { res: likeRes, text: await cdp.eval(`document.getElementById('solutionsBox')?.innerText?.slice(0,200) || ''`) };
    if (likeRes === 'clicked') {
      await cdp.eval(`document.querySelector('#solutionsBox [data-action="toggleSolutionLike"]')?.click()`);
      await sleep(500);
    }
    // comments: post, verify, delete
    await cdp.click('.ptab[data-ptab="comments"]');
    await sleep(900);
    const hasInput = await cdp.eval(`!!document.querySelector('#commentsBox textarea, #commentsBox input')`);
    results.commentsTab = { hasInput, text: await cdp.eval(`document.getElementById('commentsBox')?.innerText?.slice(0,160) || ''`) };
    if (hasInput) {
      await cdp.eval(`(() => { const el = document.querySelector('#commentsBox textarea, #commentsBox input'); el.value = '自动化测试评论 ' + ${JSON.stringify(stamp)}; el.dispatchEvent(new Event('input',{bubbles:true})); return true; })()`);
      await cdp.click('#commentSendBtn');
      await sleep(900);
      const afterPost = await cdp.eval(`document.getElementById('commentsBox')?.innerText?.slice(0,300) || ''`);
      results.commentPost = { text: afterPost, posted: afterPost.includes('自动化测试评论 ' + stamp) };
      results.commentDelete = await cdp.eval(`(() => { const mine = [...document.querySelectorAll('#commentsBox [data-action="deleteComment"]')].filter(b => (b.closest('.comment-item')?.innerText || '').includes('自动化测试评论 ' + ${JSON.stringify(stamp)})); if (mine.length) { mine[0].click(); return true; } return false; })()`);
      await sleep(500);
      // 删除走行内确认气泡，需要点击“确定删除”
      results.commentConfirmShown = await cdp.eval(`!!document.querySelector('.inline-confirm')`);
      await cdp.eval(`(() => { const ok = document.querySelector('.inline-confirm .inline-confirm-ok'); if (ok) { ok.click(); return true; } return false; })()`);
      await sleep(900);
      results.commentAfterDelete = await cdp.eval(`document.getElementById('commentsBox')?.innerText?.slice(0,300) || ''`);
    }
    await cdp.click('.ptab[data-ptab="leaderboard"]');
    await sleep(900);
    results.leaderboardTab = { text: await cdp.eval(`document.getElementById('leaderboardBox')?.innerText?.slice(0,200) || ''`) };

    // 6. Submissions + my problems for new user
    await cdp.click('[data-action="enterSubmissionsMode"]');
    await sleep(1200);
    results.submissionsMode = { text: await cdp.eval(`document.getElementById('submissionsPanel')?.innerText?.slice(0,200) || ''`) };
    await cdp.click('[data-action="enterMyProblemsMode"]');
    await sleep(1000);
    results.myProblemsMode = { text: await cdp.eval(`document.getElementById('myProblemsPanel')?.innerText?.slice(0,200) || ''`) };

    // 7. Carol logs out, alice logs in via UI, checks own problem has sample_solution + fill reference flow
    await cdp.click('[data-action="logout"]');
    await sleep(500);
    await cdp.click('[data-action="showAuthModal"]');
    await cdp.waitFor(`!!document.getElementById('authOverlay')`);
    await cdp.type('#authUsername', alice.username);
    await cdp.type('#authPassword', alice.password);
    await cdp.click('#authSubmitBtn');
    const aliceLogged = await cdp.waitFor(`!!document.querySelector('.user-badge-click')`, 10000);
    results.aliceLoginUi = { loggedIn: aliceLogged };

    await cdp.click('[data-action="enterMyProblemsMode"]');
    await sleep(1200);
    results.aliceMyProblems = { text: await cdp.eval(`document.getElementById('myProblemsPanel')?.innerText?.slice(0,260) || ''`) };
    if (aliceProblem) {
      const opened = await cdp.eval(`(() => { const el = [...document.querySelectorAll('#myProblemsPanel [data-action="selectProblem"]')].find(x => x.dataset.problemId === ${JSON.stringify(aliceProblem.id)}); if (el) { el.click(); return true; } return false; })()`);
      if (!opened) {
        // my problems items may be clickable differently; check
        results.myProblemsSelectors = await cdp.eval(`document.getElementById('myProblemsPanel')?.innerHTML?.slice(0,600) || ''`);
      }
      await cdp.waitFor(`!!currentProblem && currentProblem.id === ${JSON.stringify(aliceProblem.id)}`, 6000).catch(()=>{});
      await sleep(700);
      results.aliceProblemOwn = {
        selected: opened,
        title: await cdp.eval(`document.getElementById('problemTitle')?.innerText || ''`),
        sampleBtnDisabled: await cdp.eval(`document.getElementById('sampleBtn')?.disabled`),
        hasSampleSolution: await cdp.eval(`!!(currentProblem && currentProblem.sample_solution)`),
      };
      // Fill reference flow
      const clicked = await cdp.eval(`(() => { const b = document.getElementById('sampleBtn'); if (b && !b.disabled) { b.click(); return true; } return false; })()`);
      await sleep(400);
      const confirmShown = await cdp.eval(`!!document.querySelector('.inline-confirm, .confirm-popover')`);
      results.fillReference = { clicked, confirmShown };
      // Click confirm OK if shown
      if (confirmShown) {
        await cdp.eval(`(() => { const ok = document.querySelector('.inline-confirm .confirm-ok, .inline-confirm [data-confirm="ok"], .inline-confirm button:last-child'); if (ok) ok.click(); })()`);
        await sleep(500);
      }
      results.fillReference.code = await cdp.eval(`typeof editor !== 'undefined' && editor ? editor.getValue().slice(0,60) : 'no-editor'`);

      // toggle private -> check landing hides it for other users
      await cdp.click('[data-action="enterMyProblemsMode"]');
      await sleep(900);
      const toggled = await cdp.eval(`(() => { const b = [...document.querySelectorAll('#myProblemsPanel [data-action="toggleProblemPublic"]')].find(x => x.dataset.problemId === ${JSON.stringify(aliceProblem.id)}); if (b) { b.click(); return true; } return false; })()`);
      await sleep(900);
      results.togglePrivate = { clicked: toggled, panelText: await cdp.eval(`document.getElementById('myProblemsPanel')?.innerText?.slice(0,220) || ''`) };
      const visAlice = await api('/api/problems/' + aliceProblem.id, { token: aliceToken });
      const visBob = await api('/api/problems/' + aliceProblem.id, { token: bobToken });
      results.privateVisibility = { alice: visAlice.status, bob: visBob.status };
      // restore public
      await cdp.eval(`(() => { const b = [...document.querySelectorAll('#myProblemsPanel [data-action="toggleProblemPublic"]')].find(x => x.dataset.problemId === ${JSON.stringify(aliceProblem.id)}); if (b) b.click(); })()`);
      await sleep(900);
    }

    // 8. Mobile width overflow check (375px)
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 1, mobile: true });
    await sleep(600);
    results.mobile = {
      scrollWidth: await cdp.eval(`document.documentElement.scrollWidth`),
      innerWidth: await cdp.eval(`window.innerWidth`),
    };
    await cdp.send('Emulation.clearDeviceMetricsOverride');

    results.secretLeak = await cdp.eval(`(() => { const t = document.body.innerText; return /(sk-[A-Za-z0-9]{10,}|eyJ[A-Za-z0-9_-]{20,}\\.)/.test(t); })()`);
    results.jsErrors = errors;
    results.consoleMsgs = consoleMsgs;
    console.log(JSON.stringify({ results, created, stamp, aliceToken, bobToken, aliceUserId: aliceLogin.data.user_id, bobUserId: bobLogin.data.user_id }, null, 2));
  } finally {
    if (ws) try { ws.close(); } catch (e) {}
    proc.kill();
  }
}
main().catch(e => { console.error('FAILED', e); process.exit(1); });
