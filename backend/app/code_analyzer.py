"""代码质量分析模块。

提供两种分析模式：
1. analyze_code() — 异步调用 LLM，对学生代码做深度审查（复杂度、风格、问题、建议）
2. analyze_code_static() — 同步静态分析，不依赖 LLM，用正则和 AST 做基础启发式检查

返回统一的 dict 结构，方便前端展示和评分系统集成。
"""

from __future__ import annotations

import ast
import json
import logging
import re
from typing import Any

import httpx

from . import config

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# LLM System Prompt
# ---------------------------------------------------------------------------

SYSTEM_PROMPT = """你是一位专注于 Python 算法竞赛代码的代码审查专家。
请分析学生的代码，并严格返回一个 JSON 对象，字段如下：

{
  "complexity": "估计的时间/空间复杂度字符串，例如 O(n log n) / O(n)",
  "style_score": <0-100 的整数>,
  "issues": [
    {
      "type": "bug" | "performance" | "style" | "security",
      "severity": "low" | "medium" | "high",
      "line": <行号整数或 null>,
      "message": "<问题描述>"
    }
  ],
  "suggestions": ["<改进建议>", ...],
  "comparison_note": "<与最优解法的简要对比>"
}

规则：
- 用简体中文书写所有说明性文字（message、suggestions、comparison_note），但 type 和 severity 字段必须使用上面给出的英文枚举值。
- 简洁而准确，重点给出可执行的改进建议。
- 对算法竞赛而言，正确性和效率最重要。
- style_score：100 表示清晰、Pythonic、结构良好；0 表示难以阅读。
- issues：列出所有真实存在的问题，不要编造问题。
- 行号从 1 开始；如果问题跨多行或属于结构性问题，使用 null。
- suggestions：给出 2-5 条具体改进建议。
- comparison_note：用一句话对比当前做法与最优解法。
- 只输出合法的 JSON，不要使用 Markdown 代码块，也不要在 JSON 之外添加任何文字。"""


# ---------------------------------------------------------------------------
# Async LLM-powered analysis
# ---------------------------------------------------------------------------

async def analyze_code(
    code: str,
    problem_title: str,
    problem_description: str,
) -> dict[str, Any]:
    """Call the LLM to perform a deep code-quality analysis.

    Returns a dict with keys: complexity, style_score, issues, suggestions,
    comparison_note.  On failure (LLM unavailable, parse error, etc.) falls
    back to ``analyze_code_static`` so the caller always gets a result.
    """
    if not config.LLM_API_KEY:
        logger.warning("LLM API Key 未配置，降级为静态分析")
        return analyze_code_static(code)

    user_prompt = f"""## 题目
标题：{problem_title}
描述：{problem_description}

## 学生代码
```python
{code}
```

请用简体中文分析这段代码，并按要求的 JSON 格式返回审查结果。"""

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
                        {"role": "system", "content": SYSTEM_PROMPT},
                        {"role": "user", "content": user_prompt},
                    ],
                    "temperature": 0.3,
                    "max_tokens": 4000,
                },
            )
            resp.raise_for_status()
            data = resp.json()
            content = data["choices"][0]["message"]["content"]

        # --- JSON extraction & repair (same logic as adversarial.py) ---
        content = content.strip()
        if not content:
            logger.warning("LLM 返回空内容，降级为静态分析")
            return analyze_code_static(code)

        # Strip markdown code fences
        json_match = re.search(r'```(?:json)?\s*\n?(.*?)```', content, re.DOTALL)
        if json_match:
            content = json_match.group(1).strip()
        elif content.startswith("```"):
            lines = content.split("\n")
            content = "\n".join(lines[1:-1] if lines[-1].strip() == "```" else lines[1:])

        # Remove control characters that break JSON parsing
        content = re.sub(r'[\x00-\x08\x0b\x0c\x0e-\x1f]', '', content)

        # Parse, with truncated-JSON repair fallback
        result = None
        try:
            result = json.loads(content)
        except json.JSONDecodeError as e:
            logger.warning(f"JSON 解析失败，尝试修复截断: {e}")
            repaired = _repair_truncated_json(content)
            if repaired:
                try:
                    result = json.loads(repaired)
                    logger.info("截断 JSON 修复成功")
                except json.JSONDecodeError as e2:
                    logger.error(f"修复后仍无法解析: {e2}")
                    return analyze_code_static(code)
            else:
                return analyze_code_static(code)

        if not result or not isinstance(result, dict):
            logger.error("LLM 响应不是有效的 JSON 对象，降级为静态分析")
            return analyze_code_static(code)

        # Validate & normalise the response
        return _normalise_llm_result(result)

    except httpx.HTTPStatusError as e:
        logger.error(f"LLM API 返回错误：{e.response.status_code} {e.response.text[:200]}")
        return analyze_code_static(code)
    except Exception as e:
        logger.error(f"代码分析异常：{e}")
        return analyze_code_static(code)


