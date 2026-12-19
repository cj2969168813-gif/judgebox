"""SQLite 数据库层。

记录每次提交和评测结果，支持查询历史、排行榜。
使用标准库 sqlite3，不引入额外依赖。
"""

from __future__ import annotations

import json
import sqlite3
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any

from . import config

_SCHEMA_TABLES = """
CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    username      TEXT    NOT NULL UNIQUE,
    password_hash TEXT    NOT NULL,
    created_at    REAL    NOT NULL
);

CREATE TABLE IF NOT EXISTS submissions (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER REFERENCES users(id),
    problem_id  TEXT    NOT NULL,
    code        TEXT    NOT NULL,
    verdict     TEXT    NOT NULL,
    score       REAL    NOT NULL,
    total_ms    INTEGER NOT NULL,
    breakdown   TEXT    NOT NULL,           -- JSON
    detail      TEXT    NOT NULL DEFAULT '{}', -- JSON: full case results
    use_adversarial INTEGER NOT NULL DEFAULT 1,
    language    TEXT    NOT NULL DEFAULT 'python',
    is_public   INTEGER NOT NULL DEFAULT 0,
    created_at  REAL    NOT NULL
);

CREATE TABLE IF NOT EXISTS solution_likes (
    submission_id INTEGER NOT NULL REFERENCES submissions(id) ON DELETE CASCADE,
    user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at    REAL    NOT NULL,
    PRIMARY KEY (submission_id, user_id)
);

CREATE TABLE IF NOT EXISTS problem_comments (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    problem_id  TEXT    NOT NULL,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    content     TEXT    NOT NULL,
    created_at  REAL    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_comment_problem ON problem_comments(problem_id, created_at);

CREATE TABLE IF NOT EXISTS follows (
    follower_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    followee_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at  REAL    NOT NULL,
    PRIMARY KEY (follower_id, followee_id)
);
"""

_SCHEMA_INDEXES = """
CREATE INDEX IF NOT EXISTS idx_sub_problem ON submissions(problem_id);
CREATE INDEX IF NOT EXISTS idx_sub_score ON submissions(problem_id, score DESC);
CREATE INDEX IF NOT EXISTS idx_sub_user ON submissions(user_id);
CREATE INDEX IF NOT EXISTS idx_follow_followee ON follows(followee_id);
"""


