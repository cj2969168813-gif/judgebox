"""API 路由。

端点设计：
  GET  /api/problems              列出所有题目
  GET  /api/problems/{id}         获取题目详情（含公开用例）
  POST /api/judge                 提交代码并评测（HTTP）
  WS   /api/ws/judge              提交代码并评测（WebSocket 实时进度）
  GET  /api/submissions           查询提交历史
  GET  /api/leaderboard/{id}      排行榜
  GET  /api/health                健康检查
"""

from __future__ import annotations

import asyncio
import json
import logging
import subprocess
import tempfile
from pathlib import Path
from typing import Any, AsyncGenerator

from fastapi import APIRouter, HTTPException, WebSocket, WebSocketDisconnect, Request, Query
from pydantic import BaseModel, Field

from . import config
from .adversarial import compute_score, generate_adversarial_cases
from .auth import extract_user_from_request, login_user, register_user, get_user_by_id, user_from_token
from .concurrency import BusyError, generate_slots, judge_slots, run_slots
from .database import (
    add_problem_comment,
    delete_comments_for_problem,
    delete_problem_comment,
    get_comment,
    get_follow_counts,
    get_follower_ids,
    get_following_ids,
    get_following_solutions,
    get_following_user_ids,
    get_user_public_solutions,
    get_problem_comments,
    get_public_solutions,
    delete_submissions_for_problem,
    get_leaderboard,
    get_submissions,
    get_submitted_problem_ids,
    get_user_stats,
    get_usernames_map,
    is_following,
    save_submission,
    set_submission_public,
    toggle_follow,
    toggle_solution_like,
)
from .generator import generate_problem
from .problems import (
    Problem,
    delete_problem_files,
    load_problem,
    list_problems,
    update_problem_meta,
)
from .sandbox import (
    BOX,
    CASE_OUTPUT_LIMIT,
    MAX_OUTPUT_BYTES,
    RunResult,
    SandboxError,
    compile_check,
    docker_available,
    force_remove_container,
    new_container_name,
    run_bounded,
    run_submission,
)
from .ratelimit import client_ip_from, rate_allowed

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api")


# ---- Request / Response Models ----

class SubmitRequest(BaseModel):
    problem_id: str = Field(..., description="题目 ID")
    code: str = Field(..., max_length=100_000, description="学生代码")
    language: str = Field("python", description="编程语言: python/cpp/java/javascript")
    use_adversarial: bool = Field(True, description="是否启用 LLM 对抗用例生成")
    use_analysis: bool = Field(True, description="是否启用代码质量分析")


class AuthRequest(BaseModel):
    username: str = Field(..., min_length=2, max_length=50)
    password: str = Field(..., min_length=1, max_length=128)


class RegisterRequest(AuthRequest):
    password: str = Field(..., min_length=8, max_length=128)


class GenerateRequest(BaseModel):
    description: str = Field(..., max_length=20_000, description="用户的问题描述（自然语言）")
    public_count: int = Field(3, ge=1, le=10, description="公开用例数量")
    hidden_count: int = Field(3, ge=1, le=10, description="隐藏用例数量")
    difficulty: str = Field("auto", description="难度：easy/medium/hard/auto")
    time_limit_ms: int = Field(3000, ge=500, le=30000, description="时间限制(ms)")
    memory_limit_mb: int = Field(256, ge=64, le=1024, description="内存限制(MB)")
    is_public: bool = Field(True, description="是否公开此题目")


class ProblemUpdateRequest(BaseModel):
    is_public: bool = Field(..., description="是否公开此题目")


class CaseDetail(BaseModel):
    case_id: str
    verdict: str
    time_ms: int
    stdin: str
    expected: str
    actual: str
    stderr: str = ""
    mutation_note: str = ""
    round: int = 0
    strategy: str = ""


class JudgeResponse(BaseModel):
    verdict: str
    score: float
    breakdown: dict[str, Any]
    total_ms: int
    public_cases: list[CaseDetail]
    hidden_cases: list[CaseDetail]
    adversarial_cases: list[CaseDetail]
    compile_error: str = ""
    sandbox_error: str = ""
    adversarial_analysis: str = ""
    code_analysis: dict[str, Any] | None = None
    submission_id: int | None = None


class VisibilityRequest(BaseModel):
    is_public: bool = Field(..., description="是否公开此提交的代码作为题解")


class CommentRequest(BaseModel):
    content: str = Field(..., min_length=1, max_length=2000)


# ---- Progress event types ----
# phase: "compile" | "sandbox_start" | "running" | "adversarial_gen" | "scoring" | "done" | "error"
# Each event is a dict with at least {"phase": ..., "message": ...}