# ---------------------------------------------------------------------------
# Sync static-analysis fallback
# ---------------------------------------------------------------------------

def analyze_code_static(code: str) -> dict[str, Any]:
    """Basic heuristic analysis without LLM.

    Uses regex + AST to count structural elements and flag common
    anti-patterns.  Returns the same dict schema as ``analyze_code``.
    """
    issues: list[dict[str, Any]] = []
    suggestions: list[str] = []

    lines = code.splitlines()
    num_lines = len(lines)

    # ---- AST-based metrics ----
    num_functions = 0
    max_depth = 0
    loop_count = 0
    nested_loop_depth = 0

    try:
        tree = ast.parse(code)
        for node in ast.walk(tree):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                num_functions += 1
            if isinstance(node, (ast.For, ast.While)):
                loop_count += 1
        max_depth = _max_nesting_depth(tree)
        nested_loop_depth = _max_nested_loops(tree)
    except SyntaxError as e:
        issues.append({
            "type": "bug",
            "severity": "high",
            "line": e.lineno,
            "message": f"语法错误：{e.msg}",
        })

    # ---- Regex-based pattern detection ----
    for i, line in enumerate(lines, start=1):
        stripped = line.strip()

        # while True without visible break/return in next few lines
        if re.match(r'^while\s+True\s*:', stripped):
            # Look ahead up to 10 lines for break/return
            block_has_exit = False
            indent = len(line) - len(line.lstrip())
            for j in range(i, min(i + 10, num_lines)):
                next_line = lines[j].strip()
                next_indent = len(lines[j]) - len(lines[j].lstrip())
                if next_indent <= indent and next_line and not next_line.startswith('#'):
                    break  # left the while block
                if re.match(r'^(break|return)\b', next_line):
                    block_has_exit = True
                    break
            if not block_has_exit:
                issues.append({
                    "type": "bug",
                    "severity": "high",
                    "line": i,
                    "message": "`while True` 循环中未见 break/return，可能造成死循环",
                })

        # Bare except
        if re.match(r'^except\s*:', stripped):
            issues.append({
                "type": "style",
                "severity": "medium",
                "line": i,
                "message": "裸 `except:` 会捕获包括 SystemExit/KeyboardInterrupt 在内的所有异常，请指明具体异常类型",
            })

        # eval / exec usage
        if re.search(r'\beval\s*\(', stripped) or re.search(r'\bexec\s*\(', stripped):
            issues.append({
                "type": "security",
                "severity": "high",
                "line": i,
                "message": "使用 eval()/exec() 存在安全风险，在算法题中通常没有必要",
            })

    # ---- Rough complexity estimate ----
    complexity = _estimate_complexity(nested_loop_depth, loop_count)

    # ---- Style score heuristic ----
    style_score = _compute_style_score(num_lines, num_functions, issues)

    # ---- Suggestions ----
    if nested_loop_depth >= 3:
        suggestions.append("建议将内层循环提取为辅助函数，降低嵌套深度")
    if num_functions == 0 and num_lines > 30:
        suggestions.append("建议把冗长的单段代码拆分为更小的函数，提高可读性")
    if any(iss["type"] == "security" for iss in issues):
        suggestions.append("建议用更安全的方式替代 eval()/exec()，例如 ast.literal_eval")
    if not suggestions:
        suggestions.append("代码整体较合理，可以为复杂逻辑补充注释")

    return {
        "complexity": complexity,
        "style_score": style_score,
        "issues": issues,
        "suggestions": suggestions,
        "comparison_note": "当前仅进行了静态启发式分析，启用 LLM 可获得更深入的审查。",
    }


