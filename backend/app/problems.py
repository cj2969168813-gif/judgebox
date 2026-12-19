"""题目加载与管理。

每道题是一个目录，结构：
  problems/<problem_id>/
    problem.json   # 元数据 + 公开用例
    hidden.json    # 隐藏用例（不暴露给前端）
    adversarial.json  # 对抗用例种子（可选，也可由 LLM 实时生成）

problem.json 格式：
{
  "id": "two-sum",
  "title": "两数之和",
  "description": "...",
  "difficulty": "easy",
  "time_limit_ms": 3000,
  "memory_limit_mb": 256,
  "public_cases": [
    {"case_id": "pub-1", "stdin": "2 7 9", "expected": "0 1"}
  ],
  "tags": ["array", "hash-table"],
  "adversarial_seed": [
    {"case_id": "adv-1", "stdin": "...", "expected": "...", "mutation_note": "..."}
  ]
}
"""

from __future__ import annotations

import json
import os
import re
import shutil
import tempfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from . import config

PROBLEM_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$")


def is_valid_problem_id(problem_id: str) -> bool:
    """题目 id 只允许字母数字、下划线和连字符，防止路径穿越。"""
    return isinstance(problem_id, str) and bool(PROBLEM_ID_RE.match(problem_id))


def _problem_base(problem_id: str) -> Path | None:
    if not is_valid_problem_id(problem_id):
        return None
    base = (config.PROBLEMS_DIR / problem_id).resolve()
    try:
        base.relative_to(config.PROBLEMS_DIR.resolve())
    except ValueError:
        return None
    return base


def _atomic_write_json(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=str(path.parent), prefix=".tmp-", suffix=".json")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_name, path)
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


@dataclass
class TestCase:
    case_id: str
    stdin: str
    expected: str
    mutation_note: str = ""  # 仅对抗用例有值


@dataclass
class Problem:
    id: str
    title: str
    description: str
    difficulty: str
    time_limit_ms: int
    memory_limit_mb: int
    public_cases: list[TestCase]
    hidden_cases: list[TestCase] = field(default_factory=list)
    adversarial_cases: list[TestCase] = field(default_factory=list)
    tags: list[str] = field(default_factory=list)
    adversarial_seed: list[TestCase] = field(default_factory=list)
    starter_code: str = ""
    sample_solution: str = ""
    user_id: int | None = None       # creator user ID (None = system/built-in)
    is_public: bool = True           # whether visible to all users
    created_at: float = 0.0          # 创建时间（Unix 秒），用于动态按时间排序

    def to_public_dict(self, include_solution: bool = False) -> dict[str, Any]:
        """返回可安全暴露给前端的题目信息（不含隐藏/对抗用例的期望输出）。"""
        data = {
            "id": self.id,
            "title": self.title,
            "description": self.description,
            "difficulty": self.difficulty,
            "time_limit_ms": self.time_limit_ms,
            "memory_limit_mb": self.memory_limit_mb,
            "starter_code": self.starter_code,
            "public_cases": [
                {"case_id": c.case_id, "stdin": c.stdin, "expected": c.expected}
                for c in self.public_cases
            ],
            "tags": self.tags,
            "user_id": self.user_id,
            "is_public": self.is_public,
            "created_at": self.created_at or None,
        }
        # 参考答案只给题主 / 创建者 / 管理员，避免公开题直接抄答案。
        # has_reference 只暴露“是否存在参考答案”，具体内容通过
        # GET /api/problems/{id}/reference 按规则解锁。
        data["has_reference"] = bool(self.sample_solution)
        if include_solution:
            data["sample_solution"] = self.sample_solution
        return data


def _load_cases(data: list[dict]) -> list[TestCase]:
    cases = []
    for c in data:
        if not isinstance(c, dict):
            continue
        cases.append(TestCase(
            case_id=str(c.get("case_id", "")),
            stdin=str(c.get("stdin", "")),
            expected=str(c.get("expected", "")),
            mutation_note=str(c.get("mutation_note", "")),
        ))
    return cases