async def judge_pipeline(req: SubmitRequest, user_id: int | None = None) -> AsyncGenerator[dict, None]:
    """评测流水线：yield 进度事件，最后一个事件的 phase="done" 且包含完整结果。

    供 HTTP 和 WebSocket 端点共用。
    """
    _current_user_id = user_id
    # 1. 加载题目
    problem = load_problem(req.problem_id)
    if not problem:
        yield {"phase": "error", "message": f"题目 '{req.problem_id}' 不存在"}
        return
    if not problem.is_public and problem.user_id != _current_user_id:
        yield {"phase": "error", "message": f"题目 '{req.problem_id}' 不存在"}
        return

    yield {"phase": "init", "message": f"已加载题目「{problem.title}」",
           "detail": {"difficulty": problem.difficulty, "tags": problem.tags}}

    # 0. 沙箱可用性预检：Docker 未启动时直接给出明确提示，避免把环境问题误报成用户代码 RE
    if not docker_available():
        msg = "Docker 沙箱不可用：无法连接 Docker 守护进程，请启动 Docker Desktop 后重试。"
        err_result = JudgeResponse(
            verdict="SE", score=0, breakdown={}, total_ms=0,
            public_cases=[], hidden_cases=[], adversarial_cases=[],
            sandbox_error=msg,
        )
        yield {"phase": "error", "message": msg}
        yield {"phase": "done", "message": "沙箱不可用", "result": err_result.model_dump()}
        return

    # 2. 语法预检（仅 Python）
    lang = req.language or "python"
    if lang == "python":
        yield {"phase": "compile", "message": "语法检查中..."}
        ce = compile_check(req.code, Path(tempfile.gettempdir()))
        if ce:
            result = JudgeResponse(
                verdict="CE", score=0, breakdown={}, total_ms=0,
                public_cases=[], hidden_cases=[], adversarial_cases=[],
                compile_error=ce,
            )
            sub_id = _try_save_failed_submission(req, result, user_id, {"compile_error": ce})
            yield {"phase": "saved", "message": f"💾 提交记录已保存 (#{sub_id})" if sub_id else "⚠️ 提交记录保存失败",
                   "submission_id": sub_id}
            yield {"phase": "done", "message": "编译错误", "result": result.model_dump(),
                   "submission_id": sub_id}
            return
        yield {"phase": "compile", "message": "语法检查通过 ✓"}
    else:
        yield {"phase": "compile", "message": f"跳过 Python 语法检查（{lang}）"}

    # 3. 准备三类用例
    all_public = [{"case_id": c.case_id, "stdin": c.stdin, "expected": c.expected}
                  for c in problem.public_cases]
    all_hidden = [{"case_id": c.case_id, "stdin": c.stdin, "expected": c.expected}
                  for c in problem.hidden_cases]

    adv_cases_dicts = [{"case_id": c.case_id, "stdin": c.stdin, "expected": c.expected}
                       for c in problem.adversarial_cases]
    adv_notes = {c.case_id: c.mutation_note for c in problem.adversarial_cases}
    adversarial_analysis = ""
    llm_adv_ids: set[str] = set()

    yield {"phase": "prepare", "message": f"已准备 {len(all_public)} 个公开用例、{len(all_hidden)} 个隐藏用例"}

    # 4. LLM 对抗用例生成
    if req.use_adversarial and config.LLM_API_KEY:
        yield {"phase": "adversarial_gen", "message": "🤖 LLM 正在分析代码弱点..."}
        try:
            llm_cases = await generate_adversarial_cases(problem, req.code)
            # LLM 返回的 case_id 不可信：避开与公开/隐藏/已有对抗用例重名，
            # 否则结果分类会按 case_id 把用例算到错误类别里。
            reserved_ids = (
                {c["case_id"] for c in all_public}
                | {c["case_id"] for c in all_hidden}
                | set(adv_notes)
            )
            for c in llm_cases:
                cid = c.case_id
                suffix = 1
                while cid in reserved_ids:
                    cid = f"{c.case_id}-llm-{suffix}" if suffix > 1 else f"{c.case_id}-llm"
                    suffix += 1
                reserved_ids.add(cid)
                adv_cases_dicts.append({"case_id": cid, "stdin": c.stdin, "expected": c.expected})
                adv_notes[cid] = c.mutation_note
                llm_adv_ids.add(cid)
            if llm_cases:
                adversarial_analysis = f"LLM 生成了 {len(llm_cases)} 个对抗用例"
                yield {"phase": "adversarial_gen", "message": f"🤖 生成了 {len(llm_cases)} 个对抗用例",
                       "detail": {"notes": [c.mutation_note for c in llm_cases]}}
            else:
                yield {"phase": "adversarial_gen", "message": "🤖 LLM 未生成额外对抗用例"}
        except Exception as e:
            logger.error(f"对抗用例生成失败：{e}")
            yield {"phase": "adversarial_gen", "message": "⚠️ 对抗用例生成失败，本次评测仅使用公开与隐藏用例"}
    elif req.use_adversarial and not config.LLM_API_KEY:
        yield {"phase": "adversarial_gen", "message": "⏭️ LLM 未配置，使用预置对抗种子"}

    total_adv = len(adv_cases_dicts)
    yield {"phase": "prepare", "message": f"共 {total_adv} 个对抗用例就绪"}

    # 5. 沙箱执行（支持多语言）
    all_cases = all_public + all_hidden + adv_cases_dicts
    if not all_cases:
        yield {"phase": "error", "message": "该题目没有任何测试用例"}
        return

    lang = req.language or "python"
    total_cases = len(all_cases)
    lang_label = {"python": "Python", "cpp": "C++", "java": "Java", "javascript": "JavaScript"}.get(lang, lang)
    case_timeout = max(0.5, problem.time_limit_ms / 1000.0)
    memory_limit = f"{problem.memory_limit_mb}m"
    # 总预算：至少覆盖每个用例各自的限时（外加容器/进程启动余量），并设上限防失控
    total_timeout = max(
        config.SANDBOX_TOTAL_TIMEOUT,
        min(300.0, (total_cases + 1) * (case_timeout + 4.0)),
    )
    yield {"phase": "sandbox_start", "message": f"🐳 启动 Docker 沙箱（{lang_label}，{total_cases} 个用例）...",
           "detail": {"language": lang, "memory": memory_limit,
                      "timeout": problem.time_limit_ms,
                      "total_timeout": total_timeout}}

    with tempfile.TemporaryDirectory(prefix="judgebox_") as tmpdir:
        workdir = Path(tmpdir)
        try:
            yield {"phase": "running", "message": f"⚙️ {lang_label} 沙箱执行中...",
                   "detail": {"total_cases": total_cases, "language": lang}}

            if lang == "python":
                result: RunResult = await asyncio.to_thread(
                    run_submission, req.code, all_cases, workdir,
                    timeout=total_timeout, case_timeout=case_timeout,
                    memory_limit=memory_limit,
                )
            else:
                from .multi_lang import run_multi_lang_submission
                result: RunResult = await run_multi_lang_submission(
                    req.code, lang, all_cases, workdir,
                    timeout=total_timeout, case_timeout=case_timeout,
                    memory_limit=memory_limit,
                )

            yield {"phase": "running", "message": f"✅ 沙箱执行完成（{result.total_ms}ms）",
                   "detail": {"total_ms": result.total_ms}}
        except Exception as e:
            logger.error(f"沙箱执行异常：{e}")
            err_result = JudgeResponse(
                verdict="SE", score=0, breakdown={}, total_ms=0,
                public_cases=[], hidden_cases=[], adversarial_cases=[],
                sandbox_error=str(e),
            )
            sub_id = _try_save_failed_submission(req, err_result, user_id, {"sandbox_error": str(e)})
            yield {"phase": "done", "message": "沙箱错误", "result": err_result.model_dump(),
                   "submission_id": sub_id}
            return

    # 6. 分类结果
    pub_ids = {c["case_id"] for c in all_public}
    hid_ids = {c["case_id"] for c in all_hidden}

    def to_detail(c) -> CaseDetail:
        note = adv_notes.get(c.case_id, "")
        is_llm = c.case_id in llm_adv_ids
        return CaseDetail(
            case_id=c.case_id, verdict=c.verdict, time_ms=c.time_ms,
            stdin=c.stdin, expected=c.expected, actual=c.actual,
            stderr=c.stderr, mutation_note=note,
            round=1 if is_llm else 0,
            strategy="llm_adversarial" if is_llm else "seed",
        )

    pub_results = [to_detail(c) for c in result.cases if c.case_id in pub_ids]
    hid_results = [to_detail(c) for c in result.cases if c.case_id in hid_ids]
    adv_results = [to_detail(c) for c in result.cases
                   if c.case_id not in pub_ids and c.case_id not in hid_ids]

    # 逐类推送结果
    pub_passed = sum(1 for c in pub_results if c.verdict == "AC")
    yield {"phase": "results", "category": "public",
           "message": f"公开用例：{pub_passed}/{len(pub_results)} 通过",
           "detail": {"passed": pub_passed, "total": len(pub_results)}}

    hid_passed = sum(1 for c in hid_results if c.verdict == "AC")
    yield {"phase": "results", "category": "hidden",
           "message": f"隐藏用例：{hid_passed}/{len(hid_results)} 通过",
           "detail": {"passed": hid_passed, "total": len(hid_results)}}

    adv_passed = sum(1 for c in adv_results if c.verdict == "AC")
    yield {"phase": "results", "category": "adversarial",
           "message": f"对抗用例：{adv_passed}/{len(adv_results)} 通过",
           "detail": {"passed": adv_passed, "total": len(adv_results)}}

    # 7. 计分
    yield {"phase": "scoring", "message": "计算综合得分..."}
    score_data = compute_score(
        pub_passed, len(pub_results),
        hid_passed, len(hid_results),
        adv_passed, len(adv_results),
    )

    # 8. 代码质量分析
    code_analysis_result = None
    if req.use_analysis and config.LLM_API_KEY:
        yield {"phase": "analysis", "message": "📊 正在分析代码质量..."}
        try:
            from .code_analyzer import analyze_code
            code_analysis_result = await analyze_code(
                req.code, problem.title, problem.description
            )
            yield {"phase": "analysis", "message": f"📊 代码分析完成：复杂度 {code_analysis_result.get('complexity', '?')}，风格分 {code_analysis_result.get('style_score', '?')}"}
        except Exception as e:
            logger.error(f"代码分析失败：{e}")
            yield {"phase": "analysis", "message": "⚠️ 代码分析暂时不可用，已跳过（不影响判题结果）"}
    elif req.use_analysis:
        # Fallback to static analysis without LLM
        try:
            from .code_analyzer import analyze_code_static
            code_analysis_result = analyze_code_static(req.code)
            yield {"phase": "analysis", "message": "📊 静态代码分析完成（LLM 未配置）"}
        except Exception as e:
            logger.error(f"静态分析失败：{e}")

    response = JudgeResponse(
        verdict=result.verdict,
        score=score_data["score"],
        breakdown=score_data["breakdown"],
        total_ms=result.total_ms,
        public_cases=pub_results,
        hidden_cases=hid_results,
        adversarial_cases=adv_results,
        compile_error=result.compile_error,
        adversarial_analysis=adversarial_analysis,
        code_analysis=code_analysis_result,
    )

    # 8. 持久化
    try:
        sub_id = save_submission(
            problem_id=req.problem_id,
            code=req.code,
            verdict=response.verdict,
            score=response.score,
            total_ms=response.total_ms,
            breakdown=response.breakdown,
            detail={
                "public": [c.model_dump() for c in pub_results],
                "hidden": [c.model_dump() for c in hid_results],
                "adversarial": [c.model_dump() for c in adv_results],
                "compile_error": response.compile_error or "",
                "sandbox_error": "",
                "adversarial_analysis": response.adversarial_analysis or "",
                "code_analysis": response.code_analysis,
            },
            use_adversarial=req.use_adversarial,
            user_id=_current_user_id,
            language=req.language or "python",
        )
        yield {"phase": "saved", "message": f"💾 提交记录已保存 (#{sub_id})", "submission_id": sub_id}
        response.submission_id = sub_id
    except Exception as e:
        logger.error(f"保存提交记录失败：{e}")
        sub_id = None

    # 最终结果
    yield {"phase": "done", "message": f"评测完成：{response.verdict} | 得分 {response.score}",
           "result": response.model_dump(), "submission_id": sub_id}


