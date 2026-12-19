const API = window.location.origin + '/api';
let editor = null;
let currentProblem = null;
let problems = [];
let currentFilter = 'all';
let currentAlgoFilter = 'all';
let currentLang = 'python';
let currentUser = null; // { user_id, username, token }
let allAlgoTags = new Set();
let submissionsMode = false;
let myProblemsMode = false;
let feedMode = false;
let submittedProblemIds = new Set();
let submittedProblemOrder = [];
let searchQuery = '';
let algoFilterOpen = false;
let algoTagsExpanded = false;
let loadingEditor = false;
let pendingViewAfterLogin = null;
let viewingSubmission = false;
let followFilterOn = false;
let followedIds = new Set();
let followedLoaded = false;
let pendingFollowUserId = null;
let pendingFollowFilter = false;
let problemsLoadError = false;
let landingSort = 'default';
const ONBOARDING_KEY = 'judgebox_onboarding_dismissed_v1';

// 用户在各题上的最好成绩：problemId -> { verdict, score, at }
// 由 /api/submissions 聚合而来，用于首页进度、卡片状态与「继续上次」。
let progressByProblem = new Map();
let progressLoaded = false;
let totalSubmissions = 0;
let lastActiveProblemId = null;
const LAST_PROBLEM_KEY = 'judgebox_last_problem';

// Default code template
const DEFAULT_CODE = `def solve(stdin):
    """
    读取 stdin 字符串，返回结果字符串。
    不要使用 input()，所有输入通过 stdin 参数传入。
    """
    lines = stdin.strip().split('\\n')
    # 在这里写你的解法
    return ""
`;

// Initialize CodeMirror
function initEditor() {
  editor = CodeMirror(document.getElementById('editorContainer'), {
    value: DEFAULT_CODE,
    mode: 'python',
    theme: 'dracula',
    lineNumbers: true,
    indentUnit: 4,
    tabSize: 4,
    indentWithTabs: false,
    lineWrapping: true,
    matchBrackets: true,
    autoCloseBrackets: true,
  });
  editor.on('change', () => {
    if (!loadingEditor) saveDraft();
  });
}

// ---- Draft persistence (per user + problem + language) ----
// 草稿键必须带上用户 ID：同一浏览器换账号登录后，否则会看到上一个账号
// 写了一半 / 提交过的代码（跨账号泄露）。
function draftKey(problemId, lang) {
  const uid = currentUser ? currentUser.user_id : 'anon';
  return 'judgebox_draft_' + uid + '_' + (problemId || '__free__') + '_' + (lang || 'python');
}
function saveDraft() {
  if (!editor) return;
  try {
    const pid = currentProblem ? currentProblem.id : null;
    localStorage.setItem(draftKey(pid, currentLang), editor.getValue());
  } catch (e) { /* storage full / disabled */ }
}
function loadDraft(problemId, lang) {
  try { return localStorage.getItem(draftKey(problemId, lang)); } catch (e) { return null; }
}
function clearDraft(problemId, lang) {
  try { localStorage.removeItem(draftKey(problemId, lang)); } catch (e) { /* ignore */ }
}
// 旧版本草稿键不含用户 ID，换账号后会串号；登录/登出时清掉避免误读。
function purgeLegacyDrafts() {
  try {
    Object.keys(localStorage)
      .filter(k => k.startsWith('judgebox_draft_') && !/^judgebox_draft_(anon|\d+)_/.test(k))
      .forEach(k => localStorage.removeItem(k));
  } catch (e) { /* ignore */ }
}
function setEditorCodeSilently(value) {
  if (!editor) return;
  loadingEditor = true;
  try { editor.setValue(value || ''); } finally { loadingEditor = false; }
}

// ---- 标准答案（参考代码）----
// sample_solution 只会在「内置题」或「出题人本人」的题目详情里直接下发；
// 其他用户看到的是 has_reference=true，点击后通过 /api/problems/{id}/reference
// 按规则解锁（先尝试提交一次，无论对错，即可查看标准答案）。
function hasReferenceAnswer(problem) {
  return !!(problem && (problem.sample_solution || problem.has_reference));
}

async function ensureReferenceLoaded() {
  if (!currentProblem) return { ok: false, error: '没有选中的题目' };
  if (currentProblem.sample_solution) return { ok: true, solution: currentProblem.sample_solution };
  try {
    const resp = await apiFetch(API + '/problems/' + currentProblem.id + '/reference', { headers: getAuthHeaders() });
    const data = await resp.json().catch(() => null);
    if (!resp.ok) {
      if (resp.status === 401) showAuthModal('login');
      return { ok: false, status: resp.status, error: errDetail(data, '暂时无法获取标准答案') };
    }
    currentProblem.sample_solution = data.solution || '';
    currentProblem.has_reference = true;
    return { ok: true, solution: currentProblem.sample_solution };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

function fillEditorWithCode(code, anchor) {
  if (!editor) return;
  const current = editor.getValue().trim();
  const hasCode = current && current !== (LANG_TEMPLATES[currentLang] || DEFAULT_CODE).trim();
  const apply = () => {
    editor.setValue(code);
    saveDraft();
  };
  if (!hasCode || current === (code || '').trim()) { apply(); return; }
  inlineConfirm('用参考题解覆盖当前编辑器中的代码吗？当前修改将丢失。', anchor || document.getElementById('sampleBtn'), {
    okText: '填入', danger: true,
  }).then((ok) => { if (ok) apply(); });
}

// Historical submissions are shown read-only: avoid accidentally editing or
// re-submitting old code. Any problem / free / generate view re-enables editing.
function setEditorReadOnly(flag) {
  viewingSubmission = flag;
  if (editor) editor.setOption('readOnly', flag ? 'nocursor' : false);
  const submitBtn = document.getElementById('submitBtn');
  const resetBtn = document.getElementById('resetBtn');
  if (submitBtn) submitBtn.disabled = flag;
  if (resetBtn) resetBtn.disabled = flag;
  const sampleBtn = document.getElementById('sampleBtn');
  const debugBtn = document.getElementById('debugInputBtn');
  if (sampleBtn) sampleBtn.disabled = flag || !hasReferenceAnswer(currentProblem);
  if (debugBtn) debugBtn.disabled = flag || !(currentProblem && currentProblem.public_cases && currentProblem.public_cases.length > 0);
  // 只读态必须显式告知，否则用户只会觉得「编辑器坏了」
  const banner = document.getElementById('readonlyBanner');
  if (banner) banner.style.display = flag ? '' : 'none';
  if (flag) {
    const ci = document.getElementById('customInputPanel');
    if (ci) ci.style.display = 'none';
  }
}

// Check health (with timeout to avoid hanging)
async function checkHealth() {
  const statusText = document.getElementById('statusText');
  const dot = document.getElementById('statusDot');
  if (statusText) statusText.textContent = '检测中…';
  if (dot) dot.className = 'status-dot';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  const setStatus = (cls, text) => {
    if (dot) dot.className = 'status-dot ' + cls;
    if (statusText) statusText.textContent = text;
  };
  try {
    const resp = await fetch(API + '/health', { signal: controller.signal });
    clearTimeout(timer);
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    const data = await resp.json();
    if (data.docker && data.llm_configured) setStatus('ok', '评测服务就绪');
    else if (data.docker) setStatus('warn', 'Docker 就绪 · 未配置 LLM');
    else setStatus('bad', 'Docker 不可用');
  } catch (e) {
    clearTimeout(timer);
    setStatus('bad', '服务未连接 · 点击重试');
  }
}

function recheckHealth() {
  checkHealth().then(() => {
    const dot = document.getElementById('statusDot');
    if (dot && dot.classList.contains('bad')) showToast('仍然无法连接评测服务，请稍后再试', 'error');
  });
}

// ---- Onboarding guide (dismissible, remembered in localStorage) ----
function initOnboarding() {
  try {
    if (localStorage.getItem(ONBOARDING_KEY) === '1') return;
  } catch (e) { /* storage disabled: still show */ }
  const el = document.getElementById('onboardingGuide');
  if (el) el.style.display = '';
}

function dismissOnboarding() {
  const el = document.getElementById('onboardingGuide');
  if (el) el.style.display = 'none';
  try { localStorage.setItem(ONBOARDING_KEY, '1'); } catch (e) { /* ignore */ }
}

function showOnboarding() {
  const el = document.getElementById('onboardingGuide');
  if (!el) return;
  el.style.display = '';
  try { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (e) { /* ignore */ }
}

// ---- Auth ----
// FastAPI 的 detail 有时是字符串，有时（422 校验错误）是数组，统一转成可读文本
function errDetail(err, fallback) {
  if (!err || err.detail == null) return fallback;
  if (typeof err.detail === 'string') return err.detail;
  if (Array.isArray(err.detail)) {
    const msg = err.detail.map(d => (d && d.msg) || '').filter(Boolean).join('；');
    return msg || fallback;
  }
  return fallback;
}

function getAuthHeaders() {
  const h = { 'Content-Type': 'application/json' };
  if (currentUser && currentUser.token) h['Authorization'] = 'Bearer ' + currentUser.token;
  return h;
}

// ---- Non-blocking toast feedback (replaces alert dialogs) ----
function showToast(message, type = 'info', duration = 4000) {
  if (!message) return;
  let container = document.querySelector('.toast-container');
  if (!container) {
    container = document.createElement('div');
    container.className = 'toast-container';
    container.setAttribute('aria-live', 'polite');
    container.setAttribute('aria-atomic', 'false');
    document.body.appendChild(container);
  }
  const toast = document.createElement('div');
  toast.className = 'toast ' + type;
  toast.setAttribute('role', type === 'error' ? 'alert' : 'status');
  const msgEl = document.createElement('span');
  msgEl.className = 'toast-msg';
  msgEl.textContent = String(message);
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'toast-x';
  closeBtn.setAttribute('aria-label', '关闭提示');
  closeBtn.textContent = '×';
  toast.appendChild(msgEl);
  toast.appendChild(closeBtn);
  container.appendChild(toast);
  const remove = () => {
    if (!toast.isConnected) return;
    toast.classList.add('leaving');
    setTimeout(() => toast.remove(), 220);
  };
  const timer = setTimeout(remove, duration);
  closeBtn.addEventListener('click', (e) => { e.stopPropagation(); clearTimeout(timer); remove(); });
  toast.addEventListener('click', () => { clearTimeout(timer); remove(); });
}

// ---- 按键旁的行内确认气泡（替代浏览器原生 confirm 弹窗） ----
let inlineConfirmState = null;
function inlineConfirm(message, anchor, opts = {}) {
  return new Promise((resolve) => {
    if (inlineConfirmState) inlineConfirmState.close(false);
    const okText = opts.okText || '确定';
    const cancelText = opts.cancelText || '取消';
    const pop = document.createElement('div');
    pop.className = 'inline-confirm';
    pop.setAttribute('role', 'alertdialog');
    pop.setAttribute('aria-modal', 'false');
    pop.setAttribute('aria-label', '请确认');
    const msg = document.createElement('div');
    msg.className = 'inline-confirm-msg';
    msg.textContent = message;
    const actions = document.createElement('div');
    actions.className = 'inline-confirm-actions';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn btn-secondary inline-confirm-cancel';
    cancelBtn.textContent = cancelText;
    const okBtn = document.createElement('button');
    okBtn.type = 'button';
    okBtn.className = 'btn ' + (opts.danger ? 'btn-danger' : 'btn-primary') + ' inline-confirm-ok';
    okBtn.textContent = okText;
    actions.appendChild(cancelBtn);
    actions.appendChild(okBtn);
    pop.appendChild(msg);
    pop.appendChild(actions);
    document.body.appendChild(pop);

    let settled = false;
    const close = (result) => {
      if (settled) return;
      settled = true;
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('pointerdown', onPointer, true);
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
      pop.remove();
      if (inlineConfirmState && inlineConfirmState.pop === pop) inlineConfirmState = null;
      resolve(result);
    };
    const place = () => {
      const r = anchor && anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : null;
      const pw = pop.offsetWidth, ph = pop.offsetHeight;
      const gap = 8, margin = 8;
      let left, top;
      if (r && (r.width || r.height || r.top || r.left)) {
        left = r.left;
        if (left + pw > innerWidth - margin) left = innerWidth - margin - pw;
        left = Math.max(margin, left);
        top = r.bottom + gap;
        pop.classList.remove('above');
        if (top + ph > innerHeight - margin) {
          top = r.top - gap - ph;
          pop.classList.add('above');
        }
        top = Math.max(margin, top);
        // 指向触发按钮的小三角：限制在气泡左右边界内。
        const arrowX = Math.round(Math.min(Math.max(r.left + r.width / 2 - left, 18), pw - 26));
        pop.style.setProperty('--arrow-x', arrowX + 'px');
      } else {
        left = Math.max(margin, (innerWidth - pw) / 2);
        top = Math.max(margin, (innerHeight - ph) / 2);
        pop.classList.remove('above');
        pop.classList.add('centered');
      }
      pop.style.left = left + 'px';
      pop.style.top = top + 'px';
    };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); close(false); }
    };
    const onPointer = (e) => {
      if (!pop.contains(e.target)) close(false);
    };
    cancelBtn.addEventListener('click', () => close(false));
    okBtn.addEventListener('click', () => close(true));
    pop.addEventListener('keydown', (e) => {
      if (e.key !== 'Tab') return;
      const list = [cancelBtn, okBtn];
      const idx = list.indexOf(document.activeElement);
      if (e.shiftKey) {
        e.preventDefault();
        list[(idx <= 0 ? list.length : idx) - 1].focus();
      } else {
        e.preventDefault();
        list[(idx + 1) % list.length].focus();
      }
    });
    inlineConfirmState = { pop, close };
    document.addEventListener('keydown', onKey, true);
    // 延后挂载点击监听，避免触发本次点击的 pointerdown 立刻关闭气泡。
    setTimeout(() => document.addEventListener('pointerdown', onPointer, true), 0);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    place();
    // 危险操作为防误触，默认聚焦「取消」；普通操作聚焦「确定」。
    (opts.danger ? cancelBtn : okBtn).focus();
  });
}

// 统一请求入口：自动带鉴权头；遇到 401 时清掉本地过期会话并提示重新登录。
async function apiFetch(url, options = {}) {
  const init = { ...options };
  init.headers = { ...getAuthHeaders(), ...(options.headers || {}) };
  const resp = await fetch(url, init);
  if (resp.status === 401 && currentUser) {
    expireSession();
  }
  return resp;
}

// 记录弹窗打开前的焦点，关闭时归还。
let modalReturnFocus = null;

function trapFocus(overlay) {
  overlay.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    const nodes = overlay.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"]), [role="button"]');
    const list = Array.from(nodes).filter(el => !el.disabled && el.offsetParent !== null);
    if (list.length === 0) return;
    const first = list[0];
    const last = list[list.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  });
}

function restoreFocusAfterModal() {
  const el = modalReturnFocus;
  modalReturnFocus = null;
  if (el && el.isConnected && typeof el.focus === 'function') {
    try { el.focus(); } catch (e) { /* ignore */ }
  }
}

// 服务器返回 401 时清掉本地过期会话，并提示重新登录。
function expireSession(opts = {}) {
  if (!currentUser) return;
  currentUser = null;
  localStorage.removeItem('judgebox_user');
  followedIds = new Set();
  followedLoaded = false;
  pendingFollowUserId = null;
  pendingFollowFilter = false;
  if (submissionsMode || myProblemsMode || feedMode) {
    submissionsMode = false;
    myProblemsMode = false;
    feedMode = false;
    updateSidebarMode();
    goHome();
  }
  renderAuthArea();
  showToast('登录已过期，请重新登录', 'warn');
  if (!opts.silent && !document.getElementById('authOverlay')) {
    showAuthModal('login');
  }
}

function renderAuthArea() {
  const area = document.getElementById('authArea');
  if (currentUser) {
    area.innerHTML = `
      <div class="user-badge">
        <div class="user-badge-click" role="button" tabindex="0" aria-label="查看我的主页：${escHtml(currentUser.username)}" data-action="showUserProfile" data-user-id="${currentUser.user_id}" title="查看我的主页">
          <div class="avatar">${escHtml(currentUser.username[0].toUpperCase())}</div>
          <span class="uname">${escHtml(currentUser.username)}</span>
        </div>
        <button class="logout-btn" data-action="logout">退出</button>
      </div>`;
  } else {
    area.innerHTML = `<button class="btn btn-primary btn-sm" data-action="showAuthModal">登录 / 注册</button>`;
  }
  const ffb = document.getElementById('landingFollowFilter');
  if (ffb) {
    ffb.style.display = currentUser ? '' : 'none';
    ffb.classList.toggle('active', followFilterOn);
  }
}

function showAuthModal(mode) {
  mode = mode || 'login';
  const existing = document.getElementById('authOverlay');
  if (existing) existing.remove();
  if (!document.getElementById('authOverlay')) modalReturnFocus = document.activeElement;
  const overlay = document.createElement('div');
  overlay.className = 'overlay';
  overlay.id = 'authOverlay';
  overlay.style.zIndex = 1200; // above profile (1000) / follow-list (1100) modals that can trigger login
  overlay.innerHTML = `
    <div class="modal" role="dialog" aria-modal="true" aria-labelledby="authTitle">
      <button class="modal-close" data-action="closeAuthModal" aria-label="关闭" title="关闭">×</button>
      <h2 id="authTitle">${mode === 'register' ? '注册新账号' : '登录'}</h2>
      <div class="auth-error" id="authError" role="alert"></div>
      <div class="field">
        <label for="authUsername">用户名</label>
        <input class="input" id="authUsername" placeholder="${mode === 'register' ? '至少 2 个字符，不能含空格' : '输入用户名'}" autocomplete="username" aria-describedby="authError">
      </div>
      <div class="field">
        <label for="authPassword">密码</label>
        <input class="input" id="authPassword" type="password" placeholder="${mode === 'register' ? '至少 8 个字符' : '输入密码'}" autocomplete="${mode === 'register' ? 'new-password' : 'current-password'}" aria-describedby="authError">
      </div>
      <button class="btn btn-primary btn-block" id="authSubmitBtn" data-action="doAuth" data-mode="${mode}">${mode === 'register' ? '注册并登录' : '登录'}</button>
      <div class="auth-switch">
        ${mode === 'login'
          ? '还没有账号？<a role="button" tabindex="0" data-action="switchAuthMode" data-mode="register">注册一个</a>'
          : '已有账号？<a role="button" tabindex="0" data-action="switchAuthMode" data-mode="login">去登录</a>'}
      </div>
    </div>`;
  document.body.appendChild(overlay);
  trapFocus(overlay);
  // Close on backdrop click / Escape; keep inputs when switching login/register.
  overlay.addEventListener('click', (e) => { if (e.target === overlay) closeAuthModal(); });
  overlay.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); doAuth(mode); }
  });
  // Escape must work even after focus leaves the inputs, so listen on document.
  const escHandler = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); closeAuthModal(); }
  };
  overlay._escHandler = escHandler;
  document.addEventListener('keydown', escHandler);
  setTimeout(() => document.getElementById('authUsername').focus(), 100);
}

function closeAuthModal() {
  // 用户取消登录时丢弃之前挂起的操作，避免下次登录后被带到旧视图
  pendingViewAfterLogin = null;
  pendingFollowUserId = null;
  pendingFollowFilter = false;
  const o = document.getElementById('authOverlay');
  if (o) {
    if (o._escHandler) document.removeEventListener('keydown', o._escHandler);
    o.remove();
    restoreFocusAfterModal();
  }
}

function switchAuthMode(mode) {
  const overlay = document.getElementById('authOverlay');
  const username = document.getElementById('authUsername')?.value || '';
  const password = document.getElementById('authPassword')?.value || '';
  // Remove the old document-level Esc listener before replacing the modal,
  // but keep any pending follow/view action so login still resumes it.
  if (overlay) {
    if (overlay._escHandler) document.removeEventListener('keydown', overlay._escHandler);
    overlay.remove();
  }
  showAuthModal(mode);
  const u = document.getElementById('authUsername');
  const p = document.getElementById('authPassword');
  if (u) u.value = username;
  if (p) p.value = password;
}

