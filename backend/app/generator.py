"""LLM 驱动的自定义题目生成器。

用户用自然语言描述一个问题，LLM 生成完整的结构化题目（含公开/隐藏用例），
然后用 LLM 生成的 sample_solution 自验证所有用例的正确性。
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Any, AsyncGenerator

import httpx

from . import config
from .problems import Problem, TestCase, _atomic_write_json, is_valid_problem_id
from .sandbox import (
    BOX,
    MAX_OUTPUT_BYTES,
    RunResult,
    docker_available,
    force_remove_container,
    new_container_name,
    run_bounded,
    run_submission,
)

logger = logging.getLogger(__name__)

GENERATE_PROMPT = """你是一个编程题目设计专家。用户会用自然语言描述一个编程问题，你需要将其转化为结构化的编程题目。

⚠️ 重要：请直接输出 JSON，不要进行任何分析、推理或解释。不要在 JSON 前后添加任何文字。你的回复必须且只能是一个 JSON 对象。

要求：
1. 理解用户的描述，补全模糊的细节
2. 设计清晰的输入输出格式（使用 stdin/stdout）
3. 生成指定数量的公开用例和隐藏用例
4. 隐藏用例应覆盖边界条件、特殊输入、极端情况等
5. 提供一段正确的 Python 参考代码（sample_solution），使用标准 input()/print()
6. 提供 starter_code 模板（带注释提示，留 TODO 让用户填写核心逻辑）
7. 输出严格的 JSON 格式，不要包含其他内容

输出格式：
{
  "title": "题目标题",
  "description": "详细的题目描述，包含输入输出格式说明",
  "difficulty": "easy 或 medium 或 hard",
  "tags": ["tag1", "tag2"],
  "starter_code": "# 注释说明\\n# TODO: ...\\n",
  "sample_solution": "完整的正确 Python 代码",
  "public_cases": [
    {"case_id": "pub-1", "stdin": "输入", "expected": "期望输出"}
  ],
  "hidden_cases": [
    {"case_id": "hid-1", "stdin": "输入", "expected": "期望输出"}
  ]
}"""


async def generate_problem(
    description: str,
    public_count: int = 3,
    hidden_count: int = 3,
    difficulty: str = "auto",
    time_limit_ms: int = 3000,
    memory_limit_mb: int = 256,
    user_id: int | None = None,
    is_public: bool = True,
) -> AsyncGenerator[dict[str, Any], None]:
    """异步生成器：逐步生成题目并 yield 进度事件。

    Yields:
        {"phase": "...", "message": "...", ...}
    """
    if not config.LLM_API_KEY:
        yield {"phase": "error", "message": "❌ LLM API Key 未配置，无法生成题目"}
        return

    diff_hint = f"难度设为 {difficulty}" if difficulty != "auto" else "根据问题复杂度自行判断难度"

    user_prompt = f"""## 用户的问题描述
{description}

## 生成要求
- 公开用例数量：{public_count} 个
- 隐藏用例数量：{hidden_count} 个
- {diff_hint}
- 时间限制：{time_limit_ms}ms
- 内存限制：{memory_limit_mb}MB
- 所有用例使用 stdin/stdout 交互
- sample_solution 必须是完整可运行的 Python 代码，使用 input() 和 print()