# ---------------------------------------------------------------------------
# Internal helpers
# ---------------------------------------------------------------------------

def _normalise_llm_result(raw: dict[str, Any]) -> dict[str, Any]:
    """Validate and clamp LLM output to the expected schema."""
    valid_types = {"bug", "performance", "style", "security"}
    valid_severities = {"low", "medium", "high"}

    issues = []
    for item in raw.get("issues", []):
        if not isinstance(item, dict):
            continue
        issues.append({
            "type": item.get("type", "style") if item.get("type") in valid_types else "style",
            "severity": item.get("severity", "low") if item.get("severity") in valid_severities else "low",
            "line": item.get("line"),  # int or None
            "message": str(item.get("message", "")),
        })

    style_score = raw.get("style_score", 50)
    try:
        style_score = max(0, min(100, int(style_score)))
    except (TypeError, ValueError):
        style_score = 50

    return {
        "complexity": str(raw.get("complexity", "unknown")),
        "style_score": style_score,
        "issues": issues,
        "suggestions": [str(s) for s in raw.get("suggestions", [])],
        "comparison_note": str(raw.get("comparison_note", "")),
    }


def _repair_truncated_json(s: str) -> str | None:
    """Attempt to fix truncated JSON by closing unmatched brackets/quotes.

    Identical algorithm to the one in adversarial.py.
    """
    stack: list[str] = []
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
        return s  # Already valid

    truncated = s[:last_good] if last_good > 0 else s
    for bracket in reversed(stack):
        truncated += ']' if bracket == '[' else '}'
    return truncated


def _max_nesting_depth(tree: ast.AST) -> int:
    """Return the maximum nesting depth of compound statements."""
    def _walk(node: ast.AST, depth: int) -> int:
        best = depth
        for child in ast.iter_child_nodes(node):
            if isinstance(child, (ast.If, ast.For, ast.While, ast.With,
                                  ast.Try, ast.FunctionDef, ast.AsyncFunctionDef)):
                best = max(best, _walk(child, depth + 1))
            else:
                best = max(best, _walk(child, depth))
        return best
    return _walk(tree, 0)


def _max_nested_loops(tree: ast.AST) -> int:
    """Return the maximum depth of nested loops."""
    def _walk(node: ast.AST, depth: int) -> int:
        best = depth
        for child in ast.iter_child_nodes(node):
            if isinstance(child, (ast.For, ast.While)):
                best = max(best, _walk(child, depth + 1))
            else:
                best = max(best, _walk(child, depth))
        return best
    return _walk(tree, 0)


def _estimate_complexity(nested_loop_depth: int, loop_count: int) -> str:
    """Rough complexity guess based on loop nesting."""
    if nested_loop_depth >= 3:
        return "O(n³) / O(n²)"
    if nested_loop_depth == 2:
        return "O(n²) / O(n)"
    if loop_count > 0:
        return "O(n) / O(n)"
    return "O(1) / O(1)"


def _compute_style_score(
    num_lines: int,
    num_functions: int,
    issues: list[dict[str, Any]],
) -> int:
    """Heuristic style score 0-100."""
    score = 80  # Start optimistic

    # Penalise for issues
    for iss in issues:
        sev = iss.get("severity", "low")
        if sev == "high":
            score -= 15
        elif sev == "medium":
            score -= 8
        else:
            score -= 3

    # Bonus for modular code
    if num_functions >= 2:
        score += 10
    elif num_functions == 0 and num_lines > 50:
        score -= 10

    # Penalise very long files
    if num_lines > 200:
        score -= 10

    return max(0, min(100, score))