async function doAuth(mode) {
  const username = document.getElementById('authUsername').value.trim();
  const password = document.getElementById('authPassword').value;
  const errEl = document.getElementById('authError');
  errEl.textContent = '';
  // Friendly client-side validation (the backend's raw pydantic messages are English).
  if (mode === 'register') {
    if (username.length < 2) { errEl.textContent = '用户名至少需要 2 个字符'; return; }
    if (password.length < 8) { errEl.textContent = '密码至少需要 8 个字符'; return; }
    if (password.length > 128) { errEl.textContent = '密码不能超过 128 个字符'; return; }
    if (/[\s\u0000-\u001f]/.test(username)) { errEl.textContent = '用户名不能包含空格或控制字符'; return; }
  } else {
    if (!username) { errEl.textContent = '请输入用户名'; return; }
    if (!password) { errEl.textContent = '请输入密码'; return; }
  }
  const authBtn = document.querySelector('#authOverlay #authSubmitBtn');
  if (authBtn && authBtn.disabled) return;
  if (authBtn) { authBtn.disabled = true; authBtn.textContent = mode === 'register' ? '注册中…' : '登录中…'; }
  const restoreAuthBtn = () => {
    const b = document.querySelector('#authOverlay #authSubmitBtn');
    if (b) { b.disabled = false; b.textContent = mode === 'register' ? '注册并登录' : '登录'; }
  };
  try {
    const resp = await apiFetch(API + '/' + mode, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    const data = await resp.json();
    if (!resp.ok) {
      errEl.textContent = errDetail(data, '操作失败');
      restoreAuthBtn();
      return;
    }
    currentUser = { user_id: data.user_id, username: data.username, token: data.token };
    localStorage.setItem('judgebox_user', JSON.stringify(currentUser));
    purgeLegacyDrafts();
    // closeAuthModal 会清空挂起操作，所以先取出用户登录前想做的事
    const pending = pendingViewAfterLogin;
    const followTarget = pendingFollowUserId;
    const followFilterPending = pendingFollowFilter;
    closeAuthModal();
    renderAuthArea();
    await loadProblems(); // Reload to get user-specific problems
    await loadFollowing();
    loadProgress();
    // Continue whatever the user tried to do before being asked to log in.
    if (pending === 'submissions') {
      enterSubmissionsMode();
    } else if (pending === 'myproblems') {
      enterMyProblemsMode();
    } else if (pending === 'feed') {
      enterFeedMode();
    } else if (pending === 'generate') {
      enterGenerateMode();
    }
    if (followTarget) {
      await toggleFollow(followTarget);
    } else if (followFilterPending) {
      if (!followFilterOn) toggleFollowFilter();
    }
  } catch (e) {
    errEl.textContent = '网络错误：' + e.message;
    restoreAuthBtn();
  }
}

function logout() {
  closeUserProfile();
  closeAuthModal();
  currentUser = null;
  submissionsMode = false;
  myProblemsMode = false;
  feedMode = false;
  followFilterOn = false;
  followedIds = new Set();
  followedLoaded = false;
  pendingFollowUserId = null;
  pendingFollowFilter = false;
  submittedProblemIds = new Set();
  submittedProblemOrder = [];
  progressByProblem = new Map();
  progressLoaded = false;
  updateSidebarMode();
  localStorage.removeItem('judgebox_user');
  purgeLegacyDrafts();
  renderAuthArea();
  goHome();
  loadProblems();
}

function restoreSession() {
  try {
    const saved = localStorage.getItem('judgebox_user');
    if (saved) {
      currentUser = JSON.parse(saved);
      purgeLegacyDrafts();
      // Verify token is still valid
      fetch(API + '/me', { headers: getAuthHeaders() })
      .then(r => {
        if (!r.ok) {
          expireSession({ silent: true });
        }
        })
        .catch(() => {});
    }
  } catch (e) { /* ignore */ }
  renderAuthArea();
}

// ---- Algorithm filter ----
function extractAlgoTags(problemsList) {
  allAlgoTags.clear();
  problemsList.forEach(p => {
    if (p.tags) p.tags.forEach(t => allAlgoTags.add(t));
  });
  renderAlgoFilter();
}

function renderAlgoFilter() {
  const allTags = Array.from(allAlgoTags);
  // Keep the tag wall compact: show the first batch (plus the selected tag),
  // and let the user expand the rest on demand.
  const TAG_PREVIEW = 12;
  let visibleTags;
  let truncated = false;
  if (algoTagsExpanded || allTags.length <= TAG_PREVIEW) {
    visibleTags = allTags;
  } else {
    truncated = true;
    const keep = new Set(allTags.slice(0, TAG_PREVIEW));
    if (currentAlgoFilter !== 'all') keep.add(currentAlgoFilter);
    visibleTags = allTags.filter(t => keep.has(t));
  }
  const toggleText = truncated
    ? `展开全部 ${allTags.length} 个标签`
    : (allTags.length > TAG_PREVIEW ? '收起标签' : '');

  const build = (fontSize) => {
    let html = `<button class="filter-btn ${currentAlgoFilter === 'all' ? 'active' : ''}" data-algo="all" data-action="setAlgoFilter" style="font-size:${fontSize};">全部标签</button>`;
    visibleTags.forEach(tag => {
      html += `<button class="filter-btn ${currentAlgoFilter === tag ? 'active' : ''}" data-algo="${escHtml(tag)}" data-action="setAlgoFilter" style="font-size:${fontSize};">${escHtml(tag)}</button>`;
    });
    if (toggleText) html += `<button class="filter-btn" data-action="toggleAlgoTags" style="font-size:${fontSize};border-style:dashed;">${toggleText}</button>`;
    return html;
  };

  const container = document.getElementById('algoFilter');
  if (container) container.innerHTML = allAlgoTags.size === 0 ? '' : build('11px');

  const landingContainer = document.getElementById('landingAlgoFilter');
  if (landingContainer) {
    landingContainer.innerHTML = allAlgoTags.size === 0
      ? ''
      : `<span class="filter-group-label">标签</span>` + build('12px');
  }
}

function toggleAlgoTags() {
  algoTagsExpanded = !algoTagsExpanded;
  renderAlgoFilter();
}

function setAlgoFilter(tag) {
  // Toggle: clicking the same tag again clears the filter
  currentAlgoFilter = (currentAlgoFilter === tag) ? 'all' : tag;
  renderAlgoFilter();
  renderProblemList();
}

// Search across sidebar and landing page (title + description preview + tags)
function onSearchInput(value) {
  searchQuery = (value || '').trim().toLowerCase();
  // Keep the sidebar and landing search boxes in sync
  const sb = document.getElementById('sidebarSearch');
  const ld = document.getElementById('landingSearch');
  if (sb && sb.value !== value) sb.value = value || '';
  if (ld && ld.value !== value) ld.value = value || '';
  renderProblemList();
}

function toggleAlgoFilter() {
  algoFilterOpen = !algoFilterOpen;
  const el = document.getElementById('algoFilter');
  const btn = document.getElementById('algoFilterToggle');
  if (el) el.style.display = algoFilterOpen ? 'flex' : 'none';
  if (btn) {
    btn.textContent = algoFilterOpen ? '标签筛选 ▾' : '标签筛选 ▸';
    btn.setAttribute('aria-expanded', algoFilterOpen ? 'true' : 'false');
  }
}

// Highlight-level matching used by renderProblemList
function problemMatchesSearch(p) {
  if (!searchQuery) return true;
  const haystack = [
    p.id || '',
    p.title || '',
    p.description_preview || '',
    (p.tags || []).join(' '),
  ].join(' ').toLowerCase();
  return haystack.indexOf(searchQuery) !== -1;
}

// Load problems
async function loadProblems() {
  const grid = document.getElementById('landingGrid');
  if (grid && problems.length === 0 && !problemsLoadError) {
    grid.innerHTML = Array.from({ length: 6 })
      .map(() => '<div class="skeleton skeleton-card"></div>').join('');
  }
  try {
    const resp = await apiFetch(API + '/problems', { headers: getAuthHeaders() });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    const data = await resp.json();
    problems = data.problems || [];
    problemsLoadError = false;
    extractAlgoTags(problems);
    if (currentUser && !followedLoaded) loadFollowing();
    syncFollowFilterButton();
    renderProblemList();
    renderProgressStrip();
  } catch (e) {
    console.error('Failed to load problems:', e);
    problemsLoadError = true;
    renderProblemsLoadError();
  }
}

function renderProblemsLoadError() {
  const grid = document.getElementById('landingGrid');
  if (grid) {
    grid.innerHTML = `<div class="error-box" style="grid-column:1/-1;">
      题目列表加载失败，请检查网络连接后重试。
      <div style="margin-top:10px;"><button class="btn btn-primary btn-sm" data-action="retryLoadProblems">重新加载题目</button></div>
    </div>`;
  }
  const list = document.getElementById('problemList');
  if (list) {
    list.innerHTML = `<div style="padding:16px;text-align:center;font-size:12px;color:var(--red);">题目加载失败
      <div style="margin-top:8px;"><button class="btn btn-secondary btn-xs" data-action="retryLoadProblems">重试</button></div>
    </div>`;
  }
}

function retryLoadProblems() {
  problemsLoadError = false;
  const grid = document.getElementById('landingGrid');
  if (grid) grid.innerHTML = '<div class="landing-empty">正在加载题目…</div>';
  loadProblems();
}

// ---- 个人做题进度（前端聚合 /api/submissions，不改后端）----
let progressSeq = 0;
async function loadProgress() {
  if (!currentUser) {
    progressSeq++;
    progressByProblem = new Map();
    progressLoaded = false;
    totalSubmissions = 0;
    renderProgressStrip();
    return;
  }
  const seq = ++progressSeq;
  try {
    const resp = await apiFetch(API + '/submissions?limit=200', { headers: getAuthHeaders() });
    if (seq !== progressSeq) return;
    if (!resp.ok) { progressLoaded = true; renderProgressStrip(); return; }
    const data = await resp.json();
    if (seq !== progressSeq) return;
    const map = new Map();
    const all = data.submissions || [];
    all.forEach(s => {
      const cur = map.get(s.problem_id);
      const better = !cur || s.score > cur.score || (s.score === cur.score && (s.created_at || 0) > (cur.at || 0));
      if (better) map.set(s.problem_id, { verdict: s.verdict, score: s.score, at: s.created_at || 0 });
    });
    progressByProblem = map;
    totalSubmissions = all.length;
    progressLoaded = true;
    renderProgressStrip();
    renderProblemList();
  } catch (e) {
    progressLoaded = true;
    console.error('Failed to load progress:', e);
  }
}

// 题目在当前用户视角下的状态：'ac' | 'tried' | null
function problemState(p) {
  const r = progressByProblem.get(p.id);
  if (!r) return null;
  return r.verdict === 'AC' ? 'ac' : 'tried';
}

function rememberLastProblem(id) {
  lastActiveProblemId = id;
  try { if (id) localStorage.setItem(LAST_PROBLEM_KEY, id); else localStorage.removeItem(LAST_PROBLEM_KEY); } catch (e) { /* ignore */ }
}

function readLastProblem() {
  try { return localStorage.getItem(LAST_PROBLEM_KEY); } catch (e) { return null; }
}

function renderProgressStrip() {
  const strip = document.getElementById('progressStrip');
  const cont = document.getElementById('continueBox');
  if (!strip || !cont) return;
  if (!currentUser || !progressLoaded) {
    strip.style.display = 'none';
    strip.innerHTML = '';
    cont.style.display = 'none';
    cont.innerHTML = '';
    return;
  }
  const visible = problems.filter(p => progressByProblem.has(p.id));
  const solved = visible.filter(p => problemState(p) === 'ac').length;
  const tried = visible.length - solved;
  const total = problems.length;
  const pct = total ? Math.round((solved / total) * 100) : 0;
  const totalRuns = totalSubmissions;

  strip.style.display = '';
  strip.className = 'progress-strip';
  strip.innerHTML = `
    <div class="progress-stat accent">
      <div class="num">${solved}<span style="font-size:13px;color:var(--text-dim);font-weight:600;"> / ${total}</span></div>
      <div class="lbl">已通过题目</div>
      <div class="progress-bar"><i style="width:${pct}%"></i></div>
    </div>
    <div class="progress-stat">
      <div class="num">${tried}</div>
      <div class="lbl">尝试过但未通过</div>
    </div>
    <div class="progress-stat accent2">
      <div class="num">${pct}%</div>
      <div class="lbl">题库通过率</div>
    </div>
    <div class="progress-stat">
      <div class="num">${totalRuns}</div>
      <div class="lbl">累计提交次数</div>
    </div>`;

  // 「继续上次」：优先用最近打开过的题，其次用最近提交过的题
  const lastId = lastActiveProblemId || readLastProblem();
  let target = lastId ? problems.find(p => p.id === lastId) : null;
  if (!target) {
    let newest = 0;
    problems.forEach(p => {
      const r = progressByProblem.get(p.id);
      if (r && r.at > newest) { newest = r.at; target = p; }
    });
  }
  if (!target) { cont.style.display = 'none'; cont.innerHTML = ''; return; }
  const st = problemState(target);
  cont.style.display = '';
  cont.innerHTML = `
    <div class="continue-card" role="button" tabindex="0" data-action="selectProblem" data-problem-id="${escHtml(target.id)}">
      <div class="cc-body">
        <div class="cc-label">${st === 'ac' ? '继续复习' : '继续上次'}</div>
        <div class="cc-title">${escHtml(target.title)}</div>
      </div>
      <span class="badge badge-${escHtml(target.difficulty)}">${DIFF_LABELS[target.difficulty] || target.difficulty}</span>
      ${st ? `<span class="badge ${st === 'ac' ? 'badge-easy' : 'badge-medium'}">${st === 'ac' ? '已通过' : '未通过'}</span>` : ''}
      <span class="btn btn-secondary btn-sm">继续 →</span>
    </div>`;
}

const DIFF_LABELS = { easy: '简单', medium: '中等', hard: '困难' };

// ---- 侧边栏抽屉（移动端）----
function setSidebarOpen(open) {
  const sb = document.getElementById('sidebar');
  const bd = document.getElementById('sidebarBackdrop');
  const tg = document.getElementById('menuToggle');
  if (!sb) return;
  sb.classList.toggle('open', !!open);
  if (bd) bd.classList.toggle('on', !!open);
  if (tg) tg.setAttribute('aria-expanded', open ? 'true' : 'false');
}
function toggleSidebar() {
  const sb = document.getElementById('sidebar');
  setSidebarOpen(!(sb && sb.classList.contains('open')));
}
function closeSidebar() { setSidebarOpen(false); }

// ---- 主导航高亮：始终反映当前所在视图 ----
function setActiveNav(key) {
  document.querySelectorAll('#mainNav .nav-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.nav === key);
  });
}

// 统一收起所有内容面板，避免各 enter*Mode 各自维护一份隐藏清单而漏项
function hideAllPanels() {
  ['landingPage', 'generatePanel', 'problemPanel'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.style.display = 'none';
  });
  const ea = document.querySelector('.editor-area');
  if (ea) ea.style.display = 'none';
  const rz = document.getElementById('panelResizer');
  if (rz) rz.style.display = 'none';
  ['submissionsPanel', 'myProblemsPanel', 'feedPanel'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.style.display = 'none';
  });
  const cip = document.getElementById('customInputPanel');
  if (cip) cip.style.display = 'none';
  const rb = document.getElementById('readonlyBanner');
  if (rb) rb.style.display = 'none';
  document.getElementById('backToSubsBtn').style.display = 'none';
  document.getElementById('backToFeedBtn').style.display = 'none';
  document.getElementById('mainArea').classList.remove('landing-active');
  closeSidebar();
}

function enterLandingLayout() {
  document.getElementById('mainArea').classList.add('landing-active');
}

function setJudgeOptionsVisible(visible) {
  const box = document.getElementById('judgeOptions');
  if (box) box.style.display = visible ? '' : 'none';
}

function clearProblemMeta() {
  const meta = document.getElementById('problemMeta');
  if (meta) meta.innerHTML = '';
  const creator = document.getElementById('problemCreator');
  if (creator) { creator.innerHTML = ''; creator.style.display = 'none'; }
}

// 上一题 / 下一题：在当前筛选结果里按顺序切换
function neighborProblem(dir) {
  if (!currentProblem) return null;
  let filtered = currentFilter === 'all' ? problems : problems.filter(p => p.difficulty === currentFilter);
  if (currentAlgoFilter !== 'all') filtered = filtered.filter(p => p.tags && p.tags.includes(currentAlgoFilter));
  if (searchQuery) filtered = filtered.filter(problemMatchesSearch);
  filtered = applySort(filtered);
  const idx = filtered.findIndex(p => p.id === currentProblem.id);
  if (idx === -1) return null;
  return filtered[idx + dir] || null;
}
function updateNavButtons() {
  const prev = document.getElementById('prevProblemBtn');
  const next = document.getElementById('nextProblemBtn');
  // 自由评测没有「当前题目」，上一题/下一题没有意义
  const show = !!currentProblem;
  if (prev) { prev.style.display = show ? '' : 'none'; prev.disabled = !neighborProblem(-1); }
  if (next) { next.style.display = show ? '' : 'none'; next.disabled = !neighborProblem(1); }
}
function gotoPrevProblem() { const p = neighborProblem(-1); if (p) selectProblem(p.id); }
function gotoNextProblem() { const p = neighborProblem(1); if (p) selectProblem(p.id); }

// ---- Follow list / home filter ----
let followingLoadSeq = 0;
const followingInFlight = new Set();

async function loadFollowing() {
  if (!currentUser) {
    followedIds = new Set();
    followedLoaded = false;
    followingLoadSeq++;
    syncFollowFilterButton();
    return;
  }
  const seq = ++followingLoadSeq;
  try {
    const resp = await apiFetch(API + '/following', { headers: getAuthHeaders() });
    if (seq !== followingLoadSeq) return; // a newer load/toggle superseded this one
    if (!resp.ok) {
      followedLoaded = true; // avoid re-fetching in a loop from renderProblemList
      syncFollowFilterButton();
      return;
    }
    const data = await resp.json();
    if (seq !== followingLoadSeq) return;
    followedIds = new Set((data.following_ids || []).map(Number));
    followedLoaded = true;
    syncFollowFilterButton();
    if (followFilterOn) renderProblemList();
  } catch (e) {
    followedLoaded = true;
    console.error('Failed to load following:', e);
  }
}

function syncFollowFilterButton() {
  const btn = document.getElementById('landingFollowFilter');
  if (!btn) return;
  btn.style.display = currentUser ? '' : 'none';
  btn.classList.toggle('active', followFilterOn);
  btn.textContent = `只看关注${followedIds.size ? '（' + followedIds.size + '）' : ''}`;
}

function toggleFollowFilter() {
  if (!currentUser) {
    pendingFollowFilter = true;
    showAuthModal('login');
    return;
  }
  followFilterOn = !followFilterOn;
  syncFollowFilterButton();
  renderProblemList();
}

// 空态里的「查看全部题目」：清掉所有筛选（关注、难度、标签、搜索），保证点完真的能看到题。
function resetLandingFilters() {
  followFilterOn = false;
  currentFilter = 'all';
  currentAlgoFilter = 'all';
  searchQuery = '';
  const sb = document.getElementById('sidebarSearch');
  if (sb) sb.value = '';
  const ld = document.getElementById('landingSearch');
  if (ld) ld.value = '';
  syncFollowFilterButton();
  renderAlgoFilter();
  renderProblemList();
}

function setFilter(filter) {
  // Toggle: clicking the same difficulty again resets to "all"
  currentFilter = (currentFilter === filter) ? 'all' : filter;
  // Only touch difficulty buttons; tag buttons keep their own active state.
  document.querySelectorAll('.filter-btn[data-filter]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.filter === currentFilter);
  });
  // Hide filter info when user manually changes filter
  const filterInfo = document.getElementById('sidebarFilterInfo');
  if (filterInfo) filterInfo.classList.remove('visible');
  renderProblemList();
}