请生成结构化题目。"""

    # Phase 1: 调用 LLM 生成题目
    yield {"phase": "generating", "message": "🤖 LLM 正在理解题意并生成题目..."}

    try:
        async with httpx.AsyncClient(timeout=config.LLM_TIMEOUT) as client:
            resp = await client.post(
                f"{config.LLM_BASE_URL}/chat/completions",
                headers={
                    "Authorization": f"Bearer {config.LLM_API_KEY}",
                    "Content-Type": "application/json",
                },
                json={
                    "model": config.LLM_MODEL,
                    "messages": [
                        {"role": "system", "content": GENERATE_PROMPT},
                        {"role": "user", "content": user_prompt},
                    ],
                    "temperature": 0.3,
                    "max_tokens": 16000,
                },
            )
            resp.raise_for_status()
            data = resp.json()
            choice = data["choices"][0]
            content = choice["message"].get("content") or ""
            finish_reason = choice.get("finish_reason", "")

            # Some models put reasoning in 'reasoning_content' and final answer in 'content'
            # If content is empty but reasoning_content exists, the model may have used all tokens on reasoning
            reasoning = choice["message"].get("reasoning_content") or ""
            logger.info(f"LLM 响应: finish_reason={finish_reason}, content_len={len(content)}, reasoning_len={len(reasoning)}, content_preview={content[:200]}")

            if not content and reasoning:
                logger.warning(f"LLM content 为空但有 reasoning_content ({len(reasoning)} chars)，可能 max_tokens 被思考耗尽")
                # Try to extract JSON from reasoning as last resort
                json_in_reasoning = re.search(r'\{[\s\S]*\}', reasoning)
                if json_in_reasoning:
                    candidate = json_in_reasoning.group(0).strip()
                    # Validate it looks like JSON (starts with { and has "title" key)
                    if candidate.startswith('{') and '"title"' in candidate:
                        content = candidate
                        logger.info(f"从 reasoning_content 中提取了 JSON ({len(content)} chars)")
                    else:
                        logger.warning(f"reasoning 中的 {{...}} 不是有效题目 JSON，跳过")

            if finish_reason == "length":
                logger.warning(f"LLM 输出被截断 (max_tokens)，尝试增大限制或修复 JSON")
    except Exception as e:
        logger.error(f"LLM 生成题目失败：{type(e).__name__}: {e}")
        yield {"phase": "error", "message": "❌ LLM 调用失败，请稍后重试"}
        return

    # 解析 JSON
    yield {"phase": "parsing", "message": "📋 解析生成的题目结构..."}

    try:
        content = (content or "").strip()
        if not content:
            yield {"phase": "error", "message": "❌ LLM 返回空内容"}
            return

        # Extract JSON from markdown code blocks
        import re as _re
        json_match = _re.search(r'```(?:json)?\s*\n?(.*?)```', content, _re.DOTALL)
        if json_match:
            content = json_match.group(1).strip()
        elif content.startswith("```"):
            lines = content.split("\n")
            content = "\n".join(lines[1:-1] if lines[-1].strip() == "```" else lines[1:])

        # Clean control characters that break JSON
        content = _re.sub(r'[\x00-\x08\x0b\x0c\x0e-\x1f]', '', content)

        # Try parsing; if truncated, attempt repair
        result = None
        try:
            result = json.loads(content)
        except json.JSONDecodeError as e:
            logger.warning(f"JSON 解析失败，尝试修复截断: {e}")
            logger.error(f"原始内容前1000字符：{content[:1000]}")
            repaired = _repair_truncated_json(content)
            if repaired:
                try:
                    result = json.loads(repaired)
                    logger.info("截断 JSON 修复成功")
                except json.JSONDecodeError as e2:
                    logger.error(f"修复后仍无法解析: {e2}\n原始内容前500字符：{content[:500]}")
                    yield {"phase": "error", "message": f"❌ LLM 输出格式错误，无法解析 JSON"}
                    return
            else:
                yield {"phase": "error", "message": f"❌ LLM 输出格式错误，无法解析 JSON"}
                return
    except Exception as e:
        logger.error(f"题目解析异常：{e}")
        yield {"phase": "error", "message": "❌ 题目解析失败，请重试"}
        return

    # 构建 Problem 对象
    slug = re.sub(r'[^a-z0-9]+', '-', str(result.get("title", "custom")).lower()).strip('-') or "custom"
    slug = slug[:50].rstrip('-') or "custom"
    # 确保 id 唯一（时间戳 + 随机后缀，并检查目录已存在）
    import secrets
    problem_id = f"{slug}-{int(time.time()) % 100000}"
    while not is_valid_problem_id(problem_id) or (config.PROBLEMS_DIR / problem_id).exists():
        problem_id = f"{slug}-{int(time.time()) % 100000}-{secrets.token_hex(2)}"

    def _norm_cases(raw_cases: Any, prefix: str) -> list[TestCase]:
        out: list[TestCase] = []
        if not isinstance(raw_cases, list):
            return out
        for i, c in enumerate(raw_cases):
            if not isinstance(c, dict) or "stdin" not in c or "expected" not in c:
                continue
            # LLM 输出不可信：限制单用例体积，避免超大用例拖慢/撑爆沙箱。
            out.append(TestCase(
                case_id=str(c.get("case_id") or f"{prefix}-{i+1}")[:80],
                stdin=str(c["stdin"])[:100_000],
                expected=str(c["expected"])[:100_000],
            ))
        return out[:20]

    public_cases = _norm_cases(result.get("public_cases", []), "pub")
    hidden_cases = _norm_cases(result.get("hidden_cases", []), "hid")
    if not public_cases:
        yield {"phase": "error", "message": "❌ 生成的题目缺少可用的公开用例，请重试"}
        return

    raw_diff = str(result.get("difficulty", "medium")).lower()
    difficulty = raw_diff if raw_diff in ("easy", "medium", "hard") else "medium"
    raw_tags = result.get("tags", ["custom"])
    tags = [str(t)[:30] for t in raw_tags][:10] if isinstance(raw_tags, list) else ["custom"]

    problem = Problem(
        id=problem_id,
        title=str(result.get("title") or "自定义题目")[:200],
        description=str(result.get("description") or description)[:20_000],
        difficulty=difficulty,
        time_limit_ms=time_limit_ms,
        memory_limit_mb=memory_limit_mb,
        starter_code=str(result.get("starter_code") or "# TODO: 实现你的解法\n")[:100_000],
        sample_solution=str(result.get("sample_solution") or "")[:100_000],
        public_cases=public_cases,
        hidden_cases=hidden_cases,
        tags=tags or ["custom"],
        user_id=user_id,
        is_public=is_public,
        created_at=time.time(),
    )

    yield {
        "phase": "generated",
        "message": f"✅ 题目「{problem.title}」已生成（{len(public_cases)} 公开 + {len(hidden_cases)} 隐藏用例）",
        "problem": problem.to_public_dict(include_solution=True),
    }

    # Phase 2: 自验证 — 用 sample_solution 跑所有用例
    if not problem.sample_solution:
        yield {"phase": "verify_skip", "message": "⚠️ 无参考代码，跳过自验证"}
        yield {"phase": "done", "message": "题目生成完成（未验证）", "problem": problem.to_public_dict(include_solution=True)}
        return

    yield {"phase": "verifying", "message": "🔍 正在用参考代码验证所有用例..."}

    if not await asyncio.to_thread(docker_available):
        yield {"phase": "error", "message": "❌ Docker 沙箱不可用，无法验证生成的题目，请稍后重试"}
        return

    all_cases = public_cases + hidden_cases
    verify_results = []
    failed = 0

    with tempfile.TemporaryDirectory(prefix="judgebox_gen_") as tmpdir:
        workdir = Path(tmpdir)
        (workdir / "main.py").write_text(problem.sample_solution, encoding="utf-8")

        for case in all_cases:
            container_name = new_container_name("verify")
            cmd = [
                "docker", "run", "--rm", "-i", "--name", container_name,
                "--network", "none", "--read-only",
                "--tmpfs", "/tmp:rw,size=16m,exec,mode=1777",
                "--user", "65534:65534",
                "--cap-drop", "ALL",
                "--security-opt", "no-new-privileges",
                "--memory", f"{memory_limit_mb}m",
                "--memory-swap", f"{memory_limit_mb}m",
                "--pids-limit", str(config.SANDBOX_PIDS),
                "--cpus", str(config.SANDBOX_CPUS),
                "-v", f"{workdir.resolve()}:{BOX}:ro",
                "-w", "/tmp",
                config.SANDBOX_IMAGE,
                "python", "-I", f"{BOX}/main.py",
            ]
            try:
                rc, out_text, err_text, timed_out, overflow = await asyncio.to_thread(
                    run_bounded, cmd, case.stdin, time_limit_ms / 1000 + 5, MAX_OUTPUT_BYTES
                )
                if timed_out:
                    raise subprocess.TimeoutExpired(cmd, time_limit_ms / 1000 + 5)
                if overflow:
                    raise RuntimeError("程序输出超过限制")
                actual = out_text.strip()
                expected = case.expected.strip()
                passed = rc == 0 and actual == expected
                if not passed:
                    failed += 1
                verify_results.append({
                    "case_id": case.case_id,
                    "passed": passed,
                    "actual": actual[:200],
                    "expected": expected[:200],
                })
            except subprocess.TimeoutExpired:
                failed += 1
                verify_results.append({"case_id": case.case_id, "passed": False, "actual": "(timeout)", "expected": case.expected[:200]})
            except Exception as e:
                failed += 1
                verify_results.append({"case_id": case.case_id, "passed": False, "actual": str(e)[:200], "expected": case.expected[:200]})
            finally:
                await asyncio.to_thread(force_remove_container, container_name)

    total = len(all_cases)
    passed_count = total - failed

    if failed > 0:
        # 尝试修复：让 LLM 修正失败的用例
        yield {
            "phase": "fixing",
            "message": f"⚠️ {failed}/{total} 个用例验证失败，正在尝试修复...",
            "failed_cases": [r for r in verify_results if not r["passed"]],
        }

        fix_success = await _try_fix_cases(problem, verify_results, time_limit_ms, memory_limit_mb)
        if fix_success:
            yield {"phase": "fixed", "message": "🔧 部分用例已修复"}
        else:
            yield {"phase": "fix_failed", "message": f"⚠️ 修复未完成，{failed} 个用例可能不准确"}
    else:
        yield {"phase": "verified", "message": f"✅ 全部 {total} 个用例验证通过"}

    # Save generated problem to problems directory so judge pipeline can load it
    _save_generated_problem(problem)

    public_problem = problem.to_public_dict(include_solution=True)
    if problem.user_id is not None:
        from .auth import get_user_by_id
        creator = get_user_by_id(problem.user_id)
        public_problem["creator_username"] = creator["username"] if creator else None
    yield {
        "phase": "done",
        "message": f"🎉 题目「{problem.title}」生成完成！",
        "problem": public_problem,
        "verify": {"total": total, "passed": passed_count, "failed": failed},
    }


def _save_generated_problem(problem: Problem) -> None:
    """将生成的题目保存到 problems/<id>/ 目录，使其可被 judge pipeline 加载。"""
    if not is_valid_problem_id(problem.id):
        raise ValueError(f"非法题目 ID：{problem.id!r}")
    base = config.PROBLEMS_DIR / problem.id
    base.mkdir(parents=True, exist_ok=True)

    # problem.json (public info + public cases)
    meta = {
        "id": problem.id,
        "title": problem.title,
        "description": problem.description,
        "difficulty": problem.difficulty,
        "time_limit_ms": problem.time_limit_ms,
        "memory_limit_mb": problem.memory_limit_mb,
        "starter_code": problem.starter_code,
        "sample_solution": problem.sample_solution,
        "public_cases": [
            {"case_id": c.case_id, "stdin": c.stdin, "expected": c.expected}
            for c in problem.public_cases
        ],
        "tags": problem.tags,
        "adversarial_seed": [],
        "user_id": problem.user_id,
        "is_public": problem.is_public,
        "created_at": problem.created_at or time.time(),
    }
    _atomic_write_json(base / "problem.json", meta)

    # hidden.json
    if problem.hidden_cases:
        hidden = {
            "cases": [
                {"case_id": c.case_id, "stdin": c.stdin, "expected": c.expected}
                for c in problem.hidden_cases
            ]
        }
        _atomic_write_json(base / "hidden.json", hidden)

    logger.info(f"已保存生成的题目到 {base}")


async def _try_fix_cases(
    problem: Problem,
    verify_results: list[dict],
    time_limit_ms: int,
    memory_limit_mb: int,
) -> bool:
    """让 LLM 修正验证失败的用例的 expected 值。"""
    if not config.LLM_API_KEY:
        return False

    failed = [r for r in verify_results if not r["passed"]]
    if not failed:
        return True

    fix_prompt = f"""以下测试用例的期望输出与实际输出不一致。请判断是参考代码有bug还是期望输出有误，