def _try_save_failed_submission(req: SubmitRequest, result: JudgeResponse,
                                user_id: int | None, extra_detail: dict) -> int | None:
    """保存编译错误 / 沙箱错误等早期失败，方便用户之后在「我的提交」里看到。"""
    try:
        return save_submission(
            problem_id=req.problem_id,
            code=req.code,
            verdict=result.verdict,
            score=result.score,
            total_ms=result.total_ms,
            breakdown=result.breakdown,
            detail=extra_detail,
            use_adversarial=req.use_adversarial,
            user_id=user_id,
            language=req.language or "python",
        )
    except Exception as e:
        logger.error(f"保存失败提交记录出错：{e}")
        return None


# ---- Auth Endpoints ----

@router.post("/register")
async def register(req: RegisterRequest):
    """注册新用户。"""
    try:
        result = register_user(req.username, req.password)
        return {"ok": True, **result}
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.post("/login")
async def login(req: AuthRequest):
    """用户登录。"""
    try:
        result = login_user(req.username, req.password)
        return {"ok": True, **result}
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.get("/me")
async def get_me(request: Request):
    """获取当前登录用户信息。"""
    user = extract_user_from_request(dict(request.headers))
    if not user:
        raise HTTPException(status_code=401, detail="未登录或令牌已过期")
    info = get_user_by_id(user["user_id"])
    if not info:
        raise HTTPException(status_code=401, detail="用户不存在")
    return info


# ---- Problem Endpoints ----

@router.get("/health")
async def health():
    return {
        "status": "ok",
        "docker": docker_available(),
        "llm_configured": bool(config.LLM_API_KEY),
    }


@router.get("/problems")
async def get_problems(request: Request):
    user = extract_user_from_request(dict(request.headers))
    uid = user["user_id"] if user else None
    items = list_problems(user_id=uid)
    names = get_usernames_map([p.get("user_id") for p in items])
    for p in items:
        p["creator_username"] = names.get(p.get("user_id"))
    return {"problems": items}


@router.get("/problems/{problem_id}")
async def get_problem(problem_id: str, request: Request):
    p = load_problem(problem_id)
    if not p:
        raise HTTPException(status_code=404, detail=f"题目 '{problem_id}' 不存在")
    user = extract_user_from_request(dict(request.headers))
    uid = user["user_id"] if user else None
    # 私有题目仅创建者可见；对其他人按“不存在”处理，避免泄露私有题存在性。
    if not p.is_public and p.user_id != uid:
        raise HTTPException(status_code=404, detail=f"题目 '{problem_id}' 不存在")
    # 参考答案一律不随详情下发：内置题（无出题人）和别人的公开题都要求先提交一次
    # 才能通过 /reference 解锁，只有出题人本人能直接看到自己的答案。
    # has_reference 仍然下发，前端据此决定是否展示「参考答案」入口。
    include_solution = uid is not None and p.user_id is not None and p.user_id == uid
    data = p.to_public_dict(include_solution=include_solution)
    if p.user_id is not None:
        creator = get_user_by_id(p.user_id)
        data["creator_username"] = creator["username"] if creator else None
    else:
        data["creator_username"] = None
    return data


@router.get("/problems/{problem_id}/reference")
async def get_reference_solution(problem_id: str, request: Request):
    """获取标准答案（参考代码）。

    - 出题人本人：直接可见。
    - 其他所有题（含系统内置题）：必须先提交过该题一次（无论对错，代表认真
      尝试过），「做不出来」时即可解锁标准答案。
    - 私有题：仅出题人可见，其他人 404。
    """
    p = load_problem(problem_id)
    if not p:
        raise HTTPException(status_code=404, detail=f"题目 '{problem_id}' 不存在")
    user = extract_user_from_request(dict(request.headers))
    uid = user["user_id"] if user else None
    if not p.is_public and p.user_id != uid:
        raise HTTPException(status_code=404, detail=f"题目 '{problem_id}' 不存在")
    if not p.sample_solution:
        raise HTTPException(status_code=404, detail="这道题暂时没有标准答案")
    if uid is None:
        raise HTTPException(status_code=401, detail="请先登录后查看标准答案")
    if p.user_id is not None and p.user_id == uid:
        return {"problem_id": p.id, "solution": p.sample_solution, "language": "python"}
    if p.id not in get_submitted_problem_ids(uid):
        raise HTTPException(
            status_code=403,
            detail="先尝试提交一次代码（无论对错），即可解锁本题的标准答案",
        )
    return {"problem_id": p.id, "solution": p.sample_solution, "language": "python"}