// Go back to landing page (home)
function goHome() {
  currentProblem = null;
  currentFilter = 'all';
  currentAlgoFilter = 'all';
  submissionsMode = false;
  myProblemsMode = false;
  feedMode = false;
  followFilterOn = false;
  submittedProblemIds = new Set();
  submittedProblemOrder = [];
  setEditorReadOnly(false);
  hideAllPanels();
  enterLandingLayout();
  setActiveNav('home');
  updateSidebarMode();
  document.getElementById('landingPage').style.display = '';
  const filterInfo = document.getElementById('sidebarFilterInfo');
  if (filterInfo) filterInfo.classList.remove('visible');
  const searchInput = document.getElementById('sidebarSearch');
  if (searchInput) searchInput.value = '';
  const landingSearchInput = document.getElementById('landingSearch');
  if (landingSearchInput) landingSearchInput.value = '';
  searchQuery = '';
  algoFilterOpen = false;
  const algoBtn = document.getElementById('algoFilterToggle');
  if (algoBtn) { algoBtn.textContent = '标签筛选 ▸'; algoBtn.setAttribute('aria-expanded', 'false'); }
  const algoEl = document.getElementById('algoFilter');
  if (algoEl) algoEl.style.display = 'none';
  renderProblemList();
  renderProgressStrip();
  const lp = document.getElementById('landingPage');
  if (lp) lp.scrollTop = 0;
  if (history.replaceState) history.replaceState(null, '', location.pathname);
}

// Switch the sidebar between the problem browser and the submissions view.
// 侧边栏只在「题库」语境下有内容；其它视图（提交/我的题目/动态）整条隐藏，
// 把 264px 还给内容区。
function updateSidebarMode() {
  const sidebar = document.getElementById('sidebar');
  const title = document.getElementById('sidebarTitle');
  const diff = document.getElementById('sidebarDiffFilter');
  const algo = document.getElementById('algoFilter');
  const algoToggle = document.getElementById('sidebarAlgoToggleWrap');
  const searchWrap = document.getElementById('sidebarSearchWrap');
  const filterInfo = document.getElementById('sidebarFilterInfo');
  if (!sidebar) return;
  const browsing = !submissionsMode && !myProblemsMode && !feedMode;
  // 提交 / 我的题目 / 动态 都是整页视图，侧边栏没有可用内容
  sidebar.classList.toggle('mode-hidden', !browsing && !currentProblem);
  if (title) title.textContent = '题目列表';
  if (diff) diff.style.display = browsing ? 'flex' : 'none';
  if (algo) algo.style.display = (browsing && algoFilterOpen) ? 'flex' : 'none';
  if (algoToggle) algoToggle.style.display = browsing ? 'flex' : 'none';
  if (searchWrap) searchWrap.style.display = browsing ? '' : 'none';
  if (filterInfo && !browsing) filterInfo.classList.remove('visible');
}

function diffBadge(d) {
  return `<span class="badge badge-${escHtml(d)}">${DIFF_LABELS[d] || escHtml(d)}</span>`;
}

function stateDot(p) {
  const st = problemState(p);
  if (!st) return '';
  return `<span class="state-dot ${st}" title="${st === 'ac' ? '已通过' : '尝试过但未通过'}"></span>`;
}

function setLandingSort(v) {
  landingSort = v || 'default';
  renderProblemList();
}

function applySort(list) {
  if (landingSort === 'default') return list;
  const rank = { easy: 0, medium: 1, hard: 2 };
  const out = list.slice();
  if (landingSort === 'easy') out.sort((a, b) => (rank[a.difficulty] ?? 9) - (rank[b.difficulty] ?? 9));
  else if (landingSort === 'hard') out.sort((a, b) => (rank[b.difficulty] ?? -1) - (rank[a.difficulty] ?? -1));
  else if (landingSort === 'title') out.sort((a, b) => String(a.title || '').localeCompare(String(b.title || ''), 'zh-CN'));
  else if (landingSort === 'unsolved') {
    const w = (p) => { const s = problemState(p); return s === null ? 0 : s === 'tried' ? 1 : 2; };
    out.sort((a, b) => w(a) - w(b));
  }
  return out;
}

function renderProblemList() {
  const list = document.getElementById('problemList');
  const countEl = document.getElementById('sidebarCount');
  if (problemsLoadError && !feedMode && !myProblemsMode && !submissionsMode) {
    renderProblemsLoadError();
    return;
  }

  let filtered = currentFilter === 'all'
    ? problems
    : problems.filter(p => p.difficulty === currentFilter);
  if (currentAlgoFilter !== 'all') {
    filtered = filtered.filter(p => p.tags && p.tags.includes(currentAlgoFilter));
  }
  if (searchQuery) {
    filtered = filtered.filter(problemMatchesSearch);
  }
  if (followFilterOn) {
    if (currentUser && !followedLoaded) loadFollowing();
    filtered = filtered.filter(p => followedIds.has(p.user_id));
  }
  const followEmpty = followFilterOn && filtered.length === 0;
  filtered = applySort(filtered);

  // 提交 / 我的题目 / 动态 视图下侧边栏整体隐藏（见 updateSidebarMode），
  // 这里只需要保证题库语境下有内容。
  if (list) {
    if (countEl) countEl.textContent = filtered.length ? `${filtered.length} / ${problems.length}` : '';
    if (filtered.length === 0) {
      list.innerHTML = `<div style="padding:16px;text-align:center;font-size:12px;color:var(--text-dim);">${followEmpty ? (followedIds.size === 0 ? '还没有关注任何出题人' : '关注的出题人暂无匹配题目') : (searchQuery ? '没有找到匹配的题目' : '暂无匹配的题目')}</div>`;
    } else {
      list.innerHTML = filtered.map(p => `
        <div class="problem-item ${currentProblem?.id === p.id ? 'active' : ''}"
             data-action="selectProblem" data-problem-id="${escHtml(p.id)}">
          <div class="title">${stateDot(p)}<span class="t">${escHtml(p.title)}${!p.is_public ? ' 🔒' : ''}</span></div>
          <div class="meta">${diffBadge(p.difficulty)}${(p.tags || []).slice(0, 2).map(t => `<span class="tag">${escHtml(t)}</span>`).join('')}</div>
        </div>
      `).join('');
    }
  }

  renderLandingGrid(filtered, followEmpty);

  syncFollowFilterButton();
  document.querySelectorAll('.filter-btn[data-filter]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.filter === currentFilter);
  });
  document.querySelectorAll('.filter-btn[data-algo]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.algo === currentAlgoFilter);
  });
}

function renderLandingGrid(filtered, followEmpty) {
  const grid = document.getElementById('landingGrid');
  if (!grid) return;
  if (filtered.length === 0) {
    const emptyMsg = followEmpty
      ? (followedIds.size === 0
          ? '你还没有关注任何出题人。<div style="margin-top:10px;"><button class="btn btn-primary btn-sm" data-action="enterFeedMode">去动态页发现出题人</button></div>'
          : '你关注的出题人暂时没有匹配的题目。<div style="margin-top:10px;"><button class="btn btn-secondary btn-sm" data-action="resetLandingFilters">查看全部题目</button></div>')
      : '没有符合当前筛选条件的题目。<div style="margin-top:10px;"><button class="btn btn-secondary btn-sm" data-action="resetLandingFilters">清空筛选</button></div>';
    grid.innerHTML = `<div class="landing-empty">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2"/></svg>
      <div>${emptyMsg}</div>
    </div>`;
    return;
  }
  const cleanPreview = (text) => {
    if (!text) return '';
    let s = String(text)
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/【题目描述】/g, ' ')
      .replace(/题目描述/g, ' ')
      .replace(/^#{1,6}\s+/gm, '')
      .replace(/[*`_>#]/g, '')
      .replace(/\s+/g, ' ');
    // Stop at the first input/output/sample/constraint section so the card
    // only shows the actual problem statement.
    const cut = s.search(/【\s*(输入|输出|样例|数据范围|提示)/);
    if (cut > 0) s = s.slice(0, cut);
    s = s.replace(/\s+/g, ' ').trim();
    if (s.length > 90) s = s.slice(0, 90).replace(/[，,。.;；：:、\s]+$/, '') + '…';
    return s;
  };
  grid.innerHTML = filtered.map(p => {
    const descText = cleanPreview(p.description_preview) || (p.tags && p.tags.length > 0 ? p.tags.join(' · ') : '点击查看详情');
    const st = problemState(p);
    const stateBadge = st === 'ac'
      ? '<span class="card-state ac">已通过</span>'
      : st === 'tried'
        ? '<span class="card-state tried">未通过</span>'
        : (!p.is_public ? '<span class="card-state lock">私有</span>' : '');
    return `
    <div class="problem-card" data-action="selectProblem" data-problem-id="${escHtml(p.id)}">
      ${stateBadge}
      <div class="card-top">
        <div class="card-title">${escHtml(p.title)}</div>
      </div>
      <div class="card-desc">${escHtml(descText)}</div>
      <div class="card-footer">
        <div class="card-tags">
          ${diffBadge(p.difficulty)}
          ${(p.tags || []).slice(0, 3).map(t => `<span class="tag">${escHtml(t)}</span>`).join('')}
        </div>
        ${p.creator_username ? `<span class="card-author" title="查看出题人主页" data-action="showUserProfile" data-user-id="${p.user_id}">@${escHtml(p.creator_username)}</span>` : ''}
      </div>
    </div>`;
  }).join('');
}

async function selectProblem(id) {
  try {
    const fromSubs = submissionsMode;
    const fromFeed = feedMode;
    if (!viewingSubmission) saveDraft();
    setEditorReadOnly(false);
    const resp = await apiFetch(API + '/problems/' + id, { headers: getAuthHeaders() });
    if (!resp.ok) {
      showToast('题目加载失败（HTTP ' + resp.status + '），它可能已被删除或设为私有。', 'error');
      return;
    }
    // Leave feed mode BEFORE updating the sidebar so the sidebar title and
    // filters do not stay stuck in the 「关注动态」 state after opening a problem.
    feedMode = false;
    hideAllPanels();
    setActiveNav('home');
    updateSidebarMode();
    document.getElementById('backToSubsBtn').style.display = fromSubs ? '' : 'none';
    document.getElementById('backToFeedBtn').style.display = fromFeed ? '' : 'none';
    document.getElementById('resultsHeaderText').textContent = '评测结果';
    document.getElementById('langSelect').disabled = false;
    setJudgeOptionsVisible(true);
    document.querySelector('.editor-area').style.display = '';
  document.getElementById('problemPanel').style.display = '';
  document.getElementById('panelResizer').style.display = '';
  currentProblem = await resp.json();
  rememberLastProblem(currentProblem.id);
  document.getElementById('problemPanel').classList.remove('compact');
    renderProblemList();
    renderProblemPanel();
    // Restore the user's draft for this problem + language, otherwise starter code.
    if (editor) {
      const draft = loadDraft(currentProblem.id, currentLang);
      if (draft !== null) {
        setEditorCodeSilently(draft);
      } else if (currentLang === 'python' && currentProblem.starter_code) {
        setEditorCodeSilently(currentProblem.starter_code);
      } else {
        setEditorCodeSilently(LANG_TEMPLATES[currentLang] || DEFAULT_CODE);
      }
    }
    document.getElementById('submitBtn').disabled = false;
    if (editor) editor.refresh();
    document.getElementById('submitText').textContent = '提交评测';
    document.getElementById('sampleBtn').disabled = !hasReferenceAnswer(currentProblem);
    document.getElementById('debugInputBtn').disabled = !(currentProblem.public_cases && currentProblem.public_cases.length > 0);
    document.getElementById('fillSampleInputBtn').style.display = 'none';
    updateNavButtons();
    setResultsPlaceholder('点击「提交评测」运行你的代码');
    const pp = document.getElementById('ptab-desc');
    if (pp) pp.scrollTop = 0;
    const rb = document.getElementById('resultsBody');
    if (rb) rb.scrollTop = 0;
    if (history.replaceState) history.replaceState(null, '', '#/problem/' + encodeURIComponent(currentProblem.id));
  } catch (e) {
    console.error('Failed to load problem:', e);
    showToast('题目加载出错：' + (e && e.message ? e.message : '未知错误'), 'error');
  }
}

function setResultsPlaceholder(text) {
  const resultsBody = document.getElementById('resultsBody');
  if (!resultsBody) return;
  resultsBody.innerHTML = `
    <div class="empty-state">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
        <path d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2"/>
      </svg>
      <span>${escHtml(text)}</span>
    </div>`;
}

// Free mode: custom input testing
function enterFreeMode() {
  saveDraft();
  currentProblem = null;
  submissionsMode = false;
  myProblemsMode = false;
  feedMode = false;
  setEditorReadOnly(false);
  hideAllPanels();
  setActiveNav('free');
  updateSidebarMode();
  renderProblemList();
  document.querySelector('.editor-area').style.display = '';
  document.getElementById('problemPanel').style.display = '';
  const freeTabs = document.getElementById('problemTabs');
  if (freeTabs) freeTabs.style.display = 'none';
  // Previous problem's creator line / limits / leaderboard must not leak into free mode.
  clearProblemMeta();
  switchProblemTab('desc', true);
  const freeLeaderboard = document.getElementById('leaderboardBox');
  if (freeLeaderboard) { freeLeaderboard.innerHTML = ''; }
  document.getElementById('problemTitle').textContent = '自由评测';
  document.getElementById('problemDesc').textContent = '在这里测试任意代码，支持 Python / C++ / Java / JavaScript。\n自定义输入会在运行时作为 stdin 传入。';
  const freeSamples = document.getElementById('problemSamples');
  if (freeSamples) freeSamples.innerHTML = '';
  document.getElementById('problemTags').innerHTML = '<span class="tag">自由模式</span>';
  document.getElementById('customInputPanel').style.display = '';
  updateNavButtons();
  // 自由评测的题面只有两行说明，不需要 38vh 的固定高度
  const freePanel = document.getElementById('problemPanel');
  if (freePanel) freePanel.classList.add('compact');
  // 自由评测不走对抗用例 / 代码分析，这两个开关在这里是无效选项，直接隐藏避免误导。
  setJudgeOptionsVisible(false);
  document.getElementById('langSelect').disabled = false;
  if (editor) {
    editor.setOption('mode', LANG_MODES[currentLang] || 'python');
    const draft = loadDraft(null, currentLang);
    setEditorCodeSilently(draft !== null ? draft : (LANG_TEMPLATES[currentLang] || ''));
  }
  document.getElementById('submitBtn').disabled = false;
  document.getElementById('submitText').textContent = '运行代码';
  document.getElementById('sampleBtn').disabled = true;
  document.getElementById('debugInputBtn').disabled = true;
  document.getElementById('fillSampleInputBtn').style.display = 'none';
  setResultsPlaceholder('写好代码，填入自定义输入，点击「运行代码」');
  if (editor) editor.refresh();
}

// Generate mode: AI-powered problem creation
function enterGenerateMode() {
  saveDraft();
  currentProblem = null;
  submissionsMode = false;
  myProblemsMode = false;
  feedMode = false;
  setEditorReadOnly(false);
  hideAllPanels();
  setActiveNav('generate');
  updateSidebarMode();
  renderProblemList();
  document.getElementById('generatePanel').style.display = '';
  // 未登录时题目没有归属人，私有题将无人可见：禁用私有选项并提示登录。
  const visSelect = document.getElementById('genIsPublic');
  if (visSelect) {
    if (!currentUser) {
      visSelect.value = 'true';
      visSelect.options[1].disabled = true;
    } else {
      visSelect.options[1].disabled = false;
    }
  }
  document.getElementById('submitBtn').disabled = true;
  document.getElementById('sampleBtn').disabled = true;
  document.getElementById('debugInputBtn').disabled = true;
  document.getElementById('fillSampleInputBtn').style.display = 'none';
  if (history.replaceState) history.replaceState(null, '', location.pathname);
}

function fillGenDesc(text) {
  const el = document.getElementById('genDescInput');
  if (!el || !text) return;
  el.value = text;
  el.focus();
  try { el.setSelectionRange(text.length, text.length); } catch (e) { /* ignore */ }
}

function toggleGenSettings() {
  const el = document.getElementById('genSettings');
  const btn = document.getElementById('genSettingsToggle');
  if (!el) return;
  el.classList.toggle('open');
  if (btn) btn.setAttribute('aria-expanded', el.classList.contains('open') ? 'true' : 'false');
}

async function startGenerate() {
  const desc = document.getElementById('genDescInput').value.trim();
  if (!desc) { showToast('请输入问题描述', 'error'); return; }
  if (!currentUser) {
    showToast('请先登录后再生成题目', 'warn');
    pendingViewAfterLogin = 'generate';
    showAuthModal('login');
    return;
  }

  const btn = document.getElementById('genSubmitBtn');
  const spinner = document.getElementById('genSpinner');
  const submitText = document.getElementById('genSubmitText');
  btn.disabled = true;
  spinner.classList.add('on');
  submitText.textContent = '生成中…';

  const progressDiv = document.getElementById('genProgress');
  progressDiv.innerHTML = '<ul class="progress-log" id="genLog"></ul>';
  const log = document.getElementById('genLog');

  const params = {
    description: desc,
    public_count: parseInt(document.getElementById('genPublicCount').value),
    hidden_count: parseInt(document.getElementById('genHiddenCount').value),
    difficulty: document.getElementById('genDifficulty').value,
    time_limit_ms: parseInt(document.getElementById('genTimeLimit').value),
    memory_limit_mb: parseInt(document.getElementById('genMemLimit').value),
    is_public: document.getElementById('genIsPublic').value === 'true' || !currentUser,
  };
  if (currentUser && currentUser.token) params.token = currentUser.token;

  // Try WebSocket first, fallback to HTTP
  const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${wsProto}//${location.host}/api/ws/generate-problem`;

  let ws;
  let wsReceivedData = false;
  let wsErrorOccurred = false;
  try {
    ws = new WebSocket(wsUrl);
  } catch (e) {
    addProgressStep(log, 'error', `WebSocket 连接失败，回退到 HTTP...`);
    await generateViaHttp(params, log);
    resetGenBtn(btn, spinner, submitText);
    return;
  }

  ws.onopen = () => {
    ws.send(JSON.stringify(params));
  };

  ws.onmessage = async (evt) => {
    const event = JSON.parse(evt.data);
    // Server heartbeat while long LLM calls are in progress; not a progress step.
    if (event.type === 'ping') return;
    wsReceivedData = true;
    const icon = PHASE_ICONS[event.phase] || '⏳';
    const cls = event.phase === 'error' ? 'error' : event.phase === 'done' ? 'done' : 'active';
    // Backend messages for errors already start with a ❌ mark; avoid stacking icons.
    const msg = event.phase === 'error'
      ? String(event.message || '生成失败').replace(/^[❌⚠️\s]+/, '')
      : event.message;
    addProgressStep(log, cls, `${icon} ${msg}`);

    if (event.phase === 'done' && event.problem) {
      // Load the generated problem into the editor
      currentProblem = event.problem;
      rememberLastProblem(currentProblem.id);
      hideAllPanels();
      setActiveNav('home');
      updateSidebarMode();
      renderProblemPanel();
      document.querySelector('.editor-area').style.display = '';
      document.getElementById('panelResizer').style.display = '';
      setJudgeOptionsVisible(true);
      if (editor && currentProblem.starter_code) {
        setEditorCodeSilently(currentProblem.starter_code);
        editor.refresh();
      }
      document.getElementById('submitBtn').disabled = false;
      document.getElementById('submitText').textContent = '提交评测';
      document.getElementById('sampleBtn').disabled = !hasReferenceAnswer(currentProblem);
      document.getElementById('debugInputBtn').disabled = !(currentProblem.public_cases && currentProblem.public_cases.length > 0);
      document.getElementById('fillSampleInputBtn').style.display = 'none';
      // Refresh sidebar to show the new problem
      await loadProblems();
      showToast('题目「' + (currentProblem.title || '') + '」已生成', 'success');
      setResultsPlaceholder('题目已生成！点击「提交评测」测试你的代码');
    }
    if (event.phase === 'error' || event.phase === 'done') {
      // Terminal event: re-enable the button even if the socket lingers.
      resetGenBtn(btn, spinner, submitText);
    }
  };

  ws.onerror = () => {
    wsErrorOccurred = true;
    // Only fallback to HTTP if WS never received any data
    if (!wsReceivedData) {
      addProgressStep(log, 'error', 'WebSocket 连接失败，回退到 HTTP...');
      generateViaHttp(params, log);
    }
  };

  ws.onclose = () => {
    // If error occurred but no data was received and HTTP fallback wasn't triggered yet
    if (wsErrorOccurred && !wsReceivedData) {
      // Fallback already handled in onerror
    } else if (!wsReceivedData) {
      addProgressStep(log, 'error', '❌ 生成服务连接中断，请重试');
      resetGenBtn(btn, spinner, submitText);
    }
    resetGenBtn(btn, spinner, submitText);
  };
}

async function generateViaHttp(params, log) {
  try {
    addProgressStep(log, 'active', '🤖 正在通过 HTTP 生成题目（可能需要 10-30 秒）...');
    const resp = await apiFetch(API + '/generate-problem', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify(params),
    });
    if (!resp.ok) {
      const err = await resp.json();
      addProgressStep(log, 'error', `❌ ${errDetail(err, '生成失败')}`);
      return;
    }
    const problem = await resp.json();
    currentProblem = problem;
    rememberLastProblem(currentProblem.id);
    hideAllPanels();
    setActiveNav('home');
    updateSidebarMode();
    renderProblemPanel();
    document.querySelector('.editor-area').style.display = '';
    document.getElementById('panelResizer').style.display = '';
    setJudgeOptionsVisible(true);
    if (editor && currentProblem.starter_code) {
      editor.setValue(currentProblem.starter_code);
    }
    document.getElementById('submitBtn').disabled = false;
    document.getElementById('submitText').textContent = '提交评测';
    document.getElementById('sampleBtn').disabled = !hasReferenceAnswer(currentProblem);
    document.getElementById('debugInputBtn').disabled = !(currentProblem.public_cases && currentProblem.public_cases.length > 0);
    document.getElementById('fillSampleInputBtn').style.display = 'none';
    // Refresh sidebar to show the new problem
    await loadProblems();
    addProgressStep(log, 'done', `题目「${problem.title}」生成完成`);
    setResultsPlaceholder('题目已生成！点击「提交评测」测试你的代码');
  } catch (e) {
    addProgressStep(log, 'error', `❌ 请求失败：${e.message}`);
  } finally {
    // Ensure button is reset after HTTP completes
    const btn = document.getElementById('genSubmitBtn');
    const spinner = document.getElementById('genSpinner');
    const submitText = document.getElementById('genSubmitText');
    if (btn && spinner && submitText) {
      resetGenBtn(btn, spinner, submitText);
    }
  }
}

function resetGenBtn(btn, spinner, submitText) {
  btn.disabled = false;
  spinner.classList.remove('on');
  submitText.textContent = '生成题目';
}

function renderProblemPanel() {
  if (!currentProblem) return;
  document.getElementById('generatePanel').style.display = 'none';
  document.getElementById('problemPanel').style.display = '';
  const tabsEl = document.getElementById('problemTabs');
  if (tabsEl) tabsEl.style.display = '';
  switchProblemTab('desc', true);
  document.getElementById('problemTitle').textContent = currentProblem.title;

  // 元信息行：难度 + 时间/内存限制，替代原先零散的两行文字
  const metaEl = document.getElementById('problemMeta');
  if (metaEl) {
    const parts = [diffBadge(currentProblem.difficulty)];
    if (currentProblem.time_limit_ms) parts.push(`<span class="meta-item">时间限制 ${currentProblem.time_limit_ms} ms</span>`);
    if (currentProblem.memory_limit_mb) parts.push(`<span class="meta-item">内存限制 ${currentProblem.memory_limit_mb} MB</span>`);
    if (currentProblem.public_cases) parts.push(`<span class="meta-item">公开样例 ${currentProblem.public_cases.length} 个</span>`);
    metaEl.innerHTML = parts.join('');
  }

  // Creator line (hidden for system/built-in problems)
  const creatorEl = document.getElementById('problemCreator');
  if (creatorEl) {
    if (currentProblem.creator_username) {
      creatorEl.style.display = '';
      renderProblemCreatorLine();
    } else {
      creatorEl.style.display = 'none';
      creatorEl.innerHTML = '';
    }
  }
  document.getElementById('problemDesc').innerHTML = renderMarkdown(currentProblem.description);
  const samplesEl = document.getElementById('problemSamples');
  if (samplesEl) {
    const cases = currentProblem.public_cases || [];
    samplesEl.innerHTML = cases.map((c, i) => `
      <div class="sample-card">
        <div class="sample-head">
          <span>样例 ${i + 1}</span>
          <button class="sample-debug-btn" data-action="debugSampleRun" data-index="${i}">用此样例调试</button>
        </div>
        <div class="sample-label">输入</div>
        <pre>${escHtml(c.stdin || '')}</pre>
        <div class="sample-label">期望输出</div>
        <pre>${escHtml(c.expected || '')}</pre>
      </div>
    `).join('');
  }
  document.getElementById('problemTags').innerHTML = (currentProblem.tags || []).map(t =>
    `<span class="tag">#${escHtml(t)}</span>`
  ).join('');
  updateNavButtons();
  loadLeaderboard(currentProblem.id);
}

function renderProblemCreatorLine() {
  const creatorEl = document.getElementById('problemCreator');
  if (!creatorEl || !currentProblem || !currentProblem.creator_username) return;
  const uid = currentProblem.user_id;
  const isSelf = currentUser && currentUser.user_id === uid;
  const following = followedIds.has(uid);
  creatorEl.innerHTML = `由 <a data-action="showUserProfile" data-user-id="${uid}">@${escHtml(currentProblem.creator_username)}</a> 出题${
    isSelf || !uid
      ? ''
      : `<button class="follow-btn follow-inline ${following ? 'following' : ''}" data-follow-user="${uid}" data-action="toggleFollow">${following ? '已关注' : '+ 关注'}</button>`
  }`;
}

// ---- Problem tabs: description / solutions / comments / leaderboard ----
function switchProblemTab(tab, skipLoad) {
  document.querySelectorAll('#problemTabs .ptab').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.ptab === tab);
    btn.setAttribute('aria-selected', btn.dataset.ptab === tab ? 'true' : 'false');
  });
  ['desc', 'solutions', 'comments', 'leaderboard'].forEach(t => {
    const el = document.getElementById('ptab-' + t);
    if (el) el.style.display = (t === tab) ? '' : 'none';
  });
  const panel = document.getElementById('problemPanel');
  if (panel) panel.classList.toggle('tab-wide', tab !== 'desc');
  // 题解 / 讨论 / 排行榜是阅读区：占满题目面板，隐藏下方代码编辑器；
  // 回到「题目」标签时再恢复编辑器（代码与评测状态保持不变）。
  const rz = document.getElementById('panelResizer');
  if (panel && panel.style.display !== 'none') {
    const editorArea = document.querySelector('.editor-area');
    if (editorArea) editorArea.style.display = (tab === 'desc') ? '' : 'none';
    if (rz) rz.style.display = (tab === 'desc') ? '' : 'none';
    if (tab !== 'desc') panel.scrollTop = 0;
    else if (editor) setTimeout(() => editor.refresh(), 0);
  }
  if (skipLoad || !currentProblem) return;
  if (tab === 'solutions') loadSolutions(currentProblem.id);
  if (tab === 'comments') loadComments(currentProblem.id);
  if (tab === 'leaderboard') loadLeaderboard(currentProblem.id);
}

