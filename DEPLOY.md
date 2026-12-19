# JudgeBox 生产部署指南

面向学校/团队内网或公网部署的正式运维说明。JudgeBox 是单机 FastAPI + 原生前端 + SQLite + Docker 沙箱架构，
部署时请把 **后端进程、Docker 守护进程、数据目录** 放在同一台装有 Docker 的 Linux 主机上（Windows 主机亦可用，但生产推荐 Linux）。

## 1. 部署前检查清单

- [ ] 已安装 Docker，且 `docker info` 对运行后端的用户可用（判题用户需要有权限调用 `docker run/rm`）
- [ ] 已预拉取全部判题镜像（否则首次判题会因拉取镜像变慢甚至超时）：
  ```bash
  docker pull python:3.12-slim
  docker pull gcc:14
  docker pull eclipse-temurin:21-jdk-alpine
  docker pull node:22-slim
  ```
- [ ] `.env` 已从 `.env.example` 复制并修改，**不要提交到版本库**
- [ ] `JUDGEBOX_JWT_SECRET` 已显式配置为强随机值（生产不要依赖自动生成文件）
- [ ] `JUDGEBOX_CORS_ORIGINS` 改为正式访问域名（如 `https://judge.example.edu.cn`），不要保留 localhost
- [ ] 如经反向代理，设置 `JUDGEBOX_TRUSTED_PROXY_COUNT=1` 并只允许代理层访问后端端口
- [ ] 仅启动 **单个 uvicorn worker**（见第 5 节），并用反向代理终止 TLS
- [ ] `data/` 目录已设置仅服务账号可读的权限（见第 7 节）
- [ ] 已确认 `JUDGEBOX_ENABLE_DOCS=0`（生产默认关闭 Swagger）
- [ ] 已规划 `data/` 与 `problems/` 的备份

## 2. 环境变量

完整变量及说明见 [`.env.example`](.env.example)。关键项：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `JUDGEBOX_JWT_SECRET` | 自动生成 `data/.jwt_secret` | **生产必须显式设置**；修改后所有登录态失效 |
| `JUDGEBOX_CORS_ORIGINS` | 本机 8000 | 前端实际访问的 origin，逗号分隔 |
| `JUDGEBOX_TRUSTED_PROXY_COUNT` | `0` | 反向代理层数；用于读取 `X-Forwarded-For` 中的真实客户端 IP |
| `JUDGEBOX_ENABLE_DOCS` | `0` | `1` 时开放 `/docs` 与 `/openapi.json` |
| `JUDGEBOX_RATE_LIMIT` | `1` | 设为 `0` 关闭全部限流（仅建议本地调试） |
| `JUDGEBOX_RATE_LIMIT_AUTH` | `20` | 注册/登录每 IP 每分钟次数 |
| `JUDGEBOX_RATE_LIMIT_GLOBAL` | `300` | 普通 API 每 IP 每分钟次数 |
| `JUDGEBOX_RATE_LIMIT_RUN` | `30` | `/api/run` 每 IP 每分钟次数 |
| `JUDGEBOX_RATE_LIMIT_WS` | `30` | WebSocket 建连每 IP 每分钟次数 |
| `JUDGEBOX_MAX_CONCURRENT_JUDGES` | `2` | 全局并行判题任务上限 |
| `JUDGEBOX_MAX_CONCURRENT_GENERATE` | `1` | 全局并发出题任务上限 |
| `JUDGEBOX_MAX_CONCURRENT_PER_USER` | `1` | 单用户并行任务上限 |
| `JUDGEBOX_QUEUE_WAIT_SECONDS` | `20` | 繁忙时排队等待上限，超时返回 429 |
| `JUDGEBOX_RUN_TIMEOUT` | `15` | 自由运行单次最长秒数 |
| `JUDGEBOX_MEMORY` / `JUDGEBOX_CPUS` / `JUDGEBOX_PIDS` | `256m` / `1.0` / `128` | 单容器沙箱资源上限 |
| `JUDGEBOX_TOTAL_TIMEOUT` / `JUDGEBOX_CASE_TIMEOUT` | `60` / `3.0` | 单次评测总预算 / 单用例预算（秒） |

> 题目里可以设置 `time_limit_ms` / `memory_limit_mb`，如果超过 `JUDGEBOX_TOTAL_TIMEOUT` 或 `JUDGEBOX_MEMORY` 不会突破全局硬上限。

## 3. 安装依赖

推荐 Python 3.12：

```bash
cd judgebox/backend
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
```

## 4. 反向代理（必须配置 HTTPS）

