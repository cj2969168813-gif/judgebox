# -*- coding: utf-8 -*-
"""One-off migration: replace inline on* handlers with data-action attributes
so the strict CSP (script-src 'self') does not block the UI."""
import io, sys

INDEX = r"D:\黑客松\judgebox\frontend\index.html"
APP = r"D:\黑客松\judgebox\frontend\app.js"

index_pairs = [
    ('<button class="logo-btn" type="button" onclick="goHome()" title="返回首页">',
     '<button class="logo-btn" type="button" data-action="goHome" title="返回首页">'),
    ('<button class="back-home-btn" onclick="goHome()" title="返回首页">',
     '<button class="back-home-btn" data-action="goHome" title="返回首页">'),
    ('style="width:100%;font-size:12px;" onclick="goHome()">← 返回首页</button>',
     'style="width:100%;font-size:12px;" data-action="goHome">← 返回首页</button>'),
    (' oninput="onSearchInput(this.value)"', ''),
    ('onclick="setFilter(\'all\')"', 'data-action="setFilter"'),
    ('onclick="setFilter(\'easy\')"', 'data-action="setFilter"'),
    ('onclick="setFilter(\'medium\')"', 'data-action="setFilter"'),
    ('onclick="setFilter(\'hard\')"', 'data-action="setFilter"'),
    ('onclick="toggleAlgoFilter()"', 'data-action="toggleAlgoFilter"'),
    ('onclick="enterSubmissionsMode()"', 'data-action="enterSubmissionsMode"'),
    ('onclick="enterMyProblemsMode()"', 'data-action="enterMyProblemsMode"'),
    ('onclick="enterFeedMode()"', 'data-action="enterFeedMode"'),
    ('onclick="enterGenerateMode()"', 'data-action="enterGenerateMode"'),
    ('onclick="enterFreeMode()"', 'data-action="enterFreeMode"'),
    ('onclick="toggleFollowFilter()"', 'data-action="toggleFollowFilter"'),
    ('onclick="toggleGenSettings()" onkeydown="if(event.key===\'Enter\'||event.key===\' \'){event.preventDefault();toggleGenSettings();}"',
     'data-action="toggleGenSettings"'),
    (' oninput="document.getElementById(\'genPublicVal\').textContent=this.value"', ''),
    (' oninput="document.getElementById(\'genHiddenVal\').textContent=this.value"', ''),
    ('onclick="startGenerate()"', 'data-action="startGenerate"'),
    ('onclick="switchProblemTab(\'desc\')"', 'data-action="switchProblemTab"'),
    ('onclick="switchProblemTab(\'solutions\')"', 'data-action="switchProblemTab"'),
    ('onclick="switchProblemTab(\'comments\')"', 'data-action="switchProblemTab"'),
    ('onclick="switchProblemTab(\'leaderboard\')"', 'data-action="switchProblemTab"'),
    (' onchange="changeLanguage(this.value)"', ''),
    ('onclick="fillSampleInput()"', 'data-action="fillSampleInput"'),
]