async function loadSolutions(problemId) {
  const box = document.getElementById('solutionsBox');
  if (!box) return;
  box.innerHTML = '<div style="font-size:12px;color:var(--text-dim);">加载中...</div>';
  try {
    const resp = await apiFetch(API + '/problems/' + problemId + '/solutions', { headers: getAuthHeaders() });
    if (!resp.ok) {
      const err = await resp.json().catch(() => null);
      box.innerHTML = '<div class="error-box">加载题解失败：' + escHtml(errDetail(err, 'HTTP ' + resp.status)) + '</div>';
      return;
    }
    const data = await resp.json();
    const sols = data.solutions || [];
    const names = { python: 'Python', cpp: 'C++', java: 'Java', javascript: 'JavaScript' };
    let html = '';
    // 「题解」只放社区题解。标准答案（题目自带的参考代码）已移到工具栏的
    // 「参考答案」按钮，避免和别人的解法混在一起造成误解。
    if (sols.length === 0) {
      html += `
        <div class="empty-state" style="height:auto;padding:32px 0;">
          <span class="empty-title">还没有人公开题解</span>
          <span style="font-size:12px;max-width:420px;line-height:1.6;">通过（AC）后，可在评测结果里点「公开我的题解」，让其他同学看到你的写法。</span>
          <span style="font-size:12px;color:var(--text-faint);">卡住了？工具栏上的「参考答案」可以查看题目自带的标准答案。</span>
        </div>`;
    } else {
      sols.forEach(s => {
        const time = new Date(s.created_at * 1000).toLocaleString('zh-CN');
        html += `
          <div class="solution-card">
            <div class="sol-head">
              <span><a style="color:var(--accent-text);cursor:pointer;font-weight:600;" data-action="showUserProfile" data-user-id="${s.user_id}">${escHtml(s.username || '用户')}</a>
                · ${escHtml(names[s.language] || s.language)} · ${time}</span>
              <span><strong>${s.score}</strong> 分</span>
            </div>
            <div class="sol-actions">
              <button class="sol-btn" data-action="toggleSolutionCode">查看代码</button>
              <button class="sol-btn ${s.liked ? 'liked' : ''}" data-action="toggleSolutionLike" data-id="${s.id}">赞 ${s.likes || 0}</button>
            </div>
            <pre class="sol-code" style="display:none;">${escHtml(s.code)}</pre>
          </div>`;
      });
    }
    box.innerHTML = html;
  } catch (e) {
    box.innerHTML = '<div class="error-box">加载题解失败：' + escHtml(e.message) + '</div>';
  }
}

// ---- 标准答案弹窗（工具栏「参考答案」入口）----
// 标准答案是题目自带的参考代码，和社区题解是两回事，所以单独用弹窗承载，
// 不再混进「题解」tab。
function closeReferenceModal() {
  const ov = document.getElementById('referenceOverlay');
  if (ov) {
    if (ov._escHandler) document.removeEventListener('keydown', ov._escHandler);
    ov.remove();
  }
}