@router.patch("/problems/{problem_id}")
async def patch_problem(problem_id: str, req: ProblemUpdateRequest, request: Request):
    """修改题目元数据（目前仅支持公开/私有）。仅创建者可操作。"""
    p = load_problem(problem_id)
    if not p:
        raise HTTPException(status_code=404, detail=f"题目 '{problem_id}' 不存在")
    user = extract_user_from_request(dict(request.headers))
    if not user:
        raise HTTPException(status_code=401, detail="请先登录")
    if p.user_id is None or p.user_id != user["user_id"]:
        raise HTTPException(status_code=403, detail="只有出题人可以修改该题目")
    meta = update_problem_meta(problem_id, is_public=req.is_public)
    if meta is None:
        raise HTTPException(status_code=404, detail=f"题目 '{problem_id}' 不存在")
    return {"ok": True, "id": problem_id, "is_public": bool(meta.get("is_public", True))}


@router.delete("/problems/{problem_id}")
async def delete_problem(problem_id: str, request: Request):
    """删除题目（含用例文件与相关提交记录）。仅创建者可操作。"""
    p = load_problem(problem_id)
    if not p:
        raise HTTPException(status_code=404, detail=f"题目 '{problem_id}' 不存在")
    user = extract_user_from_request(dict(request.headers))
    if not user:
        raise HTTPException(status_code=401, detail="请先登录")
    if p.user_id is None or p.user_id != user["user_id"]:
        raise HTTPException(status_code=403, detail="只有出题人可以删除该题目")
    delete_submissions_for_problem(problem_id)
    delete_comments_for_problem(problem_id)
    delete_problem_files(problem_id)
    return {"ok": True, "id": problem_id}


def _visible_problem(problem_id: str, uid: int | None):
    """返回用户可见的题目，否则抛 404（对私有题不暴露存在性）。"""
    p = load_problem(problem_id)
    if not p or (not p.is_public and p.user_id != uid):
        raise HTTPException(status_code=404, detail=f"题目 '{problem_id}' 不存在")
    return p


@router.patch("/submissions/{submission_id}/visibility")
async def set_submission_visibility(submission_id: int, req: VisibilityRequest, request: Request):
    """把自己的 AC 提交设为公开题解或转回私有。"""
    user = extract_user_from_request(dict(request.headers))
    if not user:
        raise HTTPException(status_code=401, detail="请先登录")
    from .database import get_db
    with get_db() as conn:
        row = conn.execute("SELECT * FROM submissions WHERE id = ?", (submission_id,)).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail=f"提交记录 #{submission_id} 不存在")
    if row["user_id"] != user["user_id"]:
        raise HTTPException(status_code=403, detail="只能公开自己的提交")
    if req.is_public and row["verdict"] != "AC":
        raise HTTPException(status_code=400, detail="只有通过（AC）的提交才能公开为共享题解")
    set_submission_public(submission_id, req.is_public)
    return {"ok": True, "id": submission_id, "is_public": req.is_public}


@router.get("/problems/{problem_id}/solutions")
async def list_solutions(problem_id: str, request: Request):
    """获取某题公开的 AC 题解。"""
    user = extract_user_from_request(dict(request.headers))
    uid = user["user_id"] if user else None
    _visible_problem(problem_id, uid)
    return {"problem_id": problem_id, "solutions": get_public_solutions(problem_id, uid)}


@router.post("/solutions/{submission_id}/like")
async def like_solution(submission_id: int, request: Request):
    """点赞 / 取消点赞一个公开题解。"""
    user = extract_user_from_request(dict(request.headers))
    if not user:
        raise HTTPException(status_code=401, detail="请先登录后点赞")
    from .database import get_db
    with get_db() as conn:
        row = conn.execute("SELECT * FROM submissions WHERE id = ?", (submission_id,)).fetchone()
    if not row or not row["is_public"] or row["verdict"] != "AC":
        raise HTTPException(status_code=404, detail=f"题解 #{submission_id} 不存在")
    _visible_problem(row["problem_id"], user["user_id"])
    return toggle_solution_like(submission_id, user["user_id"])


@router.get("/problems/{problem_id}/comments")
async def list_comments(problem_id: str, request: Request):
    """获取题目的讨论区留言。"""
    user = extract_user_from_request(dict(request.headers))
    uid = user["user_id"] if user else None
    _visible_problem(problem_id, uid)
    return {"problem_id": problem_id, "comments": get_problem_comments(problem_id)}


@router.post("/problems/{problem_id}/comments")
async def create_comment(problem_id: str, req: CommentRequest, request: Request):
    """发表一条题目评论。"""
    user = extract_user_from_request(dict(request.headers))
    if not user:
        raise HTTPException(status_code=401, detail="请先登录后评论")
    _visible_problem(problem_id, user["user_id"])
    content = req.content.strip()
    if not content:
        raise HTTPException(status_code=400, detail="评论内容不能为空")
    return {"ok": True, "comment": add_problem_comment(problem_id, user["user_id"], content)}


@router.delete("/comments/{comment_id}")
async def remove_comment(comment_id: int, request: Request):
    """删除评论：评论作者或题目创建者可删除。"""
    user = extract_user_from_request(dict(request.headers))
    if not user:
        raise HTTPException(status_code=401, detail="请先登录")
    c = get_comment(comment_id)
    if not c:
        raise HTTPException(status_code=404, detail="评论不存在")
    p = load_problem(c["problem_id"])
    if c["user_id"] != user["user_id"] and not (p and p.user_id == user["user_id"]):
        raise HTTPException(status_code=403, detail="没有权限删除这条评论")
    delete_problem_comment(comment_id)
    return {"ok": True, "id": comment_id}


@router.post("/judge", response_model=JudgeResponse)
async def judge(req: SubmitRequest, request: Request):
    """HTTP 评测端点（兼容不支持 WebSocket 的客户端）。"""
    user = extract_user_from_request(dict(request.headers))
    uid = user["user_id"] if user else None
    final_result = None
    error_message = None
    client = _ws_or_http_client(request)
    hold_key = f"u:{uid}" if uid is not None else f"ip:{client}"
    try:
        async with judge_slots.hold(hold_key, message="当前已有一个评测在进行，请等待完成后再提交"):
            async for event in judge_pipeline(req, user_id=uid):
                if event["phase"] == "done" and "result" in event:
                    final_result = event["result"]
                elif event["phase"] == "error":
                    error_message = event["message"]
    except BusyError as e:
        raise HTTPException(status_code=429, detail=str(e), headers={"Retry-After": "5"})

    if final_result is None:
        raise HTTPException(status_code=400, detail=error_message or "评测流水线未产生结果")
    return JudgeResponse(**final_result)