def load_problem(problem_id: str) -> Problem | None:
    """从 problems/<id>/ 加载一道题的全部数据。"""
    base = _problem_base(problem_id)
    if base is None:
        return None
    meta_file = base / "problem.json"
    if not meta_file.exists():
        return None

    try:
        meta = json.loads(meta_file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(meta, dict) or "id" not in meta or "title" not in meta:
        return None

    public_cases = _load_cases(meta.get("public_cases", []))
    tags = meta.get("tags", [])
    adv_seed = _load_cases(meta.get("adversarial_seed", []))

    # 隐藏用例
    hidden_cases: list[TestCase] = []
    hidden_file = base / "hidden.json"
    if hidden_file.exists():
        try:
            h = json.loads(hidden_file.read_text(encoding="utf-8"))
            hidden_cases = _load_cases(h.get("cases", []))
        except (OSError, ValueError):
            hidden_cases = []

    # 对抗用例（预生成的）
    adversarial_cases: list[TestCase] = []
    adv_file = base / "adversarial.json"
    if adv_file.exists():
        try:
            a = json.loads(adv_file.read_text(encoding="utf-8"))
            adversarial_cases = _load_cases(a.get("cases", []))
        except (OSError, ValueError):
            adversarial_cases = []

    return Problem(
        # 以目录名为准，避免 meta 被篡改后 id 含非法字符/路径。
        id=base.name,
        title=meta["title"],
        description=meta.get("description", ""),
        difficulty=meta.get("difficulty", "medium"),
        time_limit_ms=meta.get("time_limit_ms", 3000),
        memory_limit_mb=meta.get("memory_limit_mb", 256),
        starter_code=meta.get("starter_code", ""),
        sample_solution=meta.get("sample_solution", ""),
        public_cases=public_cases,
        hidden_cases=hidden_cases,
        adversarial_cases=adversarial_cases,
        tags=tags,
        adversarial_seed=adv_seed,
        user_id=meta.get("user_id"),
        is_public=meta.get("is_public", True),
        created_at=meta.get("created_at", 0) or 0,
    )


def list_problems(user_id: int | None = None) -> list[dict[str, Any]]:
    """列出所有可用题目的摘要。

    - 公开题目（is_public=True）对所有用户可见
    - 私有题目仅对创建者可见
    - user_id=None 时只返回公开题目
    """
    if not config.PROBLEMS_DIR.exists():
        return []
    result = []
    for d in sorted(config.PROBLEMS_DIR.iterdir()):
        if d.is_dir() and (d / "problem.json").exists():
            p = load_problem(d.name)
            if p:
                # Visibility check
                if not p.is_public and p.user_id != user_id:
                    continue
                result.append({
                    "id": p.id,
                    "title": p.title,
                    "difficulty": p.difficulty,
                    "tags": p.tags,
                    "user_id": p.user_id,
                    "is_public": p.is_public,
                    "description_preview": (p.description or "")[:120],
                    "created_at": p.created_at,
                })
    return result


def update_problem_meta(problem_id: str, **updates: Any) -> dict[str, Any] | None:
    """更新题目 problem.json 中的元数据（如公开状态）。返回更新后的元数据。"""
    base = _problem_base(problem_id)
    if base is None:
        return None
    meta_file = base / "problem.json"
    if not meta_file.exists():
        return None
    meta = json.loads(meta_file.read_text(encoding="utf-8"))
    meta.update(updates)
    _atomic_write_json(meta_file, meta)
    return meta


def delete_problem_files(problem_id: str) -> bool:
    """删除一道题目的整个目录（problem.json / hidden.json / adversarial.json 等）。"""
    base = _problem_base(problem_id)
    if base is None or not base.is_dir():
        return False
    shutil.rmtree(base)
    return True
