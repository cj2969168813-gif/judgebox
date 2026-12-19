"""JudgeBox 后端入口。

启动方式：
  cd judgebox/backend
  pip install -r requirements.txt
  uvicorn main:app --reload --port 8000
"""

from __future__ import annotations

import logging
import time
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse, JSONResponse

from app import config
from app.ratelimit import client_ip_from, prune_buckets, rate_allowed
from app.routes import router
from app.sandbox import cleanup_stale_containers

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)

config.ensure_dirs()
# 清理上次进程被强杀时遗留的 judgebox- 沙箱容器（后台线程，不阻塞启动）
import threading as _threading
_threading.Thread(target=cleanup_stale_containers, daemon=True).start()

# 内容安全策略：全部脚本为同源静态文件，样式仅同源；禁止内联脚本、弹窗与外部帧。
CSP_POLICY = (
    "default-src 'self'; "
    "script-src 'self'; "
    "style-src 'self' 'unsafe-inline'; "
    "img-src 'self' data:; "
    "font-src 'self' data:; "
    "connect-src 'self'; "
    "object-src 'none'; "
    "base-uri 'self'; "
    "form-action 'self'; "
    "frame-ancestors 'none'"
)

app = FastAPI(
    title="JudgeBox",
    description="代码评测沙箱 — 判题台 + LLM 对抗测试",
    version="0.1.0",
    docs_url="/docs" if config.ENABLE_DOCS else None,
    redoc_url="/redoc" if config.ENABLE_DOCS else None,
    openapi_url="/openapi.json" if config.ENABLE_DOCS else None,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=config.CORS_ORIGINS,
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

@app.middleware("http")
async def rate_limit_middleware(request: Request, call_next):
    response = await _rate_limit_core(request, call_next)
    # 基础安全响应头（对所有响应生效）
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "DENY")
    response.headers.setdefault("Referrer-Policy", "strict-origin-when-cross-origin")
    response.headers.setdefault("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
    response.headers.setdefault("Content-Security-Policy", CSP_POLICY)
    if request.url.path.startswith("/api/"):
        # 接口响应含账户/评测数据，禁止浏览器与代理缓存。
        response.headers.setdefault("Cache-Control", "no-store")
    forwarded_proto = request.headers.get("x-forwarded-proto", "")
    if request.url.scheme == "https" or forwarded_proto.lower() == "https":
        response.headers.setdefault("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
    return response


def _client_ip(request: Request) -> str:
    """取限流用的客户端 IP；配置了受信任反向代理层数时解析 X-Forwarded-For。"""
    return client_ip_from(request.client.host if request.client else None, request.headers)


async def _rate_limit_core(request: Request, call_next):
    if request.url.path.startswith("/api/") and request.method != "OPTIONS":
        now = time.time()
        prune_buckets(now)
        client = _client_ip(request)
        auth_paths = ("/api/register", "/api/login")
        if request.url.path in auth_paths:
            if not rate_allowed(f"auth:{client}", config.RATE_LIMIT_AUTH_PER_WINDOW, now):
                return JSONResponse(
                    status_code=429,
                    content={"detail": "操作过于频繁，请稍后再试"},
                    headers={"Retry-After": str(config.RATE_LIMIT_WINDOW_SECONDS)},
                )
        if request.url.path == "/api/run":
            if not rate_allowed(f"run:{client}", config.RATE_LIMIT_RUN_PER_WINDOW, now):
                return JSONResponse(
                    status_code=429,
                    content={"detail": "代码运行过于频繁，请稍后再试"},
                    headers={"Retry-After": str(config.RATE_LIMIT_WINDOW_SECONDS)},
                )
        if not rate_allowed(f"all:{client}", config.RATE_LIMIT_GLOBAL_PER_WINDOW, now):
            return JSONResponse(
                status_code=429,
                content={"detail": "请求过于频繁，请稍后再试"},
                headers={"Retry-After": str(config.RATE_LIMIT_WINDOW_SECONDS)},
            )
    return await call_next(request)


app.include_router(router)


# 挂载前端静态文件
FRONTEND_DIR = Path(__file__).resolve().parents[1] / "frontend"
if FRONTEND_DIR.exists():
    app.mount("/static", StaticFiles(directory=str(FRONTEND_DIR)), name="static")

    @app.get("/")
    async def serve_frontend():
        return FileResponse(str(FRONTEND_DIR / "index.html"))
else:
    @app.get("/")
    async def root():
        return {
            "service": "JudgeBox",
            "version": "0.1.0",
            "docs": "/docs",
        }