app_pairs = [
    ('aria-label="查看我的主页：${escHtml(currentUser.username)}" onclick="showUserProfile(${currentUser.user_id})" onkeydown="if(event.key===\'Enter\'||event.key===\' \'){event.preventDefault();this.click();}" title="查看我的主页">',
     'aria-label="查看我的主页：${escHtml(currentUser.username)}" data-action="showUserProfile" data-user-id="${currentUser.user_id}" title="查看我的主页">'),
    ('<button class="logout-btn" onclick="logout()">退出</button>',
     '<button class="logout-btn" data-action="logout">退出</button>'),
    ('style="font-size:12px;padding:4px 12px;" onclick="showAuthModal()">登录 / 注册</button>',
     'style="font-size:12px;padding:4px 12px;" data-action="showAuthModal">登录 / 注册</button>'),
    ('<button class="auth-close" onclick="closeAuthModal()" aria-label="关闭" title="关闭">×</button>',
     '<button class="auth-close" data-action="closeAuthModal" aria-label="关闭" title="关闭">×</button>'),
    ('<button class="btn btn-primary auth-btn" id="authSubmitBtn" onclick="doAuth(\'${mode}\')">',
     '<button class="btn btn-primary auth-btn" id="authSubmitBtn" data-action="doAuth" data-mode="${mode}">'),
    ('\'没有账号？<a role="button" tabindex="0" onclick="switchAuthMode(\\\'register\\\')" onkeydown="if(event.key===\\\'Enter\\\'||event.key===\\\' \\\'){event.preventDefault();switchAuthMode(\\\'register\\\');}">注册</a>\'',
     '\'没有账号？<a role="button" tabindex="0" data-action="switchAuthMode" data-mode="register">注册</a>\''),
    ('\'已有账号？<a role="button" tabindex="0" onclick="switchAuthMode(\\\'login\\\')" onkeydown="if(event.key===\\\'Enter\\\'||event.key===\\\' \\\'){event.preventDefault();switchAuthMode(\\\'login\\\');}">登录</a>\'',
     '\'已有账号？<a role="button" tabindex="0" data-action="switchAuthMode" data-mode="login">登录</a>\''),
    ('data-algo="all" onclick="setAlgoFilter(\'all\')"',
     'data-algo="all" data-action="setAlgoFilter"'),
    ('data-algo="${escHtml(tag)}" onclick="setAlgoFilter(this.dataset.algo)"',
     'data-algo="${escHtml(tag)}" data-action="setAlgoFilter"'),
    ('onclick="toggleAlgoTags()"', 'data-action="toggleAlgoTags"'),
    ('onclick="selectProblem(\'${escHtml(p.id)}\')"',
     'data-action="selectProblem" data-problem-id="${escHtml(p.id)}"'),
    ('onclick="enterFeedMode()">去动态页发现出题人',
     'data-action="enterFeedMode">去动态页发现出题人'),
    ('onclick="resetLandingFilters()">查看全部题目',
     'data-action="resetLandingFilters">查看全部题目'),
    ('onclick="event.stopPropagation(); showUserProfile(${p.user_id})"',
     'data-action="showUserProfile" data-user-id="${p.user_id}"'),
    ('onclick="debugSampleRun(${i})"', 'data-action="debugSampleRun" data-index="${i}"'),
    ('由 <a onclick="showUserProfile(${uid})">@',
     '由 <a data-action="showUserProfile" data-user-id="${uid}">@'),
    ('data-follow-user="${uid}" onclick="toggleFollow(${uid}, this)"',
     'data-follow-user="${uid}" data-action="toggleFollow"'),
    ('onclick="showUserProfile(${s.user_id})"',
     'data-action="showUserProfile" data-user-id="${s.user_id}"'),
    ('<button class="sol-btn" onclick="toggleSolutionCode(this)">查看代码</button>',
     '<button class="sol-btn" data-action="toggleSolutionCode">查看代码</button>'),
    ('<button class="sol-btn ${s.liked ? \'liked\' : \'\'}" onclick="toggleSolutionLike(${s.id}, this)">',
     '<button class="sol-btn ${s.liked ? \'liked\' : \'\'}" data-action="toggleSolutionLike" data-id="${s.id}">'),
    ('style="align-self:flex-end;padding:8px 14px;font-size:12px;" onclick="submitComment()">发送</button>',
     'style="align-self:flex-end;padding:8px 14px;font-size:12px;" data-action="submitComment">发送</button>'),
    ('onclick="showAuthModal(\\\'login\\\')">登录</a>',
     'data-action="showAuthModal" data-mode="login">登录</a>'),
    ('onclick="showUserProfile(${c.user_id})"',
     'data-action="showUserProfile" data-user-id="${c.user_id}"'),
    ('data-del-comment="${c.id}" onclick="deleteComment(${c.id})"',
     'data-del-comment="${c.id}" data-action="deleteComment" data-id="${c.id}"'),
    ('onclick="showUserProfile(${e.user_id})"',
     'data-action="showUserProfile" data-user-id="${e.user_id}"'),
    ('data-follow-user="${u.id}" onclick="toggleFollow(${u.id}, this)"',
     'data-follow-user="${u.id}" data-action="toggleFollow"'),
    ('onclick="closeUserProfile();openProblemSolution(\'${escHtml(s.problem_id)}\')"',
     'data-action="closeProfileOpenSolution" data-problem-id="${escHtml(s.problem_id)}"'),
    ('<button class="auth-close" aria-label="关闭" onclick="closeUserProfile()">×</button>',
     '<button class="auth-close" aria-label="关闭" data-action="closeUserProfile">×</button>'),
    ('onclick="showFollowList(${u.id}, \'followers\')"',
     'data-action="showFollowList" data-id="${u.id}" data-kind="followers"'),
    ('onclick="showFollowList(${u.id}, \'following\')"',
     'data-action="showFollowList" data-id="${u.id}" data-kind="following"'),
    ('onclick="closeUserProfile();selectProblem(\'${escHtml(p.id)}\')"',
     'data-action="closeProfileSelectProblem" data-problem-id="${escHtml(p.id)}"'),
    ('<button class="auth-close" aria-label="关闭" onclick="closeFollowList()">×</button>',
     '<button class="auth-close" aria-label="关闭" data-action="closeFollowList">×</button>'),
    ('onclick="closeUserProfile();showUserProfile(${item.id})"',
     'data-action="closeProfileShowUser" data-user-id="${item.id}"'),
    ('data-follow-user="${item.id}" onclick="toggleFollow(${item.id}, this)"',
     'data-follow-user="${item.id}" data-action="toggleFollow"'),
    ('type="button" onclick="downloadReport(${submissionId})"',
     'type="button" data-action="downloadReport" data-id="${submissionId}"'),
    ('data-public="${isPublic ? \'1\' : \'0\'}" onclick="toggleShareSolution(this)"',
     'data-public="${isPublic ? \'1\' : \'0\'}" data-action="toggleShareSolution"'),
    ('<div class="case-item" onclick="this.classList.toggle(\'expanded\')">',
     '<div class="case-item" data-action="toggleCaseExpand">'),
    ('<button class="btn btn-primary" onclick="enterGenerateMode()">✨ 去生成题目</button>',
     '<button class="btn btn-primary" data-action="enterGenerateMode">✨ 去生成题目</button>'),
    ('onclick="toggleProblemPublic(\'${escHtml(p.id)}\', ${!p.is_public})"',
     'data-action="toggleProblemPublic" data-problem-id="${escHtml(p.id)}" data-public="${p.is_public ? \'0\' : \'1\'}"'),
    ('data-del-problem="${escHtml(p.id)}" onclick="deleteMyProblem(\'${escHtml(p.id)}\', this)"',
     'data-del-problem="${escHtml(p.id)}" data-action="deleteMyProblem" data-problem-id="${escHtml(p.id)}"'),
    ('onclick="logout(); showAuthModal(\'login\')"', 'data-action="logoutLogin"'),
    ('<button class="btn btn-primary" onclick="goHome()">去逛逛</button>',
     '<button class="btn btn-primary" data-action="goHome">去逛逛</button>'),
    ('onclick="showUserProfile(${it.user_id})"',
     'data-action="showUserProfile" data-user-id="${it.user_id}"'),
    ('onclick="openProblemSolution(\'${it.problem_id}\')"',
     'data-action="openProblemSolution" data-problem-id="${escHtml(it.problem_id)}"'),
    ('onclick="showUserProfile(${p.user_id})"',
     'data-action="showUserProfile" data-user-id="${p.user_id}"'),
    ('onclick="showUserProfile(${s.id})"',
     'data-action="showUserProfile" data-user-id="${s.id}"'),
    ('data-follow-user="${s.id}" onclick="toggleFollow(${s.id}, this)"',
     'data-follow-user="${s.id}" data-action="toggleFollow"'),
    ('onclick="showAuthModal(\'login\')">去登录</button>',
     'data-action="showAuthModal" data-mode="login">去登录</button>'),
    ('<button class="btn btn-primary" onclick="goHome()">去刷题</button>',
     '<button class="btn btn-primary" data-action="goHome">去刷题</button>'),
    ('onclick="viewSubmission(${s.id})"',
     'data-action="viewSubmission" data-id="${s.id}"'),
]

def apply(path, pairs, expected_counts=None):
    with io.open(path, 'r', encoding='utf-8', newline='') as f:
        text = f.read()
    for i, (old, new) in enumerate(pairs):
        n = text.count(old)
        if n == 0:
            raise SystemExit(f"{path}: pair {i} not found: {old!r}")
        text = text.replace(old, new)
        print(f"{path.split(chr(92))[-1]}: pair {i} x{n}")
    with io.open(path, 'w', encoding='utf-8', newline='') as f:
        f.write(text)

apply(INDEX, index_pairs)
apply(APP, app_pairs)

# Verify no inline handlers remain
for path in (INDEX, APP):
    with io.open(path, 'r', encoding='utf-8', newline='') as f:
        t = f.read()
    import re
    left = re.findall(r'\son(?:click|keydown|keyup|input|change|submit|load)\s*=', t)
    print(path, "remaining inline handlers:", left)