async function openReferenceModal() {
  if (viewingSubmission) return;
  if (!currentProblem || !hasReferenceAnswer(currentProblem)) return;
  closeReferenceModal();
  modalReturnFocus = document.activeElement;

  const overlay = document.createElement('div');
  overlay.className = 'overlay';
  overlay.id = 'referenceOverlay';
  overlay.style.zIndex = 1150;
  overlay.innerHTML = `
    <div class="modal modal-wide" role="dialog" aria-modal="true" aria-labelledby="refModalTitle">
      <button class="modal-close" aria-label="关闭" data-action="closeReferenceModal">×</button>
      <h2 id="refModalTitle" style="text-align:left;">标准答案</h2>
      <div style="font-size:12px;color:var(--text-dim);margin:-8px 0 12px;line-height:1.6;">
        这是本题<strong>自带</strong>的参考代码，不是其他同学的解法。建议先自己尝试。
      </div>
      <div id="refModalBody">
        <div class="empty-state" style="height:120px;"><div class="spinner spinner-lg" style="color:var(--accent);"></div><span>加载中…</span></div>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) closeReferenceModal(); });
  const escHandler = (e) => { if (e.key === 'Escape') { e.stopPropagation(); closeReferenceModal(); } };
  overlay._escHandler = escHandler;
  document.addEventListener('keydown', escHandler);
  trapFocus(overlay);

  const body = document.getElementById('refModalBody');
  const res = await ensureReferenceLoaded();
  if (!document.getElementById('referenceOverlay')) return; // 用户已关闭
  if (!res.ok) {
    if (res.status === 401) { closeReferenceModal(); return; }
    body.innerHTML = `
      <div class="next-step-box" style="margin-bottom:0;">
        <div class="next-step-title">尚未解锁</div>
        <div class="next-step-text">${escHtml(res.error)}</div>
      </div>
      <div style="margin-top:12px;display:flex;justify-content:flex-end;">
        <button class="btn btn-primary btn-sm" data-action="closeReferenceModal">我先去试试</button>
      </div>`;
    return;
  }
  body.innerHTML = `
    <pre class="sol-code" style="max-height:52vh;">${escHtml(res.solution)}</pre>
    <div style="margin-top:12px;display:flex;justify-content:flex-end;gap:8px;">
      <button class="btn btn-secondary btn-sm" data-action="closeReferenceModal">关闭</button>
      <button class="btn btn-primary btn-sm" id="refModalFillBtn" data-action="fillReferenceFromModal">填入编辑器</button>
    </div>`;
}

async function fillReferenceFromModal() {
  const code = currentProblem && currentProblem.sample_solution;
  closeReferenceModal();
  if (!code) { showToast('标准答案尚未加载', 'error'); return; }
  if (editor) fillEditorWithCode(code, document.getElementById('sampleBtn'));
  else showToast('编辑器尚未准备好', 'error');
}

function toggleSolutionCode(btn) {
  const code = btn.closest('.solution-card').querySelector('.sol-code');
  if (!code) return;
  const show = code.style.display === 'none';
  code.style.display = show ? '' : 'none';
  btn.textContent = show ? '收起代码' : '查看代码';
}

async function toggleSolutionLike(submissionId, btn) {
  if (!currentUser) { showAuthModal('login'); return; }
  if (btn.disabled) return;
  btn.disabled = true;
  try {
    const resp = await apiFetch(API + '/solutions/' + submissionId + '/like', {
      method: 'POST', headers: getAuthHeaders(),
    });
    if (!resp.ok) {
      const err = await resp.json().catch(() => null);
      if (resp.status === 401) {
        // 登录已过期：清掉本地会话并引导重新登录。
        expireSession();
        showAuthModal('login');
        return;
      }
      showToast(errDetail(err, '操作失败：HTTP ' + resp.status), 'error');
      return;
    }
    const data = await resp.json();
    btn.textContent = '赞 ' + data.likes;
    btn.classList.toggle('liked', !!data.liked);
  } catch (e) { showToast('操作失败：' + e.message, 'error'); }
  finally { btn.disabled = false; }
}

async function loadComments(problemId) {
  const box = document.getElementById('commentsBox');
  if (!box) return;
  box.innerHTML = '<div style="font-size:12px;color:var(--text-dim);">加载中...</div>';
  try {
    const resp = await apiFetch(API + '/problems/' + problemId + '/comments', { headers: getAuthHeaders() });
    if (!resp.ok) {
      const err = await resp.json().catch(() => null);
      box.innerHTML = '<div class="error-box">加载讨论失败：' + escHtml(errDetail(err, 'HTTP ' + resp.status)) + '</div>';
      return;
    }
    const data = await resp.json();
    const comments = data.comments || [];
    let html = currentUser
      ? `<div class="comment-form">
           <textarea id="commentInput" class="textarea" maxlength="2000" placeholder="写下你的思路、疑问或提醒…（最多 2000 字）"></textarea>
           <button class="btn btn-primary btn-sm" id="commentSendBtn" data-action="submitComment">发送</button>
         </div>`
      : '<div style="font-size:12px;color:var(--text-dim);margin-bottom:10px;"><a style="color:var(--accent-text);cursor:pointer;font-weight:600;" data-action="showAuthModal" data-mode="login">登录</a> 后参与讨论</div>';
    if (comments.length === 0) {
      html += '<div class="empty-state" style="height:auto;padding:24px 0;"><span>还没有讨论，来发第一条吧。</span></div>';
    } else {
      const canDeleteAny = currentProblem && currentProblem.user_id === (currentUser && currentUser.user_id);
      comments.forEach(c => {
        const time = new Date(c.created_at * 1000).toLocaleString('zh-CN');
        const mine = currentUser && c.user_id === currentUser.user_id;
        html += `
          <div class="comment-item">
            <div class="cm-head">
              <span><a style="color:var(--accent-text);cursor:pointer;font-weight:600;" data-action="showUserProfile" data-user-id="${c.user_id}">${escHtml(c.username || '用户')}</a> · ${time}</span>
              ${(mine || canDeleteAny) ? `<button class="sol-btn" data-del-comment="${c.id}" data-action="deleteComment" data-id="${c.id}">删除</button>` : ''}
            </div>
            <div style="white-space:pre-wrap;word-break:break-word;line-height:1.65;">${escHtml(c.content)}</div>
          </div>`;
      });
    }
    box.innerHTML = html;
  } catch (e) {
    box.innerHTML = '<div class="error-box">加载讨论失败：' + escHtml(e.message) + '</div>';
  }
}

async function submitComment() {
  if (!currentUser) { showAuthModal('login'); return; }
  const input = document.getElementById('commentInput');
  if (!input) return;
  const content = input.value.trim();
  if (!content) { showToast('评论内容不能为空', 'error'); return; }
  const sendBtn = document.getElementById('commentSendBtn');
  if (sendBtn && sendBtn.disabled) return;
  if (sendBtn) { sendBtn.disabled = true; sendBtn.textContent = '发送中...'; }
  const problemId = currentProblem && currentProblem.id;
  try {
    const resp = await apiFetch(API + '/problems/' + problemId + '/comments', {
      method: 'POST', headers: getAuthHeaders(),
      body: JSON.stringify({ content }),
    });
    if (!resp.ok) {
      const err = await resp.json().catch(() => null);
      showToast(errDetail(err, '发送失败：HTTP ' + resp.status), 'error');
      if (sendBtn) { sendBtn.disabled = false; sendBtn.textContent = '发送'; }
      return;
    }
    await loadComments(problemId);
  } catch (e) {
    showToast('发送失败：' + e.message, 'error');
    if (sendBtn && document.body.contains(sendBtn)) { sendBtn.disabled = false; sendBtn.textContent = '发送'; }
  }
}

const deletingCommentIds = new Set();
async function deleteComment(commentId) {
  if (deletingCommentIds.has(commentId)) return;
  const anchorBtn = document.querySelector(`[data-del-comment="${commentId}"]`);
  if (!(await inlineConfirm('确定删除这条评论吗？', anchorBtn, { okText: '删除', danger: true }))) return;
  deletingCommentIds.add(commentId);
  const btn = document.querySelector(`[data-del-comment="${commentId}"]`);
  if (btn) btn.disabled = true;
  try {
    const resp = await apiFetch(API + '/comments/' + commentId, {
      method: 'DELETE', headers: getAuthHeaders(),
    });
    if (!resp.ok) {
      const err = await resp.json().catch(() => null);
      showToast(errDetail(err, '删除失败：HTTP ' + resp.status), 'error');
      return;
    }
    await loadComments(currentProblem.id);
  } catch (e) { showToast('删除失败：' + e.message, 'error'); }
  finally {
    deletingCommentIds.delete(commentId);
    if (btn) btn.disabled = false;
  }
}

// ---- Leaderboard ----
async function loadLeaderboard(problemId) {
  const box = document.getElementById('leaderboardBox');
  if (!box) return;
  box.style.display = '';
  box.innerHTML = '<div style="font-size:12px;color:var(--text-dim);">加载中...</div>';
  try {
    const resp = await apiFetch(API + '/leaderboard/' + problemId, { headers: getAuthHeaders() });
    if (!resp.ok) {
      const err = await resp.json().catch(() => null);
      box.innerHTML = '<div class="error-box">加载排行榜失败：' + escHtml(errDetail(err, 'HTTP ' + resp.status)) + '</div>';
      return;
    }
    const data = await resp.json();
    const entries = data.entries || [];
    if (entries.length === 0) {
      box.innerHTML = '<h3>排行榜</h3><div class="empty-state" style="height:auto;padding:24px 0;"><span>还没有人提交过这道题，快来抢占榜首！</span></div>';
      return;
    }
    const myId = currentUser && currentUser.user_id;
    let html = `<h3>排行榜</h3><table class="lb-table"><thead><tr><th>名次</th><th>用户</th><th class="num">得分</th><th>结果</th><th class="num">用时</th></tr></thead><tbody>`;
    entries.forEach((e, i) => {
      const rankClass = i === 0 ? 'top1' : i === 1 ? 'top2' : i === 2 ? 'top3' : '';
      const medal = i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : (i + 1);
      const isMe = myId && e.user_id === myId;
      html += `<tr class="${isMe ? 'me' : ''}">
        <td class="lb-rank ${rankClass}">${medal}</td>
        <td><a style="color:var(--accent-text);cursor:pointer;font-weight:${isMe ? '700' : '400'};" data-action="showUserProfile" data-user-id="${e.user_id}">${escHtml(e.username || ('用户' + e.user_id))}${isMe ? '（你）' : ''}</a></td>
        <td class="num"><strong>${e.score}</strong></td>
        <td><span class="sub-verdict ${escHtml(e.verdict)}">${escHtml(e.verdict)}</span></td>
        <td class="num">${e.total_ms}ms</td>
      </tr>`;
    });
    html += '</tbody></table>';
    box.innerHTML = html;
  } catch (e) {
    box.innerHTML = '<div class="error-box">加载排行榜失败：' + escHtml(e.message) + '</div>';
  }
}

// ---- User profile modal ----
async function showUserProfile(userId) {
  try {
    const resp = await apiFetch(API + '/users/' + userId, { headers: getAuthHeaders() });
    if (!resp.ok) {
      const err = await resp.json().catch(() => null);
      showToast(resp.status === 404 ? '用户不存在' : errDetail(err, '加载用户信息失败：HTTP ' + resp.status), 'error');
      return;
    }
    const u = await resp.json();
    renderUserProfileModal(u);
  } catch (e) {
    showToast('加载用户信息失败：' + e.message, 'error');
  }
}

function renderUserProfileModal(u) {
  try {
    closeUserProfile();
    const isSelf = currentUser && currentUser.user_id === u.id;
    const followBtn = isSelf ? '<span style="font-size:12px;color:var(--text-dim);">这是你自己</span>' : `
      <button class="follow-btn ${u.is_following ? 'following' : ''}" id="followBtn" data-follow-user="${u.id}" data-action="toggleFollow">
        ${!currentUser ? '登录后关注' : (u.is_following ? '已关注' : '+ 关注')}
      </button>`;
    const names = { python: 'Python', cpp: 'C++', java: 'Java', javascript: 'JavaScript' };
    const solHtml = u.solutions && u.solutions.length
      ? u.solutions.map(s => {
          const t = new Date(s.created_at * 1000).toLocaleString('zh-CN');
          return `<div class="user-modal-solution">
            <div class="sol-title" data-action="closeProfileOpenSolution" data-problem-id="${escHtml(s.problem_id)}">${escHtml(s.problem_title || s.problem_id)}</div>
            <div class="sol-meta">${escHtml(names[s.language] || s.language || '')} · ${s.score} 分 · ${s.likes || 0} 赞 · ${t}</div>
          </div>`;
        }).join('')
      : '<div style="font-size:12px;color:var(--text-dim);padding:6px 0;">暂无公开题解</div>';
    const total = (u.stats && u.stats.submissions) || 0;
    const ac = (u.stats && u.stats.ac_submissions) || 0;
    const rate = total ? Math.round((ac / total) * 100) + '%' : '—';
    const overlay = document.createElement('div');
    overlay.className = 'overlay';
    overlay.id = 'userProfileOverlay';
    overlay.dataset.userId = u.id;
    overlay.innerHTML = `
      <div class="modal modal-wide" role="dialog" aria-modal="true" aria-label="用户主页">
        <button class="modal-close" aria-label="关闭" data-action="closeUserProfile">×</button>
        <div class="user-modal-head">
          <div style="display:flex;align-items:center;gap:12px;">
            <div class="avatar">${escHtml(u.username[0].toUpperCase())}</div>
            <div>
              <div class="user-modal-name">${escHtml(u.username)}</div>
              <div style="font-size:12px;color:var(--text-dim);">${u.created_at ? '注册于 ' + new Date(u.created_at * 1000).toLocaleDateString('zh-CN') : ''}</div>
              <div class="follow-counts">
                <span class="follow-count-link" data-action="showFollowList" data-id="${u.id}" data-kind="followers"><b>${u.followers ?? 0}</b> 粉丝</span>
                <span class="follow-count-link" data-action="showFollowList" data-id="${u.id}" data-kind="following"><b>${u.following ?? 0}</b> 关注</span>
              </div>
            </div>
          </div>
          ${followBtn}
        </div>
        <div class="user-modal-stats">
          <div class="user-modal-stat"><div class="num">${u.stats.solved}</div><div class="lbl">通过题目</div></div>
          <div class="user-modal-stat"><div class="num">${total}</div><div class="lbl">总提交</div></div>
          <div class="user-modal-stat"><div class="num">${rate}</div><div class="lbl">提交通过率</div></div>
        </div>
        <div class="user-modal-section-title">公开的题解</div>
        <div id="userProfileSolutions">${solHtml}</div>
        <div class="user-modal-section-title">公开的题目</div>
        <div id="userProfileProblems">
          ${u.problems.length
            ? u.problems.map(p => `<div class="user-modal-problem" data-action="closeProfileSelectProblem" data-problem-id="${escHtml(p.id)}"><span>${escHtml(p.title)}</span>${diffBadge(p.difficulty)}</div>`).join('')
            : '<div style="font-size:12px;color:var(--text-dim);padding:6px 0;">暂无公开题目</div>'}
        </div>
      </div>`;
    document.body.appendChild(overlay);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closeUserProfile(); });
    const escHandler = (e) => {
      if (e.key === 'Escape' && !document.getElementById('userFollowOverlay')) closeUserProfile();
    };
    overlay._escHandler = escHandler;
    document.addEventListener('keydown', escHandler);
    trapFocus(overlay);
  } catch (e) {
    showToast('加载用户信息失败：' + e.message, 'error');
  }
}

function closeUserProfile() {
  closeFollowList();
  const overlay = document.getElementById('userProfileOverlay');
  if (overlay) {
    if (overlay._escHandler) document.removeEventListener('keydown', overlay._escHandler);
    overlay.remove();
  }
}

function closeFollowList() {
  const overlay = document.getElementById('userFollowOverlay');
  if (overlay) {
    if (overlay._escHandler) document.removeEventListener('keydown', overlay._escHandler);
    overlay.remove();
  }
}

async function showFollowList(userId, kind) {
  try {
    const resp = await apiFetch(API + '/users/' + userId + '/' + kind, { headers: getAuthHeaders() });
    if (!resp.ok) { showToast('加载列表失败：HTTP ' + resp.status, 'error'); return; }
    const data = await resp.json();
    const users = data.users || [];
    const title = kind === 'followers' ? '粉丝' : '关注';
    const emptyText = kind === 'followers' ? '还没有人关注 TA' : 'TA 还没有关注任何人';
    closeFollowList();
    const overlay = document.createElement('div');
    overlay.className = 'overlay';
    overlay.id = 'userFollowOverlay';
    overlay.style.zIndex = 1100;
    overlay.dataset.userId = userId;
    overlay.dataset.kind = kind;
    overlay.innerHTML = `
      <div class="modal" role="dialog" aria-modal="true" aria-label="${title}">
        <button class="modal-close" aria-label="关闭" data-action="closeFollowList">×</button>
        <h2 style="margin-bottom:14px;">${title}（${users.length}）</h2>
        ${users.length ? users.map(item => `
          <div class="follow-list-row">
            <div class="follow-list-user" data-action="closeProfileShowUser" data-user-id="${item.id}">
              <span class="avatar" style="width:28px;height:28px;font-size:13px;">${escHtml((item.username || '?')[0].toUpperCase())}</span>
              <span>${escHtml(item.username)}</span>
              ${item.is_self ? '<span class="muted">（你）</span>' : ''}
            </div>
            ${item.is_self ? '' : `<button class="follow-btn ${item.is_following ? 'following' : ''}" data-follow-user="${item.id}" data-action="toggleFollow">${!currentUser ? '登录后关注' : (item.is_following ? '已关注' : '+ 关注')}</button>`}
          </div>`).join('') : `<div style="font-size:12px;color:var(--text-dim);padding:10px 0;">${emptyText}</div>`}
      </div>`;
    document.body.appendChild(overlay);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closeFollowList(); });
    const escHandler = (e) => { if (e.key === 'Escape') { e.stopPropagation(); closeFollowList(); } };
    overlay._escHandler = escHandler;
    document.addEventListener('keydown', escHandler);
    trapFocus(overlay);
  } catch (e) {
    showToast('加载列表失败：' + e.message, 'error');
  }
}

async function toggleFollow(userId, btn) {
  userId = Number(userId);
  if (!currentUser) {
    pendingFollowUserId = userId;
    showAuthModal('login');
    return;
  }
  if (btn && btn.disabled) return;
  // Global in-flight guard: follow can be triggered without a button
  // (e.g. auto-follow right after login, follow lists, profile modal), so
  // double clicks must not be able to toggle twice.
  if (followingInFlight.has(userId)) return;
  followingInFlight.add(userId);
  if (btn) btn.disabled = true;
  try {
    const resp = await apiFetch(API + '/users/' + userId + '/follow', {
      method: 'POST', headers: getAuthHeaders(),
    });
    if (!resp.ok) {
      const err = await resp.json().catch(() => null);
      showToast(errDetail(err, '操作失败：HTTP ' + resp.status), 'error');
      return;
    }
    const data = await resp.json();
    // 同步本地关注集合，刷新页面内所有「关注」按钮
    followingLoadSeq++; // invalidate any in-flight loadFollowing() that may hold a stale list
    if (data.following) followedIds.add(userId); else followedIds.delete(userId);
    followedLoaded = true;
    syncFollowFilterButton();
    document.querySelectorAll(`.follow-btn[data-follow-user="${userId}"]`).forEach(btn => {
      btn.classList.toggle('following', !!data.following);
      btn.textContent = data.following ? '已关注' : '+ 关注';
    });
    if (currentProblem && currentProblem.creator_username) renderProblemCreatorLine();
    // 如果主页弹窗/粉丝列表开着，重新拉取以刷新粉丝数与关注状态
    const followListOpen = document.getElementById('userFollowOverlay');
    const listTarget = followListOpen
      ? { id: Number(followListOpen.dataset.userId), kind: followListOpen.dataset.kind }
      : null;
    const profileOverlay = document.getElementById('userProfileOverlay');
    const profileTargetId = profileOverlay ? Number(profileOverlay.dataset.userId) : null;
    // 只在「被操作的用户就是主页主人」或「主页是自己的」时刷新主页，避免把别人的主页替换成刚关注用户的主页
    if (profileTargetId !== null && (profileTargetId === userId || (currentUser && profileTargetId === currentUser.user_id))) {
      const pr = await apiFetch(API + '/users/' + profileTargetId, { headers: getAuthHeaders() });
      if (pr.ok) renderUserProfileModal(await pr.json());
    }
    if (listTarget) showFollowList(listTarget.id, listTarget.kind);
    if (feedMode) {
      loadFeed(document.getElementById('feedPanel'));
    } else if (followFilterOn) {
      renderProblemList();
    } else if (!currentProblem && !submissionsMode && !myProblemsMode) {
      renderProblemList();
    }
  } catch (e) {
    showToast('操作失败：' + e.message, 'error');
  }
  finally { followingInFlight.delete(userId); if (btn) btn.disabled = false; }
}

// 打开题目并切换到「题解」标签（等题目加载完成后再切，避免被 renderProblemPanel 重置回 desc）
async function openProblemSolution(problemId) {
  await selectProblem(problemId);
  if (currentProblem && currentProblem.id === problemId) switchProblemTab('solutions');
}

// Phase icons
const PHASE_ICONS = {
  init: '📋', compile: '🔍', prepare: '📦', sandbox_start: '🐳',
  running: '⚙️', adversarial_gen: '🤖', results: '📊', scoring: '🧮',
  saved: '💾', done: '✅', error: '❌',
  generating: '🤖', parsing: '📋', generated: '✨',
  verifying: '🔍', verified: '✅', fixing: '🔧', fixed: '🔧',
  fix_failed: '⚠️', verify_skip: '⚠️',
};

// Submit code via WebSocket with real-time progress
let activeJudgeWs = null;
let activeJudgeAborted = false;
let activeJudgeCleanup = null;

function cancelJudge() {
  if (!activeJudgeWs) return;
  activeJudgeAborted = true;
  try { activeJudgeWs.close(); } catch (e) { /* ignore */ }
}

// 评测进行中的骨架：进度日志占满结果面板，结束后由 renderResultsInto 顶替。
function renderJudgingSkeleton(log) {
  const resultsBody = document.getElementById('resultsBody');
  resultsBody.innerHTML = '';
  const wrap = document.createElement('div');
  wrap.id = 'judgeLive';
  wrap.innerHTML = `
    <div class="verdict-card">
      <div class="score-big" style="color:var(--text-faint);">…</div>
      <div class="verdict-info">
        <div class="verdict-label" style="color:var(--text-dim);">正在评测</div>
        <div class="verdict-sub" id="judgeLiveHint">准备中…</div>
      </div>
    </div>
    <div class="judge-actions"><button type="button" class="btn btn-secondary btn-sm" id="cancelJudgeBtn" data-action="cancelJudge">停止等待</button></div>
    <ul class="progress-log" id="progressLog"></ul>`;
  resultsBody.appendChild(wrap);
  resultsBody.scrollTop = 0;
  return wrap.querySelector('#progressLog');
}

function submitCode() {
  if (viewingSubmission) return;
  const submitBtnEl = document.getElementById('submitBtn');
  if (submitBtnEl && submitBtnEl.disabled) return;
  // Free mode: run with custom input
  if (!currentProblem) {
    submitFreeMode();
    return;
  }
  const code = editor.getValue();
  const useAdversarial = document.getElementById('adversarialToggle').checked;

  const btn = document.getElementById('submitBtn');
  const spinner = document.getElementById('submitSpinner');
  const submitText = document.getElementById('submitText');
  btn.disabled = true;
  spinner.classList.add('on');
  submitText.textContent = '评测中…';

  // Initialize progress log
  const log = renderJudgingSkeleton();

  activeJudgeAborted = false;
  activeJudgeCleanup = () => {
    const cancelBtn = document.getElementById('cancelJudgeBtn');
    if (cancelBtn) cancelBtn.remove();
    activeJudgeWs = null;
    activeJudgeCleanup = null;
  };

  // Build WebSocket URL
  const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${wsProto}//${location.host}/api/ws/judge`;

  let ws;
  let settled = false;
  let sawError = false;
  try {
    ws = new WebSocket(wsUrl);
    activeJudgeWs = ws;
  } catch (e) {
    addProgressStep(log, 'error', `WebSocket 连接失败：${e.message}`);
    resetSubmitBtn(btn, spinner, submitText);
    return;
  }

  ws.onopen = () => {
    const payload = {
      problem_id: currentProblem.id,
      code: code,
      language: currentLang,
      use_adversarial: useAdversarial,
      use_analysis: document.getElementById('analysisToggle').checked,
    };
    if (currentUser && currentUser.token) payload.token = currentUser.token;
    ws.send(JSON.stringify(payload));
  };

  ws.onmessage = (event) => {
    try {
      const data = JSON.parse(event.data);
      // Server heartbeat while long LLM calls are in progress.
      if (data.type === 'ping') return;
      handleProgressEvent(log, data);

      if (data.phase === 'done' && data.result) {
        settled = true;
        // 最终结果整体替换评测骨架：判定卡置顶，进度日志折叠在下方。
        const logHtml = log ? log.innerHTML : '';
        renderResultsInto(document.getElementById('resultsBody'), data.result, data.submission_id, false, logHtml);
        resetSubmitBtn(btn, spinner, submitText);
        if (activeJudgeCleanup) activeJudgeCleanup();
        loadProgress();
      } else if (data.phase === 'error') {
        // 有些错误（如题目不存在/无权访问）服务端只发 error 后直接关闭连接，
        // 标记一下，避免 onclose 再追加误导性的「未收到评测结果」。
        sawError = true;
      }
    } catch (e) {
      console.error('Failed to parse WS message:', e);
    }
  };

  ws.onerror = () => {
    if (settled) return;
    // Closing a still-connecting socket fires onerror before onclose; leave the
    // settle/cleanup to onclose so the abort branch (message, button reset) runs.
    if (activeJudgeAborted) return;
    settled = true;
    addProgressStep(log, 'error', 'WebSocket 连接异常，回退到 HTTP 模式...');
    try { ws.close(); } catch (e) { /* ignore */ }
    // Fallback to HTTP
    fallbackHttpSubmit(code, useAdversarial, log, btn, spinner, submitText);
  };

  ws.onclose = (e) => {
    if (settled) return;
    if (activeJudgeAborted) {
      settled = true;
      addProgressStep(log, 'error', '已停止等待（后台评测可能仍在进行，可在「我的提交」中查看结果）');
      resetSubmitBtn(btn, spinner, submitText);
      if (activeJudgeCleanup) activeJudgeCleanup();
      return;
    }
    settled = true;
    if (sawError) {
      resetSubmitBtn(btn, spinner, submitText);
      if (activeJudgeCleanup) activeJudgeCleanup();
      return;
    }
    if (e.code === 1000) {
      addProgressStep(log, 'error', '连接已关闭，未收到评测结果');
      resetSubmitBtn(btn, spinner, submitText);
      if (activeJudgeCleanup) activeJudgeCleanup();
    } else {
      // Unexpected close while still waiting: try the HTTP endpoint once.
      addProgressStep(log, 'error', '连接意外断开，回退到 HTTP 模式…');
      fallbackHttpSubmit(code, useAdversarial, log, btn, spinner, submitText);
    }
  };
}

function handleProgressEvent(log, data) {
  // 后端消息本身常以 emoji 开头（如「💾 提交记录已保存」），
  // 此时不再额外加阶段图标，避免出现「💾💾」重复图标。
  const msgStartsWithEmoji = /^[\u{1F000}-\u{1FFFF}\u2600-\u27BF\u2300-\u23FF\u2B00-\u2BFF]/u.test(data.message || '');
  const icon = msgStartsWithEmoji ? '' : (PHASE_ICONS[data.phase] || '•');
  let stepClass = 'active';
  if (data.phase === 'done' || data.phase === 'saved') stepClass = 'done';
  if (data.phase === 'error') stepClass = 'error';

  // Mark previous active steps as done
  log.querySelectorAll('.progress-step.active').forEach(el => {
    el.classList.remove('active');
    el.classList.add('done');
    el.querySelector('.progress-icon').textContent = '✓';
  });

  addProgressStep(log, stepClass, data.message, icon);

  // 同步顶部「正在评测」卡片里的当前步骤提示
  const hint = document.getElementById('judgeLiveHint');
  if (hint && data.message) hint.textContent = String(data.message).replace(/^[\u{1F000}-\u{1FFFF}\u2600-\u27BF\u2300-\u23FF\u2B00-\u2BFF\s]+/u, '');

  // Auto-scroll to bottom
  const resultsBody = log.closest('.results-body') || log.parentElement;
  if (resultsBody) resultsBody.scrollTop = resultsBody.scrollHeight;
}

function addProgressStep(log, cls, message, icon) {
  const li = document.createElement('li');
  li.className = `progress-step ${cls}`;
  const startsWithEmoji = /^[\u{1F000}-\u{1FFFF}\u2600-\u27BF\u2300-\u23FF\u2B00-\u2BFF]/u.test(message || '');
  let finalIcon = icon !== undefined ? icon : (cls === 'done' ? '✓' : '•');
  if (icon === undefined && startsWithEmoji) finalIcon = '';
  li.innerHTML = `<span class="progress-icon">${escHtml(finalIcon)}</span><span class="progress-msg">${escHtml(message)}</span>`;
  log.appendChild(li);
}

