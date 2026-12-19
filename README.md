# JudgeBox ⚡

**智能代码评测沙箱**：一道题可以自动生成公开/隐藏/对抗用例，提交代码后在 Docker 沙箱里真实运行，
给出分项得分、逐用例反馈、代码分析和可导出的评测报告；同时支持多用户出题、题解公开、关注动态与排行榜。

## 功能概览

| 模块 | 能力 |
| --- | --- |
| 评测 | 公开用例 + 隐藏用例 + LLM 变异对抗用例，Docker 隔离执行（按题目设置的时间/内存限制 + CPU/PID 限制），多语言（Python / C++ / Java / JavaScript），编译失败单独判 CE |
| 出题 | 描述一句话，LLM 生成完整题目（题面、样例、隐藏用例、参考解），可选公开或私有（需登录） |
| 多人协作 | 注册登录（JWT）、私有题目仅出题人可见、我的题目管理（公开/私有切换、删除）、题目归属展示 |
| 社区 | 题解公开发布与点赞、评论、关注出题人、关注动态（Feed）、发现出题人、用户主页、排行榜（每人最佳成绩去重） |
| 体验 | 首页新手引导（可关闭、可重开）、评测「下一步建议」与「停止等待」、服务状态/题目加载失败可点击重试、响应式布局（桌面/平板/手机）、Toast 非阻塞反馈、键盘可访问性（跳转链接、焦点环、弹窗焦点陷阱、Esc 关闭）、草稿按题目+语言保存 |
| 报告 | 每次提交可导出独立 HTML 评测报告（仅本人可导出） |

## 目录结构

```
judgebox/
├─ backend/
│  ├─ main.py                FastAPI 入口、CORS、限流中间件、静态文件挂载
│  ├─ app/
│  │  ├─ routes.py           API 路由与判题流水线
│  │  ├─ auth.py             注册/登录、JWT、PBKDF2 密码哈希（兼容旧哈希自动升级）
│  │  ├─ database.py         SQLite 数据访问层
│  │  ├─ generator.py        LLM 出题
│  │  ├─ adversarial.py      对抗用例生成与评分
│  │  ├─ sandbox.py          Docker 沙箱执行
│  │  ├─ multi_lang.py       多语言编译/运行命令
│  │  ├─ code_analyzer.py    静态代码分析
│  │  ├─ problems.py         题目文件读写
│  │  └─ config.py           环境变量与默认配置
│  ├─ requirements.txt
│  └─ tests/                 API 冒烟测试
├─ frontend/
│  ├─ index.html
│  ├─ app.js                 前端交互逻辑
│  ├─ styles.css             前端样式
│  └─ vendor/                CodeMirror / marked 等前端依赖
├─ problems/                 题目数据（每个题目一个目录）
├─ data/                     SQLite 数据库与运行时数据（git 忽略）
├─ scripts/                  启动/测试脚本
├─ .env.example              环境变量模板
├─ DEPLOY.md                 生产部署指南（HTTPS、反向代理、权限、备份）
└─ README.md
```

## 快速开始

### 1. 准备环境

- Python 3.10+（推荐 3.12）
- Docker Desktop（判题沙箱需要 Docker 守护进程；仅浏览/出题可先不启动）
- 可选：一个 OpenAI 兼容的 LLM API Key（用于出题与对抗用例；不配置时用离线模板）

```powershell
cd judgebox\backend
python -m venv .venv
.venv\Scripts\python.exe -m pip install -r requirements.txt
```

### 2. 配置环境变量

复制模板后按需修改（不要把真实 `.env` 提交到版本库）：

```powershell
Copy-Item ..\.env.example ..\.env
```

常用变量见 `.env.example`；核心：

- `JUDGEBOX_LLM_BASE_URL` / `JUDGEBOX_LLM_API_KEY` / `JUDGEBOX_LLM_MODEL`
- `JUDGEBOX_JWT_SECRET`（留空时自动生成并保存在 `data/.jwt_secret`）
- `JUDGEBOX_CORS_ORIGINS`、`JUDGEBOX_RATE_LIMIT_*`
- `JUDGEBOX_IMAGE`、`JUDGEBOX_MEMORY`、`JUDGEBOX_TOTAL_TIMEOUT` 等沙箱参数

### 3. 启动

```powershell
# 项目根目录
.\scripts\start.ps1
# 或者手动
cd backend
.venv\Scripts\python.exe -m uvicorn main:app --host 127.0.0.1 --port 8000
```

打开 <http://127.0.0.1:8000> 即可使用。生产环境默认关闭 API 文档；本地调试可在 `.env` 设置 `JUDGEBOX_ENABLE_DOCS=1` 后访问 <http://127.0.0.1:8000/docs>。

面向公网/校内正式部署（HTTPS、反向代理、`TRUSTED_PROXY_COUNT`、单 worker 限制、文件权限、备份恢复、systemd 示例）见 [`DEPLOY.md`](DEPLOY.md)。

## 测试

```powershell
.\scripts\test.ps1
# 等价于（先确保后端已在 8000 端口运行）
cd backend
.venv\Scripts\python.exe tests\test_phase2_api.py
.venv\Scripts\python.exe tests\test_phase3_api.py
.venv\Scripts\python.exe tests\test_security.py
```

测试会自行创建并在结束时清理测试用户/提交。

## 安全说明

- 密码使用 **PBKDF2-HMAC-SHA256（随机盐，600k 迭代）** 存储；旧版本固定盐 SHA-256 哈希在用户下次登录成功时自动升级。
- JWT 使用 HS256，默认密钥随机生成并保存在本地 `data/.jwt_secret`；生产部署请通过 `JUDGEBOX_JWT_SECRET` 显式配置。
- CORS 默认只放行本机开发地址，可通过 `JUDGEBOX_CORS_ORIGINS` 调整。
- 内置按 IP 的滑动窗口限流（注册/登录更严格，可分别用 `JUDGEBOX_RATE_LIMIT_AUTH`、`JUDGEBOX_RATE_LIMIT_GLOBAL` 调整；自由运行 `/api/run` 每次都会拉起容器，单独按 `JUDGEBOX_RATE_LIMIT_RUN` 限流，默认 30 次/分钟）。
- 生成题目（HTTP 与 WebSocket）都需要登录，避免匿名滥用 LLM 接口。
- 提交详情、评测报告、提交列表均校验归属；私有题目对非出题人返回 404。
- 代码在 Docker 容器中运行，每道题可设置时间限制与内存限制（默认 3000ms / 256MB），并对 CPU、进程数与总耗时设上限；编译失败单独判为 CE，不占用运行用例。

## 说明与限制

- 当前沙箱为单机 Docker，未做多节点调度；限流为单进程内存计数，多 worker 部署需改为 Redis 等共享存储。
- 并发限制（`JUDGEBOX_MAX_CONCURRENT_*`）与限流计数同样位于进程内存，生产请保持单 worker 运行，详见 [`DEPLOY.md`](DEPLOY.md)。
- 没有配置 LLM Key 时，出题与对抗用例走离线启发式，能力有限但流程完整。
- `/api/run`（自由评测与样例调试）允许未登录体验，但受独立限流保护；正式评测需要登录才会把提交记入「我的提交」。
- 前端目前为原生 JS + 拆分后的 `app.js` / `styles.css`，无构建步骤。
- 运维提示：`data/judgebox.db` 与 `data/.jwt_secret` 属敏感文件，部署时请限制可读用户并纳入定期备份（可参考 `data/backup-judgebox-*.db` 的备份方式）。