def _ws_or_http_client(request: Request) -> str:
    return client_ip_from(request.client.host if request.client else None, request.headers)


# WebSocket 心跳间隔（秒）：长任务（LLM 生成/分析）期间保持连接不被反向代理切断。
WS_HEARTBEAT_SECONDS = 15.0
WS_RECEIVE_TIMEOUT_SECONDS = 30.0


async def _stream_events(ws: WebSocket, agen: AsyncGenerator[dict, None], *,
                         stop_phases: tuple[str, ...] = ("done",)) -> None:
    """把事件流逐条推给 WebSocket；等待事件期间定时发送 {"type":"ping"} 心跳。

    不能用 asyncio.wait_for(it.__anext__(), ...): 超时会取消 __anext__ 并在
    异步生成器内部注入 CancelledError，导致 LLM 耗时超过心跳间隔时生成器被
    终止、连接在 ping 后以 1000 关闭。这里把 __anext__ 保留为独立 Task，
    超时只发心跳，不取消仍在等待的事件。
    """
    it = agen.__aiter__()
    pending: asyncio.Future | None = None
    try:
        while True:
            if pending is None:
                pending = asyncio.ensure_future(it.__anext__())
            done, _ = await asyncio.wait({pending}, timeout=WS_HEARTBEAT_SECONDS)
            if not done:
                await ws.send_json({"type": "ping"})
                continue
            try:
                event = pending.result()
            except StopAsyncIteration:
                return
            pending = None
            await ws.send_json(event)
            if event.get("phase") in stop_phases:
                return
    finally:
        if pending is not None and not pending.done():
            pending.cancel()
            try:
                await pending
            except (asyncio.CancelledError, StopAsyncIteration, Exception):
                pass
        aclose = getattr(agen, "aclose", None)
        if aclose is not None:
            try:
                await aclose()
            except Exception:
                pass


@router.websocket("/ws/judge")
async def ws_judge(ws: WebSocket):
    """WebSocket 评测端点：客户端发送 SubmitRequest JSON，服务端流式推送进度事件。"""
    await ws.accept()
    client = client_ip_from(ws.client.host if ws.client else None, ws.headers)
    try:
        if not rate_allowed(f"ws:{client}", config.RATE_LIMIT_WS_PER_WINDOW):
            await ws.send_json({"phase": "error", "message": "请求过于频繁，请稍后再试"})
            await ws.close(code=1013)
            return
        raw = await asyncio.wait_for(ws.receive_text(), timeout=WS_RECEIVE_TIMEOUT_SECONDS)
        data = json.loads(raw)
        if not isinstance(data, dict):
            raise ValueError("请求格式必须为 JSON 对象")
        # Extract user_id from token if present
        uid = None
        token = data.pop("token", None)
        if token:
            payload = user_from_token(token)
            if payload:
                uid = payload.get("user_id")
        req = SubmitRequest(**data)

        # 未登录用户按 IP 限制并发；已登录用户按账号限制。
        hold_key = f"u:{uid}" if uid is not None else f"ip:{client}"
        try:
            async with judge_slots.hold(hold_key, message="当前已有一个评测在进行，请等待完成后再提交"):
                # Keep going after an intermediate error event so the final
                # "done" payload (with the sandbox_error result) still reaches the client.
                await _stream_events(ws, judge_pipeline(req, user_id=uid), stop_phases=("done",))
        except BusyError as e:
            await ws.send_json({"phase": "error", "message": str(e)})
            await ws.close(code=1013)
            return

    except WebSocketDisconnect:
        logger.info("WebSocket 客户端断开连接")
    except asyncio.TimeoutError:
        try:
            await ws.send_json({"phase": "error", "message": "连接超时：未在 30 秒内收到提交数据"})
            await ws.close(code=1008)
        except Exception:
            pass
    except json.JSONDecodeError:
        await ws.send_json({"phase": "error", "message": "无效的 JSON 请求"})
    except Exception as e:
        logger.exception(f"WebSocket 评测异常：{e}")
        try:
            await ws.send_json({"phase": "error", "message": "评测失败，请稍后重试"})
        except Exception:
            pass
    finally:
        try:
            await ws.close()
        except Exception:
            pass


class RunRequest(BaseModel):
    code: str = Field(..., max_length=100_000, description="源代码")
    stdin: str = Field("", max_length=200_000, description="自定义 stdin 输入")
    language: str = Field("python", description="编程语言: python/cpp/java/javascript")


@router.post("/run")
async def run_code(req: RunRequest, request: Request):
    """自由评测：在沙箱中运行任意代码，返回 stdout/stderr。"""
    import time as _time
    from .multi_lang import get_lang_config, _docker_base_args, _expand_cmd
    if not docker_available():
        return {"stdout": "", "stderr": "Docker 沙箱不可用：无法连接 Docker 守护进程，请启动 Docker Desktop 后重试。",
                "exit_code": -1, "time_ms": 0}
    lang = req.language or "python"
    try:
        cfg = get_lang_config(lang)
    except ValueError as e:
        return {"stdout": "", "stderr": str(e), "exit_code": -1, "time_ms": 0}
    user = extract_user_from_request(dict(request.headers))
    uid = user["user_id"] if user else None
    client = _ws_or_http_client(request)
    hold_key = f"u:{uid}" if uid is not None else f"ip:{client}"
    try:
        async with run_slots.hold(hold_key, message="当前已有一个运行任务在进行，请等待完成后再试"):
            return await _run_in_sandbox(req, lang, cfg, _time)
    except BusyError as e:
        raise HTTPException(status_code=429, detail=str(e), headers={"Retry-After": "5"})


async def _run_in_sandbox(req: RunRequest, lang: str, cfg: dict, time_mod):
    from .multi_lang import _docker_base_args, _expand_cmd
    with tempfile.TemporaryDirectory(prefix="judgebox_free_") as tmpdir:
        workdir = Path(tmpdir)
        src_filename = "Main.java" if lang == "java" else f"main{cfg['ext']}"
        (workdir / src_filename).write_text(req.code, encoding="utf-8")
        run_name = new_container_name("free")
        if "compile_cmd" in cfg:
            # Compile and run in the same container so /tmp output survives.
            shell = " && ".join(
                " ".join(_expand_cmd(c, "/box"))
                for c in (cfg["compile_cmd"], cfg["run_cmd"])
            )
            cmd = _docker_base_args(workdir, cfg["image"], name=run_name) + ["sh", "-c", shell]
        else:
            cmd = _docker_base_args(workdir, cfg["image"], name=run_name) + _expand_cmd(cfg["run_cmd"], "/box")
        t0 = time_mod.time()
        try:
            # subprocess.run 会阻塞事件循环，放到线程里执行，避免自由评测卡住其他请求。
            rc, out_text, err_text, timed_out, overflow = await asyncio.to_thread(
                run_bounded, cmd, req.stdin, config.RUN_TIMEOUT_SECONDS, MAX_OUTPUT_BYTES
            )
            elapsed = int((time_mod.time() - t0) * 1000)
            if timed_out:
                return {"stdout": "", "stderr": "运行超时", "exit_code": -1, "time_ms": elapsed}
            if overflow:
                return {"stdout": out_text[:CASE_OUTPUT_LIMIT], "stderr": "程序输出超过限制，运行已终止",
                        "exit_code": -1, "time_ms": elapsed}
            return {
                "stdout": out_text[:CASE_OUTPUT_LIMIT],
                "stderr": err_text[:CASE_OUTPUT_LIMIT],
                "exit_code": rc,
                "time_ms": elapsed,
            }
        except Exception as e:
            return {"stdout": "", "stderr": str(e), "exit_code": -1, "time_ms": 0}
        finally:
            await asyncio.to_thread(force_remove_container, run_name)