并给出修正后的期望输出。

## 题目
{problem.title}
{problem.description}

## 参考代码
```python
{problem.sample_solution}
```

## 失败的用例
{json.dumps(failed, ensure_ascii=False, indent=2)}

请输出 JSON 格式：
{{
  "fixes": [
    {{"case_id": "xxx", "fixed_expected": "修正后的期望输出", "reason": "修正原因"}}
  ]
}}"""

    try:
        async with httpx.AsyncClient(timeout=config.LLM_TIMEOUT) as client:
            resp = await client.post(
                f"{config.LLM_BASE_URL}/chat/completions",
                headers={
                    "Authorization": f"Bearer {config.LLM_API_KEY}",
                    "Content-Type": "application/json",
                },
                json={
                    "model": config.LLM_MODEL,
                    "messages": [
                        {"role": "system", "content": "你是测试用例修复专家。输出严格 JSON。"},
                        {"role": "user", "content": fix_prompt},
                    ],
                    "temperature": 0.2,
                    "max_tokens": 2000,
                },
            )
            resp.raise_for_status()
            data = resp.json()
            content = (data["choices"][0]["message"]["content"] or "").strip()
            if not content:
                logger.warning("修复 LLM 返回空内容")
                return False
            # Extract JSON from markdown code blocks
            json_match = re.search(r'```(?:json)?\s*\n?(.*?)```', content, re.DOTALL)
            if json_match:
                content = json_match.group(1).strip()
            elif content.startswith("```"):
                lines = content.split("\n")
                content = "\n".join(lines[1:-1] if lines[-1].strip() == "```" else lines[1:])
            content = re.sub(r'[\x00-\x08\x0b\x0c\x0e-\x1f]', '', content)
            try:
                result = json.loads(content)
            except json.JSONDecodeError:
                repaired = _repair_truncated_json(content)
                if repaired:
                    try:
                        result = json.loads(repaired)
                    except json.JSONDecodeError:
                        logger.error("修复 JSON 仍无法解析")
                        return False
                else:
                    return False

            fixes = {f["case_id"]: f["fixed_expected"] for f in result.get("fixes", [])}

            # 更新 problem 的用例
            fixed_count = 0
            for case in problem.public_cases + problem.hidden_cases:
                if case.case_id in fixes:
                    case.expected = str(fixes[case.case_id])
                    fixed_count += 1

            logger.info(f"修复了 {fixed_count}/{len(failed)} 个用例")
            return fixed_count > 0

    except Exception as e:
        logger.error(f"用例修复失败：{e}")
        return False


def _repair_truncated_json(s: str) -> str | None:
    """尝试修复被截断的 JSON：关闭未匹配的括号和引号。"""
    stack = []
    in_string = False
    escape = False
    last_good = 0

    for i, ch in enumerate(s):
        if escape:
            escape = False
            continue
        if ch == '\\' and in_string:
            escape = True
            continue
        if ch == '"' and not escape:
            in_string = not in_string
            continue
        if in_string:
            continue
        if ch in '{[':
            stack.append(ch)
        elif ch == '}' and stack and stack[-1] == '{':
            stack.pop()
            last_good = i + 1
        elif ch == ']' and stack and stack[-1] == '[':
            stack.pop()
            last_good = i + 1

    if not stack:
        return s

    truncated = s[:last_good] if last_good > 0 else s
    for bracket in reversed(stack):
        truncated += ']' if bracket == '[' else '}'

    return truncated
