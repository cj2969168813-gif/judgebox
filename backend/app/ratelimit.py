"""轻量内存限流（HTTP 与 WebSocket 共用）。"""

from __future__ import annotations

import time
from collections import defaultdict, deque

from . import config

_buckets: dict[str, deque] = defaultdict(deque)
_last_prune = 0.0


def rate_allowed(key: str, limit: int, now: float | None = None) -> bool:
    """滑动窗口计数：当前窗口内未超限时记录一次并返回 True。"""
    if not config.RATE_LIMIT_ENABLED:
        return True
    if now is None:
        now = time.time()
    window = config.RATE_LIMIT_WINDOW_SECONDS
    bucket = _buckets[key]
    while bucket and now - bucket[0] > window:
        bucket.popleft()
    if len(bucket) >= limit:
        return False
    bucket.append(now)
    return True


def prune_buckets(now: float | None = None) -> None:
    """清理已过期的限流桶，避免长跑进程按 IP 无限累积内存。"""
    global _last_prune
    if now is None:
        now = time.time()
    if now - _last_prune < 60:
        return
    _last_prune = now
    window = config.RATE_LIMIT_WINDOW_SECONDS
    for key in list(_buckets):
        bucket = _buckets[key]
        if not bucket or now - bucket[-1] > window:
            del _buckets[key]


def client_ip_from(host: str | None, headers) -> str:
    """取限流用的客户端 IP；配置受信任代理层数时解析 X-Forwarded-For。"""
    if config.TRUSTED_PROXY_COUNT > 0 and headers is not None:
        xff = ""
        try:
            xff = headers.get("x-forwarded-for", "") or ""
        except Exception:
            xff = ""
        parts = [p.strip() for p in xff.split(",") if p.strip()]
        if parts:
            idx = max(0, len(parts) - config.TRUSTED_PROXY_COUNT)
            return parts[idx][:64]
    return (host or "unknown")[:64]
