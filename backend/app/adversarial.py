"""LLM 驱动的对抗用例生成器。

核心思路：用大模型对学生代码做变异分析，生成能"打穿"表面正确但逻辑有缺陷的代码的测试用例。
这是 JudgeBox 区别于普通 OJ 的核心卖点——不仅判对错，还能探测代码的鲁棒性边界。

工作流程：
  1. 拿到学生代码 + 题目描述 + 已有用例
  2. 让 LLM 分析代码的潜在弱点（边界、特殊输入、整数溢出等）
  3. LLM 输出一批变异测试用例（带 mutation_note 解释为什么这样变异）
  4. 这些用例和隐藏用例一起参与评分，权重 W_ADVERSARIAL = 0.30
"""

from __future__ import annotations

import json
import logging
from typing import Any

import httpx

from . import config
from .problems import Problem, TestCase

logger = logging.getLogger(__name__)

SYSTEM_PROMPT = """⚠️ 重要：请直接输出 JSON，不要进行任何分析、推理或解释。不要在 JSON 前后添加任何文字。你的回复必须且只能是一个 JSON 对象。

你是一个代码评测专家。你的任务是分析学生的 Python 代码，找出潜在的逻辑漏洞，
并生成能够暴露这些漏洞的对抗性测试用例。

要求：
1. 仔细阅读题目描述和学生代码
2. 识别代码中可能的边界条件错误、类型假设错误、特殊情况遗漏等
3. 生成 3-5 个对抗性测试用例，每个用例都要说明它针对什么弱点
4. 输出严格的 JSON 格式，不要包含其他内容

输出格式：
{
  "analysis": "对代码弱点的简要分析",
  "cases": [
    {
      "case_id": "adv-N",
      "stdin": "输入数据",
      "expected": "期望输出",
      "mutation_note": "这个用例针对的具体弱点"
    }
  ]
}"""


async def generate_adversarial_cases(
    problem: Problem,
    student_code: str,
) -> list[TestCase]:
    """调用 LLM 为学生代码生成对抗性测试用例。

    如果 LLM 不可用或调用失败，返回空列表（降级为只用公开+隐藏用例评分）。
    """
    if not config.LLM_API_KEY:
        logger.warning("LLM API Key 未配置，跳过对抗用例生成")
        return []

    user_prompt = f"""## 题目
标题：{problem.title}
难度：{problem.difficulty}
描述：{problem.description}

## 已有公开用例
{json.dumps([{"stdin": c.stdin, "expected": c.expected} for c in problem.public_cases], ensure_ascii=False)}

## 学生代码
```python
{student_code}
```

请分析这段代码的潜在弱点，并生成对抗性测试用例。"""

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
                    "temperature": 0.4,
                    "max_tokens": 8000,
                },
            )
            resp.raise_for_status()
            data = resp.json()
            content = data["choices"][0]["message"]["content"]

            # Fallback: if content is empty but reasoning_content exists (reasoning models like qwen4)
            if not content or not content.strip():
                reasoning = data["choices"][0]["message"].get("reasoning_content", "")
                if reasoning and reasoning.strip():
                    logger.info(f"LLM content 为空但有 reasoning_content ({len(reasoning)} chars)，尝试从 reasoning 提取 JSON")
                    import re as _re
                    json_match = _re.search(r'\{[\s\S]*\}', reasoning)
                    if json_match:
                        content = json_match.group(0)
                        logger.info(f"从 reasoning_content 中提取到 JSON ({len(content)} chars)")
                    else:
                        logger.warning("reasoning 中未找到有效 JSON")

            # Also check finish_reason for truncation
            finish_reason = data["choices"][0].get("finish_reason", "")
            if finish_reason == "length":
                logger.warning(f"LLM 输出被截断 (finish_reason=length), content_len={len(content or '')}")

        # 提取 JSON（LLM 可能在 JSON 外面包了 markdown code block）
        content = content.strip()
        if not content:
            logger.warning("LLM 返回空内容")
            return []

        # Try to extract JSON from markdown code blocks
        import re
        json_match = re.search(r'```(?:json)?\s*\n?(.*?)```', content, re.DOTALL)
        if json_match:
            content = json_match.group(1).strip()
        elif content.startswith("```"):
            lines = content.split("\n")
            content = "\n".join(lines[1:-1] if lines[-1].strip() == "```" else lines[1:])

        # Clean control characters that break JSON (keep \n \t \r inside strings)
        # Replace literal newlines inside JSON string values with \\n
        content = re.sub(r'[\x00-\x08\x0b\x0c\x0e-\x1f]', '', content)

        # Try parsing; if truncated, attempt repair
        result = None
        try:
            result = json.loads(content)
        except json.JSONDecodeError as e:
            logger.warning(f"JSON 解析失败，尝试修复截断: {e}")
            logger.debug(f"原始内容 (前1000字符): {content[:1000]}")
            # Try to fix truncated JSON by closing open brackets/braces
            repaired = _repair_truncated_json(content)
            if repaired:
                try:
                    result = json.loads(repaired)
                    logger.info("截断 JSON 修复成功")
                except json.JSONDecodeError as e2:
                    logger.error(f"修复后仍无法解析: {e2}")
                    logger.error(f"修复内容 (前1000字符): {repaired[:1000]}")
                    return []
            else:
                return []

        if not result or not isinstance(result, dict):
            logger.error("LLM 响应不是有效的 JSON 对象")
            return []

        raw_cases = result.get("cases", [])
        if not isinstance(raw_cases, list):
            raw_cases = []
        cases = []
        seen_ids: set[str] = set()
        for i, c in enumerate(raw_cases[:10]):
            if not isinstance(c, dict):
                continue
            try:
                # LLM 输出不可信：限制数量与单用例体积，避免超大用例拖慢/撑爆沙箱。
                cid = str(c.get("case_id") or f"adv-{i+1}")[:80]
                if cid in seen_ids:
                    cid = f"adv-{i+1}-{len(seen_ids)}"
                seen_ids.add(cid)
                cases.append(TestCase(
                    case_id=cid,
                    stdin=str(c.get("stdin", ""))[:100_000],
                    expected=str(c.get("expected", ""))[:100_000],
                    mutation_note=str(c.get("mutation_note", ""))[:500],
                ))
            except (KeyError, TypeError) as e:
                logger.warning(f"跳过无效用例 {i}: {e}")
        logger.info(f"生成了 {len(cases)} 个对抗用例，分析：{result.get('analysis', '')[:100]}")
        return cases

    except httpx.HTTPStatusError as e:
        logger.error(f"LLM API 返回错误：{e.response.status_code} {e.response.text[:200]}")
        return []
    except Exception as e:
        logger.error(f"对抗用例生成异常：{e}")
        return []