async function fallbackHttpSubmit(code, useAdversarial, log, btn, spinner, submitText) {
  try {
    addProgressStep(log, 'active', '通过 HTTP 提交…', '🔄');
    const resp = await apiFetch(API + '/judge', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify({
        problem_id: currentProblem.id,
        code: code,
        language: currentLang,
        use_adversarial: useAdversarial,
        use_analysis: document.getElementById('analysisToggle').checked,
      }),
    });
    let result = null;
    try { result = await resp.json(); } catch (e) { result = null; }
    if (!resp.ok) {
      const msg = (result && result.detail) ? (typeof result.detail === 'string' ? result.detail : JSON.stringify(result.detail)) : ('HTTP ' + resp.status);
      throw new Error(msg);
    }
    // Mark all steps done
    log.querySelectorAll('.progress-step.active').forEach(el => {
      el.classList.remove('active');
      el.classList.add('done');
      el.querySelector('.progress-icon').textContent = '✓';
    });
    addProgressStep(log, 'done', 'HTTP 评测完成', '✅');
    renderResultsInto(document.getElementById('resultsBody'), result, result && result.submission_id, false, log.innerHTML);
    loadProgress();
  } catch (e) {
    addProgressStep(log, 'error', `HTTP 请求失败：${e.message}`, '❌');
  } finally {
    resetSubmitBtn(btn, spinner, submitText);
  }
}

function resetSubmitBtn(btn, spinner, submitText) {
  btn.disabled = false;
  spinner.classList.remove('on');
  // Free mode runs arbitrary code instead of submitting to a problem.
  submitText.textContent = currentProblem ? '提交评测' : '运行代码';
  const cancelBtn = document.getElementById('cancelJudgeBtn');
  if (cancelBtn) cancelBtn.remove();
}

// Free mode: run code with custom stdin, show stdout/stderr
async function submitFreeMode() {
  if (viewingSubmission) return;
  const code = editor.getValue();
  const customInput = document.getElementById('customInput').value;

  const btn = document.getElementById('submitBtn');
  const spinner = document.getElementById('submitSpinner');
  const submitText = document.getElementById('submitText');
  btn.disabled = true;
  spinner.classList.add('on');
  submitText.textContent = '运行中…';

  const resultsBody = document.getElementById('resultsBody');
  resultsBody.innerHTML = `
    <div class="empty-state">
      <div class="spinner spinner-lg" style="color:var(--accent-text);"></div>
      <span>Docker 沙箱运行中…</span>
    </div>`;

  try {
    const resp = await apiFetch(API + '/run', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify({ code, stdin: customInput, language: currentLang }),
    });
    let result = null;
    try { result = await resp.json(); } catch (e) { result = null; }
    if (!resp.ok) {
      const msg = (result && result.detail) ? (typeof result.detail === 'string' ? result.detail : JSON.stringify(result.detail)) : ('HTTP ' + resp.status);
      throw new Error(msg);
    }

    let html = '';
    if (result.error) {
      html += `<div class="error-box">${escHtml(result.error)}</div>`;
    }
    const ok = !result.error && result.exit_code === 0;
    html += `<div class="verdict-card ${ok ? 'ac' : 're'}" style="align-items:flex-start;">
      <div class="verdict-info">
        <div class="verdict-label ${ok ? 'ac' : 're'}">${ok ? '运行完成' : '运行失败'}</div>
        <div class="verdict-sub">耗时 ${result.time_ms}ms · 退出码 ${result.exit_code}</div>
      </div>
    </div>
    <div class="card-inset" style="padding:12px;">
      <div style="font-size:11px;color:var(--text-faint);font-weight:700;letter-spacing:.4px;margin-bottom:6px;">标准输出 STDOUT</div>
      <pre style="font-family:var(--font-mono);font-size:13px;white-space:pre-wrap;word-break:break-all;color:var(--text);min-height:36px;">${escHtml(result.stdout) || '(无输出)'}</pre>
    </div>`;
    if (result.stderr) {
      html += `<div class="card-inset" style="padding:12px;margin-top:8px;">
        <div style="font-size:11px;color:var(--text-faint);font-weight:700;letter-spacing:.4px;margin-bottom:6px;">标准错误 STDERR</div>
        <pre style="font-family:var(--font-mono);font-size:13px;white-space:pre-wrap;word-break:break-all;color:var(--red);">${escHtml(result.stderr)}</pre>
      </div>`;
    }
    resultsBody.innerHTML = html;
    resultsBody.scrollTop = 0;
  } catch (e) {
    resultsBody.innerHTML = `<div class="error-box">请求失败：${escHtml(e.message)}</div>`;
  } finally {
    resetSubmitBtn(btn, spinner, submitText);
  }
}

function renderResults(r) {
  renderResultsInto(document.getElementById('resultsBody'), r);
}

// Export report: fetch with the auth header, then open the HTML blob in a new tab.
async function downloadReport(submissionId) {
  try {
    const resp = await apiFetch(API + '/report/' + submissionId, { headers: getAuthHeaders() });
    if (resp.status === 401 || resp.status === 403) {
      showToast('无权导出该提交报告，请确认已登录且记录属于当前账号。', 'error');
      return;
    }
    if (!resp.ok) { showToast('导出失败：HTTP ' + resp.status, 'error'); return; }
    const blob = await resp.blob();
    const url = URL.createObjectURL(blob);
    const w = window.open(url, '_blank');
    if (!w) {
      const a = document.createElement('a');
      a.href = url;
      a.target = '_blank';
      a.click();
    }
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  } catch (e) {
    showToast('导出失败：' + e.message, 'error');
  }
}

function renderResultsInto(container, r, submissionId, isPublic, progressLogHtml) {
  if (!container) return;
  const verdictClass = r.verdict === 'AC' ? 'ac' : r.verdict === 'WA' ? 'wa' : 're';
  const verdictNames = { AC: '通过', WA: '答案错误', RE: '运行出错', TLE: '运行超时', MLE: '内存超限', CE: '编译失败', SE: '评测服务出错' };
  const verdictCodes = { AC: 'Accepted', WA: 'Wrong Answer', RE: 'Runtime Error', TLE: 'Time Limit Exceeded', MLE: 'Memory Limit Exceeded', CE: 'Compile Error', SE: 'Sandbox Error' };

  const allCases = [].concat(r.public_cases || [], r.hidden_cases || [], r.adversarial_cases || []);
  const failed = allCases.filter(c => c.verdict !== 'AC');

  let html = '';

  // ---- 1. 判定卡：结果面板最重要的一块，永远在最上方 ----
  const exportBtn = submissionId
    ? `<button type="button" data-action="downloadReport" data-id="${submissionId}" class="btn btn-secondary btn-sm">导出报告</button>`
    : '';
  const shareBtn = (r.verdict === 'AC' && submissionId && currentUser)
    ? `<button type="button" class="share-btn ${isPublic ? 'public' : ''}" data-sid="${submissionId}" data-public="${isPublic ? '1' : '0'}" data-action="toggleShareSolution">${isPublic ? '已公开为题解 · 点击撤回' : '公开我的题解'}</button>`
    : '';
  html += `
    <div class="verdict-card ${verdictClass}">
      <div class="score-big ${verdictClass}">${r.score}</div>
      <div class="verdict-info">
        <div class="verdict-label ${verdictClass}">${verdictNames[r.verdict] || r.verdict}</div>
        <div class="verdict-sub">${verdictCodes[r.verdict] || ''} · 总耗时 ${r.total_ms}ms${failed.length ? ` · ${failed.length} 个用例未通过` : ''}</div>
        ${(exportBtn || shareBtn) ? `<div class="verdict-actions">${exportBtn}${shareBtn}</div>` : ''}
      </div>
    </div>`;

  // ---- 2. 下一步建议 ----
  html += renderNextStepAdvice(r, submissionId);

  // ---- 3. 编译 / 沙箱错误 ----
  if (r.compile_error) html += `<div class="error-box">编译错误：\n${escHtml(r.compile_error)}</div>`;
  if (r.sandbox_error) html += `<div class="error-box">沙箱错误：\n${escHtml(r.sandbox_error)}</div>`;

  // ---- 4. 分项得分 ----
  if (r.breakdown && Object.keys(r.breakdown).length > 0) {
    const labels = { public: '公开用例', hidden: '隐藏用例', adversarial: '对抗用例' };
    const rows = [];
    for (const [key, val] of Object.entries(r.breakdown)) {
      if (!val || typeof val !== 'object') continue;
      const weight = Number(val.weight);
      const total = Number(val.total);
      const passed = Number(val.passed);
      const rate = Number(val.rate);
      if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(passed)) continue;
      const ratio = Number.isFinite(rate) ? rate : passed / total;
      const pct = (ratio * 100).toFixed(0);
      const weightText = Number.isFinite(weight) ? `（权重 ${(weight * 100).toFixed(0)}%）` : '';
      const barCls = ratio >= 1 ? '' : ratio >= 0.5 ? 'warn' : 'bad';
      rows.push(`<div class="breakdown-row">
        <span class="label">${labels[key] || key}${weightText}</span>
        <span style="display:flex;align-items:center;gap:8px;">
          <span class="bar ${barCls}"><i style="width:${Math.max(0, Math.min(100, ratio * 100))}%"></i></span>
          <span class="value">${passed}/${total}（${pct}%）</span>
        </span>
      </div>`);
    }
    if (rows.length > 0) html += '<div class="breakdown">' + rows.join('') + '</div>';
  }

  // ---- 5. 对抗分析 ----
  if (r.adversarial_cases && r.adversarial_cases.length > 0) {
    const advPassed = r.adversarial_cases.filter(c => c.verdict === 'AC').length;
    const advTotal = r.adversarial_cases.length;
    const pubPassed = r.public_cases ? r.public_cases.filter(c => c.verdict === 'AC').length : 0;
    const pubTotal = r.public_cases ? r.public_cases.length : 0;
    const allPubPass = pubTotal > 0 && pubPassed === pubTotal;
    const anyAdvFail = advPassed < advTotal;

    let mutationCards = '';
    r.adversarial_cases.forEach(c => {
      const survived = c.verdict === 'AC';
      mutationCards += `
        <div class="adv-mutation-card ${survived ? 'survived' : ''}">
          <div class="adv-mutation-header">
            <span class="adv-mutation-id">${escHtml(c.case_id)}</span>
            <span class="adv-mutation-verdict ${escHtml(c.verdict)}">${escHtml(c.verdict)}</span>
          </div>
          ${c.mutation_note ? `<div class="adv-mutation-note">${escHtml(c.mutation_note)}</div>` : ''}
          ${!survived ? `<div class="adv-mutation-detail">输入：${escHtml((c.stdin || '').substring(0, 60))}${(c.stdin || '').length > 60 ? '…' : ''}<br>期望：${escHtml((c.expected || '').substring(0, 40))}<br>实际：${escHtml((c.actual || '').substring(0, 40))}</div>` : ''}
        </div>`;
    });

    html += `
      <div class="adv-panel">
        <div class="adv-panel-header">AI 对抗分析</div>
        ${r.adversarial_analysis ? `<div class="adv-panel-summary">${escHtml(r.adversarial_analysis)}</div>` : ''}
        <div class="adv-compare">
          <div class="adv-compare-card ${allPubPass ? 'pass' : ''}">
            <div class="adv-compare-label">公开用例</div>
            <div class="adv-compare-value">${pubPassed}/${pubTotal}</div>
          </div>
          <div class="adv-compare-card ${anyAdvFail ? 'fail' : 'pass'}">
            <div class="adv-compare-label">对抗用例</div>
            <div class="adv-compare-value">${advPassed}/${advTotal}</div>
          </div>
        </div>
        ${allPubPass && anyAdvFail ? '<div style="font-size:12px;color:var(--red);margin-bottom:10px;font-weight:600;">代码通过了所有公开测试，但被 AI 对抗用例发现了隐藏缺陷。</div>' : ''}
        ${mutationCards}
      </div>`;
  }

  // ---- 6. 用例列表（隐藏用例打码）----
  html += '<div class="case-list">';
  if (r.public_cases && r.public_cases.length) html += renderCaseGroup('公开用例', r.public_cases);
  if (r.hidden_cases && r.hidden_cases.length) html += renderCaseGroup('隐藏用例', r.hidden_cases, { masked: true });
  html += '</div>';

  // ---- 7. 代码分析 ----
  if (r.code_analysis) {
    const a = r.code_analysis;
    let issuesHtml = '';
    if (a.issues && a.issues.length > 0) {
      const issueTypeLabels = { bug: '错误', performance: '性能', style: '风格', security: '安全' };
      const severityLabels = { high: '严重', medium: '中等', low: '轻微' };
      issuesHtml = '<div style="margin-top:10px;">' + a.issues.map(iss =>
        `<div class="issue-item ${escHtml(iss.severity)}">
          <span class="issue-type">${escHtml(issueTypeLabels[iss.type] || iss.type)}</span>
          ${iss.severity && severityLabels[iss.severity] ? `<span class="issue-type" style="opacity:.7;">${severityLabels[iss.severity]}</span>` : ''}
          ${iss.line ? `<span style="color:var(--text-dim);">第 ${iss.line} 行</span> ` : ''}
          ${escHtml(iss.message)}
        </div>`
      ).join('') + '</div>';
    }
    let suggestionsHtml = '';
    if (a.suggestions && a.suggestions.length > 0) {
      suggestionsHtml = '<div style="margin-top:10px;">' + a.suggestions.map(s =>
        `<div class="suggestion-item">${escHtml(s)}</div>`
      ).join('') + '</div>';
    }
    const styleScore = a.style_score ?? null;
    const styleColor = styleScore === null ? 'var(--text)' : styleScore >= 80 ? 'var(--green)' : styleScore >= 60 ? 'var(--orange)' : 'var(--red)';
    html += `
      <div class="analysis-panel">
        <div class="analysis-header">代码质量分析</div>
        <div class="analysis-grid">
          <div class="analysis-stat">
            <div class="analysis-stat-label">时间 / 空间复杂度</div>
            <div class="analysis-stat-value" style="font-size:13px;">${escHtml(a.complexity || '未评估')}</div>
          </div>
          <div class="analysis-stat">
            <div class="analysis-stat-label">风格评分</div>
            <div class="analysis-stat-value" style="color:${styleColor}">${styleScore === null ? '—' : styleScore}</div>
          </div>
        </div>
        ${a.comparison_note ? `<div style="font-size:12px;color:var(--text-dim);margin-bottom:8px;line-height:1.6;">${escHtml(a.comparison_note)}</div>` : ''}
        ${issuesHtml}
        ${suggestionsHtml}
      </div>`;
  }

  // ---- 8. 评测过程日志：默认折叠，不抢占结果 ----
  if (progressLogHtml) {
    const steps = (progressLogHtml.match(/class="progress-step/g) || []).length;
    html += `
      <button type="button" class="progress-toggle" data-action="toggleProgressLog" aria-expanded="false" aria-controls="resultProgressLog">
        <span>查看评测过程（${steps} 步）</span>
        <svg class="icon-sm chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 9l6 6 6-6"/></svg>
      </button>
      <ul class="progress-log collapsed" id="resultProgressLog">${progressLogHtml}</ul>`;
  }

  container.innerHTML = html;
  container.scrollTop = 0;
}

function toggleProgressLog(btn) {
  const log = document.getElementById('resultProgressLog');
  if (!log) return;
  const show = log.classList.contains('collapsed');
  log.classList.toggle('collapsed', !show);
  btn.setAttribute('aria-expanded', show ? 'true' : 'false');
}

// 根据评测结果生成学生可执行的一步建议（纯前端推导，不改动评测数据）。
function renderNextStepAdvice(r, submissionId) {
  if (!r) return '';
  const verdict = r.verdict;
  const allCases = [].concat(r.public_cases || [], r.hidden_cases || [], r.adversarial_cases || []);
  const failed = allCases.filter(c => c.verdict !== 'AC');
  const advFailed = (r.adversarial_cases || []).filter(c => c.verdict !== 'AC');
  const firstFail = failed[0];

  let icon = '';
  let text = '';
  let action = '';
  if (verdict === 'AC') {
    icon = '🎉';
    if (r.adversarial_cases && r.adversarial_cases.length > 0 && advFailed.length === 0) {
      text = '所有公开、隐藏和 AI 对抗用例都已通过，可以放心提交；想帮别人，可以在下方公开题解。';
    } else {
      text = '所有用例都已通过，可以放心提交；想帮别人，可以在下方公开题解。';
    }
    action = submissionId && currentUser
      ? '<span class="advice-hint">提示：点下方「公开我的题解」让其他同学看到你的写法。</span>'
      : '';
  } else if (verdict === 'CE') {
    icon = '🛠️';
    text = '编译没通过。对照上面的编译错误信息，先检查语法、头文件 / 导入和拼写，再重新提交。';
  } else if (verdict === 'WA') {
    icon = '🔍';
    if (firstFail) {
      const cid = firstFail.case_id || '首个用例';
      const cat = (r.public_cases || []).includes(firstFail) ? '公开' : (r.hidden_cases || []).includes(firstFail) ? '隐藏' : '对抗';
      text = cat === '隐藏'
        ? `答案有误：隐藏用例 ${cid} 没有通过。隐藏用例不展示具体输入，先在公开样例上验证边界情况（空输入、极端值、重复元素）。`
        : `答案有误：${cat}用例 ${cid} 没有通过。展开该用例对比「期望」和「实际」，检查边界条件（空输入、极端值、重复元素）。`;
    } else {
      text = '答案有误。展开失败用例，对比「期望」和「实际」，检查边界条件。';
    }
    if (advFailed.length > 0) {
      action = '<span class="advice-hint">AI 对抗用例发现了隐藏缺陷——先不要只盯着公开样例，想想哪些奇怪输入会让你的代码出错。</span>';
    }
  } else if (verdict === 'TLE') {
    icon = '⏱️';
    text = '运行超时。先看算法复杂度，能否用哈希表 / 排序 / 双指针把 O(n²) 降到 O(n log n)？也要确认没有死循环。';
  } else if (verdict === 'MLE') {
    icon = '📦';
    text = '内存超限。检查是否创建了过大的数组或缓存；可以尝试流式读取输入或释放不再使用的数据结构。';
  } else if (verdict === 'RE') {
    icon = '💥';
    const stderr = firstFail && firstFail.stderr ? String(firstFail.stderr).trim().slice(0, 200) : '';
    text = '运行时出错。' + (stderr ? `错误信息：${stderr}。` : '') + '常见原因是数组越界、除以零、空指针或递归过深。';
  } else if (verdict === 'SE') {
    icon = '⚠️';
    text = '评测沙箱出错，这次结果不代表你的代码有问题。请稍后重试；如果一直失败，请联系老师或管理员。';
  } else {
    text = '查看下方用例详情，定位第一个未通过的用例并修改代码。';
  }

  return `<div class="next-step-box" role="status">
    <div class="next-step-title">${icon ? `<span>${icon}</span>` : ''}<span>下一步建议</span></div>
    <div class="next-step-text">${escHtml(text)}</div>
    ${action}
  </div>`;
}

async function toggleShareSolution(btn) {
  const sid = Number(btn.dataset.sid);
  const currently = btn.dataset.public === '1';
  const next = !currently;
  if (btn.disabled) return;
  btn.disabled = true;
  try {
    const resp = await apiFetch(API + '/submissions/' + sid + '/visibility', {
      method: 'PATCH', headers: getAuthHeaders(),
      body: JSON.stringify({ is_public: next }),
    });
    if (!resp.ok) {
      const err = await resp.json().catch(() => null);
      showToast(errDetail(err, '操作失败：HTTP ' + resp.status), 'error');
      return;
    }
    btn.dataset.public = next ? '1' : '0';
    btn.classList.toggle('public', next);
    btn.textContent = next ? '已公开为题解 · 点击撤回' : '公开我的题解';
    if (currentProblem && next) {
      // If the solutions tab is currently open, refresh it.
      const solTab = document.getElementById('ptab-solutions');
      if (solTab && solTab.style.display !== 'none') loadSolutions(currentProblem.id);
    }
    // 设为私有时，如果当前正在看题解列表，也需撤掉旧展示
    if (currentProblem && !next) {
      const solTab = document.getElementById('ptab-solutions');
      if (solTab && solTab.style.display !== 'none') loadSolutions(currentProblem.id);
    }
  } catch (e) { showToast('操作失败：' + e.message, 'error'); }
  finally { btn.disabled = false; }
}

// 隐藏用例的输入/期望在界面上必须打码：一旦明文展示，隐藏用例就失去意义，
// 用户可以针对具体输入硬编码答案。
function renderCaseGroup(title, cases, opts = {}) {
  const masked = !!opts.masked;
  let html = `<div class="case-group-title"><span>${title}</span><span>${cases.length} 个</span></div>`;
  // 失败用例排在前面：用户最关心的是「哪几个没过」，而不是按编号顺序翻找
  const ordered = cases.slice().sort((a, b) => (a.verdict === 'AC' ? 1 : 0) - (b.verdict === 'AC' ? 1 : 0));
  ordered.forEach((c) => {
    const pass = c.verdict === 'AC';
    const detail = masked
      ? `<div class="case-detail">
           <div class="masked">隐藏用例不展示输入与期望输出，避免针对性硬编码。<br>只提供判定结果与耗时，用于定位问题范围。</div>
           ${c.stderr ? `<div class="kv"><span>错误输出</span><pre>${escHtml(c.stderr)}</pre></div>` : ''}
         </div>`
      : `<div class="case-detail">
           <div class="kv"><span>输入</span><pre>${escHtml(c.stdin)}</pre></div>
           <div class="kv"><span>期望输出</span><pre>${escHtml(c.expected)}</pre></div>
           <div class="kv"><span>实际输出</span><pre>${escHtml(c.actual)}</pre></div>
           ${c.stderr ? `<div class="kv"><span>错误输出</span><pre>${escHtml(c.stderr)}</pre></div>` : ''}
           ${c.mutation_note ? `<div class="mutation-note">${escHtml(c.mutation_note)}</div>` : ''}
         </div>`;
    html += `
      <div class="case-item ${pass ? 'pass' : 'fail'}" data-action="toggleCaseExpand">
        <div class="case-header">
          <span class="case-id">${escHtml(c.case_id)}<span style="color:var(--text-faint);font-weight:400;">${pass ? '' : ' · 点击展开'}</span></span>
          <span class="case-verdict ${escHtml(c.verdict)}">${escHtml(c.verdict)} ${Number(c.time_ms) || 0}ms</span>
        </div>
        ${detail}
      </div>`;
  });
  return html;
}

function escHtml(s) {
  if (s === null || s === undefined) return '';
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}

// Language switching
const LANG_TEMPLATES = {
  python: `def solve(stdin):\n    """\n    读取 stdin 字符串，返回结果字符串。\n    """\n    lines = stdin.strip().split('\\n')\n    # TODO: 在这里写你的解法\n    return ""\n`,
  cpp: `#include <iostream>\n#include <string>\nusing namespace std;\n\nint main() {\n    // TODO: 在这里写你的解法\n    return 0;\n}\n`,
  java: `import java.util.Scanner;\n\npublic class Main {\n    public static void main(String[] args) {\n        Scanner sc = new Scanner(System.in);\n        // TODO: 在这里写你的解法\n    }\n}\n`,
  javascript: `const readline = require('readline');\nconst rl = readline.createInterface({ input: process.stdin });\n\nconst lines = [];\nrl.on('line', line => lines.push(line));\nrl.on('close', () => {\n    // TODO: 在这里写你的解法\n});\n`,
};

const LANG_MODES = { python: 'python', cpp: 'text/x-c++src', java: 'text/x-java', javascript: 'javascript' };

function changeLanguage(lang) {
  if (lang === currentLang) return;
  saveDraft();
  currentLang = lang;
  if (editor) {
    editor.setOption('mode', LANG_MODES[lang] || 'python');
    const draft = loadDraft(currentProblem ? currentProblem.id : null, lang);
    if (draft !== null) {
      setEditorCodeSilently(draft);
    } else if (currentProblem && lang === 'python' && currentProblem.starter_code) {
      setEditorCodeSilently(currentProblem.starter_code);
    } else {
      setEditorCodeSilently(LANG_TEMPLATES[lang] || LANG_TEMPLATES.python);
    }
  }
}

// Render markdown in problem description
function renderMarkdown(text) {
  if (typeof marked !== 'undefined') {
    return sanitizeHtml(marked.parse(text || ''));
  }
  return escHtml(text || '').replace(/\n/g, '<br>');
}

// 题目描述/用户内容经 marked 渲染后必须消毒，防止存储型 XSS 窃取登录令牌。
function sanitizeHtml(html) {
  const tpl = document.createElement('template');
  tpl.innerHTML = html || '';
  const allowedTags = new Set([
    'P', 'BR', 'HR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'STRONG', 'EM', 'B', 'I', 'U', 'S',
    'DEL', 'CODE', 'PRE', 'BLOCKQUOTE', 'UL', 'OL', 'LI', 'A', 'TABLE', 'THEAD', 'TBODY',
    'TR', 'TH', 'TD', 'SPAN', 'DIV', 'SUP', 'SUB', 'KBD', 'IMG',
  ]);
  const allowedAttrs = new Set(['href', 'title', 'alt', 'src', 'align', 'colspan', 'rowspan', 'start', 'class']);
  const walk = (root) => {
    for (const el of Array.from(root.children)) {
      if (!allowedTags.has(el.tagName)) {
        el.replaceWith(...Array.from(el.childNodes));
        continue;
      }
      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase();
        const val = (attr.value || '').trim();
        if (!allowedAttrs.has(name)) { el.removeAttribute(attr.name); continue; }
        if ((name === 'href' || name === 'src') && !/^(https?:|mailto:|#|\/)/i.test(val) && !/^data:image\/(png|jpe?g|gif|webp);base64,/i.test(val)) {
          el.removeAttribute(attr.name);
        }
      }
      if (el.tagName === 'A') {
        el.setAttribute('target', '_blank');
        el.setAttribute('rel', 'noopener noreferrer');
      }
      walk(el);
    }
  };
  walk(tpl.content);
  return tpl.innerHTML;
}

// Event listeners
document.getElementById('submitBtn').addEventListener('click', submitCode);
document.getElementById('resetBtn').addEventListener('click', () => {
  if (!editor || viewingSubmission) return;
  const starter = currentProblem
    ? ((currentLang === 'python' && currentProblem.starter_code) ? currentProblem.starter_code : (LANG_TEMPLATES[currentLang] || DEFAULT_CODE))
    : (LANG_TEMPLATES[currentLang] || DEFAULT_CODE);
  const applyReset = () => {
    setEditorCodeSilently(starter);
    saveDraft();
  };
  if (editor.getValue() === starter) { applyReset(); return; }
  inlineConfirm('确定要重置为初始代码吗？当前代码修改将丢失。', document.getElementById('resetBtn'), {
    okText: '重置', danger: true,
  }).then((ok) => { if (ok) applyReset(); });
});

document.getElementById('sampleBtn').addEventListener('click', () => {
  openReferenceModal();
});

// Debug input button: run code with sample input via /api/run (free-mode style)
document.getElementById('debugInputBtn').addEventListener('click', () => {
  debugSampleRun();
});

async function debugSampleRun(caseIndex = 0) {
  if (viewingSubmission) return;
  if (!currentProblem || !currentProblem.public_cases || currentProblem.public_cases.length === 0) return;
  const cases = currentProblem.public_cases;
  const idx = Math.max(0, Math.min(caseIndex || 0, cases.length - 1));
  const code = editor.getValue();
  const stdin = cases[idx].stdin;
  const expected = cases[idx].expected;

  const btn = document.getElementById('submitBtn');
  const spinner = document.getElementById('submitSpinner');
  const submitText = document.getElementById('submitText');
  btn.disabled = true;
  spinner.classList.add('on');
  submitText.textContent = '调试中…';

  const resultsBody = document.getElementById('resultsBody');
  resultsBody.innerHTML = `
    <div class="empty-state">
      <div class="spinner spinner-lg" style="color:var(--accent-text);"></div>
      <span>样例调试运行中…</span>
    </div>`;

  try {
    const resp = await apiFetch(API + '/run', {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify({ code, stdin, language: currentLang }),
    });
    let result = null;
    try { result = await resp.json(); } catch (e) { result = null; }
    if (!resp.ok) {
      const msg = (result && result.detail) ? (typeof result.detail === 'string' ? result.detail : JSON.stringify(result.detail)) : ('HTTP ' + resp.status);
      throw new Error(msg);
    }

    const actualOutput = (result.stdout || '').trim();
    const runOk = !result.error && result.exit_code === 0;
    const passed = runOk && actualOutput === expected.trim();
    const vClass = !runOk ? 'wa' : (passed ? 'ac' : 're');
    const verdictText = !runOk ? '运行失败' : (passed ? '与期望一致' : '与期望不一致');

    let html = `
      <div class="verdict-card ${vClass}">
        <div class="verdict-info">
          <div class="verdict-label ${vClass}">样例 ${idx + 1}：${verdictText}</div>
          <div class="verdict-sub">耗时 ${result.time_ms}ms · 退出码 ${result.exit_code}</div>
        </div>
      </div>
      <div class="card-inset" style="padding:12px;margin-bottom:8px;">
        <div class="case-detail" style="display:block;margin-top:0;">
          <div class="kv"><span>输入</span><pre>${escHtml(stdin)}</pre></div>
          <div class="kv"><span>期望输出</span><pre>${escHtml(expected)}</pre></div>
        </div>
      </div>`;

    if (result.error) {
      html += `<div class="error-box">${escHtml(result.error)}</div>`;
    }

    html += `<div class="card-inset" style="padding:12px;">
      <div style="font-size:11px;color:var(--text-faint);font-weight:700;letter-spacing:.4px;margin-bottom:6px;">你的实际输出</div>
      <pre style="font-family:var(--font-mono);font-size:13px;white-space:pre-wrap;word-break:break-all;color:${passed ? 'var(--green)' : 'var(--red)'};min-height:36px;">${escHtml(result.stdout) || '(无输出)'}</pre>
    </div>`;

    if (result.stderr) {
      html += `<div class="card-inset" style="padding:12px;margin-top:8px;">
        <div style="font-size:11px;color:var(--text-faint);font-weight:700;letter-spacing:.4px;margin-bottom:6px;">标准错误 STDERR</div>
        <pre style="font-family:var(--font-mono);font-size:13px;white-space:pre-wrap;word-break:break-all;color:var(--red);">${escHtml(result.stderr)}</pre>
      </div>`;
    }
    resultsBody.innerHTML = html;
    resultsBody.scrollTop = 0;
  } catch (e) {
    resultsBody.innerHTML = `<div class="error-box">请求失败：${escHtml(e.message)}</div>`;
  } finally {
    resetSubmitBtn(btn, spinner, submitText);
  }
}

// Fill sample input into the custom input textarea
function fillSampleInput() {
  if (currentProblem && currentProblem.public_cases && currentProblem.public_cases.length > 0) {
    document.getElementById('customInput').value = currentProblem.public_cases[0].stdin;
  }
}

// ---- 题面区拖拽调高 ----
(function initPanelResizer() {
  const rz = document.getElementById('panelResizer');
  const panel = document.getElementById('problemPanel');
  if (!rz || !panel) return;
  let startY = 0, startH = 0, dragging = false;
  const onMove = (e) => {
    if (!dragging) return;
    const y = e.touches ? e.touches[0].clientY : e.clientY;
    const max = Math.round(window.innerHeight * 0.72);
    const h = Math.max(120, Math.min(max, startH + (y - startY)));
    panel.style.height = h + 'px';
  };
  const onUp = () => {
    if (!dragging) return;
    dragging = false;
    rz.classList.remove('dragging');
    document.body.style.userSelect = '';
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', onUp);
    window.removeEventListener('touchmove', onMove);
    window.removeEventListener('touchend', onUp);
    try { localStorage.setItem('judgebox_panel_h', panel.style.height); } catch (e) { /* ignore */ }
    if (editor) editor.refresh();
  };
  const onDown = (e) => {
    if (panel.classList.contains('tab-wide')) return;
    dragging = true;
    startY = e.touches ? e.touches[0].clientY : e.clientY;
    startH = panel.getBoundingClientRect().height;
    rz.classList.add('dragging');
    document.body.style.userSelect = 'none';
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    window.addEventListener('touchmove', onMove, { passive: true });
    window.addEventListener('touchend', onUp);
    e.preventDefault();
  };
  rz.addEventListener('mousedown', onDown);
  rz.addEventListener('touchstart', onDown, { passive: false });
  try {
    const saved = localStorage.getItem('judgebox_panel_h');
    if (saved) panel.style.height = saved;
  } catch (e) { /* ignore */ }
})();

// Keyboard shortcut: Ctrl+Enter to submit
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    e.preventDefault();
    if (viewingSubmission) return;
    const editorArea = document.querySelector('.editor-area');
    if (!editorArea || editorArea.style.display === 'none') return;
    if (!document.getElementById('submitBtn').disabled) submitCode();
  }
  // Esc 关闭移动端抽屉
  if (e.key === 'Escape') {
    const sb = document.getElementById('sidebar');
    if (sb && sb.classList.contains('open')) closeSidebar();
  }
});