后端只监听 `127.0.0.1:8000`，由 Nginx/Caddy 对外提供 HTTPS 并转发 WebSocket。

### Nginx 示例

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl http2;
    server_name judge.example.edu.cn;

    ssl_certificate     /etc/letsencrypt/live/judge.example.edu.cn/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/judge.example.edu.cn/privkey.pem;

    client_max_body_size 2m;

    location / {
        proxy_pass http://127.0.0.1:8000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        # 判题/出题走 WebSocket 长连接，需大于最长 LLM 调用与排队时间
        proxy_read_timeout 600s;
        proxy_send_timeout 600s;
    }
}

server {
    listen 80;
    server_name judge.example.edu.cn;
    return 301 https://$host$request_uri;
}
```

配置好后设置 `JUDGEBOX_TRUSTED_PROXY_COUNT=1`，否则限流会把所有用户识别成同一个代理 IP。

### Caddy 示例（自动 HTTPS）

```caddyfile
judge.example.edu.cn {
    reverse_proxy 127.0.0.1:8000
}
```

Caddy 默认支持 WebSocket 转发与超时；同样设置 `JUDGEBOX_TRUSTED_PROXY_COUNT=1`。

> 后端返回的 `CSP` 安全头已包含 `connect-src 'self'`，因此前端必须与 API 同域访问（上面的代理方案即同域）。如果确实需要前后端分离跨域，请同时调整 `JUDGEBOX_CORS_ORIGINS` 与 `backend/main.py` 中的 `CSP_POLICY`。

## 5. 启动方式

**必须单 worker 运行**：限流计数、并发信号量（`Slots`）和 WebSocket 心跳都在进程内存中，多 worker 会导致限流与并发上限失效。

### Linux systemd 示例

`/etc/systemd/system/judgebox.service`：

```ini
[Unit]
Description=JudgeBox
After=network.target docker.service
Requires=docker.service

[Service]
Type=simple
User=judgebox
Group=judgebox
WorkingDirectory=/opt/judgebox/backend
EnvironmentFile=/opt/judgebox/.env
ExecStart=/opt/judgebox/backend/.venv/bin/python -m uvicorn main:app --host 127.0.0.1 --port 8000 --workers 1 --proxy-headers
Restart=on-failure
RestartSec=3
# 重要：让子进程 docker run 的风暴被限制，避免异常时拖垮主机
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
```

说明：

- 同时需要 `judgebox` 用户能执行 `docker`（加入 `docker` 组，或为 rootless Docker 配置对应用户）。
- `EnvironmentFile` 中的 `.env` 格式与项目一致；请确保文件权限 `600`。
- 启动后检查：
  ```bash
  curl -s http://127.0.0.1:8000/api/health
  # {"status":"ok","docker":true,"llm_configured":true}
  ```
  `docker:false` 表示沙箱不可用，判题会返回明确的 SE 提示而不是假装通过。

### Windows 服务

Windows 上可用 `nssm` 或任务计划把下面命令注册为开机服务（以服务账号运行，且该账号能操作 Docker Desktop）：

```powershell
cd D:\judgebox\backend
.\.venv\Scripts\python.exe -m uvicorn main:app --host 127.0.0.1 --port 8000 --workers 1
```

开发/测试可直接运行项目根的 `scripts\start.ps1`。

## 6. 容器与资源

- 每个提交的容器以 `--network none --read-only --cap-drop ALL --security-opt no-new-privileges`、非 root 用户 `65534`、只读挂载代码、`tmpfs /tmp` 运行。
- 运行中的容器统一命名为 `judgebox-*`，正常结束或被取消时在 `finally` 中 `docker rm -f`；进程异常退出后，下次启动会执行 `cleanup_stale_containers()` 清理残留容器，也可手动执行：
  ```bash
  docker ps -a --filter name=judgebox- -q | xargs -r docker rm -f
  ```
- 并发上限按主机资源设置：建议 `MAX_CONCURRENT_JUDGES = 可用核数 / 2`（默认 2），每容器默认 1 CPU / 256MB。C++/Java 编译型语言会额外占用编译容器与时间。
- LLM 调用超时较长（默认 180s），代理读取超时需大于排队 + 生成时间。

## 7. 文件权限与敏感数据

敏感文件：

- `data/judgebox.db`：用户、提交、题解点赞、评论、关注关系
- `data/.jwt_secret`：JWT 签名密钥
- `data/submissions/`：提交代码
- `.env`：LLM API Key 等
- `problems/`：题目内容与隐藏用例

Linux 示例（服务账号 `judgebox`）：

```bash
sudo chown -R judgebox:judgebox /opt/judgebox/data /opt/judgebox/problems /opt/judgebox/.env
sudo chmod 700 /opt/judgebox/data /opt/judgebox/data/submissions
sudo chmod 600 /opt/judgebox/data/judgebox.db /opt/judgebox/data/.jwt_secret /opt/judgebox/.env
```

Windows 示例（PowerShell，管理员）：

```powershell
icacls "D:\judgebox\data\judgebox.db" /inheritance:r /grant:r "SYSTEM:F" "Administrators:F" "你的服务账号:F"
icacls "D:\judgebox\data\.jwt_secret" /inheritance:r /grant:r "SYSTEM:F" "Administrators:F" "你的服务账号:F"
icacls "D:\judgebox\.env" /inheritance:r /grant:r "SYSTEM:F" "Administrators:F" "你的服务账号:F"
```

## 8. 备份与恢复

### SQLite 在线备份

```bash
sqlite3 /opt/judgebox/data/judgebox.db ".backup '/opt/judgebox/data/backup-judgebox-$(date +%Y%m%d-%H%M%S).db'"
```

或使用 Python 标准库 `sqlite3.Connection.backup()` 写定时脚本；数据库已启用 WAL，不要仅复制 `.db` 文件而忽略 `-wal`/`-shm`。

项目自带在线备份脚本（Windows / Linux 通用，SQLite 在线快照 + 题目目录 + .env，默认保留最近 14 份）：

```bash
python scripts/backup.py              # 备份到 data/backups/judgebox-backup-YYYYMMDD-HHMMSS/
python scripts/backup.py --keep 30    # 保留最近 30 份
python scripts/backup.py --no-env     # 不备份 .env
```

Windows 计划任务示例（每天 03:00 执行）：
```powershell
 = New-ScheduledTaskAction -Execute "D:\judgebox\backend\.venv\Scripts\python.exe" -Argument "D:\judgebox\scripts\backup.py" -WorkingDirectory "D:\judgebox"