@router.get("/submissions")
async def list_submissions(request: Request, problem_id: str | None = None, user_id: int | None = None, limit: int = Query(50, ge=1, le=200)):
    """查询当前登录用户的提交历史。"""
    auth_user = extract_user_from_request(dict(request.headers))
    if not auth_user:
        raise HTTPException(status_code=401, detail="请先登录后查看提交记录")
    # A user may only list their own submissions.
    if user_id is not None and user_id != auth_user["user_id"]:
        raise HTTPException(status_code=403, detail="无权查看其他用户的提交记录")
    user_id = auth_user["user_id"]

    rows = get_submissions(problem_id=problem_id, user_id=user_id, limit=limit)
    for r in rows:
        r["code_preview"] = r.pop("code", "")[:100]
        r.pop("detail", None)
    return {"submissions": rows}


@router.get("/submissions/submitted-problems")
async def list_submitted_problems(request: Request):
    """当前用户实际提交过的题目（去重，按最近提交排序）。用于「我的提交」侧栏。"""
    auth_user = extract_user_from_request(dict(request.headers))
    if not auth_user:
        return {"problem_ids": []}
    return {"problem_ids": get_submitted_problem_ids(auth_user["user_id"])}


@router.get("/submissions/{submission_id}")
async def get_submission_detail(submission_id: int, request: Request):
    """获取单次提交的完整详情（含所有用例结果和代码分析）。"""
    from .database import get_db
    auth_user = extract_user_from_request(dict(request.headers))
    with get_db() as conn:
        row = conn.execute("SELECT * FROM submissions WHERE id = ?", (submission_id,)).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail=f"提交记录 #{submission_id} 不存在")
    row = dict(row)
    owner_id = row.get("user_id")
    # 提交详情仅本人可见；没有归属信息的历史记录同样不对外开放。
    if not auth_user or owner_id is None or auth_user["user_id"] != owner_id:
        raise HTTPException(status_code=403, detail="无权查看该提交记录")
    try:
        row["breakdown"] = json.loads(row["breakdown"] or "{}")
    except (ValueError, TypeError):
        row["breakdown"] = {}
    try:
        row["detail"] = json.loads(row["detail"] or "{}")
    except (ValueError, TypeError):
        row["detail"] = {}
    row["code_preview"] = row["code"][:200]
    return row


@router.get("/leaderboard/{problem_id}")
async def leaderboard(problem_id: str, request: Request, limit: int = Query(10, ge=1, le=100)):
    """获取某题的排行榜：每人一条最佳成绩，附用户名。"""
    p = load_problem(problem_id)
    if not p:
        raise HTTPException(status_code=404, detail=f"题目 '{problem_id}' 不存在")
    user = extract_user_from_request(dict(request.headers))
    uid = user["user_id"] if user else None
    if not p.is_public and p.user_id != uid:
        raise HTTPException(status_code=404, detail=f"题目 '{problem_id}' 不存在")
    return {"problem_id": problem_id, "entries": get_leaderboard(problem_id, limit)}


@router.get("/users/{user_id}")
async def get_user_profile(user_id: int, request: Request):
    """公开用户主页：基础信息、提交统计、公开的原创题目、关注关系与公开题解。"""
    info = get_user_by_id(user_id)
    if not info:
        raise HTTPException(status_code=404, detail="用户不存在")
    viewer = extract_user_from_request(dict(request.headers))
    viewer_id = viewer["user_id"] if viewer else None
    # 只统计访客可见的题目下的提交（公开题 + 访客自己的私有题）
    visible_ids = {p["id"] for p in list_problems(user_id=viewer_id)}
    stats = get_user_stats(user_id, visible_ids)
    counts = get_follow_counts(user_id)
    created = [
        {
            "id": p["id"],
            "title": p["title"],
            "difficulty": p["difficulty"],
            "tags": p["tags"],
            "created_at": p.get("created_at"),
        }
        for p in list_problems(user_id=None)
        if p.get("user_id") == user_id and p.get("is_public")
    ]
    solutions = []
    for s in get_user_public_solutions(user_id):
        p = load_problem(s["problem_id"])
        # 只展示访客有权限看到的题目下的题解
        if not p or (not p.is_public and p.user_id != viewer_id):
            continue
        s["problem_title"] = p.title
        solutions.append(s)
    return {
        "id": info["id"],
        "username": info["username"],
        "created_at": info.get("created_at"),
        "stats": stats,
        "followers": counts["followers"],
        "following": counts["following"],
        "is_following": is_following(viewer_id, user_id),
        "solutions": solutions,
        "problems": created,
    }


def _follow_user_list(user_ids: list[int], viewer_id: int | None) -> list[dict]:
    """把用户 ID 列表转成带用户名与关注关系的列表。"""
    if not user_ids:
        return []
    names = get_usernames_map(user_ids)
    viewer_following = set(get_following_user_ids(viewer_id)) if viewer_id is not None else set()
    return [
        {
            "id": uid,
            "username": names.get(uid) or f"用户{uid}",
            "is_following": uid in viewer_following,
            "is_self": viewer_id == uid,
        }
        for uid in user_ids
    ]


@router.get("/users/{user_id}/followers")
async def get_user_followers(user_id: int, request: Request):
    """某用户的粉丝列表。"""
    if not get_user_by_id(user_id):
        raise HTTPException(status_code=404, detail="用户不存在")
    viewer = extract_user_from_request(dict(request.headers))
    viewer_id = viewer["user_id"] if viewer else None
    return {"user_id": user_id, "users": _follow_user_list(get_follower_ids(user_id), viewer_id)}


@router.get("/users/{user_id}/following")
async def get_user_following(user_id: int, request: Request):
    """某用户关注的用户列表。"""
    if not get_user_by_id(user_id):
        raise HTTPException(status_code=404, detail="用户不存在")
    viewer = extract_user_from_request(dict(request.headers))
    viewer_id = viewer["user_id"] if viewer else None
    return {"user_id": user_id, "users": _follow_user_list(get_following_ids(user_id), viewer_id)}


@router.post("/users/{user_id}/follow")
async def follow_user(user_id: int, request: Request):
    """关注 / 取消关注某用户（切换）。"""
    user = extract_user_from_request(dict(request.headers))
    if not user:
        raise HTTPException(status_code=401, detail="请先登录后关注")
    if user["user_id"] == user_id:
        raise HTTPException(status_code=400, detail="不能关注自己")
    if not get_user_by_id(user_id):
        raise HTTPException(status_code=404, detail="用户不存在")
    result = toggle_follow(user["user_id"], user_id)
    return {"ok": True, "user_id": user_id, **result}