def _get_conn() -> sqlite3.Connection:
    config.ensure_dirs()
    # 公网多并发下 SQLite 默认 5s 锁等待容易报 "database is locked"，显式放宽。
    conn = sqlite3.connect(str(config.DB_PATH), timeout=30.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA busy_timeout=30000")
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


@contextmanager
def get_db():
    conn = _get_conn()
    try:
        yield conn
        conn.commit()
    except BaseException:
        try:
            conn.rollback()
        except sqlite3.Error:
            pass
        raise
    finally:
        conn.close()


def init_db() -> None:
    with get_db() as conn:
        # 先建表（全新环境数据库为空时，后面的 PRAGMA 才有 submissions 表可查）。
        # 索引放在迁移之后创建，避免旧库缺少新列时 CREATE INDEX 报错。
        conn.executescript(_SCHEMA_TABLES)
        # Migrate: add user_id column if missing (for existing databases)
        cols = [row[1] for row in conn.execute("PRAGMA table_info(submissions)").fetchall()]
        if "user_id" not in cols:
            conn.execute("ALTER TABLE submissions ADD COLUMN user_id INTEGER REFERENCES users(id)")
        if "language" not in cols:
            conn.execute("ALTER TABLE submissions ADD COLUMN language TEXT NOT NULL DEFAULT 'python'")
        if "is_public" not in cols:
            conn.execute("ALTER TABLE submissions ADD COLUMN is_public INTEGER NOT NULL DEFAULT 0")
        conn.executescript(_SCHEMA_INDEXES)


def save_submission(
    problem_id: str,
    code: str,
    verdict: str,
    score: float,
    total_ms: int,
    breakdown: dict[str, Any],
    detail: dict[str, Any] | None = None,
    use_adversarial: bool = True,
    user_id: int | None = None,
    language: str = "python",
) -> int:
    """保存一次提交记录，返回 submission id。"""
    with get_db() as conn:
        cur = conn.execute(
            """INSERT INTO submissions
               (user_id, problem_id, code, verdict, score, total_ms, breakdown, detail, use_adversarial, language, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                user_id, problem_id, code, verdict, score, total_ms,
                json.dumps(breakdown, ensure_ascii=False),
                json.dumps(detail or {}, ensure_ascii=False),
                1 if use_adversarial else 0,
                language or "python",
                time.time(),
            ),
        )
        return cur.lastrowid


def get_submissions(problem_id: str | None = None, user_id: int | None = None, limit: int = 50) -> list[dict]:
    """查询提交历史。可按题目和/或用户过滤。"""
    with get_db() as conn:
        conditions = []
        params: list[Any] = []
        if user_id is not None:
            conditions.append("user_id = ?")
            params.append(user_id)
        if problem_id:
            conditions.append("problem_id = ?")
            params.append(problem_id)

        where = (" WHERE " + " AND ".join(conditions)) if conditions else ""
        params.append(limit)
        rows = conn.execute(
            f"SELECT * FROM submissions{where} ORDER BY created_at DESC LIMIT ?",
            params,
        ).fetchall()
        return [dict(r) for r in rows]


def get_leaderboard(problem_id: str, limit: int = 10) -> list[dict]:
    """获取某题的排行榜：每位用户只保留最高分（同分取用时最短）的一条。

    仅统计已绑定用户（user_id 非空）的提交，并关联用户名用于公开展示。
    """
    with get_db() as conn:
        rows = conn.execute(
            """SELECT s.id, s.user_id, u.username, s.problem_id, s.verdict,
                      s.score, s.total_ms, s.language, s.created_at
               FROM submissions s
               JOIN users u ON u.id = s.user_id
               WHERE s.problem_id = ?
                 AND s.id = (
                   SELECT s2.id FROM submissions s2
                   WHERE s2.problem_id = s.problem_id AND s2.user_id = s.user_id
                   ORDER BY s2.score DESC, s2.total_ms ASC, s2.created_at ASC
                   LIMIT 1
                 )
               ORDER BY s.score DESC, s.total_ms ASC, s.created_at ASC
               LIMIT ?""",
            (problem_id, limit),
        ).fetchall()
        return [dict(r) for r in rows]


def get_usernames_map(user_ids: list[int | None]) -> dict[int, str]:
    """批量查询 user_id -> username，用于列表展示出题人。"""
    ids = sorted({i for i in user_ids if i is not None})
    if not ids:
        return {}
    placeholders = ",".join("?" for _ in ids)
    with get_db() as conn:
        rows = conn.execute(
            f"SELECT id, username FROM users WHERE id IN ({placeholders})", ids
        ).fetchall()
        return {r["id"]: r["username"] for r in rows}


def get_user_stats(user_id: int, visible_ids: set[str] | None = None) -> dict[str, int]:
    """用户公开统计：提交数、AC 提交数、通过（AC）的不同题目数。

    visible_ids 不为 None 时只统计这些可见题目下的提交，避免公开主页
    通过统计数字泄露私有题目上的提交情况。
    """
    with get_db() as conn:
        rows = conn.execute(
            "SELECT problem_id, verdict FROM submissions WHERE user_id = ?",
            (user_id,),
        ).fetchall()
    total = 0
    ac_total = 0
    solved: set[str] = set()
    for r in rows:
        if visible_ids is not None and r["problem_id"] not in visible_ids:
            continue
        total += 1
        if r["verdict"] == "AC":
            ac_total += 1
            solved.add(r["problem_id"])
    return {
        "submissions": total,
        "ac_submissions": ac_total,
        "solved": len(solved),
    }


def delete_submissions_for_problem(problem_id: str) -> None:
    """删除某题目的全部提交记录（删除题目时调用）。"""
    with get_db() as conn:
        conn.execute("DELETE FROM submissions WHERE problem_id = ?", (problem_id,))


def get_submitted_problem_ids(user_id: int) -> list[str]:
    """返回某用户提交过的去重题目 ID，按最近提交时间倒序。"""
    with get_db() as conn:
        rows = conn.execute(
            """SELECT problem_id, MAX(created_at) AS last_at
               FROM submissions WHERE user_id = ?
               GROUP BY problem_id ORDER BY last_at DESC""",
            (user_id,),
        ).fetchall()
        return [r["problem_id"] for r in rows]


def set_submission_public(submission_id: int, is_public: bool) -> None:
    with get_db() as conn:
        conn.execute(
            "UPDATE submissions SET is_public = ? WHERE id = ?",
            (1 if is_public else 0, submission_id),
        )


def get_public_solutions(problem_id: str, viewer_id: int | None = None) -> list[dict]:
    """某题公开的 AC 题解，按点赞数、时间排序。"""
    with get_db() as conn:
        rows = conn.execute(
            """SELECT s.id, s.user_id, u.username, s.language, s.code, s.score,
                      s.total_ms, s.created_at,
                      (SELECT COUNT(*) FROM solution_likes l WHERE l.submission_id = s.id) AS likes,
                      EXISTS(SELECT 1 FROM solution_likes l2
                             WHERE l2.submission_id = s.id AND l2.user_id = ?) AS liked
               FROM submissions s
               JOIN users u ON u.id = s.user_id
               WHERE s.problem_id = ? AND s.is_public = 1 AND s.verdict = 'AC'
               ORDER BY likes DESC, s.created_at DESC""",
            (viewer_id if viewer_id is not None else -1, problem_id),
        ).fetchall()
        return [dict(r) for r in rows]


def toggle_solution_like(submission_id: int, user_id: int) -> dict:
    with get_db() as conn:
        existing = conn.execute(
            "SELECT 1 FROM solution_likes WHERE submission_id = ? AND user_id = ?",
            (submission_id, user_id),
        ).fetchone()
        if existing:
            conn.execute(
                "DELETE FROM solution_likes WHERE submission_id = ? AND user_id = ?",
                (submission_id, user_id),
            )
            liked = False
        else:
            conn.execute(
                "INSERT INTO solution_likes (submission_id, user_id, created_at) VALUES (?, ?, ?)",
                (submission_id, user_id, time.time()),
            )
            liked = True
        count = conn.execute(
            "SELECT COUNT(*) FROM solution_likes WHERE submission_id = ?", (submission_id,)
        ).fetchone()[0]
        return {"liked": liked, "likes": count}


def get_problem_comments(problem_id: str) -> list[dict]:
    with get_db() as conn:
        rows = conn.execute(
            """SELECT c.id, c.user_id, u.username, c.problem_id, c.content, c.created_at
               FROM problem_comments c JOIN users u ON u.id = c.user_id
               WHERE c.problem_id = ? ORDER BY c.created_at ASC""",
            (problem_id,),
        ).fetchall()
        return [dict(r) for r in rows]


def add_problem_comment(problem_id: str, user_id: int, content: str) -> dict:
    with get_db() as conn:
        now = time.time()
        cur = conn.execute(
            "INSERT INTO problem_comments (problem_id, user_id, content, created_at) VALUES (?, ?, ?, ?)",
            (problem_id, user_id, content, now),
        )
        username = conn.execute("SELECT username FROM users WHERE id = ?", (user_id,)).fetchone()
        return {
            "id": cur.lastrowid,
            "user_id": user_id,
            "username": username["username"] if username else None,
            "problem_id": problem_id,
            "content": content,
            "created_at": now,
        }


def delete_problem_comment(comment_id: int) -> None:
    with get_db() as conn:
        conn.execute("DELETE FROM problem_comments WHERE id = ?", (comment_id,))


def get_comment(comment_id: int) -> dict | None:
    with get_db() as conn:
        row = conn.execute(
            "SELECT * FROM problem_comments WHERE id = ?", (comment_id,)
        ).fetchone()
        return dict(row) if row else None


def delete_comments_for_problem(problem_id: str) -> None:
    with get_db() as conn:
        conn.execute("DELETE FROM problem_comments WHERE problem_id = ?", (problem_id,))


# ---- Follows / Feed ----

def toggle_follow(follower_id: int, followee_id: int) -> dict:
    """关注 / 取消关注，返回 {following, followers}。"""
    with get_db() as conn:
        existing = conn.execute(
            "SELECT 1 FROM follows WHERE follower_id = ? AND followee_id = ?",
            (follower_id, followee_id),
        ).fetchone()
        if existing:
            conn.execute(
                "DELETE FROM follows WHERE follower_id = ? AND followee_id = ?",
                (follower_id, followee_id),
            )
            following = False
        else:
            conn.execute(
                "INSERT INTO follows (follower_id, followee_id, created_at) VALUES (?, ?, ?)",
                (follower_id, followee_id, time.time()),
            )
            following = True
        followers = conn.execute(
            "SELECT COUNT(*) FROM follows WHERE followee_id = ?", (followee_id,)
        ).fetchone()[0]
        return {"following": following, "followers": followers}


def is_following(follower_id: int | None, followee_id: int) -> bool:
    if follower_id is None:
        return False
    with get_db() as conn:
        row = conn.execute(
            "SELECT 1 FROM follows WHERE follower_id = ? AND followee_id = ?",
            (follower_id, followee_id),
        ).fetchone()
        return row is not None


def get_follow_counts(user_id: int) -> dict[str, int]:
    with get_db() as conn:
        followers = conn.execute(
            "SELECT COUNT(*) FROM follows WHERE followee_id = ?", (user_id,)
        ).fetchone()[0]
        following = conn.execute(
            "SELECT COUNT(*) FROM follows WHERE follower_id = ?", (user_id,)
        ).fetchone()[0]
        return {"followers": followers, "following": following}


def get_following_ids(follower_id: int) -> list[int]:
    with get_db() as conn:
        rows = conn.execute(
            "SELECT followee_id FROM follows WHERE follower_id = ?", (follower_id,)
        ).fetchall()
        return [r["followee_id"] for r in rows]


def get_follower_ids(user_id: int) -> list[int]:
    """某个用户的粉丝 ID 列表，按关注时间倒序。"""
    with get_db() as conn:
        rows = conn.execute(
            "SELECT follower_id FROM follows WHERE followee_id = ? ORDER BY created_at DESC",
            (user_id,),
        ).fetchall()
        return [r["follower_id"] for r in rows]


def get_user_public_solutions(user_id: int) -> list[dict]:
    """某用户公开的 AC 题解（用于个人主页展示）。"""
    with get_db() as conn:
        rows = conn.execute(
            """SELECT s.id, s.user_id, s.problem_id, s.language, s.score,
                      s.total_ms, s.created_at,
                      (SELECT COUNT(*) FROM solution_likes l WHERE l.submission_id = s.id) AS likes
               FROM submissions s
               WHERE s.user_id = ? AND s.is_public = 1 AND s.verdict = 'AC'
               ORDER BY s.created_at DESC""",
            (user_id,),
        ).fetchall()
        return [dict(r) for r in rows]


def get_following_solutions(follower_id: int, limit: int = 30) -> list[dict]:
    """被关注用户公开的 AC 题解，按时间倒序。"""
    with get_db() as conn:
        rows = conn.execute(
            """SELECT s.id, s.user_id, u.username, s.problem_id, s.language,
                      s.score, s.created_at,
                      (SELECT COUNT(*) FROM solution_likes l WHERE l.submission_id = s.id) AS likes
               FROM submissions s JOIN users u ON u.id = s.user_id
               WHERE s.is_public = 1 AND s.verdict = 'AC'
                 AND s.user_id IN (SELECT followee_id FROM follows WHERE follower_id = ?)
               ORDER BY s.created_at DESC
               LIMIT ?""",
            (follower_id, limit),
        ).fetchall()
        return [dict(r) for r in rows]


def get_following_user_ids(follower_id: int) -> list[int]:
    with get_db() as conn:
        rows = conn.execute(
            "SELECT followee_id FROM follows WHERE follower_id = ?", (follower_id,)
        ).fetchall()
        return [r["followee_id"] for r in rows]


# 启动时初始化
init_db()
