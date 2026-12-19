"""用户认证模块：注册、登录、JWT 令牌。

密码使用 PBKDF2-HMAC-SHA256（随机盐）存储；登录时会把早期版本的
旧哈希透明升级为新格式。使用 PyJWT 签发令牌，不引入额外 ORM。
用户数据存储在 SQLite users 表中。
"""

from __future__ import annotations

import hashlib
import hmac
import secrets
import sqlite3
import time
from typing import Any

import jwt

from . import config
from .database import get_db

# ---- JWT Config ----
JWT_SECRET = config.JWT_SECRET
JWT_ALGORITHM = "HS256"
JWT_EXPIRE_SECONDS = 7 * 24 * 3600  # 7 days

# PBKDF2 参数：OWASP 2023 建议的迭代次数（SHA-256）。
PBKDF2_ITERATIONS = 600_000
PBKDF2_ALGORITHM = "pbkdf2_sha256"


def _legacy_hash(password: str) -> str:
    """早期版本使用的固定盐 SHA-256（仅用于校验并升级旧用户）。"""
    salt = "judgebox_salt_2024"
    return hashlib.sha256((password + salt).encode()).hexdigest()


def _hash_password(password: str, iterations: int = PBKDF2_ITERATIONS) -> str:
    """用随机盐 + PBKDF2-HMAC-SHA256 生成密码哈希。"""
    import base64

    salt = secrets.token_bytes(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations)
    return "{}${}${}${}".format(
        PBKDF2_ALGORITHM,
        iterations,
        base64.b64encode(salt).decode("ascii"),
        base64.b64encode(dk).decode("ascii"),
    )


def _verify_password(password: str, stored_hash: str) -> tuple[bool, bool]:
    """校验密码。返回 (是否匹配, 是否需要升级哈希)。"""
    import base64

    if not stored_hash:
        return False, False
    if stored_hash.startswith(PBKDF2_ALGORITHM + "$"):
        try:
            _, iter_s, salt_b64, hash_b64 = stored_hash.split("$", 3)
            iterations = int(iter_s)
            salt = base64.b64decode(salt_b64)
            expected = base64.b64decode(hash_b64)
        except (ValueError, TypeError):
            return False, False
        dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations)
        ok = hmac.compare_digest(dk, expected)
        needs_upgrade = ok and iterations < PBKDF2_ITERATIONS
        return ok, needs_upgrade
    # 旧格式：固定盐 SHA-256，校验通过后升级。
    ok = hmac.compare_digest(_legacy_hash(password), stored_hash)
    return ok, ok


def create_token(user_id: int, username: str) -> str:
    """Create a JWT token for the given user."""
    payload = {
        "user_id": user_id,
        "username": username,
        "exp": int(time.time()) + JWT_EXPIRE_SECONDS,
        "iat": int(time.time()),
    }
    return jwt.encode(payload, JWT_SECRET, algorithm=JWT_ALGORITHM)


def decode_token(token: str) -> dict[str, Any] | None:
    """Decode and validate a JWT token. Returns payload or None if invalid."""
    try:
        payload = jwt.decode(token, JWT_SECRET, algorithms=[JWT_ALGORITHM])
        return payload
    except (jwt.ExpiredSignatureError, jwt.InvalidTokenError):
        return None


def register_user(username: str, password: str) -> dict[str, Any]:
    """Register a new user. Returns user info or raises ValueError."""
    username = (username or "").strip()
    if not username or len(username) < 2:
        raise ValueError("用户名至少需要 2 个字符")
    if not password or len(password) < 8:
        raise ValueError("密码至少需要 8 个字符")
    if len(password) > 128:
        raise ValueError("密码不能超过 128 个字符")
    if len(username) > 50:
        raise ValueError("用户名不能超过 50 个字符")
    if any(ch.isspace() or ord(ch) < 32 for ch in username):
        raise ValueError("用户名不能包含空格或控制字符")

    pw_hash = _hash_password(password)

    with get_db() as conn:
        # Check if username exists
        existing = conn.execute(
            "SELECT id FROM users WHERE username = ?", (username,)
        ).fetchone()
        if existing:
            raise ValueError("用户名已存在")

        try:
            cur = conn.execute(
                "INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?)",
                (username, pw_hash, time.time()),
            )
            user_id = cur.lastrowid
        except sqlite3.IntegrityError:
            # 并发注册同一用户名时 SELECT 检查可能同时通过，由 UNIQUE 约束兜底。
            raise ValueError("用户名已存在")

    token = create_token(user_id, username)
    return {"user_id": user_id, "username": username, "token": token}


def login_user(username: str, password: str) -> dict[str, Any]:
    """Login with username/password. Returns user info + token or raises ValueError."""
    username = (username or "").strip()
    if not username or not password:
        raise ValueError("用户名和密码不能为空")

    with get_db() as conn:
        row = conn.execute(
            "SELECT id, username, password_hash FROM users WHERE username = ?",
            (username,),
        ).fetchone()

    if not row:
        # 用户不存在时也跑一次 PBKDF2，避免通过响应时间探测用户名是否存在。
        _hash_password(password)
        raise ValueError("用户名或密码错误")

    ok, needs_upgrade = _verify_password(password, row["password_hash"])
    if not ok:
        raise ValueError("用户名或密码错误")

    if needs_upgrade:
        with get_db() as conn:
            conn.execute(
                "UPDATE users SET password_hash = ? WHERE id = ?",
                (_hash_password(password), row["id"]),
            )

    token = create_token(row["id"], row["username"])
    return {"user_id": row["id"], "username": row["username"], "token": token}


def get_user_by_id(user_id: int) -> dict[str, Any] | None:
    """Get user info by ID."""
    with get_db() as conn:
        row = conn.execute(
            "SELECT id, username, created_at FROM users WHERE id = ?", (user_id,)
        ).fetchone()
    if row:
        return dict(row)
    return None


def extract_user_from_request(headers: dict) -> dict[str, Any] | None:
    """Extract user from Authorization header. Returns user payload or None."""
    auth = headers.get("authorization", "")
    if not auth.startswith("Bearer "):
        return None
    token = auth[7:]
    return user_from_token(token)


def user_from_token(token: str) -> dict[str, Any] | None:
    """校验令牌并确认用户仍然存在（删除用户后其旧令牌立即失效）。"""
    payload = decode_token(token)
    if not payload:
        return None
    uid = payload.get("user_id")
    if not isinstance(uid, int) or get_user_by_id(uid) is None:
        return None
    return payload