@router.get("/feed")
async def feed(request: Request, limit: int = Query(30, ge=1, le=100)):
    """关注动态：被关注用户公开的 AC 题解 + 新发布的公开题目，按时间倒序。"""
    user = extract_user_from_request(dict(request.headers))
    if not user:
        raise HTTPException(status_code=401, detail="请先登录查看动态")
    following_ids = get_following_user_ids(user["user_id"])
    items = get_following_solutions(user["user_id"], limit)
    for it in items:
        p = load_problem(it["problem_id"])
        if not p or (not p.is_public and p.user_id != user["user_id"]):
            it["problem_title"] = it["problem_id"]
            it["hidden"] = True
        else:
            it["problem_title"] = p.title
            it["hidden"] = False
    # 只返回访客有权看到的题解，私有题下的公开题解不进入动态。
    items = [it for it in items if not it["hidden"]]
    # 被关注用户新发布的公开题目（仅有 created_at 的新题参与排序）
    follow_set = set(following_ids)
    problems_out = []
    all_problems = list_problems(user_id=None)
    names = get_usernames_map([p.get("user_id") for p in all_problems])
    for p in all_problems:
        if p.get("user_id") not in follow_set or not p.get("is_public"):
            continue
        full = load_problem(p["id"])
        if not full:
            continue
        problems_out.append({
            "id": full.id,
            "title": full.title,
            "difficulty": full.difficulty,
            "tags": full.tags,
            "user_id": full.user_id,
            "username": names.get(full.user_id),
            "created_at": full.created_at or 0,
        })
    problems_out.sort(key=lambda x: x["created_at"] or 0, reverse=True)
    suggestions = _follow_suggestions(user["user_id"], follow_set, all_problems, names)
    return {
        "following_count": len(following_ids),
        "following_ids": following_ids,
        "items": items,
        "problems": problems_out[:10],
        "suggestions": suggestions,
    }


def _follow_suggestions(uid: int, follow_set: set, all_problems: list, names: dict) -> list[dict]:
    """推荐关注：创建过公开题目、尚未关注的其他用户（按公开题目数排序）。"""
    counts: dict[int, int] = {}
    for p in all_problems:
        if not p.get("is_public"):
            continue
        owner = p.get("user_id")
        if owner is None or owner == uid or owner in follow_set:
            continue
        counts[owner] = counts.get(owner, 0) + 1
    return [
        {"id": owner, "username": names.get(owner) or f"用户{owner}", "public_problems": cnt}
        for owner, cnt in sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))[:5]
    ]


@router.get("/following")
async def my_following(request: Request):
    """当前用户关注列表 + 推荐关注（轻量接口，供首页筛选使用）。"""
    user = extract_user_from_request(dict(request.headers))
    if not user:
        raise HTTPException(status_code=401, detail="请先登录")
    uid = user["user_id"]
    following_ids = get_following_user_ids(uid)
    all_problems = list_problems(user_id=None)
    names = get_usernames_map([p.get("user_id") for p in all_problems])
    return {
        "following_ids": following_ids,
        "following_count": len(following_ids),
        "suggestions": _follow_suggestions(uid, set(following_ids), all_problems, names),
    }


# ---- Problem Generation ----


@router.post("/generate-problem")
async def generate_problem_endpoint(req: GenerateRequest, request: Request):
    """HTTP 端点：生成自定义题目（等待完成后返回最终结果）。"""
    user = extract_user_from_request(dict(request.headers))
    if not user:
        raise HTTPException(status_code=401, detail="请先登录后再生成题目")
    uid = user["user_id"]
    client = _ws_or_http_client(request)
    is_public = req.is_public
    final_problem = None
    try:
        async with generate_slots.hold(f"u:{uid}", message="题目生成任务较多，请稍后再试"):
            async for event in generate_problem(
                description=req.description,
                public_count=req.public_count,
                hidden_count=req.hidden_count,
                difficulty=req.difficulty,
                time_limit_ms=req.time_limit_ms,
                memory_limit_mb=req.memory_limit_mb,
                user_id=uid,
                is_public=is_public,
            ):
                if event["phase"] == "error":
                    raise HTTPException(status_code=400, detail=event["message"])
                if event["phase"] == "done" and "problem" in event:
                    final_problem = event["problem"]
    except BusyError as e:
        raise HTTPException(status_code=429, detail=str(e), headers={"Retry-After": "10"})
    if not final_problem:
        raise HTTPException(status_code=500, detail="题目生成失败")
    return final_problem


@router.websocket("/ws/generate-problem")
async def ws_generate_problem(ws: WebSocket):
    """WebSocket 端点：实时推送题目生成进度。"""
    await ws.accept()
    client = client_ip_from(ws.client.host if ws.client else None, ws.headers)
    try:
        if not rate_allowed(f"ws:{client}", config.RATE_LIMIT_WS_PER_WINDOW):
            await ws.send_json({"phase": "error", "message": "请求过于频繁，请稍后再试"})
            await ws.close(code=1013)
            return
        raw = await asyncio.wait_for(ws.receive_text(), timeout=WS_RECEIVE_TIMEOUT_SECONDS)
        req_data = json.loads(raw)
        if not isinstance(req_data, dict):
            raise ValueError("请求格式必须为 JSON 对象")
        # Extract user_id from token if present
        uid = None
        token = req_data.pop("token", None)
        if token:
            payload = user_from_token(token)
            if payload:
                uid = payload.get("user_id")
        is_public = req_data.pop("is_public", True)
        if uid is None:
            await ws.send_json({"phase": "error", "message": "请先登录后再生成题目"})
            await ws.close()
            return
        req = GenerateRequest(**req_data)

        try:
            async with generate_slots.hold(f"u:{uid}", message="题目生成任务较多，请稍后再试"):
                await _stream_events(
                    ws,
                    generate_problem(
                        description=req.description,
                        public_count=req.public_count,
                        hidden_count=req.hidden_count,
                        difficulty=req.difficulty,
                        time_limit_ms=req.time_limit_ms,
                        memory_limit_mb=req.memory_limit_mb,
                        user_id=uid,
                        is_public=is_public,
                    ),
                    stop_phases=("done", "error"),
                )
        except BusyError as e:
            await ws.send_json({"phase": "error", "message": str(e)})
            await ws.close(code=1013)
            return
        # Always close after the terminal event, otherwise the client never
        # receives onclose and its "生成中..." button stays disabled forever.
        try:
            await ws.close()
        except Exception:
            pass
    except WebSocketDisconnect:
        pass
    except asyncio.TimeoutError:
        try:
            await ws.send_json({"phase": "error", "message": "连接超时：未在 30 秒内收到生成请求"})
            await ws.close(code=1008)
        except Exception:
            pass
    except Exception as e:
        logger.exception(f"WS generate error: {e}")
        try:
            await ws.send_json({"phase": "error", "message": "题目生成失败，请稍后重试"})
            await ws.close()
        except Exception:
            pass