def _repair_truncated_json(s: str) -> str | None:
    """尝试修复被截断的 JSON：关闭未匹配的括号和引号。"""
    # Remove trailing partial string after last complete value
    # Find the last complete key-value pair or array element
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
        return s  # Already valid somehow

    # Truncate to last good position and close remaining brackets
    truncated = s[:last_good] if last_good > 0 else s
    # Close in reverse order
    for bracket in reversed(stack):
        truncated += ']' if bracket == '[' else '}'

    return truncated


def compute_score(
    public_passed: int, public_total: int,
    hidden_passed: int, hidden_total: int,
    adversarial_passed: int, adversarial_total: int,
) -> dict[str, Any]:
    """按权重计算综合得分。

    每类用例的通过率 × 对应权重，三类加总得到 0-100 分。
    如果某类用例为空（比如没有对抗用例），该权重重新分配给其他类。
    """
    weights = {}
    total_weight = 0.0

    if public_total > 0:
        weights["public"] = config.W_PUBLIC
        total_weight += config.W_PUBLIC
    if hidden_total > 0:
        weights["hidden"] = config.W_HIDDEN
        total_weight += config.W_HIDDEN
    if adversarial_total > 0:
        weights["adversarial"] = config.W_ADVERSARIAL
        total_weight += config.W_ADVERSARIAL

    if total_weight == 0:
        return {"score": 0, "breakdown": {}, "note": "无用例"}

    # 归一化权重
    breakdown = {}
    score = 0.0

    if "public" in weights:
        rate = public_passed / public_total
        w = weights["public"] / total_weight
        breakdown["public"] = {"passed": public_passed, "total": public_total, "rate": round(rate, 4), "weight": round(w, 4)}
        score += rate * w

    if "hidden" in weights:
        rate = hidden_passed / hidden_total
        w = weights["hidden"] / total_weight
        breakdown["hidden"] = {"passed": hidden_passed, "total": hidden_total, "rate": round(rate, 4), "weight": round(w, 4)}
        score += rate * w

    if "adversarial" in weights:
        rate = adversarial_passed / adversarial_total
        w = weights["adversarial"] / total_weight
        breakdown["adversarial"] = {"passed": adversarial_passed, "total": adversarial_total, "rate": round(rate, 4), "weight": round(w, 4)}
        score += rate * w

    return {
        "score": round(score * 100, 1),
        "breakdown": breakdown,
    }