function ensurePagePanel(id) {
  let panel = document.getElementById(id);
  if (!panel) {
    panel = document.createElement('div');
    panel.id = id;
    panel.className = 'page-panel';
    document.querySelector('.content').appendChild(panel);
  }
  return panel;
}

// ---- Submissions mode ----
function enterMyProblemsMode() {
  if (!currentUser) {
    pendingViewAfterLogin = 'myproblems';
    showAuthModal('login');
    return;
  }
  saveDraft();
  currentProblem = null;
  myProblemsMode = true;
  submissionsMode = false;
  feedMode = false;
  hideAllPanels();
  setActiveNav('myproblems');
  updateSidebarMode();
  renderProblemList();
  const panel = ensurePagePanel('myProblemsPanel');
  panel.style.display = '';
  renderMyProblemsPanel(panel);
}

function renderMyProblemsPanel(panel) {
  if (!panel) panel = document.getElementById('myProblemsPanel');
  if (!panel) return;
  const mine = problems.filter(p => p.user_id === currentUser.user_id);
  if (mine.length === 0) {
    panel.innerHTML = `
      <div class="page-inner">
        <div class="page-head"><div><h2>我的题目</h2><div class="sub">你用 AI 出题创建的题目都在这里，可以随时切换公开 / 私有。</div></div></div>
        <div class="empty-state" style="height:220px;">
          <span class="empty-title">还没有创建过题目</span>
          <button class="btn btn-primary" data-action="enterGenerateMode">去 AI 出题</button>
        </div>
      </div>`;
    return;
  }
  let html = `<div class="page-inner">
    <div class="page-head"><div><h2>我的题目</h2><div class="sub">共 ${mine.length} 道 · 公开 ${mine.filter(p => p.is_public).length} 道 / 私有 ${mine.filter(p => !p.is_public).length} 道</div></div></div>`;
  mine.forEach(p => {
    const pub = p.is_public
      ? '<span class="pub-badge public">公开</span>'
      : '<span class="pub-badge private">私有</span>';
    html += `
      <div class="my-problem-item">
        <div class="my-problem-head">
          <span class="my-problem-title" data-action="selectProblem" data-problem-id="${escHtml(p.id)}">${escHtml(p.title)}</span>
          <div class="my-problem-actions">
            ${pub}
            <button class="btn btn-secondary btn-sm" data-action="toggleProblemPublic" data-problem-id="${escHtml(p.id)}" data-public="${p.is_public ? '0' : '1'}">${p.is_public ? '设为私有' : '设为公开'}</button>
            <button class="btn btn-ghost btn-sm" data-del-problem="${escHtml(p.id)}" data-action="deleteMyProblem" data-problem-id="${escHtml(p.id)}">删除</button>
          </div>
        </div>
        <div class="my-problem-meta">
          ${diffBadge(p.difficulty)}
          ${(p.tags || []).map(t => `<span class="tag">#${escHtml(t)}</span>`).join('')}
        </div>
      </div>`;
  });
  html += '</div>';
  panel.innerHTML = html;
}

const problemActionInFlight = new Set();
async function toggleProblemPublic(problemId, isPublic) {
  if (problemActionInFlight.has(problemId)) return;
  problemActionInFlight.add(problemId);
  try {
    const resp = await apiFetch(API + '/problems/' + problemId, {
      method: 'PATCH',
      headers: getAuthHeaders(),
      body: JSON.stringify({ is_public: isPublic }),
    });
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      showToast(errDetail(err, '操作失败'), 'error');
      return;
    }
    await loadProblems();
    renderMyProblemsPanel();
  } catch (e) {
    showToast('操作失败：' + e.message, 'error');
  }
  finally { problemActionInFlight.delete(problemId); }
}

async function deleteMyProblem(problemId, anchor) {
  if (problemActionInFlight.has(problemId)) return;
  const p = problems.find(x => x.id === problemId);
  const title = p ? p.title : problemId;
  const btn = anchor || document.querySelector(`[data-del-problem="${problemId}"]`);
  const ok = await inlineConfirm(`确定删除题目「${title}」吗？该题目的所有提交记录也会一并删除，且无法恢复。`, btn, {
    okText: '删除题目', danger: true,
  });
  if (!ok) return;
  problemActionInFlight.add(problemId);
  try {
    const resp = await apiFetch(API + '/problems/' + problemId, {
      method: 'DELETE',
      headers: getAuthHeaders(),
    });
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      showToast(errDetail(err, '删除失败'), 'error');
      return;
    }
    if (currentProblem && currentProblem.id === problemId) currentProblem = null;
    await loadProblems();
    renderMyProblemsPanel();
  } catch (e) {
    showToast('删除失败：' + e.message, 'error');
  }
  finally { problemActionInFlight.delete(problemId); }
}

// ---- Follow feed ----
function enterFeedMode() {
  if (!currentUser) {
    pendingViewAfterLogin = 'feed';
    showAuthModal('login');
    return;
  }
  saveDraft();
  currentProblem = null;
  submissionsMode = false;
  myProblemsMode = false;
  feedMode = true;
  currentFilter = 'all';
  currentAlgoFilter = 'all';
  hideAllPanels();
  setActiveNav('feed');
  updateSidebarMode();
  renderProblemList();
  const panel = ensurePagePanel('feedPanel');
  panel.style.display = '';
  panel.innerHTML = '<div class="page-inner"><div class="empty-state"><div class="spinner spinner-lg" style="color:var(--accent-text);"></div><span>加载中…</span></div></div>';
  loadFeed(panel);
}

async function loadFeed(container) {
  if (!container) container = document.getElementById('feedPanel');
  if (!container) return;
  try {
    const resp = await apiFetch(API + '/feed', { headers: getAuthHeaders() });
    if (resp.status === 401) {
      container.innerHTML = `<div class="page-inner"><div class="error-box">登录状态已失效，请重新登录后查看关注动态。<div style="margin-top:10px;"><button class="btn btn-primary btn-sm" data-action="logoutLogin">重新登录</button></div></div></div>`;
      return;
    }
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    const data = await resp.json();
    const items = (data.items || []).filter(it => !it.hidden);
    const suggestHtml = renderFollowSuggestions(data.suggestions || []);
    const head = `<div class="page-head"><div><h2>关注动态</h2><div class="sub">你关注的出题人公开的题解与新发布的题目。</div></div></div>`;
    if (data.following_count === 0) {
      container.innerHTML = `<div class="page-inner">${head}
        <div class="empty-state" style="height:220px;">
          <span class="empty-title">还没有关注任何人</span>
          <span style="max-width:420px;line-height:1.6;">在排行榜、题解或讨论里点击用户名即可进入对方主页并关注。</span>
          <button class="btn btn-primary" data-action="goHome">去题库逛逛</button>
        </div>${suggestHtml}</div>`;
      return;
    }
    const names = { python: 'Python', cpp: 'C++', java: 'Java', javascript: 'JavaScript' };
    let html = `<div class="page-inner">${head}
      <p style="font-size:13px;color:var(--text-dim);margin-bottom:12px;">已关注 ${data.following_count} 位用户</p>`;
    // 合并题解与新题，按时间倒序
    const feedEntries = [];
    items.forEach(it => feedEntries.push({
      kind: 'solution', ts: it.created_at || 0,
      html: `<div class="feed-item">
          <div class="feed-head"><a data-action="showUserProfile" data-user-id="${it.user_id}">@${escHtml(it.username || '用户')}</a> 公开了题解</div>
          <div class="feed-problem" data-action="openProblemSolution" data-problem-id="${escHtml(it.problem_id)}">${escHtml(it.problem_title || it.problem_id)}</div>
          <div class="feed-meta">${escHtml(names[it.language] || it.language || '')} · ${it.score} 分 · ${it.likes || 0} 赞 · ${new Date((it.created_at || 0) * 1000).toLocaleString('zh-CN')}</div>
        </div>`,
    }));
    (data.problems || []).forEach(p => feedEntries.push({
      kind: 'problem', ts: p.created_at || 0,
      html: `<div class="feed-item">
          <div class="feed-head"><a data-action="showUserProfile" data-user-id="${p.user_id}">@${escHtml(p.username || '用户')}</a> 发布了新题目</div>
          <div class="feed-problem" data-action="selectProblem" data-problem-id="${escHtml(p.id)}">${escHtml(p.title)}</div>
          <div class="feed-meta">${diffBadge(p.difficulty)}${(p.tags || []).slice(0, 4).map(t => `<span class="tag" style="margin-left:4px;">#${escHtml(t)}</span>`).join('')}${p.created_at ? ' · ' + new Date(p.created_at * 1000).toLocaleString('zh-CN') : ''}</div>
        </div>`,
    }));
    feedEntries.sort((a, b) => b.ts - a.ts);
    if (feedEntries.length === 0) {
      html += `<div class="empty-state" style="height:180px;"><span>你关注的用户还没有公开题解或新题，去多关注几个人吧！</span></div>`;
    } else {
      feedEntries.forEach(e => { html += e.html; });
    }
    html += suggestHtml + '</div>';
    container.innerHTML = html;
  } catch (e) {
    container.innerHTML = `<div class="page-inner"><div class="error-box">加载动态失败：${escHtml(e.message)}</div></div>`;
  }
}

function renderFollowSuggestions(suggestions) {
  if (!suggestions || suggestions.length === 0) return '';
  return `<div class="feed-suggest">
    <div class="feed-suggest-title">发现更多出题人</div>
    ${suggestions.map(s => `<div class="feed-suggest-row">
      <span><a data-action="showUserProfile" data-user-id="${s.id}">@${escHtml(s.username)}</a><span class="muted">公开 ${s.public_problems} 道题</span></span>
      <button class="follow-btn ${followedIds.has(s.id) ? 'following' : ''}" data-follow-user="${s.id}" data-action="toggleFollow">${followedIds.has(s.id) ? '已关注' : '+ 关注'}</button>
    </div>`).join('')}
  </div>`;
}

function enterSubmissionsMode() {
  if (!currentUser) {
    pendingViewAfterLogin = 'submissions';
    showAuthModal('login');
    return;
  }
  saveDraft();
  currentProblem = null;
  submissionsMode = true;
  myProblemsMode = false;
  feedMode = false;
  currentFilter = 'all';
  currentAlgoFilter = 'all';
  hideAllPanels();
  setActiveNav('submissions');
  updateSidebarMode();
  renderProblemList();

  const subPanel = ensurePagePanel('submissionsPanel');
  subPanel.style.display = '';
  subPanel.innerHTML = '<div class="page-inner"><div class="empty-state"><div class="spinner spinner-lg" style="color:var(--accent-text);"></div><span>加载中…</span></div></div>';

  loadSubmissions(subPanel);
}

async function loadSubmissions(container) {
  try {
    const [resp, idsResp] = await Promise.all([
      apiFetch(API + '/submissions?limit=200', { headers: getAuthHeaders() }),
      apiFetch(API + '/submissions/submitted-problems', { headers: getAuthHeaders() }),
    ]);
    if (resp.status === 401) {
      container.innerHTML = `
        <div class="page-inner">
          <div class="page-head"><div><h2>我的提交记录</h2></div></div>
          <div class="empty-state" style="height:220px;">
            <span class="empty-title">登录后查看你的提交记录</span>
            <button class="btn btn-primary" data-action="showAuthModal" data-mode="login">去登录</button>
          </div>
        </div>`;
      return;
    }
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    const data = await resp.json();
    const subs = data.submissions || [];

    // Remember which problems the user has actually submitted to, so the
    // sidebar in submissions mode only lists those problems.
    let orderedIds = null;
    if (idsResp.ok) {
      const idsData = await idsResp.json();
      if (Array.isArray(idsData.problem_ids)) orderedIds = idsData.problem_ids;
    }
    submittedProblemIds = new Set(orderedIds || subs.map(s => s.problem_id));
    submittedProblemOrder = orderedIds || [];
    renderProblemList();

    const head = `<div class="page-head"><div><h2>我的提交记录</h2><div class="sub">点击任意一条可回看当时的代码与完整评测结果。</div></div></div>`;
    if (subs.length === 0) {
      container.innerHTML = `<div class="page-inner">${head}
        <div class="empty-state" style="height:220px;">
          <span class="empty-title">还没有提交记录</span>
          <button class="btn btn-primary" data-action="goHome">去刷题</button>
        </div></div>`;
      return;
    }

    const names = { python: 'Python', cpp: 'C++', java: 'Java', javascript: 'JavaScript' };
    const titleMap = {};
    problems.forEach(p => { titleMap[p.id] = p.title; });
    const acCount = subs.filter(s => s.verdict === 'AC').length;
    let html = `<div class="page-inner">${head}
      <div class="landing-filters" style="margin-bottom:16px;justify-content:flex-start;">
        <span class="filter-group-label">结果</span>
        <button class="filter-btn active" data-subfilter="all" data-action="setSubFilter">全部 ${subs.length}</button>
        <button class="filter-btn" data-subfilter="AC" data-action="setSubFilter">通过 ${acCount}</button>
        <button class="filter-btn" data-subfilter="NOTAC" data-action="setSubFilter">未通过 ${subs.length - acCount}</button>
      </div>
      <div id="subListBox">`;
    subs.forEach(s => {
      const time = new Date(s.created_at * 1000).toLocaleString('zh-CN');
      const scoreColor = s.score >= 80 ? 'var(--green)' : s.score >= 50 ? 'var(--orange)' : 'var(--red)';
      html += `
        <div class="sub-item" data-action="viewSubmission" data-id="${s.id}" data-verdict="${escHtml(s.verdict)}">
          <div class="sub-header">
            <div style="display:flex;align-items:center;gap:8px;min-width:0;">
              <span class="t">${escHtml(titleMap[s.problem_id] || s.problem_id)}</span>
              <span class="sub-verdict ${escHtml(s.verdict)}">${escHtml(s.verdict)}</span>
            </div>
            <span class="sub-score" style="color:${scoreColor}">${s.score}</span>
          </div>
          <div class="sub-meta">
            <span>${time}</span>
            <span>${escHtml(names[s.language] || s.language || '—')}</span>
            <span>${s.total_ms}ms</span>
            <span>#${s.id}</span>
          </div>
        </div>`;
    });
    html += '</div></div>';
    container.innerHTML = html;
  } catch (e) {
    container.innerHTML = `<div class="page-inner"><div class="error-box">加载失败：${escHtml(e.message)}</div></div>`;
  }
}

// 提交列表按结果过滤（纯前端，避免额外的接口往返）
function setSubFilter(el, kind) {
  kind = kind || (el && el.dataset.subfilter) || 'all';
  document.querySelectorAll('[data-subfilter]').forEach(b => b.classList.toggle('active', b.dataset.subfilter === kind));
  document.querySelectorAll('#subListBox .sub-item').forEach(item => {
    const v = item.dataset.verdict;
    const show = kind === 'all' || (kind === 'AC' ? v === 'AC' : v !== 'AC');
    item.style.display = show ? '' : 'none';
  });
}

async function viewSubmission(id) {
  try {
    const resp = await apiFetch(API + '/submissions/' + id, { headers: getAuthHeaders() });
    if (!resp.ok) { showToast('无法加载详情', 'error'); return; }
    const data = await resp.json();

    // Keep the sidebar in submissions mode while inspecting a historical submission.
    submissionsMode = true;
    hideAllPanels();
    setActiveNav('submissions');
    updateSidebarMode();
    document.getElementById('backToSubsBtn').style.display = '';
    document.getElementById('backToFeedBtn').style.display = 'none';
    document.getElementById('resultsHeaderText').textContent = '提交详情 #' + data.id;
    document.getElementById('langSelect').disabled = true;
    submittedProblemIds.add(data.problem_id);
    setEditorReadOnly(true);

    // Switch to editor view and show results
    document.querySelector('.editor-area').style.display = '';
    document.getElementById('problemPanel').style.display = '';
    document.getElementById('panelResizer').style.display = '';
    setJudgeOptionsVisible(false);

    // Load the problem for this submission
    try {
      const pResp = await apiFetch(API + '/problems/' + data.problem_id, { headers: getAuthHeaders() });
      if (pResp.ok) {
        currentProblem = await pResp.json();
        renderProblemPanel();
        renderProblemList();
        setEditorReadOnly(true);
        if (editor && data.code) {
          const subLang = data.language || 'python';
          currentLang = subLang;
          document.getElementById('langSelect').value = subLang;
          editor.setOption('mode', LANG_MODES[subLang] || 'python');
          // Historical code must not overwrite the user's local draft.
          setEditorCodeSilently(data.code);
        }
      } else {
        // 题目已被删除或设为私有：不要把上一个题目的题面留在面板里。
        currentProblem = null;
        const tabsEl = document.getElementById('problemTabs');
        if (tabsEl) tabsEl.style.display = 'none';
        ['desc', 'solutions', 'comments', 'leaderboard'].forEach(t => {
          const el = document.getElementById('ptab-' + t);
          if (el) el.style.display = (t === 'desc') ? '' : 'none';
        });
        const deadPanel = document.getElementById('problemPanel');
        if (deadPanel) deadPanel.classList.remove('tab-wide');
        const deadEditor = document.querySelector('.editor-area');
        if (deadEditor) deadEditor.style.display = '';
        document.getElementById('problemTitle').textContent = '';
        const deadMeta = document.getElementById('problemMeta');
        if (deadMeta) deadMeta.innerHTML = '';
        document.getElementById('problemDesc').innerHTML =
          `<div class="error-box">题目已删除或设为私有（HTTP ${pResp.status}），仅能查看本次提交的结果。</div>`;
        const samplesEl = document.getElementById('problemSamples');
        if (samplesEl) samplesEl.innerHTML = '';
        const tagsEl = document.getElementById('problemTags');
        if (tagsEl) tagsEl.innerHTML = '';
        const creatorEl = document.getElementById('problemCreator');
        if (creatorEl) { creatorEl.style.display = 'none'; creatorEl.innerHTML = ''; }
        const lbEl = document.getElementById('leaderboardBox');
        if (lbEl) { lbEl.innerHTML = ''; }
        const solEl = document.getElementById('solutionsBox');
        if (solEl) solEl.innerHTML = '';
        const cmEl = document.getElementById('commentsBox');
        if (cmEl) cmEl.innerHTML = '';
        if (editor && data.code) {
          const subLang = data.language || 'python';
          document.getElementById('langSelect').value = subLang;
          editor.setOption('mode', LANG_MODES[subLang] || 'python');
          setEditorCodeSilently(data.code);
        }
      }
    } catch (e) { /* ignore */ }

    // Render results
    const detail = data.detail || {};
    const resultObj = {
      verdict: data.verdict,
      score: data.score,
      total_ms: data.total_ms,
      breakdown: data.breakdown || {},
      public_cases: detail.public || [],
      hidden_cases: detail.hidden || [],
      adversarial_cases: detail.adversarial || [],
      compile_error: detail.compile_error || '',
      sandbox_error: detail.sandbox_error || '',
      adversarial_analysis: detail.adversarial_analysis || '',
      code_analysis: detail.code_analysis || null,
    };
    renderResultsInto(document.getElementById('resultsBody'), resultObj, data.id, !!data.is_public);
  } catch (e) {
    showToast('加载失败：' + e.message, 'error');
  }
}

// Init — run health check FIRST so status updates immediately
checkHealth();
restoreSession();
try { initEditor(); } catch(e) { console.error('[JudgeBox] initEditor failed:', e); }
initOnboarding();
loadProblems().then(() => {
  loadProgress();
  // 支持通过 URL 直接打开某道题（刷新页面不丢位置，也方便分享链接）
  const m = (location.hash || '').match(/^#\/problem\/(.+)$/);
  if (m) {
    try { selectProblem(decodeURIComponent(m[1])); } catch (e) { /* ignore */ }
  }
});

// Periodic health re-check every 30s
setInterval(checkHealth, 30000);

// ---- Delegated actions (replaces inline on* handlers so the strict CSP applies) ----
const ACTIONS = {
  goHome: () => goHome(),
  recheckHealth: () => recheckHealth(),
  dismissOnboarding: () => dismissOnboarding(),
  showOnboarding: () => showOnboarding(),
  retryLoadProblems: () => retryLoadProblems(),
  cancelJudge: () => cancelJudge(),
  logout: () => logout(),
  logoutLogin: () => { logout(); showAuthModal('login'); },
  toggleSidebar: () => toggleSidebar(),
  closeSidebar: () => closeSidebar(),
  gotoPrevProblem: () => gotoPrevProblem(),
  gotoNextProblem: () => gotoNextProblem(),
  showAuthModal: (el) => showAuthModal(el.dataset.mode || 'login'),
  closeAuthModal: () => closeAuthModal(),
  switchAuthMode: (el) => switchAuthMode(el.dataset.mode),
  doAuth: (el) => doAuth(el.dataset.mode),
  showUserProfile: (el) => showUserProfile(Number(el.dataset.userId)),
  closeUserProfile: () => closeUserProfile(),
  closeFollowList: () => closeFollowList(),
  closeProfileOpenSolution: (el) => { closeUserProfile(); openProblemSolution(el.dataset.problemId); },
  closeProfileSelectProblem: (el) => { closeUserProfile(); selectProblem(el.dataset.problemId); },
  closeProfileShowUser: (el) => { closeUserProfile(); showUserProfile(Number(el.dataset.userId)); },
  showFollowList: (el) => showFollowList(Number(el.dataset.id), el.dataset.kind),
  toggleFollow: (el) => toggleFollow(Number(el.dataset.followUser), el),
  setFilter: (el) => setFilter(el.dataset.filter),
  toggleFollowFilter: () => toggleFollowFilter(),
  resetLandingFilters: () => resetLandingFilters(),
  toggleAlgoFilter: () => toggleAlgoFilter(),
  setAlgoFilter: (el) => setAlgoFilter(el.dataset.algo),
  toggleAlgoTags: () => toggleAlgoTags(),
  enterSubmissionsMode: () => enterSubmissionsMode(),
  enterMyProblemsMode: () => enterMyProblemsMode(),
  enterFeedMode: () => enterFeedMode(),
  enterGenerateMode: () => enterGenerateMode(),
  enterFreeMode: () => enterFreeMode(),
  toggleGenSettings: () => toggleGenSettings(),
  fillGenDesc: (el) => fillGenDesc(el.dataset.desc),
  startGenerate: () => startGenerate(),
  switchProblemTab: (el) => switchProblemTab(el.dataset.ptab),
  selectProblem: (el) => selectProblem(el.dataset.problemId),
  openProblemSolution: (el) => openProblemSolution(el.dataset.problemId),
  fillSampleInput: () => fillSampleInput(),
  debugSampleRun: (el) => debugSampleRun(Number(el.dataset.index) || 0),
  toggleSolutionCode: (el) => toggleSolutionCode(el),
  toggleSolutionLike: (el) => toggleSolutionLike(Number(el.dataset.id), el),
  toggleShareSolution: (el) => toggleShareSolution(el),
  toggleProgressLog: (el) => toggleProgressLog(el),
  submitComment: () => submitComment(),
  deleteComment: (el) => deleteComment(Number(el.dataset.id)),
  downloadReport: (el) => downloadReport(Number(el.dataset.id)),
  toggleCaseExpand: (el) => {
    const item = el.closest('.case-item');
    if (item) item.classList.toggle('expanded');
  },
  toggleProblemPublic: (el) => toggleProblemPublic(el.dataset.problemId, el.dataset.public === '1'),
  deleteMyProblem: (el) => deleteMyProblem(el.dataset.problemId, el),
  viewSubmission: (el) => viewSubmission(Number(el.dataset.id)),
  setSubFilter: (el) => setSubFilter(el, el.dataset.subfilter),
  closeReferenceModal: () => closeReferenceModal(),
  fillReferenceFromModal: () => fillReferenceFromModal(),
};

document.addEventListener('click', (e) => {
  const target = e.target instanceof Element ? e.target.closest('[data-action]') : null;
  if (!target) return;
  const fn = ACTIONS[target.dataset.action];
  if (!fn) return;
  e.preventDefault();
  fn(target);
});

function bindStaticInputs() {
  const bindInput = (id, handler) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener('input', () => handler(el.value));
  };
  bindInput('sidebarSearch', onSearchInput);
  bindInput('landingSearch', onSearchInput);
  bindInput('genPublicCount', (v) => {
    const out = document.getElementById('genPublicVal');
    if (out) out.textContent = v;
  });
  bindInput('genHiddenCount', (v) => {
    const out = document.getElementById('genHiddenVal');
    if (out) out.textContent = v;
  });
  const lang = document.getElementById('langSelect');
  if (lang) lang.addEventListener('change', () => changeLanguage(lang.value));
  const sort = document.getElementById('landingSort');
  if (sort) sort.addEventListener('change', () => setLandingSort(sort.value));
}
bindStaticInputs();

// ---- Progressive keyboard accessibility for dynamically rendered controls ----
function enhanceAccessibility(root) {
  const scope = root && root.querySelectorAll ? root : document;
  const clickable = [];
  if (scope.matches && scope.matches('[data-action]')) clickable.push(scope);
  scope.querySelectorAll('[data-action]').forEach(el => clickable.push(el));
  clickable.forEach(el => {
    const tag = el.tagName;
    if (tag === 'BUTTON' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    if (tag === 'A' && el.getAttribute('href')) return;
    if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '0');
    if (tag === 'A' && !el.getAttribute('href')) el.setAttribute('role', 'button');
    if (!el.hasAttribute('role') && tag !== 'A') el.setAttribute('role', 'button');
    if (!el.dataset.keybound) {
      el.dataset.keybound = '1';
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          if (e.target !== el) return;
          e.preventDefault();
          el.click();
        }
      });
    }
  });
}

function observeAccessibility() {
  enhanceAccessibility(document);
  // 只监听新增节点，不再对整个 body 子树做全量扫描，避免大列表渲染时的性能开销。
  let pending = [];
  let scheduled = false;
  const flush = () => {
    scheduled = false;
    const nodes = pending;
    pending = [];
    for (const n of nodes) {
      if (n.nodeType === 1 && n.isConnected) enhanceAccessibility(n);
    }
  };
  const obs = new MutationObserver(muts => {
    for (const m of muts) {
      for (const n of m.addedNodes) {
        if (n.nodeType === 1) pending.push(n);
      }
    }
    if (!scheduled && pending.length) {
      scheduled = true;
      requestAnimationFrame(flush);
    }
  });
  obs.observe(document.body, { childList: true, subtree: true });
}
observeAccessibility();
