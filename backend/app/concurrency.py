"""重资源任务的并发闸门：全局并发 + 单用户并发 + 有限排队。

评测、自由运行、生成题目都会拉起 Docker 容器/长时间调用 LLM。公网部署下
如果不限制并发，少量用户即可把 CPU、内存和 Docker 守护进程打满。这里用
一个容量有限的 asyncio 信号量做全局闸门，再按用户（未登录按 IP）限制同时在
跑的任务数；排队超过 QUEUE_WAIT_SECONDS 后给出明确的繁忙提示，而不是无限挂起。
"""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager

from . import config


class BusyError(RuntimeError):
    """系统繁忙或同一用户并发超限。"""


class Slots:
    def __init__(self, name: str, capacity: int) -> None:
        self.name = name
        self._sem = asyncio.Semaphore(max(1, capacity))
        self._active_by_key: dict[str, int] = {}

    def active(self) -> int:
        return sum(self._active_by_key.values())

    @asynccontextmanager
    async def hold(self, user_key: str | None, *, message: str):
        if config.RATE_LIMIT_ENABLED and user_key is not None:
            limit = max(1, config.MAX_CONCURRENT_PER_USER)
            if self._active_by_key.get(user_key, 0) >= limit:
                raise BusyError(message)
        try:
            await asyncio.wait_for(self._sem.acquire(), timeout=max(0.1, config.QUEUE_WAIT_SECONDS))
        except asyncio.TimeoutError:
            raise BusyError(message) from None
        if user_key is not None:
            self._active_by_key[user_key] = self._active_by_key.get(user_key, 0) + 1
        try:
            yield
        finally:
            if user_key is not None:
                left = self._active_by_key.get(user_key, 1) - 1
                if left <= 0:
                    self._active_by_key.pop(user_key, None)
                else:
                    self._active_by_key[user_key] = left
            self._sem.release()


judge_slots = Slots("judge", config.MAX_CONCURRENT_JUDGES)
run_slots = Slots("run", config.MAX_CONCURRENT_JUDGES)
generate_slots = Slots("generate", config.MAX_CONCURRENT_GENERATE)