# ---- Report Export ----

from fastapi.responses import HTMLResponse


@router.get("/report/{submission_id}", response_class=HTMLResponse)
async def export_report(submission_id: int, request: Request):
    """生成一份精美的 HTML 评测报告。"""
    from .database import get_db
    import datetime

    auth_user = extract_user_from_request(dict(request.headers))
    with get_db() as conn:
        row = conn.execute(
            "SELECT * FROM submissions WHERE id = ?", (submission_id,)
        ).fetchone()

    if not row:
        raise HTTPException(status_code=404, detail=f"提交记录 #{submission_id} 不存在")

    row = dict(row)
    owner_id = row.get("user_id")
    if not auth_user or owner_id is None or auth_user["user_id"] != owner_id:
        raise HTTPException(status_code=403, detail="无权导出该提交报告")
    try:
        breakdown = json.loads(row["breakdown"])
    except (TypeError, ValueError):
        breakdown = {}
    try:
        detail = json.loads(row["detail"])
    except (TypeError, ValueError):
        detail = {}
    problem = load_problem(row["problem_id"])
    problem_title = problem.title if problem else row["problem_id"]
    created = datetime.datetime.fromtimestamp(row["created_at"]).strftime("%Y-%m-%d %H:%M:%S")

    # Build case rows
    def case_rows(cases: list[dict], label: str, color: str) -> str:
        if not cases:
            return ""
        rows_html = ""
        for c in cases:
            v = str(c.get("verdict", "?"))
            v_color = "#22c55e" if v == "AC" else "#ef4444" if v in ("WA", "RE") else "#f59e0b"
            rows_html += f"""<tr>
              <td>{_esc(str(c.get('case_id','')))}</td>
              <td style="color:{v_color};font-weight:600;">{_esc(v)}</td>
              <td>{_esc(str(c.get('time_ms',0)))}ms</td>
              <td><code>{_esc(c.get('stdin','')[:80])}</code></td>
              <td><code>{_esc(c.get('expected','')[:80])}</code></td>
              <td><code>{_esc(c.get('actual','')[:80])}</code></td>
            </tr>"""
        return f"""
        <h3 style="color:{color};margin-top:24px;">{_esc(label)}</h3>
        <table>
          <thead><tr><th>用例ID</th><th>结果</th><th>耗时</th><th>输入</th><th>期望</th><th>实际</th></tr></thead>
          <tbody>{rows_html}</tbody>
        </table>"""

    pub_cases = detail.get("public", [])
    hid_cases = detail.get("hidden", [])
    adv_cases = detail.get("adversarial", [])

    score = row["score"]
    verdict = row["verdict"]
    v_color = "#22c55e" if verdict == "AC" else "#ef4444" if verdict in ("WA", "RE") else "#f59e0b"

    # Breakdown summary
    bd_items = ""
    for cat, info in breakdown.items():
        if isinstance(info, dict):
            rate = info.get("rate", 0)
            weight = info.get("weight", 0)
            passed = info.get("passed", 0)
            total = info.get("total", 0)
            bar_w = int(rate * 100)
            labels = {"public": "公开用例", "hidden": "隐藏用例", "adversarial": "对抗用例"}
            bd_items += f"""
            <div style="margin-bottom:12px;">
              <div style="display:flex;justify-content:space-between;font-size:13px;margin-bottom:4px;">
                <span>{_esc(str(labels.get(cat, cat)))}</span>
                <span>{passed}/{total} ({int(rate*100)}%) · 权重 {int(weight*100)}%</span>
              </div>
              <div style="height:8px;background:#1e293b;border-radius:4px;overflow:hidden;">
                <div style="width:{bar_w}%;height:100%;background:{'#22c55e' if rate >= 0.8 else '#f59e0b' if rate >= 0.5 else '#ef4444'};border-radius:4px;"></div>
              </div>
            </div>"""

    html = f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<title>评测报告 - {_esc(str(problem_title))}</title>
<style>
  body {{ font-family: -apple-system, 'Segoe UI', sans-serif; background: #0f172a; color: #e2e8f0; padding: 40px; max-width: 900px; margin: 0 auto; }}
  h1 {{ font-size: 28px; margin-bottom: 4px; }}
  h3 {{ font-size: 16px; margin-bottom: 8px; }}
  .header {{ display: flex; justify-content: space-between; align-items: flex-end; border-bottom: 1px solid #334155; padding-bottom: 16px; margin-bottom: 24px; }}
  .meta {{ font-size: 13px; color: #94a3b8; }}
  .score-box {{ text-align: center; padding: 24px; background: #1e293b; border-radius: 12px; margin-bottom: 24px; }}
  .score-big {{ font-size: 56px; font-weight: 800; color: {v_color}; }}
  .verdict {{ font-size: 18px; font-weight: 600; color: {v_color}; margin-top: 4px; }}
  table {{ width: 100%; border-collapse: collapse; font-size: 13px; margin-top: 8px; }}
  th {{ text-align: left; padding: 8px 10px; background: #1e293b; color: #94a3b8; font-weight: 600; border-bottom: 1px solid #334155; }}
  td {{ padding: 8px 10px; border-bottom: 1px solid #1e293b; }}
  code {{ background: #1e293b; padding: 2px 6px; border-radius: 4px; font-size: 12px; word-break: break-all; }}
  .code-block {{ background: #1e293b; padding: 16px; border-radius: 8px; font-family: 'JetBrains Mono', monospace; font-size: 13px; white-space: pre-wrap; overflow-x: auto; margin-top: 8px; line-height: 1.5; }}
  .footer {{ margin-top: 40px; padding-top: 16px; border-top: 1px solid #334155; font-size: 12px; color: #64748b; text-align: center; }}
  @media print {{ body {{ background: white; color: #1e293b; }} th {{ background: #f1f5f9; color: #475569; }} td {{ border-color: #e2e8f0; }} .code-block {{ background: #f8fafc; }} }}
</style>
</head>
<body>
  <div class="header">
    <div>
      <h1>⚡ JudgeBox 评测报告</h1>
      <div class="meta">{_esc(str(problem_title))} · {created} · 总耗时 {_esc(str(row['total_ms']))}ms</div>
    </div>
  </div>

  <div class="score-box">
    <div class="score-big">{_esc(str(score))}</div>
    <div class="verdict">{_esc(str(verdict))}</div>
  </div>

  <h3>📊 评分明细</h3>
  {bd_items}

  {case_rows(pub_cases, '📋 公开用例', '#3b82f6')}
  {case_rows(hid_cases, '🔒 隐藏用例', '#a855f7')}
  {case_rows(adv_cases, '🤖 对抗用例', '#f59e0b')}

  <h3 style="margin-top:24px;">💻 提交代码</h3>
  <div class="code-block">{_esc(row['code'])}</div>

  <div class="footer">
    Generated by JudgeBox · AI-Powered Code Evaluation Platform
  </div>
</body>
</html>"""

    return HTMLResponse(content=html)


def _esc(s: str) -> str:
    """HTML escape."""
    return str(s).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace('"', "&quot;").replace("'", "&#39;")