Register-ScheduledTask -TaskName "JudgeBox Backup" -Action  -Trigger (New-ScheduledTaskTrigger -Daily -At 03:00)
```

Linux 定时示例（crontab）：
```
0 3 * * * cd /opt/judgebox && backend/.venv/bin/python scripts/backup.py >> /var/log/judgebox-backup.log 2>&1
```

需要备份的内容：`data/judgebox.db`、`data/.jwt_secret`（若显式配置可跳过）、`problems/`、`.env`。提交的源代码在 `data/submissions/`，个人隐私场景请勿包含。

恢复时停止后端，替换文件后启动即可；如果 `.jwt_secret` 丢失或变更，所有用户需要重新登录。

## 9. 升级与迁移

1. 备份 `data/judgebox.db` 与 `problems/`。
2. 更新代码，`pip install -r requirements.txt`。
3. 启动时 `database.init_db()` 会自动建表并迁移缺失列，属于向前兼容迁移；回滚旧版前请确认旧版不需要回滚数据库结构。
4. 若新增了配置项，对照 `.env.example` 补齐 `.env`。

## 10. 日志与监控

- 后端日志输出到 journald（systemd）或控制台；重点观察 5xx、WebSocket 断开、`docker` 命令失败与容器清理。
- 健康检查：`GET /api/health` 返回 `docker` 与 `llm_configured` 状态，可用作探活与监控指标。
- 磁盘：`data/`、Docker 镜像与容器日志会增长，建议定期 `docker system prune`（注意不要清理正在运行的判题容器）与清理旧备份。
- 备份建议至少每日一次，保留 7–30 天。

## 11. 常见问题

- **所有用户报 429**：检查 `JUDGEBOX_TRUSTED_PROXY_COUNT` 是否与代理层数匹配，以及代理是否正确传递 `X-Forwarded-For`。
- **判题返回 SE「Docker 沙箱不可用」**：检查 Docker 守护进程、镜像是否已预拉取、服务账号是否有 docker 权限。
- **WebSocket 生成题目频繁断连**：检查代理 `proxy_read_timeout` 是否足够大；后端每 15 秒会发送心跳 `{"type":"ping"}`。
- **登录后很快失效**：检查是否多实例且 `JUDGEBOX_JWT_SECRET` 不一致，或重启后自动生成的 `.jwt_secret` 所在目录不可写。
- **限流在重启后清零/多 worker 不一致**：当前限流为单进程内存实现，务必单 worker；如有横向扩展需求需要改用 Redis 等共享存储。
