"""全局配置。所有外部依赖（模型 API、沙箱镜像）都走环境变量，缺省值保证离线可跑。"""

from __future__ import annotations

import os
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]          # judgebox/


def _load_dotenv(path: Path) -> None:
    """从项目根目录的 .env 读取 KEY=VALUE（不覆盖已存在的环境变量）。"""
    if not path.exists():
        return
    for raw in path.read_text(encoding="utf-8-sig").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = line.split("=", 1)
        key = key.strip()
        val = val.strip().strip('"').strip("'")
        if key and key not in os.environ:
            os.environ[key] = val


_load_dotenv(ROOT / ".env")

PROBLEMS_DIR = ROOT / "problems"
DATA_DIR = ROOT / "data"
SUBMISSIONS_DIR = DATA_DIR / "submissions"
DB_PATH = DATA_DIR / "judgebox.db"

# ---- 沙箱 ----
SANDBOX_IMAGE = os.getenv("JUDGEBOX_IMAGE", "python:3.12-slim")
SANDBOX_MEMORY = os.getenv("JUDGEBOX_MEMORY", "256m")
SANDBOX_CPUS = os.getenv("JUDGEBOX_CPUS", "1.0")
SANDBOX_PIDS = os.getenv("JUDGEBOX_PIDS", "128")
# 整个容器（所有用例）的总预算，超时直接 kill 容器；单用例另有更短的预算
SANDBOX_TOTAL_TIMEOUT = float(os.getenv("JUDGEBOX_TOTAL_TIMEOUT", "60"))
CASE_TIMEOUT = float(os.getenv("JUDGEBOX_CASE_TIMEOUT", "3.0"))

# ---- 模型 ----
LLM_BASE_URL = os.getenv("JUDGEBOX_LLM_BASE_URL", "https://api.deepseek.com/v1")
LLM_MODEL = os.getenv("JUDGEBOX_LLM_MODEL", "deepseek-chat")
LLM_API_KEY = os.getenv("JUDGEBOX_LLM_API_KEY", "") or os.getenv("DEEPSEEK_API_KEY", "")
LLM_TIMEOUT = float(os.getenv("JUDGEBOX_LLM_TIMEOUT", "180"))

# ---- 评分权重（写进文档，可解释） ----
W_PUBLIC = 0.40      # 公开用例通过率
W_HIDDEN = 0.30      # 隐藏用例通过率
W_ADVERSARIAL = 0.30  # 对抗用例通过率（由变异体催生）

# ---- JWT 认证 ----
# 优先读环境变量；未配置时在 data/.jwt_secret 生成一次性的随机密钥并持久化，
# 避免使用写死在源码里的默认密钥。旧密钥可通过环境变量显式指定以兼容历史令牌。
def _load_or_create_jwt_secret() -> str:
    env_secret = os.getenv("JUDGEBOX_JWT_SECRET", "").strip()
    if env_secret:
        return env_secret
    secret_path = DATA_DIR / ".jwt_secret"
    try:
        if secret_path.exists():
            data = secret_path.read_text(encoding="utf-8").strip()
            if data:
                return data
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        import secrets as _secrets
        data = _secrets.token_urlsafe(48)
        secret_path.write_text(data, encoding="utf-8")
        try:
            secret_path.chmod(0o600)
        except OSError:
            pass
        return data
    except OSError:
        # 只读环境下退回进程内随机密钥（重启后旧令牌失效）
        import secrets as _secrets
        return _secrets.token_urlsafe(48)


JWT_SECRET = _load_or_create_jwt_secret()

# ---- CORS ----
# 默认只允许本机开发来源。需要跨域部署时用 JUDGEBOX_CORS_ORIGINS 以逗号分隔配置。
_DEFAULT_CORS = "http://127.0.0.1:8000,http://localhost:8000"
CORS_ORIGINS = [
    o.strip()
    for o in os.getenv("JUDGEBOX_CORS_ORIGINS", _DEFAULT_CORS).split(",")
    if o.strip()
]

# ---- 限流（内存滑窗） ----
RATE_LIMIT_ENABLED = os.getenv("JUDGEBOX_RATE_LIMIT", "1") != "0"
RATE_LIMIT_WINDOW_SECONDS = 60
RATE_LIMIT_AUTH_PER_WINDOW = int(os.getenv("JUDGEBOX_RATE_LIMIT_AUTH", "20"))
RATE_LIMIT_GLOBAL_PER_WINDOW = int(os.getenv("JUDGEBOX_RATE_LIMIT_GLOBAL", "300"))
# 自由评测/样例调试（/api/run）每次都会拉起 Docker 容器，单独限流防止匿名滥用
RATE_LIMIT_RUN_PER_WINDOW = int(os.getenv("JUDGEBOX_RATE_LIMIT_RUN", "30"))
# WebSocket 端点（评测/生成题目）每 IP 每分钟建连次数
RATE_LIMIT_WS_PER_WINDOW = int(os.getenv("JUDGEBOX_RATE_LIMIT_WS", "30"))
# 公网部署时通常位于 Nginx 等反向代理之后：设置受信任的代理层数后，
# 限流会取 X-Forwarded-For 中由代理追加的真实客户端 IP，避免所有用户共用代理 IP 被一起限流。
# 0 表示不信任任何代理头（直连部署）。
TRUSTED_PROXY_COUNT = int(os.getenv("JUDGEBOX_TRUSTED_PROXY_COUNT", "0"))

# ---- 并发控制（评测/自由运行/生成题目都是重资源操作） ----
MAX_CONCURRENT_JUDGES = int(os.getenv("JUDGEBOX_MAX_CONCURRENT_JUDGES", "2"))
MAX_CONCURRENT_GENERATE = int(os.getenv("JUDGEBOX_MAX_CONCURRENT_GENERATE", "1"))
MAX_CONCURRENT_PER_USER = int(os.getenv("JUDGEBOX_MAX_CONCURRENT_PER_USER", "1"))
# 任务繁忙时最多排队等待的秒数，超过后返回明确的「繁忙」提示
QUEUE_WAIT_SECONDS = float(os.getenv("JUDGEBOX_QUEUE_WAIT_SECONDS", "20"))
# 自由运行（/api/run）最长执行时间，避免匿名用户长时间占用容器
RUN_TIMEOUT_SECONDS = float(os.getenv("JUDGEBOX_RUN_TIMEOUT", "15"))

# 生产环境默认关闭 Swagger 文档；本地调试可设 JUDGEBOX_ENABLE_DOCS=1
ENABLE_DOCS = os.getenv("JUDGEBOX_ENABLE_DOCS", "0") == "1"


def ensure_dirs() -> None:
    for d in (DATA_DIR, SUBMISSIONS_DIR):
        d.mkdir(parents=True, exist_ok=True)
